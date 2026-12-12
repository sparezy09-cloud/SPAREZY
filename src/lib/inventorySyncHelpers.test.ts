import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizePartNo,
  findInventoryIndexByPartNo,
  scrubDatabaseRow,
  mergeRecordsById,
  fetchChildItemsForParentIds,
  computeSafeDeltaCursor,
  isMissingColumnError,
  toCoreSaleItemPayload,
  buildPartMovements,
  extractStockChangesFromLog,
  buildLoggedStockSnapshotMap,
  buildBrandStockTransitionMap,
} from './inventorySyncHelpers.ts';

describe('normalizePartNo & findInventoryIndexByPartNo', () => {
  it('matches part numbers ignoring case and leading/trailing whitespace', () => {
    const inventory: any[] = [
      { id: 'inv-1', part_no: ' 58101-1RA00 ', part_name: 'Brake Pad', quantity: 10, mrp: 1200 },
      { id: 'inv-2', part_no: '26300-35505', part_name: 'Oil Filter', quantity: 5, mrp: 350 },
    ];
    assert.equal(normalizePartNo('  58101-1ra00\t'), '58101-1ra00');
    assert.equal(findInventoryIndexByPartNo(inventory, '58101-1ra00'), 0);
    assert.equal(findInventoryIndexByPartNo(inventory, ' 26300-35505 '), 1);
    assert.equal(findInventoryIndexByPartNo(inventory, 'NON-EXISTENT'), -1);
  });
});

describe('scrubDatabaseRow', () => {
  it('converts Postgres NUMERIC string columns including final_amount and dealer_discount_percentage', () => {
    const scrubbed = scrubDatabaseRow({
      id: 'si-1',
      quantity: '3',
      mrp: '450.50',
      discount_percentage: '10.00',
      dealer_discount_percentage: '12.50',
      final_amount: '1216.35',
      returned_quantity: '1',
      net_price: '400.00',
    });

    assert.equal(scrubbed.quantity, 3);
    assert.equal(scrubbed.mrp, 450.5);
    assert.equal(scrubbed.discount_percentage, 10);
    assert.equal(scrubbed.dealer_discount_percentage, 12.5);
    assert.equal(scrubbed.final_amount, 1216.35);
    assert.equal(scrubbed.returned_quantity, 1);
    assert.equal(scrubbed.net_price, 400);
  });
});

describe('mergeRecordsById', () => {
  it('returns a new array reference, updates existing rows by id, and appends/prepends new rows without duplicates', () => {
    const existing = [
      { id: 'a', quantity: 5, part_no: 'P1' },
      { id: 'b', quantity: 2, part_no: 'P2' },
    ];
    const incoming = [
      { id: 'b', quantity: 7, part_no: 'P2' },
      { id: 'c', quantity: 1, part_no: 'P3' },
      { id: 'c', quantity: 1, part_no: 'P3' },
    ];

    const merged = mergeRecordsById(existing, incoming, true);
    assert.notEqual(merged, existing);
    assert.equal(merged.length, 3);
    assert.deepEqual(
      merged.map(r => ({ id: r.id, quantity: r.quantity })),
      [
        { id: 'c', quantity: 1 },
        { id: 'a', quantity: 5 },
        { id: 'b', quantity: 7 },
      ]
    );
  });
});

describe('fetchChildItemsForParentIds', () => {
  it('chunks parent IDs and paginates beyond the PostgREST 1000-row cap without losing newer items', async () => {
    // Simulate 5 parent invoices, each having 3 items (15 items total), with a simulated page cap of 4 rows
    const parentIds = ['s1', 's2', 's3', 's4', 's5'];
    const dbRows = parentIds.flatMap((sid, idx) =>
      [1, 2, 3].map(n => ({ id: `${sid}-item-${n}`, sale_id: sid, seq: idx * 3 + n }))
    );

    const calls: { chunkLen: number; from: number; to: number }[] = [];
    const { data, error } = await fetchChildItemsForParentIds(
      parentIds,
      async (chunk, from, to) => {
        calls.push({ chunkLen: chunk.length, from, to });
        const matching = dbRows.filter(r => chunk.includes(r.sale_id));
        return { data: matching.slice(from, to + 1), error: null };
      },
      2, // 2 parent IDs per chunk -> 6 items per chunk
      4  // page size of 4 -> forces 2 pages per full chunk
    );

    assert.equal(error, null);
    assert.equal(data.length, 15);
    assert.ok(data.some(r => r.id === 's5-item-3'));
    // First two chunks have 6 items -> 2 pages each (4 + 2), last chunk has 3 items -> 1 page
    assert.equal(calls.length, 5);
  });
});

describe('computeSafeDeltaCursor & isMissingColumnError', () => {
  it('subtracts overlap buffer from sync timestamp to avoid clock skew', () => {
    const cursor = computeSafeDeltaCursor('2026-05-01T10:05:00.000Z', 120_000);
    assert.equal(cursor, '2026-05-01T10:03:00.000Z');
  });

  it('detects missing column schema errors and strips optional fields', () => {
    assert.equal(isMissingColumnError({ code: '42703', message: 'column "is_net_price" does not exist' }), true);
    assert.equal(isMissingColumnError({ code: 'PGRST204', message: "Could not find the 'net_price' column" }), true);
    assert.equal(isMissingColumnError({ code: '42501', message: 'permission denied for table sale_items' }), false);

    const core = toCoreSaleItemPayload({
      id: 'si-1',
      sale_id: 's-1',
      part_no: 'P1',
      part_name: 'Filter',
      quantity: 2,
      mrp: 100,
      is_net_price: true,
      net_price: 90,
      discount_percentage: 0,
      final_amount: 180,
      returned_quantity: 0,
      created_at: '2026-05-01T10:00:00.000Z',
    });
    assert.equal('is_net_price' in core, false);
    assert.equal('net_price' in core, false);
    assert.equal(core.final_amount, 180);
  });
});

describe('buildPartMovements', () => {
  it('matches sales, purchases, returns, and edits using normalized part_no and sorts newest first', () => {
    const result = buildPartMovements({
      part: { part_no: ' 58101-1RA00 ', mrp: 1200, quantity: 8 },
      sales: [
        {
          id: 'sale-1',
          invoice_no: 'INV-HYU-1005',
          customer_id: 'c-1',
          customer_name: 'Ravi Auto',
          customer_category: 'Garage',
          sale_date: '2026-05-02T12:00:00.000Z',
          subtotal: 2400,
          discount_percentage: 0,
          discount_amount: 0,
          total_amount: 2400,
          payment_status: 'Paid',
          payment_type: 'Cash',
          paid_amount: 2400,
          pending_amount: 0,
          created_by: 'Amit',
          created_at: '2026-05-02T12:00:00.000Z',
        },
      ],
      saleItems: [
        {
          id: 'si-1',
          sale_id: 'sale-1',
          part_no: '58101-1ra00',
          part_name: 'Front Brake Pad',
          quantity: 2,
          mrp: 1200,
          discount_percentage: 0,
          final_amount: 2400,
          returned_quantity: 0,
          created_at: '2026-05-02T12:00:00.000Z',
        },
      ],
      purchases: [
        {
          id: 'pur-1',
          dealer_name: 'Hyundai Mobis',
          invoice_no: 'MOB-991',
          invoice_date: '2026-05-01T09:00:00.000Z',
          subtotal: 12000,
          dealer_discount_percentage: 10,
          discount_amount: 1200,
          total_after_discount: 10800,
          scan_source: 'manual',
          created_by: 'Owner',
          created_at: '2026-05-01T09:00:00.000Z',
        },
      ],
      purchaseItems: [
        {
          id: 'pi-1',
          purchase_id: 'pur-1',
          part_no: '58101-1RA00 ',
          part_name: 'Front Brake Pad',
          hsn: '87083000',
          quantity: 10,
          mrp: 1200,
          is_new_part: false,
          matched_inventory: true,
          created_at: '2026-05-01T09:00:00.000Z',
        },
      ],
      returns: [
        {
          id: 'ret-1',
          sale_id: 'sale-1',
          sale_item_id: 'si-1',
          customer_id: 'c-1',
          customer_name: 'Ravi Auto',
          part_no: '58101-1ra00',
          part_name: 'Front Brake Pad',
          returned_quantity: 1,
          unit_price: 1200,
          refund_amount: 1200,
          payment_treatment: 'Refund Paid (Cash/UPI)',
          return_date: '2026-05-03T15:00:00.000Z',
          created_by: 'Amit',
          created_at: '2026-05-03T15:00:00.000Z',
        },
      ],
      edits: [],
    });

    assert.equal(result.sales.length, 1);
    assert.equal(result.purchases.length, 1);
    assert.equal(result.returns.length, 1);
    assert.equal(result.unified.length, 3);
    assert.deepEqual(
      result.unified.map(m => m.type),
      ['return', 'sale', 'purchase']
    );
    assert.match(result.sales[0].info, /INV-HYU-1005/);
    assert.match(result.purchases[0].info, /MOB-991/);

    // Verify chronological pastCount -> updatedCount walking backwards from current stock (8):
    // 1. Return (+1): past 7 -> updated 8
    assert.equal(result.unified[0].pastCount, 7);
    assert.equal(result.unified[0].updatedCount, 8);
    // 2. Sale (-2): past 9 -> updated 7
    assert.equal(result.unified[1].pastCount, 9);
    assert.equal(result.unified[1].updatedCount, 7);
    // 3. Purchase (+10): past max(0, 9 - 10) = 0 -> updated 9
    assert.equal(result.unified[2].pastCount, 0);
    assert.equal(result.unified[2].updatedCount, 9);
  });

  it('prefers explicit logged stock snapshots and direct edit counts when present', () => {
    const logs = [
      {
        id: 'log-1',
        action_type: 'Create Sale',
        new_data: JSON.stringify({
          id: 'sale-1',
          stock_changes: [
            { part_no: 'P-100', past_count: 15, updated_count: 12, delta: -3, ref_id: 'si-1' },
          ],
        }),
      },
      {
        id: 'log-2',
        action_type: 'Edit Inventory',
        old_data: JSON.stringify({ part_no: 'P-100', quantity: 10 }),
        new_data: JSON.stringify({ part_no: 'P-100', quantity: 15 }),
      },
    ];

    assert.equal(extractStockChangesFromLog(logs[0]).length, 1);
    assert.equal(extractStockChangesFromLog(logs[1])[0].past_count, 10);
    assert.equal(extractStockChangesFromLog(logs[1])[0].updated_count, 15);

    const snapMap = buildLoggedStockSnapshotMap(logs);
    const result = buildPartMovements({
      part: { part_no: 'P-100', mrp: 500, quantity: 12 },
      sales: [
        {
          id: 'sale-1',
          invoice_no: 'INV-1',
          customer_id: 'c-1',
          customer_name: 'Walk-in',
          customer_category: 'Walk-in',
          sale_date: '2026-05-05T10:00:00.000Z',
          subtotal: 1500,
          discount_percentage: 0,
          discount_amount: 0,
          total_amount: 1500,
          payment_type: 'Cash',
          payment_status: 'Paid',
          paid_amount: 1500,
          pending_amount: 0,
          created_by: 'Staff',
          created_at: '2026-05-05T10:00:00.000Z',
        },
      ],
      saleItems: [
        {
          id: 'si-1',
          sale_id: 'sale-1',
          part_no: 'P-100',
          part_name: 'Filter',
          quantity: 3,
          mrp: 500,
          discount_percentage: 0,
          final_amount: 1500,
          returned_quantity: 0,
          created_at: '2026-05-05T10:00:00.000Z',
        },
      ],
      purchases: [],
      purchaseItems: [],
      returns: [],
      edits: [
        {
          id: 'edit-1',
          created_at: '2026-05-04T08:00:00.000Z',
          user_name: 'Owner',
          summary: 'Manual stock count check',
          old_quantity: 10,
          new_quantity: 15,
        },
      ],
      loggedSnapshots: snapMap,
    });

    assert.equal(result.unified[0].pastCount, 15);
    assert.equal(result.unified[0].updatedCount, 12);
    assert.equal(result.unified[1].pastCount, 10);
    assert.equal(result.unified[1].updatedCount, 15);
  });

  it('builds brand-wide stock transition map for sales, purchases, and returns', () => {
    const map = buildBrandStockTransitionMap({
      inventory: [
        {
          id: 'inv-1',
          part_no: '86110K6000',
          part_name: 'Windshield',
          quantity: 4,
          hsn: '',
          mrp: 3876,
          brand: 'Hyundai',
          is_active: true,
          archived_at: null,
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-11-28T00:00:00.000Z',
        },
      ],
      sales: [
        {
          id: 's-1',
          invoice_no: 'INV-1066',
          customer_id: 'c-1',
          customer_name: 'Anmol',
          customer_category: 'Walk-in',
          sale_date: '2026-11-14T05:03:00.000Z',
          subtotal: 3876,
          discount_percentage: 0,
          discount_amount: 0,
          total_amount: 3876,
          payment_type: 'Cash',
          payment_status: 'Paid',
          paid_amount: 3876,
          pending_amount: 0,
          created_by: 'Deepak',
          created_at: '2026-11-14T05:03:00.000Z',
        },
      ],
      saleItems: [
        {
          id: 'si-1',
          sale_id: 's-1',
          part_no: '86110K6000',
          part_name: 'Windshield',
          quantity: 1,
          mrp: 3876,
          discount_percentage: 0,
          final_amount: 3876,
          returned_quantity: 0,
          created_at: '2026-11-14T05:03:00.000Z',
        },
      ],
      purchases: [
        {
          id: 'p-1',
          dealer_name: 'Triumph',
          invoice_no: 'N2DBAIJ02927',
          invoice_date: '2026-11-28T00:00:00.000Z',
          subtotal: 7752,
          dealer_discount_percentage: 12,
          discount_amount: 930.24,
          total_after_discount: 6821.76,
          scan_source: 'image',
          created_by: 'Vikas',
          created_at: '2026-11-28T00:00:00.000Z',
        },
      ],
      purchaseItems: [
        {
          id: 'pi-1',
          purchase_id: 'p-1',
          part_no: '86110K6000',
          part_name: 'Windshield',
          hsn: '',
          quantity: 2,
          mrp: 3876,
          is_new_part: false,
          matched_inventory: true,
          created_at: '2026-11-28T00:00:00.000Z',
        },
      ],
      returns: [],
      logs: [],
    });

    assert.deepEqual(map.get('purchase:pi-1'), { pastCount: 2, updatedCount: 4, delta: 2 });
    assert.deepEqual(map.get('sale:si-1'), { pastCount: 3, updatedCount: 2, delta: -1 });
  });
});

