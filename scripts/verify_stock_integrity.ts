import assert from 'node:assert/strict';
import {
  analyzeHistoricalSalesIntegrity,
  buildDatabaseBackupSnapshot,
  executeApprovedRecovery,
  type FullReconciliationDataset,
  type RecoveryStorageAdapter,
} from '../src/lib/stockReconciliation';
import type {
  InventoryItem,
  InventoryMovement,
  ReturnRecord,
  Sale,
  SaleItem,
  StockReconciliationEntry,
  StockReconciliationRun,
  TransactionLog,
  User,
} from '../src/types';

const ownerUser: User = {
  id: 'u-owner',
  name: 'Rajesh Owner',
  email: 'owner@sparezy.com',
  role: 'Owner',
  status: 'Active',
  created_at: '2026-01-01T00:00:00.000Z',
};

const managerUser: User = {
  id: 'u-manager',
  name: 'Aman Manager',
  email: 'manager@sparezy.com',
  role: 'Manager',
  status: 'Active',
  created_at: '2026-01-01T00:00:00.000Z',
};

function makeDataset(): FullReconciliationDataset {
  const hyundaiInv: InventoryItem[] = [
    {
      id: 'h-inv-1',
      part_no: 'HYU-OIL-001',
      part_name: 'Hyundai Oil Filter',
      quantity: 20,
      hsn: '8421',
      mrp: 350,
      brand: 'Hyundai',
      is_active: true,
      archived_at: null,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-02-01T09:00:00.000Z', // Before later Feb 10 sale -> proves never deducted!
    },
    {
      id: 'h-inv-2',
      part_no: 'HYU-PAD-002',
      part_name: 'Hyundai Brake Pad',
      quantity: 15,
      hsn: '8708',
      mrp: 1200,
      brand: 'Hyundai',
      is_active: true,
      archived_at: null,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-02-12T10:00:00.000Z',
    },
    {
      id: 'h-inv-3',
      part_no: 'HYU-SPK-003',
      part_name: 'Hyundai Spark Plug',
      quantity: 2, // Low stock to verify negative stock protection (invoice wants 5 -> blocked)
      hsn: '8511',
      mrp: 450,
      brand: 'Hyundai',
      is_active: true,
      archived_at: null,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-02-01T09:00:00.000Z',
    },
  ];

  const mahindraInv: InventoryItem[] = [
    {
      id: 'm-inv-1',
      part_no: 'MAH-CLU-101',
      part_name: 'Mahindra Clutch Plate',
      quantity: 12,
      hsn: '8708',
      mrp: 3200,
      brand: 'Mahindra',
      is_active: true,
      archived_at: null,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-02-01T09:00:00.000Z',
    },
  ];

  // Hyundai Sales:
  // 1) sale-complete: Complete deduction via inventory_movements (3 pcs)
  // 2) sale-none: Missing deduction (4 pcs of HYU-OIL-001, updated_at older + 0 movements)
  // 3) sale-partial: Partial deduction (sold 5 pcs of HYU-PAD-002, movement shows 2 pcs deducted -> 3 missing)
  // 4) sale-missing-items: DB sale_items = 0, Audit log has 2 pcs of HYU-OIL-001 (never deducted)
  // 5) sale-returned: Sold 2 pcs of HYU-PAD-002, 2 pcs returned (net = 0)
  // 6) sale-undone: Sold 3 pcs of HYU-OIL-001, Undo Sale exists in Audit Trail
  // 7) sale-neg-risk: Sold 5 pcs of HYU-SPK-003 (current stock 2 -> negative risk)
  const hSales: Sale[] = [
    {
      id: 'h-sale-complete',
      invoice_no: 'INV-HYU-1001',
      customer_id: 'cust-1',
      customer_name: 'Sharma Garage',
      customer_category: 'Garage',
      sale_date: '2026-02-05T10:00:00.000Z',
      subtotal: 1050,
      discount_percentage: 0,
      discount_amount: 0,
      total_amount: 1050,
      payment_type: 'Cash',
      payment_status: 'Paid',
      paid_amount: 1050,
      pending_amount: 0,
      created_by: ownerUser.name,
      created_by_role: 'Owner',
      created_at: '2026-02-05T10:00:00.000Z',
    },
    {
      id: 'h-sale-none',
      invoice_no: 'INV-HYU-1002',
      customer_id: 'cust-1',
      customer_name: 'Sharma Garage',
      customer_category: 'Garage',
      sale_date: '2026-02-10T10:00:00.000Z',
      subtotal: 1400,
      discount_percentage: 0,
      discount_amount: 0,
      total_amount: 1400,
      payment_type: 'UPI',
      payment_status: 'Paid',
      paid_amount: 1400,
      pending_amount: 0,
      created_by: managerUser.name,
      created_by_role: 'Manager',
      created_at: '2026-02-10T10:00:00.000Z',
    },
    {
      id: 'h-sale-partial',
      invoice_no: 'INV-HYU-1003',
      customer_id: 'cust-1',
      customer_name: 'Sharma Garage',
      customer_category: 'Garage',
      sale_date: '2026-02-11T10:00:00.000Z',
      subtotal: 6000,
      discount_percentage: 0,
      discount_amount: 0,
      total_amount: 6000,
      payment_type: 'Cash',
      payment_status: 'Paid',
      paid_amount: 6000,
      pending_amount: 0,
      created_by: managerUser.name,
      created_by_role: 'Manager',
      created_at: '2026-02-11T10:00:00.000Z',
    },
    {
      id: 'h-sale-missing-items',
      invoice_no: 'INV-HYU-1004',
      customer_id: 'cust-1',
      customer_name: 'Sharma Garage',
      customer_category: 'Garage',
      sale_date: '2026-02-12T11:00:00.000Z',
      subtotal: 700,
      discount_percentage: 0,
      discount_amount: 0,
      total_amount: 700,
      payment_type: 'UPI',
      payment_status: 'Paid',
      paid_amount: 700,
      pending_amount: 0,
      created_by: managerUser.name,
      created_by_role: 'Manager',
      created_at: '2026-02-12T11:00:00.000Z',
    },
    {
      id: 'h-sale-returned',
      invoice_no: 'INV-HYU-1005',
      customer_id: 'cust-1',
      customer_name: 'Sharma Garage',
      customer_category: 'Garage',
      sale_date: '2026-02-13T10:00:00.000Z',
      subtotal: 2400,
      discount_percentage: 0,
      discount_amount: 0,
      total_amount: 0,
      payment_type: 'Cash',
      payment_status: 'Paid',
      paid_amount: 0,
      pending_amount: 0,
      has_return: true,
      returned_items_count: 2,
      created_by: ownerUser.name,
      created_by_role: 'Owner',
      created_at: '2026-02-13T10:00:00.000Z',
    },
    {
      id: 'h-sale-undone',
      invoice_no: 'INV-HYU-1006',
      customer_id: 'cust-1',
      customer_name: 'Sharma Garage',
      customer_category: 'Garage',
      sale_date: '2026-02-14T10:00:00.000Z',
      subtotal: 1050,
      discount_percentage: 0,
      discount_amount: 0,
      total_amount: 1050,
      payment_type: 'Cash',
      payment_status: 'Paid',
      paid_amount: 1050,
      pending_amount: 0,
      created_by: managerUser.name,
      created_by_role: 'Manager',
      created_at: '2026-02-14T10:00:00.000Z',
    },
    {
      id: 'h-sale-neg-risk',
      invoice_no: 'INV-HYU-1007',
      customer_id: 'cust-1',
      customer_name: 'Sharma Garage',
      customer_category: 'Garage',
      sale_date: '2026-02-15T10:00:00.000Z',
      subtotal: 2250,
      discount_percentage: 0,
      discount_amount: 0,
      total_amount: 2250,
      payment_type: 'Cash',
      payment_status: 'Paid',
      paid_amount: 2250,
      pending_amount: 0,
      created_by: managerUser.name,
      created_by_role: 'Manager',
      created_at: '2026-02-15T10:00:00.000Z',
    },
  ];

  const hSaleItems: SaleItem[] = [
    {
      id: 'h-si-complete',
      sale_id: 'h-sale-complete',
      part_no: 'HYU-OIL-001',
      part_name: 'Hyundai Oil Filter',
      quantity: 3,
      mrp: 350,
      discount_percentage: 0,
      final_amount: 1050,
      returned_quantity: 0,
      created_at: '2026-02-05T10:00:00.000Z',
    },
    {
      id: 'h-si-none',
      sale_id: 'h-sale-none',
      part_no: 'HYU-OIL-001',
      part_name: 'Hyundai Oil Filter',
      quantity: 4,
      mrp: 350,
      discount_percentage: 0,
      final_amount: 1400,
      returned_quantity: 0,
      created_at: '2026-02-10T10:00:00.000Z',
    },
    {
      id: 'h-si-partial',
      sale_id: 'h-sale-partial',
      part_no: 'HYU-PAD-002',
      part_name: 'Hyundai Brake Pad',
      quantity: 5,
      mrp: 1200,
      discount_percentage: 0,
      final_amount: 6000,
      returned_quantity: 0,
      created_at: '2026-02-11T10:00:00.000Z',
    },
    // NOTE: h-sale-missing-items intentionally has 0 rows in DB!
    {
      id: 'h-si-returned',
      sale_id: 'h-sale-returned',
      part_no: 'HYU-PAD-002',
      part_name: 'Hyundai Brake Pad',
      quantity: 2,
      mrp: 1200,
      discount_percentage: 0,
      final_amount: 2400,
      returned_quantity: 2,
      created_at: '2026-02-13T10:00:00.000Z',
    },
    {
      id: 'h-si-undone',
      sale_id: 'h-sale-undone',
      part_no: 'HYU-OIL-001',
      part_name: 'Hyundai Oil Filter',
      quantity: 3,
      mrp: 350,
      discount_percentage: 0,
      final_amount: 1050,
      returned_quantity: 0,
      created_at: '2026-02-14T10:00:00.000Z',
    },
    {
      id: 'h-si-neg-risk',
      sale_id: 'h-sale-neg-risk',
      part_no: 'HYU-SPK-003',
      part_name: 'Hyundai Spark Plug',
      quantity: 5,
      mrp: 450,
      discount_percentage: 0,
      final_amount: 2250,
      returned_quantity: 0,
      created_at: '2026-02-15T10:00:00.000Z',
    },
  ];

  const hMovements: InventoryMovement[] = [
    {
      id: 'mov-1',
      part_id: 'h-inv-1',
      part_no: 'HYU-OIL-001',
      part_name: 'Hyundai Oil Filter',
      movement_type: 'sale',
      quantity_change: -3,
      quantity_before: 23,
      quantity_after: 20,
      reference_type: 'sale',
      reference_id: 'h-sale-complete',
      reference_item_id: 'h-si-complete',
      created_by: ownerUser.name,
      created_at: '2026-02-05T10:00:00.000Z',
    },
    {
      id: 'mov-2',
      part_id: 'h-inv-2',
      part_no: 'HYU-PAD-002',
      part_name: 'Hyundai Brake Pad',
      movement_type: 'sale',
      quantity_change: -2, // Partial! Sold 5, only 2 deducted
      quantity_before: 17,
      quantity_after: 15,
      reference_type: 'sale',
      reference_id: 'h-sale-partial',
      reference_item_id: 'h-si-partial',
      created_by: managerUser.name,
      created_at: '2026-02-11T10:00:00.000Z',
    },
  ];

  const hReturns: ReturnRecord[] = [
    {
      id: 'ret-1',
      sale_id: 'h-sale-returned',
      sale_item_id: 'h-si-returned',
      customer_id: 'cust-1',
      customer_name: 'Sharma Garage',
      part_no: 'HYU-PAD-002',
      part_name: 'Hyundai Brake Pad',
      returned_quantity: 2,
      unit_price: 1200,
      refund_amount: 2400,
      payment_treatment: 'Refund Paid (Cash/UPI)',
      return_date: '2026-02-13T12:00:00.000Z',
      created_by: ownerUser.name,
      created_at: '2026-02-13T12:00:00.000Z',
    },
  ];

  const mSales: Sale[] = [
    {
      id: 'm-sale-missing',
      invoice_no: 'INV-MAH-1001',
      customer_id: 'cust-1',
      customer_name: 'Sharma Garage',
      customer_category: 'Garage',
      sale_date: '2026-02-12T12:00:00.000Z',
      subtotal: 6400,
      discount_percentage: 0,
      discount_amount: 0,
      total_amount: 6400,
      payment_type: 'Cash',
      payment_status: 'Paid',
      paid_amount: 6400,
      pending_amount: 0,
      created_by: managerUser.name,
      created_by_role: 'Manager',
      created_at: '2026-02-12T12:00:00.000Z',
    },
  ];

  const mSaleItems: SaleItem[] = [
    {
      id: 'm-si-missing',
      sale_id: 'm-sale-missing',
      part_no: 'MAH-CLU-101',
      part_name: 'Mahindra Clutch Plate',
      quantity: 2,
      mrp: 3200,
      discount_percentage: 0,
      final_amount: 6400,
      returned_quantity: 0,
      created_at: '2026-02-12T12:00:00.000Z',
    },
  ];

  const recoveredMissingItem: SaleItem = {
    id: 'h-si-recovered-from-audit',
    sale_id: 'h-sale-missing-items',
    part_no: 'HYU-OIL-001',
    part_name: 'Hyundai Oil Filter',
    quantity: 2,
    mrp: 350,
    discount_percentage: 0,
    final_amount: 700,
    returned_quantity: 0,
    created_at: '2026-02-12T11:00:00.000Z',
  };

  const logs: TransactionLog[] = [
    ...hSales
      .filter((s) => s.id !== 'h-sale-missing-items')
      .map((s) => ({
        id: `log-${s.id}`,
        user_id: s.created_by === ownerUser.name ? ownerUser.id : managerUser.id,
        user_name: s.created_by,
        action_type: 'Create Sale',
        module_name: 'Sales',
        description: `Created invoice ${s.invoice_no}`,
        old_data: null,
        new_data: JSON.stringify({
          ...s,
          items: hSaleItems.filter((i) => i.sale_id === s.id),
        }),
        created_at: s.created_at,
      })),
    {
      id: 'log-missing-items',
      user_id: managerUser.id,
      user_name: managerUser.name,
      action_type: 'Create Sale',
      module_name: 'Sales',
      description: 'Created invoice INV-HYU-1004',
      old_data: null,
      new_data: JSON.stringify({
        ...hSales.find((s) => s.id === 'h-sale-missing-items'),
        items: [recoveredMissingItem],
      }),
      created_at: '2026-02-12T11:00:00.000Z',
    },
    {
      id: 'log-undone',
      user_id: ownerUser.id,
      user_name: ownerUser.name,
      action_type: 'Undo Sale',
      module_name: 'Sales',
      description: 'Undid sale invoice h-sale-undone',
      old_data: JSON.stringify(hSales.find((s) => s.id === 'h-sale-undone')),
      new_data: null,
      created_at: '2026-02-14T11:00:00.000Z',
    },
    {
      id: 'log-mah-1',
      user_id: managerUser.id,
      user_name: managerUser.name,
      action_type: 'Create Sale',
      module_name: 'Sales',
      description: 'Created invoice INV-MAH-1001',
      old_data: null,
      new_data: JSON.stringify({ ...mSales[0], items: mSaleItems }),
      created_at: '2026-02-12T12:00:00.000Z',
    },
  ];

  return {
    source: 'local',
    users: [ownerUser, managerUser],
    customers: [],
    customer_ledger: [],
    order_requests: [],
    staff_attendance: [],
    estimates: [],
    transaction_logs: logs,
    reconciliation_runs: [],
    reconciliation_entries: [],
    hasReconciliationTables: true,
    hyundai: {
      brand: 'Hyundai',
      inventory: hyundaiInv,
      sales: hSales,
      sale_items: hSaleItems,
      returns: hReturns,
      purchases: [],
      purchase_items: [],
      bulk_update_history: [],
      mrp_history: [],
      inventory_movements: hMovements,
      hasInventoryMovementsTable: true,
    },
    mahindra: {
      brand: 'Mahindra',
      inventory: mahindraInv,
      sales: mSales,
      sale_items: mSaleItems,
      returns: [],
      purchases: [],
      purchase_items: [],
      bulk_update_history: [],
      mrp_history: [],
      inventory_movements: [],
      hasInventoryMovementsTable: false,
    },
  };
}

async function runTests() {
  const dataset = makeDataset();

  // 1. Pre-recovery Complete Backup verification
  const backup = buildDatabaseBackupSnapshot(dataset, ownerUser);
  assert.equal(backup.counts['hyundai.sales'], 7);
  assert.equal(backup.counts['mahindra.sales'], 1);

  // 2. Dry-Run Scan verification (MUST NOT mutate inventory!)
  const hyundaiBeforeQty = dataset.hyundai.inventory.map((i) => i.quantity);
  const scan1 = analyzeHistoricalSalesIntegrity(dataset, 'Hyundai');
  assert.deepEqual(
    dataset.hyundai.inventory.map((i) => i.quantity),
    hyundaiBeforeQty,
    'Dry run must never modify inventory'
  );

  assert.equal(scan1.totalInvoicesScanned, 7);
  const invComplete = scan1.invoices.find((i) => i.saleId === 'h-sale-complete')!;
  const invNone = scan1.invoices.find((i) => i.saleId === 'h-sale-none')!;
  const invPartial = scan1.invoices.find((i) => i.saleId === 'h-sale-partial')!;
  const invMissing = scan1.invoices.find((i) => i.saleId === 'h-sale-missing-items')!;
  const invReturned = scan1.invoices.find((i) => i.saleId === 'h-sale-returned')!;
  const invUndone = scan1.invoices.find((i) => i.saleId === 'h-sale-undone')!;
  const invNegRisk = scan1.invoices.find((i) => i.saleId === 'h-sale-neg-risk')!;

  assert.equal(invComplete.classification, 'HEALTHY');
  assert.equal(invComplete.proposedTotalQtyDeduction, 0);

  assert.equal(invNone.classification, 'MISSING_STOCK_DEDUCTION');
  assert.equal(invNone.proposedTotalQtyDeduction, 4);

  assert.equal(invPartial.classification, 'PARTIAL_STOCK_DEDUCTION');
  assert.equal(invPartial.proposedTotalQtyDeduction, 3); // 5 sold - 2 already deducted = 3

  assert.equal(invMissing.classification, 'MISSING_SALE_ITEMS_RECOVERABLE');
  assert.equal(invMissing.proposedAction, 'RECOVER_AND_DEDUCT');
  assert.equal(invMissing.proposedTotalQtyDeduction, 2);
  assert.equal(invMissing.items[0].partNo, 'HYU-OIL-001');

  assert.equal(invReturned.classification, 'RETURNED_OR_UNDONE');
  assert.equal(invReturned.proposedTotalQtyDeduction, 0);

  assert.equal(invUndone.classification, 'RETURNED_OR_UNDONE');
  assert.equal(invUndone.proposedTotalQtyDeduction, 0);

  assert.equal(invNegRisk.items[0].negativeStockRisk, true, 'Negative stock risk must be flagged');

  // 3. Access Control & Approval Safety Checks
  const selectedKeys = new Set<string>([
    'h-sale-none::h-si-none',
    'h-sale-partial::h-si-partial',
    'h-sale-missing-items::h-si-recovered-from-audit',
    'h-sale-neg-risk::h-si-neg-risk', // Should automatically be excluded due to negativeStockRisk!
  ]);

  const makeAdapter = (failOnSecondItem: { flag: boolean }): RecoveryStorageAdapter => ({
    hasBatchRpc: false,
    saveRun: async (run: StockReconciliationRun) => {
      const idx = dataset.reconciliation_runs.findIndex((r) => r.id === run.id);
      if (idx >= 0) dataset.reconciliation_runs[idx] = { ...run };
      else dataset.reconciliation_runs.unshift({ ...run });
    },
    applySingleFallback: async (run, item) => {
      if (failOnSecondItem.flag && item.sale_id === 'h-sale-partial') {
        failOnSecondItem.flag = false; // Fail once to simulate interrupted recovery
        throw new Error('Simulated network interruption');
      }
      const dup = dataset.reconciliation_entries.some(
        (e) =>
          e.brand === 'Hyundai' &&
          e.sale_id === item.sale_id &&
          e.sale_item_id === item.sale_item_id &&
          e.status === 'applied'
      );
      if (dup) return { status: 'skipped_already_recovered', adjustment_qty: 0 };

      if (item.sale_item && !dataset.hyundai.sale_items.some((si) => si.id === item.sale_item_id)) {
        dataset.hyundai.sale_items.push(item.sale_item);
      }
      if (item.adjustment_qty > 0) {
        const inv = dataset.hyundai.inventory.find((i) => i.part_no === item.part_no)!;
        if (inv.quantity < item.adjustment_qty) {
          return { status: 'skipped_insufficient_stock', adjustment_qty: 0 };
        }
        inv.quantity -= item.adjustment_qty;
      }
      const entry: StockReconciliationEntry = {
        id: `ent-${item.sale_item_id}-${dataset.reconciliation_entries.length}`,
        run_id: run.id,
        brand: 'Hyundai',
        sale_id: item.sale_id,
        sale_item_id: item.sale_item_id,
        invoice_no: item.invoice_no,
        part_no: item.part_no,
        part_name: item.part_name,
        adjustment_qty: item.adjustment_qty,
        action_type: item.action_type,
        status: 'applied',
        operator_id: ownerUser.id,
        operator_name: ownerUser.name,
        created_at: new Date().toISOString(),
      };
      dataset.reconciliation_entries.push(entry);
      return { status: 'applied', adjustment_qty: item.adjustment_qty };
    },
  });

  // Guard: Manager cannot execute recovery
  await assert.rejects(
    () =>
      executeApprovedRecovery({
        report: scan1,
        selectedItemKeys: selectedKeys,
        operator: managerUser,
        allowApply: true,
        backupConfirmed: true,
        adapter: makeAdapter({ flag: false }),
      }),
    /Only Owners/
  );

  // Guard: Cannot apply without allowApply & backupConfirmed
  await assert.rejects(
    () =>
      executeApprovedRecovery({
        report: scan1,
        selectedItemKeys: selectedKeys,
        operator: ownerUser,
        allowApply: false,
        backupConfirmed: true,
        adapter: makeAdapter({ flag: false }),
      }),
    /allowApply/
  );

  // 4. Concurrent recovery guard test
  const adapterInterrupted = makeAdapter({ flag: true });
  const [res1, concurrentRes] = await Promise.allSettled([
    executeApprovedRecovery({
      report: scan1,
      selectedItemKeys: selectedKeys,
      operator: ownerUser,
      allowApply: true,
      backupConfirmed: true,
      adapter: adapterInterrupted,
    }),
    executeApprovedRecovery({
      report: scan1,
      selectedItemKeys: selectedKeys,
      operator: ownerUser,
      allowApply: true,
      backupConfirmed: true,
      adapter: adapterInterrupted,
    }),
  ]);
  assert.equal(res1.status, 'fulfilled');
  assert.equal(concurrentRes.status, 'rejected', 'Concurrent duplicate run must be rejected');

  // Verify interrupted run applied items 1 & 3 (h-sale-none: -4, h-sale-missing-items: -2), failed item 2 (h-sale-partial)
  if (res1.status === 'fulfilled') {
    assert.equal(res1.value.appliedCount, 2);
    assert.equal(res1.value.failedCount, 1);
  }
  assert.equal(dataset.hyundai.inventory.find((i) => i.part_no === 'HYU-OIL-001')!.quantity, 14); // 20 - 4 - 2 = 14
  assert.equal(dataset.hyundai.inventory.find((i) => i.part_no === 'HYU-PAD-002')!.quantity, 15); // Failed item untouched
  assert.equal(dataset.hyundai.inventory.find((i) => i.part_no === 'HYU-SPK-003')!.quantity, 2); // Negative stock untouched!
  assert.equal(
    dataset.hyundai.sale_items.some((i) => i.sale_id === 'h-sale-missing-items'),
    true,
    'Missing sale item row must be restored'
  );

  // 5. Retry after interruption + Duplicate execution idempotency test
  const retryResult = await executeApprovedRecovery({
    report: scan1,
    selectedItemKeys: selectedKeys,
    operator: ownerUser,
    allowApply: true,
    backupConfirmed: true,
    adapter: makeAdapter({ flag: false }),
  });
  assert.equal(retryResult.appliedCount, 1, 'Retry must apply ONLY remaining unapplied h-sale-partial');
  assert.equal(retryResult.skippedDuplicateCount, 2, 'Already-recovered items must be skipped');
  assert.equal(dataset.hyundai.inventory.find((i) => i.part_no === 'HYU-PAD-002')!.quantity, 12); // 15 - 3 = 12

  // 6. Execute again on fresh scan & same report -> MUST produce zero deductions!
  const dupResult = await executeApprovedRecovery({
    report: scan1,
    selectedItemKeys: selectedKeys,
    operator: ownerUser,
    allowApply: true,
    backupConfirmed: true,
    adapter: makeAdapter({ flag: false }),
  });
  assert.equal(dupResult.appliedCount, 0);
  assert.equal(dupResult.skippedDuplicateCount, 3);
  assert.equal(dataset.hyundai.inventory.find((i) => i.part_no === 'HYU-OIL-001')!.quantity, 14);
  assert.equal(dataset.hyundai.inventory.find((i) => i.part_no === 'HYU-PAD-002')!.quantity, 12);

  // 7. Re-scan Hyundai -> previously recovered invoices show ALREADY_RECOVERED and 0 proposed deductions
  const scan2 = analyzeHistoricalSalesIntegrity(dataset, 'Hyundai');
  assert.equal(scan2.recoveredInvoicesCount, 3);
  assert.equal(scan2.totalProposedUnitsDeduction, 0); // only blocked negative-risk item remains excluded

  // 8. Mahindra Schema Isolation check
  assert.equal(dataset.mahindra.inventory[0].quantity, 12, 'Mahindra stock untouched by Hyundai recovery');
  const mScan = analyzeHistoricalSalesIntegrity(dataset, 'Mahindra');
  assert.equal(mScan.totalInvoicesScanned, 1);
  assert.equal(mScan.invoices[0].proposedTotalQtyDeduction, 2); // Mahindra updated_at older than sale_date

  console.log('✅ ALL 10 STOCK INTEGRITY & RECOVERY VERIFICATION CHECKS PASSED!');
}

runTests().catch((err) => {
  console.error('❌ Verification failed:', err);
  process.exit(1);
});
