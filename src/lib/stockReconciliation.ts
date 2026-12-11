import * as XLSX from 'xlsx';
import type { SupabaseClient } from '@supabase/supabase-js';
import type {
  Brand,
  BulkUpdateHistory,
  Customer,
  CustomerLedgerEntry,
  DatabaseBackupSnapshot,
  Estimate,
  InventoryItem,
  InventoryMovement,
  MRPHistory,
  OrderRequest,
  Purchase,
  PurchaseItem,
  ReconciliationActionType,
  ReconciliationInvoiceAnalysis,
  ReconciliationItemAnalysis,
  ReconciliationItemClassification,
  ReconciliationPartSummary,
  ReconciliationScanReport,
  ReturnRecord,
  Sale,
  SaleItem,
  StaffAttendance,
  StockReconciliationEntry,
  StockReconciliationRun,
  TransactionLog,
  User,
} from '../types';

export interface BrandDataset {
  brand: Brand;
  inventory: InventoryItem[];
  sales: Sale[];
  sale_items: SaleItem[];
  returns: ReturnRecord[];
  purchases: Purchase[];
  purchase_items: PurchaseItem[];
  bulk_update_history: BulkUpdateHistory[];
  mrp_history: MRPHistory[];
  inventory_movements: InventoryMovement[];
  hasInventoryMovementsTable: boolean;
}

export interface FullReconciliationDataset {
  source: 'supabase' | 'local';
  users: User[];
  customers: Customer[];
  customer_ledger: CustomerLedgerEntry[];
  order_requests: OrderRequest[];
  staff_attendance: StaffAttendance[];
  estimates: Estimate[];
  transaction_logs: TransactionLog[];
  reconciliation_runs: StockReconciliationRun[];
  reconciliation_entries: StockReconciliationEntry[];
  hasReconciliationTables: boolean;
  hyundai: BrandDataset;
  mahindra: BrandDataset;
}

export interface RecoveryExecutionItemInput {
  sale_id: string;
  sale_item_id: string;
  invoice_no: string;
  part_id?: string | null;
  part_no: string;
  part_name: string;
  action_type: ReconciliationActionType;
  adjustment_qty: number;
  sale_item?: SaleItem;
  notes?: string;
}

export interface RecoveryExecutionResult {
  run: StockReconciliationRun;
  appliedCount: number;
  skippedDuplicateCount: number;
  skippedInsufficientStockCount: number;
  failedCount: number;
  entries: StockReconciliationEntry[];
  errors: string[];
}

export interface RecoveryStorageAdapter {
  hasBatchRpc?: boolean;
  applyBatchRpc?: (
    run: StockReconciliationRun,
    items: RecoveryExecutionItemInput[]
  ) => Promise<{
    appliedCount: number;
    skippedDuplicateCount: number;
    skippedInsufficientStockCount: number;
    results: Array<{
      sale_id: string;
      sale_item_id: string;
      part_no: string;
      status: StockReconciliationEntry['status'];
      adjustment_qty: number;
    }>;
  }>;
  saveRun?: (run: StockReconciliationRun) => Promise<void>;
  applySingleFallback?: (
    run: StockReconciliationRun,
    item: RecoveryExecutionItemInput
  ) => Promise<{
    status: StockReconciliationEntry['status'];
    adjustment_qty: number;
  }>;
}

const makeUuid = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
};

const normPart = (partNo?: string | null): string =>
  String(partNo || '').trim().toLowerCase();

const safeJsonParse = (raw: any): any => {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return null;
};

const scrubNumericRow = <T extends Record<string, any>>(row: T): T => {
  if (!row || typeof row !== 'object') return row;
  const numericFields = [
    'mrp',
    'quantity',
    'subtotal',
    'discount_percentage',
    'discount_amount',
    'total_amount',
    'paid_amount',
    'pending_amount',
    'returned_quantity',
    'final_amount',
    'net_price',
    'unit_price',
    'refund_amount',
    'adjustment_qty',
    'quantity_change',
    'quantity_before',
    'quantity_after',
  ];
  const copy: any = { ...row };
  for (const field of numericFields) {
    if (copy[field] !== undefined && copy[field] !== null && typeof copy[field] === 'string') {
      const n = Number(copy[field]);
      if (!Number.isNaN(n)) copy[field] = n;
    }
  }
  return copy as T;
};

/**
 * Fetches ALL rows from a Supabase table in 1000-row pages so historical scans
 * NEVER get truncated at 100, 250, or PostgREST's 1000-row ceiling.
 */
export async function fetchAllPaginatedFromSupabase<T = any>(
  client: SupabaseClient,
  schemaName: 'public' | 'hyundai' | 'mahindra',
  tableName: string,
  orderColumn?: string,
  ascending: boolean = false
): Promise<{ rows: T[]; missingTable: boolean; error: string | null }> {
  const pageSize = 1000;
  let from = 0;
  const collected: T[] = [];

  while (true) {
    let query =
      schemaName === 'public'
        ? client.from(tableName).select('*')
        : client.schema(schemaName).from(tableName).select('*');

    if (orderColumn) {
      query = query.order(orderColumn, { ascending });
    }

    const { data, error } = await query.range(from, from + pageSize - 1);

    if (error) {
      const msg = error.message || '';
      const isMissing =
        error.code === '42P01' ||
        error.code === 'PGRST205' ||
        msg.toLowerCase().includes('does not exist') ||
        msg.toLowerCase().includes('could not find the table');
      return {
        rows: collected,
        missingTable: isMissing,
        error: isMissing ? null : msg,
      };
    }

    const batch = (data || []).map(scrubNumericRow) as T[];
    collected.push(...batch);
    if (batch.length < pageSize) {
      break;
    }
    from += pageSize;
  }

  return { rows: collected, missingTable: false, error: null };
}

export async function fetchFullReconciliationDataset(
  client: SupabaseClient | null,
  localFallbackReader?: () => FullReconciliationDataset
): Promise<FullReconciliationDataset> {
  if (!client) {
    if (localFallbackReader) {
      return localFallbackReader();
    }
    throw new Error('No Supabase client configured and no offline dataset reader provided.');
  }

  const [
    usersRes,
    customersRes,
    ledgerRes,
    ordersRes,
    attRes,
    estRes,
    logsRes,
    runsRes,
    entriesRes,
  ] = await Promise.all([
    fetchAllPaginatedFromSupabase<User>(client, 'public', 'users', 'created_at', false),
    fetchAllPaginatedFromSupabase<Customer>(client, 'public', 'customers', 'created_at', false),
    fetchAllPaginatedFromSupabase<CustomerLedgerEntry>(client, 'public', 'customer_ledger', 'created_at', false),
    fetchAllPaginatedFromSupabase<OrderRequest>(client, 'public', 'order_requests', 'created_at', false),
    fetchAllPaginatedFromSupabase<StaffAttendance>(client, 'public', 'staff_attendance', 'date', false),
    fetchAllPaginatedFromSupabase<Estimate>(client, 'public', 'estimates', 'created_at', false),
    fetchAllPaginatedFromSupabase<TransactionLog>(client, 'public', 'transaction_logs', 'created_at', false),
    fetchAllPaginatedFromSupabase<StockReconciliationRun>(client, 'public', 'stock_reconciliation_runs', 'created_at', false),
    fetchAllPaginatedFromSupabase<StockReconciliationEntry>(client, 'public', 'stock_reconciliation_entries', 'created_at', false),
  ]);

  const loadBrand = async (brand: Brand): Promise<BrandDataset> => {
    const schema = brand.toLowerCase() as 'hyundai' | 'mahindra';
    const [inv, sales, saleItems, returns, purchases, purchaseItems, bulk, mrp, movements] =
      await Promise.all([
        fetchAllPaginatedFromSupabase<InventoryItem>(client, schema, 'inventory', 'part_no', true),
        fetchAllPaginatedFromSupabase<Sale>(client, schema, 'sales', 'created_at', false),
        fetchAllPaginatedFromSupabase<SaleItem>(client, schema, 'sale_items', 'created_at', false),
        fetchAllPaginatedFromSupabase<ReturnRecord>(client, schema, 'returns', 'return_date', false),
        fetchAllPaginatedFromSupabase<Purchase>(client, schema, 'purchases', 'invoice_date', false),
        fetchAllPaginatedFromSupabase<PurchaseItem>(client, schema, 'purchase_items', 'created_at', false),
        fetchAllPaginatedFromSupabase<BulkUpdateHistory>(client, schema, 'bulk_update_history', 'created_at', false),
        fetchAllPaginatedFromSupabase<MRPHistory>(client, schema, 'mrp_history', 'changed_at', false),
        fetchAllPaginatedFromSupabase<InventoryMovement>(client, schema, 'inventory_movements', 'created_at', false),
      ]);

    return {
      brand,
      inventory: inv.rows,
      sales: sales.rows,
      sale_items: saleItems.rows,
      returns: returns.rows,
      purchases: purchases.rows,
      purchase_items: purchaseItems.rows,
      bulk_update_history: bulk.rows,
      mrp_history: mrp.rows,
      inventory_movements: movements.rows,
      hasInventoryMovementsTable: !movements.missingTable && !movements.error,
    };
  };

  const [hyundai, mahindra] = await Promise.all([
    loadBrand('Hyundai'),
    loadBrand('Mahindra'),
  ]);

  return {
    source: 'supabase',
    users: usersRes.rows,
    customers: customersRes.rows,
    customer_ledger: ledgerRes.rows,
    order_requests: ordersRes.rows,
    staff_attendance: attRes.rows,
    estimates: estRes.rows,
    transaction_logs: logsRes.rows,
    reconciliation_runs: runsRes.rows,
    reconciliation_entries: entriesRes.rows,
    hasReconciliationTables: !runsRes.missingTable && !entriesRes.missingTable,
    hyundai,
    mahindra,
  };
}

export function buildDatabaseBackupSnapshot(
  dataset: FullReconciliationDataset,
  operator: User
): DatabaseBackupSnapshot {
  const counts: Record<string, number> = {
    'public.users': dataset.users.length,
    'public.customers': dataset.customers.length,
    'public.customer_ledger': dataset.customer_ledger.length,
    'public.order_requests': dataset.order_requests.length,
    'public.staff_attendance': dataset.staff_attendance.length,
    'public.estimates': dataset.estimates.length,
    'public.transaction_logs': dataset.transaction_logs.length,
    'public.stock_reconciliation_runs': dataset.reconciliation_runs.length,
    'public.stock_reconciliation_entries': dataset.reconciliation_entries.length,
    'hyundai.inventory': dataset.hyundai.inventory.length,
    'hyundai.sales': dataset.hyundai.sales.length,
    'hyundai.sale_items': dataset.hyundai.sale_items.length,
    'hyundai.returns': dataset.hyundai.returns.length,
    'hyundai.purchases': dataset.hyundai.purchases.length,
    'hyundai.purchase_items': dataset.hyundai.purchase_items.length,
    'hyundai.bulk_update_history': dataset.hyundai.bulk_update_history.length,
    'hyundai.mrp_history': dataset.hyundai.mrp_history.length,
    'hyundai.inventory_movements': dataset.hyundai.inventory_movements.length,
    'mahindra.inventory': dataset.mahindra.inventory.length,
    'mahindra.sales': dataset.mahindra.sales.length,
    'mahindra.sale_items': dataset.mahindra.sale_items.length,
    'mahindra.returns': dataset.mahindra.returns.length,
    'mahindra.purchases': dataset.mahindra.purchases.length,
    'mahindra.purchase_items': dataset.mahindra.purchase_items.length,
    'mahindra.bulk_update_history': dataset.mahindra.bulk_update_history.length,
    'mahindra.mrp_history': dataset.mahindra.mrp_history.length,
    'mahindra.inventory_movements': dataset.mahindra.inventory_movements.length,
  };

  return {
    backupId: makeUuid(),
    createdAt: new Date().toISOString(),
    createdBy: operator.name,
    createdByRole: operator.role,
    source: dataset.source,
    counts,
    public: {
      users: dataset.users,
      customers: dataset.customers,
      customer_ledger: dataset.customer_ledger,
      order_requests: dataset.order_requests,
      staff_attendance: dataset.staff_attendance,
      estimates: dataset.estimates,
      transaction_logs: dataset.transaction_logs,
      stock_reconciliation_runs: dataset.reconciliation_runs,
      stock_reconciliation_entries: dataset.reconciliation_entries,
    },
    hyundai: {
      inventory: dataset.hyundai.inventory,
      sales: dataset.hyundai.sales,
      sale_items: dataset.hyundai.sale_items,
      returns: dataset.hyundai.returns,
      purchases: dataset.hyundai.purchases,
      purchase_items: dataset.hyundai.purchase_items,
      bulk_update_history: dataset.hyundai.bulk_update_history,
      mrp_history: dataset.hyundai.mrp_history,
      inventory_movements: dataset.hyundai.inventory_movements,
    },
    mahindra: {
      inventory: dataset.mahindra.inventory,
      sales: dataset.mahindra.sales,
      sale_items: dataset.mahindra.sale_items,
      returns: dataset.mahindra.returns,
      purchases: dataset.mahindra.purchases,
      purchase_items: dataset.mahindra.purchase_items,
      bulk_update_history: dataset.mahindra.bulk_update_history,
      mrp_history: dataset.mahindra.mrp_history,
      inventory_movements: dataset.mahindra.inventory_movements,
    },
  };
}

export function downloadBackupJson(snapshot: DatabaseBackupSnapshot): void {
  const stamp = snapshot.createdAt.slice(0, 19).replace(/[:T]/g, '-');
  const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `Sparezy_Full_DB_Backup_${stamp}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function downloadBackupExcel(snapshot: DatabaseBackupSnapshot): void {
  const wb = XLSX.utils.book_new();
  const countRows = Object.entries(snapshot.counts).map(([table, rows]) => ({
    Table: table,
    RowCount: rows,
    BackupTimestamp: snapshot.createdAt,
    CreatedBy: snapshot.createdBy,
  }));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(countRows), 'Backup_Summary');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(snapshot.hyundai.inventory), 'Hyundai_Inventory');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(snapshot.hyundai.sales), 'Hyundai_Sales');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(snapshot.hyundai.sale_items), 'Hyundai_SaleItems');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(snapshot.hyundai.returns), 'Hyundai_Returns');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(snapshot.mahindra.inventory), 'Mahindra_Inventory');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(snapshot.mahindra.sales), 'Mahindra_Sales');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(snapshot.mahindra.sale_items), 'Mahindra_SaleItems');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(snapshot.mahindra.returns), 'Mahindra_Returns');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(snapshot.public.transaction_logs), 'Audit_Logs');

  const stamp = snapshot.createdAt.slice(0, 19).replace(/[:T]/g, '-');
  XLSX.writeFile(wb, `Sparezy_Full_DB_Backup_${stamp}.xlsx`);
}

function resolveOperatorRole(
  sale: Sale,
  auditSaleObj: any,
  usersByName: Map<string, User>,
  usersById: Map<string, User>,
  auditCreateLog?: TransactionLog
): 'Owner' | 'Admin' | 'Manager' | 'Unknown' {
  const candidates = [
    sale.created_by_role,
    auditSaleObj?.created_by_role,
    auditCreateLog?.user_id ? usersById.get(auditCreateLog.user_id)?.role : undefined,
    sale.created_by ? usersByName.get(sale.created_by.trim().toLowerCase())?.role : undefined,
  ];
  for (const cand of candidates) {
    const r = String(cand || '').trim().toLowerCase();
    if (r === 'owner') return 'Owner';
    if (r === 'admin') return 'Admin';
    if (r === 'manager') return 'Manager';
  }
  const nameLower = String(sale.created_by || '').trim().toLowerCase();
  if (nameLower.includes('owner')) return 'Owner';
  if (nameLower.includes('admin')) return 'Admin';
  if (nameLower.includes('manager')) return 'Manager';
  return 'Unknown';
}

function normalizeAuditItems(sale: Sale, rawItems: any[]): SaleItem[] {
  if (!Array.isArray(rawItems)) return [];
  return rawItems
    .filter((it) => it && String(it.part_no || '').trim().length > 0 && Number(it.quantity) > 0)
    .map((it) => {
      const qty = Math.max(1, Math.round(Number(it.quantity) || 1));
      const mrp = Number(it.mrp) || 0;
      const isNet = Boolean(it.is_net_price);
      const netPrice = it.net_price !== undefined && it.net_price !== null ? Number(it.net_price) : undefined;
      const disc = isNet ? 0 : Number(it.discount_percentage) || 0;
      const eff = isNet && netPrice !== undefined ? netPrice : mrp;
      const finalAmt =
        it.final_amount !== undefined && it.final_amount !== null
          ? Number(it.final_amount)
          : Number((eff * qty * (1 - disc / 100)).toFixed(2));
      return {
        id: String(it.id || makeUuid()),
        sale_id: sale.id,
        part_no: String(it.part_no).trim(),
        part_name: String(it.part_name || it.part_no).trim(),
        quantity: qty,
        mrp,
        is_net_price: isNet,
        net_price: netPrice,
        discount_percentage: disc,
        final_amount: finalAmt,
        returned_quantity: Number(it.returned_quantity) || 0,
        created_at: String(it.created_at || sale.created_at || sale.sale_date),
      };
    });
}

/**
 * Pure forensic reconciliation analyzer.
 * NEVER mutates inventory or database records. Always safe for Dry-Run preview.
 */
export function analyzeHistoricalSalesIntegrity(
  dataset: FullReconciliationDataset,
  brand: Brand
): ReconciliationScanReport {
  const brandDataset = brand === 'Hyundai' ? dataset.hyundai : dataset.mahindra;
  const usersByName = new Map<string, User>();
  const usersById = new Map<string, User>();
  for (const u of dataset.users) {
    usersById.set(u.id, u);
    if (u.name) usersByName.set(u.name.trim().toLowerCase(), u);
  }

  const inventoryByPart = new Map<string, InventoryItem>();
  for (const inv of brandDataset.inventory) {
    inventoryByPart.set(normPart(inv.part_no), inv);
  }

  const dbSaleItemsBySaleId = new Map<string, SaleItem[]>();
  for (const si of brandDataset.sale_items) {
    const arr = dbSaleItemsBySaleId.get(si.sale_id) || [];
    arr.push(si);
    dbSaleItemsBySaleId.set(si.sale_id, arr);
  }

  const returnsBySaleId = new Map<string, ReturnRecord[]>();
  const returnsBySaleItemId = new Map<string, ReturnRecord[]>();
  for (const ret of brandDataset.returns) {
    const sArr = returnsBySaleId.get(ret.sale_id) || [];
    sArr.push(ret);
    returnsBySaleId.set(ret.sale_id, sArr);

    const iArr = returnsBySaleItemId.get(ret.sale_item_id) || [];
    iArr.push(ret);
    returnsBySaleItemId.set(ret.sale_item_id, iArr);
  }

  // Index bulk Stock Update overwrite events per part_no so we know if a physical stock count
  // reset happened AFTER a historical sale.
  const bulkOverwriteDatesByPart = new Map<string, number[]>();
  for (const bulk of brandDataset.bulk_update_history) {
    if (bulk.update_type !== 'Stock Update') continue;
    const bulkTs = new Date(bulk.created_at).getTime();
    if (Number.isNaN(bulkTs)) continue;
    const backup = safeJsonParse(bulk.backup_data_json);
    const originals = Array.isArray(backup?.updatedOriginals) ? backup.updatedOriginals : [];
    for (const orig of originals) {
      if (!orig?.part_no) continue;
      const key = normPart(orig.part_no);
      const list = bulkOverwriteDatesByPart.get(key) || [];
      list.push(bulkTs);
      bulkOverwriteDatesByPart.set(key, list);
    }
  }

  // Index transaction_logs for Create Sale & Undo Sale
  const createSaleLogBySaleId = new Map<string, { log: TransactionLog; parsed: any }>();
  const createSaleLogByInvoiceNo = new Map<string, { log: TransactionLog; parsed: any }>();
  const undoneSaleIds = new Set<string>();
  const undoneInvoiceNos = new Set<string>();

  const sortedAuditDates = dataset.transaction_logs
    .map((l) => l.created_at)
    .filter(Boolean)
    .sort();

  for (const log of dataset.transaction_logs) {
    if (log.action_type === 'Create Sale') {
      const parsed = safeJsonParse(log.new_data);
      if (parsed?.id) {
        createSaleLogBySaleId.set(String(parsed.id), { log, parsed });
      }
      if (parsed?.invoice_no) {
        createSaleLogByInvoiceNo.set(String(parsed.invoice_no).trim().toLowerCase(), { log, parsed });
      }
    } else if (log.action_type === 'Undo Sale') {
      const oldParsed = safeJsonParse(log.old_data);
      if (oldParsed?.id) undoneSaleIds.add(String(oldParsed.id));
      if (oldParsed?.invoice_no) undoneInvoiceNos.add(String(oldParsed.invoice_no).trim().toLowerCase());
      const desc = String(log.description || '');
      const idMatch = desc.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      if (idMatch) undoneSaleIds.add(idMatch[0]);
    }
  }

  // Index authoritative inventory_movements per (saleId, saleItemId) and (saleId, partNo)
  const saleMovementsByItemId = new Map<string, InventoryMovement[]>();
  const saleMovementsBySaleAndPart = new Map<string, InventoryMovement[]>();
  const recoveryMovementsByItemId = new Map<string, InventoryMovement[]>();
  const returnMovementsBySaleId = new Map<string, InventoryMovement[]>();
  const hasAnyBrandMovements = brandDataset.inventory_movements.length > 0;

  for (const mov of brandDataset.inventory_movements) {
    if (mov.movement_type === 'sale') {
      if (mov.reference_item_id) {
        const key = `${mov.reference_id}::${mov.reference_item_id}`;
        const arr = saleMovementsByItemId.get(key) || [];
        arr.push(mov);
        saleMovementsByItemId.set(key, arr);
      }
      const spKey = `${mov.reference_id}::${normPart(mov.part_no)}`;
      const spArr = saleMovementsBySaleAndPart.get(spKey) || [];
      spArr.push(mov);
      saleMovementsBySaleAndPart.set(spKey, spArr);
    } else if (mov.movement_type === 'historical_recovery') {
      if (mov.reference_item_id) {
        const key = `${mov.reference_id}::${mov.reference_item_id}`;
        const arr = recoveryMovementsByItemId.get(key) || [];
        arr.push(mov);
        recoveryMovementsByItemId.set(key, arr);
      }
    } else if (mov.movement_type === 'sale_return') {
      const arr = returnMovementsBySaleId.get(mov.reference_id) || [];
      arr.push(mov);
      returnMovementsBySaleId.set(mov.reference_id, arr);
    }
  }

  // Index persistent stock_reconciliation_entries (only applied rows count as permanently recovered)
  const appliedRecoveryByItemKey = new Map<string, StockReconciliationEntry[]>();
  for (const entry of dataset.reconciliation_entries) {
    if (entry.brand !== brand || entry.status !== 'applied') continue;
    const key = `${entry.sale_id}::${entry.sale_item_id}`;
    const arr = appliedRecoveryByItemKey.get(key) || [];
    arr.push(entry);
    appliedRecoveryByItemKey.set(key, arr);
  }

  // Sort sales oldest -> newest so cumulative stock projections reflect chronological depletion accurately
  const salesOldestFirst = [...brandDataset.sales].sort((a, b) => {
    const ta = new Date(a.created_at || a.sale_date).getTime() || 0;
    const tb = new Date(b.created_at || b.sale_date).getTime() || 0;
    return ta - tb;
  });

  // Track cumulative projected stock remaining per part_no across all invoices in this dry run
  const runningProjectedStock = new Map<string, number>();
  for (const inv of brandDataset.inventory) {
    runningProjectedStock.set(normPart(inv.part_no), Number(inv.quantity) || 0);
  }

  const roleBreakdown: ReconciliationScanReport['roleBreakdown'] = {
    Owner: { total: 0, affected: 0, missingItems: 0, missingStock: 0, uncertain: 0 },
    Admin: { total: 0, affected: 0, missingItems: 0, missingStock: 0, uncertain: 0 },
    Manager: { total: 0, affected: 0, missingItems: 0, missingStock: 0, uncertain: 0 },
    Unknown: { total: 0, affected: 0, missingItems: 0, missingStock: 0, uncertain: 0 },
  };

  let healthyInvoicesCount = 0;
  let missingSaleItemsCount = 0;
  let recoverableMissingItemsCount = 0;
  let alreadyDeductedItemsCount = 0;
  let missingStockDeductionsCount = 0;
  let partialStockDeductionsCount = 0;
  let unverifiedTransactionsCount = 0;
  let recoveredInvoicesCount = 0;
  let totalProposedUnitsDeduction = 0;

  const partSummaryMap = new Map<string, ReconciliationPartSummary>();
  const analyzedInvoices: ReconciliationInvoiceAnalysis[] = [];

  for (const sale of salesOldestFirst) {
    const saleTs = new Date(sale.created_at || sale.sale_date).getTime() || 0;
    const invKey = String(sale.invoice_no || '').trim().toLowerCase();
    const auditMatch =
      createSaleLogBySaleId.get(sale.id) ||
      (invKey ? createSaleLogByInvoiceNo.get(invKey) : undefined);
    const dbItems = dbSaleItemsBySaleId.get(sale.id) || [];
    const auditItems = auditMatch ? normalizeAuditItems(sale, auditMatch.parsed?.items) : [];
    const saleReturns = returnsBySaleId.get(sale.id) || [];
    const isUndone = undoneSaleIds.has(sale.id) || (invKey ? undoneInvoiceNos.has(invKey) : false);
    const hasReturns = Boolean(sale.has_return) || saleReturns.length > 0;
    const operatorRole = resolveOperatorRole(
      sale,
      auditMatch?.parsed,
      usersByName,
      usersById,
      auditMatch?.log
    );
    roleBreakdown[operatorRole].total += 1;

    const invoiceEvidence: string[] = [];
    if (auditMatch) {
      invoiceEvidence.push(
        `Audit log 'Create Sale' found (${auditItems.length} parts, operator ${auditMatch.log.user_name}).`
      );
    } else {
      invoiceEvidence.push('No matching Create Sale record found in audit logs.');
    }
    if (dbItems.length === 0) {
      invoiceEvidence.push('0 rows found in sale_items table for this invoice.');
    }

    // Check bulk stock overwrites after this sale
    const partsToInspect = dbItems.length > 0 ? dbItems : auditItems;
    const hasBulkStockOverwriteAfterSale = partsToInspect.some((it) => {
      const dates = bulkOverwriteDatesByPart.get(normPart(it.part_no)) || [];
      return dates.some((bulkTs) => bulkTs > saleTs);
    });

    // Build reconciled item list (prefer existing DB items, supplement missing audit items if DB is empty/incomplete)
    const dbItemIds = new Set(dbItems.map((i) => i.id));
    const dbItemParts = new Set(dbItems.map((i) => normPart(i.part_no)));
    const combinedSourceItems: Array<{ item: SaleItem; missingInDb: boolean; fromAudit: boolean }> =
      dbItems.map((item) => ({ item, missingInDb: false, fromAudit: false }));

    for (const aItem of auditItems) {
      const alreadyPresent = dbItemIds.has(aItem.id) || dbItemParts.has(normPart(aItem.part_no));
      if (!alreadyPresent) {
        combinedSourceItems.push({ item: aItem, missingInDb: true, fromAudit: true });
      }
    }

    if (combinedSourceItems.length === 0) {
      // Missing sale_items AND no recoverable audit payload
      missingSaleItemsCount += 1;
      unverifiedTransactionsCount += 1;
      roleBreakdown[operatorRole].affected += 1;
      roleBreakdown[operatorRole].missingItems += 1;
      roleBreakdown[operatorRole].uncertain += 1;

      invoiceEvidence.push(
        'Cannot recover line items: neither sale_items rows nor audit item payload exists. Manual verification required (never deducting by bill amount).'
      );

      analyzedInvoices.push({
        saleId: sale.id,
        invoiceNo: sale.invoice_no || `#${sale.id.slice(0, 8).toUpperCase()}`,
        brand,
        saleDate: sale.sale_date,
        createdAt: sale.created_at,
        customerId: sale.customer_id,
        customerName: sale.customer_name,
        totalAmount: Number(sale.total_amount) || 0,
        operatorName: sale.created_by || 'Unknown',
        operatorRole,
        hasDbSaleItems: false,
        hasAuditCreateLog: Boolean(auditMatch),
        auditSaleItemsCount: 0,
        dbSaleItemsCount: 0,
        isUndoneInAudit: isUndone,
        hasReturns,
        hasBulkStockOverwriteAfterSale: false,
        classification: isUndone ? 'RETURNED_OR_UNDONE' : 'UNRECOVERABLE_MISSING_ITEMS',
        proposedAction: 'MANUAL_REVIEW',
        proposedTotalQtyDeduction: 0,
        items: [],
        evidenceNotes: invoiceEvidence,
      });
      continue;
    }

    if (dbItems.length === 0 && auditItems.length > 0) {
      missingSaleItemsCount += 1;
      recoverableMissingItemsCount += 1;
      roleBreakdown[operatorRole].missingItems += 1;
    } else if (auditItems.length > dbItems.length) {
      missingSaleItemsCount += 1;
      recoverableMissingItemsCount += 1;
      roleBreakdown[operatorRole].missingItems += 1;
    }

    const itemAnalyses: ReconciliationItemAnalysis[] = [];
    let invHasRecoveredEntry = false;
    let invHasMissingDeduct = false;
    let invHasPartialDeduct = false;
    let invHasUncertain = false;
    let invHasMissingDbItems = false;
    let invProposedDeductionTotal = 0;

    for (const { item, missingInDb, fromAudit } of combinedSourceItems) {
      if (missingInDb) invHasMissingDbItems = true;
      const pKey = normPart(item.part_no);
      const invItem = inventoryByPart.get(pKey);
      const currentStock = invItem ? Number(invItem.quantity) || 0 : null;
      const itemEvidence: string[] = [];

      const soldQty = Math.max(0, Number(item.quantity) || 0);
      const itemReturns = [
        ...(returnsBySaleItemId.get(item.id) || []),
        ...saleReturns.filter((r) => r.sale_item_id !== item.id && normPart(r.part_no) === pKey),
      ];
      const returnRecordsQty = itemReturns.reduce((s, r) => s + (Number(r.returned_quantity) || 0), 0);
      const returnedQty = Math.max(Number(item.returned_quantity) || 0, returnRecordsQty);
      const netSoldQty = Math.max(0, soldQty - returnedQty);

      // Check already recovered via ledger / recovery movements
      const appliedLedgerEntries = appliedRecoveryByItemKey.get(`${sale.id}::${item.id}`) || [];
      const recoveryMovs = recoveryMovementsByItemId.get(`${sale.id}::${item.id}`) || [];
      const alreadyRecoveredQty = Math.max(
        appliedLedgerEntries
          .filter((e) => e.status === 'applied')
          .reduce((s, e) => s + (Number(e.adjustment_qty) || 0), 0),
        recoveryMovs.reduce((s, m) => s + Math.abs(Number(m.quantity_change) || 0), 0)
      );
      const itemRestoredInLedger = appliedLedgerEntries.some(
        (e) =>
          e.status === 'applied' &&
          (e.action_type === 'RECOVER_ITEMS' || e.action_type === 'RECOVER_AND_DEDUCT')
      );

      // Authoritative movement deductions recorded for this sale item
      const itemMovs = saleMovementsByItemId.get(`${sale.id}::${item.id}`) || [];
      const partMovs =
        itemMovs.length > 0 ? itemMovs : saleMovementsBySaleAndPart.get(`${sale.id}::${pKey}`) || [];
      const movementDeductedQty = partMovs.reduce(
        (s, m) => s + Math.abs(Number(m.quantity_change) || 0),
        0
      );

      const bulkDatesAfter = (bulkOverwriteDatesByPart.get(pKey) || []).filter((ts) => ts > saleTs);
      const bulkOverwroteLater = bulkDatesAfter.length > 0;
      const invUpdatedTs = invItem?.updated_at ? new Date(invItem.updated_at).getTime() : 0;

      let alreadyDeductedQty = movementDeductedQty + alreadyRecoveredQty;
      let missingDeductQty = Math.max(0, netSoldQty - alreadyDeductedQty);
      let proposedDeduction = 0;
      let classification: ReconciliationItemClassification = 'CONFIRMED_DEDUCTED';
      let confidence: 'high' | 'medium' | 'low' = 'high';

      if (alreadyRecoveredQty > 0 || (itemRestoredInLedger && missingDeductQty === 0 && !missingInDb)) {
        classification = 'ALREADY_RECOVERED';
        alreadyDeductedQty = Math.max(alreadyDeductedQty, netSoldQty);
        missingDeductQty = 0;
        proposedDeduction = 0;
        invHasRecoveredEntry = true;
        itemEvidence.push(`Already recovered under permanent reconciliation ledger (${alreadyRecoveredQty} units).`);
      } else if (isUndone || netSoldQty === 0) {
        classification = 'RETURNED_OR_CANCELLED';
        missingDeductQty = 0;
        proposedDeduction = 0;
        itemEvidence.push(
          isUndone
            ? 'Invoice has an Undo Sale record in Audit Trail; skipping stock deduction.'
            : `All ${soldQty} sold units were returned (${returnedQty} returned); net unreturned quantity is 0.`
        );
      } else if (!invItem) {
        classification = 'UNCERTAIN';
        confidence = 'low';
        proposedDeduction = 0;
        invHasUncertain = true;
        itemEvidence.push(`Part ${item.part_no} no longer exists in ${brand} inventory table.`);
      } else if (bulkOverwroteLater && movementDeductedQty === 0) {
        classification = 'UNCERTAIN';
        confidence = 'low';
        proposedDeduction = 0;
        invHasUncertain = true;
        itemEvidence.push(
          `Physical Stock Update overwrite ran after this sale (${new Date(bulkDatesAfter[0]).toLocaleDateString()}). Deducting now could double-count a physical stocktake; review manually.`
        );
      } else if (movementDeductedQty > 0) {
        // Explicit authoritative movement ledger evidence exists!
        if (alreadyDeductedQty >= netSoldQty) {
          classification = 'CONFIRMED_DEDUCTED';
          missingDeductQty = 0;
          proposedDeduction = 0;
          alreadyDeductedItemsCount += 1;
          itemEvidence.push(`Verified ${movementDeductedQty} units deducted via inventory_movements ledger.`);
        } else {
          classification = 'PARTIAL_DEDUCTION';
          proposedDeduction = missingDeductQty;
          itemEvidence.push(
            `Partial deduction confirmed: ${movementDeductedQty} deducted vs ${netSoldQty} net sold; ${missingDeductQty} units missing.`
          );
        }
      } else if (returnedQty > 0 && !hasAnyBrandMovements) {
        // Legacy sale with a return but no movement ledger: do not guess!
        classification = 'UNCERTAIN';
        confidence = 'low';
        proposedDeduction = 0;
        itemEvidence.push(
          `Invoice has ${returnedQty} returned units and no inventory_movements ledger; manual verification required before adjusting stock.`
        );
      } else if (hasAnyBrandMovements && saleTs >= getEarliestMovementTimestamp(brandDataset.inventory_movements)) {
        // Movements table WAS active when this sale occurred, yet 0 sale movements exist for it -> confirmed missing!
        classification = 'CONFIRMED_MISSING';
        alreadyDeductedQty = 0;
        missingDeductQty = netSoldQty;
        proposedDeduction = netSoldQty;
        itemEvidence.push(
          `Zero 'sale' entries in inventory_movements despite active movement tracking; ${netSoldQty} units confirmed missing deduction.`
        );
      } else if (invUpdatedTs > 0 && invUpdatedTs < saleTs - 1000) {
        // Mathematical proof: inventory row updated_at is strictly older than sale timestamp!
        classification = 'CONFIRMED_MISSING';
        alreadyDeductedQty = 0;
        missingDeductQty = netSoldQty;
        proposedDeduction = netSoldQty;
        itemEvidence.push(
          `Inventory row last updated (${new Date(invItem.updated_at).toLocaleString()}) BEFORE invoice timestamp (${new Date(sale.created_at || sale.sale_date).toLocaleString()}); stock deduction never ran.`
        );
      } else if (missingInDb || !auditMatch) {
        // Sale_items failed to save in DB (or audit missing), AND inventory.updated_at >= sale.created_at
        // (another operation touched the part later, or inventory write succeeded before sale_items failed).
        classification = 'UNCERTAIN';
        confidence = 'medium';
        proposedDeduction = 0;
        itemEvidence.push(
          missingInDb
            ? 'Sale line item missing from sale_items table, and inventory row was modified at/after sale time without an inventory_movements record. Safe to restore sale item record; verify shelf stock manually before deducting.'
            : 'Audit creation log missing and no inventory_movements record exists; verify manually.'
        );
      } else {
        // Legacy sale with intact sale_items + Create Sale audit log prior to inventory_movements deployment
        classification = 'CONFIRMED_DEDUCTED';
        alreadyDeductedQty = netSoldQty;
        missingDeductQty = 0;
        proposedDeduction = 0;
        alreadyDeductedItemsCount += 1;
        confidence = 'medium';
        itemEvidence.push(
          'Legacy invoice has complete sale_items & matching Create Sale audit log (created before inventory_movements tracking); treated as deducted.'
        );
      }

      const runningAvail = runningProjectedStock.get(pKey) ?? (currentStock ?? 0);
      const projectedIfApplied = invItem ? runningAvail - proposedDeduction : null;
      const negativeStockRisk =
        proposedDeduction > 0 && projectedIfApplied !== null && projectedIfApplied < 0;

      if (negativeStockRisk) {
        // Never silently allow negative inventory! Block auto deduction & flag as UNCERTAIN for manual verification
        itemEvidence.push(
          `Blocked negative stock: remaining stock is ${runningAvail}, deduction of ${proposedDeduction} would drop stock to ${projectedIfApplied}. Verify shelf stock before manual adjustment.`
        );
        proposedDeduction = 0;
        classification = 'UNCERTAIN';
        confidence = 'low';
      } else if (proposedDeduction > 0 && invItem) {
        runningProjectedStock.set(pKey, runningAvail - proposedDeduction);
      }

      if (classification === 'CONFIRMED_MISSING') {
        invHasMissingDeduct = true;
        missingStockDeductionsCount += 1;
      } else if (classification === 'PARTIAL_DEDUCTION') {
        invHasPartialDeduct = true;
        partialStockDeductionsCount += 1;
      } else if (classification === 'UNCERTAIN') {
        invHasUncertain = true;
      }

      invProposedDeductionTotal += proposedDeduction;
      totalProposedUnitsDeduction += proposedDeduction;

      itemAnalyses.push({
        saleId: sale.id,
        invoiceNo: sale.invoice_no || `#${sale.id.slice(0, 8).toUpperCase()}`,
        saleDate: sale.sale_date,
        saleItemId: item.id,
        partId: invItem?.id || null,
        partNo: item.part_no,
        partName: item.part_name,
        mrp: Number(item.mrp) || 0,
        discountPercentage: Number(item.discount_percentage) || 0,
        finalAmount: Number(item.final_amount) || 0,
        isNetPrice: item.is_net_price,
        netPrice: item.net_price,
        soldQty,
        returnedQty,
        netSoldQty,
        alreadyDeductedQty,
        alreadyRecoveredQty,
        missingDeductQty,
        currentStock,
        proposedDeduction,
        projectedStock: projectedIfApplied,
        negativeStockRisk,
        itemRecoveredFromAudit: fromAudit,
        missingInSaleItemsTable: missingInDb,
        classification,
        confidence,
        evidenceNotes: itemEvidence,
        recoveredSaleItem: fromAudit ? item : undefined,
      });

      // Accumulate Part-wise Summary if this item needs adjustment or manual review
      if (proposedDeduction > 0 || classification === 'UNCERTAIN' || negativeStockRisk) {
        const existingPart = partSummaryMap.get(pKey) || {
          partId: invItem?.id || null,
          partNo: item.part_no,
          partName: item.part_name,
          currentStock: currentStock ?? 0,
          totalSoldUnitsAffected: 0,
          alreadyDeductedUnits: 0,
          proposedDeduction: 0,
          projectedStock: currentStock ?? 0,
          negativeStockRisk: false,
          affectedInvoiceCount: 0,
          uncertainInvoiceCount: 0,
        };
        existingPart.totalSoldUnitsAffected += netSoldQty;
        existingPart.alreadyDeductedUnits += alreadyDeductedQty;
        existingPart.proposedDeduction += proposedDeduction;
        existingPart.projectedStock = existingPart.currentStock - existingPart.proposedDeduction;
        existingPart.negativeStockRisk =
          existingPart.negativeStockRisk || negativeStockRisk || existingPart.projectedStock < 0;
        if (proposedDeduction > 0) existingPart.affectedInvoiceCount += 1;
        if (classification === 'UNCERTAIN') existingPart.uncertainInvoiceCount += 1;
        partSummaryMap.set(pKey, existingPart);
      }
    }

    let invClassification: ReconciliationInvoiceAnalysis['classification'] = 'HEALTHY';
    let proposedAction: ReconciliationInvoiceAnalysis['proposedAction'] = 'NONE';

    if (isUndone || itemAnalyses.every((i) => i.classification === 'RETURNED_OR_CANCELLED')) {
      invClassification = 'RETURNED_OR_UNDONE';
    } else if (
      invHasRecoveredEntry &&
      !invHasMissingDbItems &&
      !invHasMissingDeduct &&
      !invHasPartialDeduct &&
      !invHasUncertain
    ) {
      invClassification = 'ALREADY_RECOVERED';
      recoveredInvoicesCount += 1;
    } else if (invHasMissingDbItems && (invHasMissingDeduct || invHasPartialDeduct)) {
      invClassification = 'MISSING_SALE_ITEMS_RECOVERABLE';
      proposedAction = 'RECOVER_AND_DEDUCT';
    } else if (invHasMissingDbItems) {
      invClassification = 'MISSING_SALE_ITEMS_RECOVERABLE';
      proposedAction = invHasUncertain ? 'RECOVER_ITEMS_ONLY' : 'RECOVER_ITEMS_ONLY';
    } else if (invHasPartialDeduct) {
      invClassification = 'PARTIAL_STOCK_DEDUCTION';
      proposedAction = 'DEDUCT_STOCK_ONLY';
    } else if (invHasMissingDeduct) {
      invClassification = 'MISSING_STOCK_DEDUCTION';
      proposedAction = 'DEDUCT_STOCK_ONLY';
    } else if (invHasUncertain) {
      invClassification = 'UNCERTAIN_NEEDS_REVIEW';
      proposedAction = 'MANUAL_REVIEW';
    } else {
      invClassification = 'HEALTHY';
      healthyInvoicesCount += 1;
    }

    if (invHasUncertain) {
      unverifiedTransactionsCount += 1;
      roleBreakdown[operatorRole].uncertain += 1;
    }
    if (invHasMissingDeduct || invHasPartialDeduct) {
      roleBreakdown[operatorRole].missingStock += 1;
    }
    if (invClassification !== 'HEALTHY' && invClassification !== 'RETURNED_OR_UNDONE' && invClassification !== 'ALREADY_RECOVERED') {
      roleBreakdown[operatorRole].affected += 1;
    }

    analyzedInvoices.push({
      saleId: sale.id,
      invoiceNo: sale.invoice_no || `#${sale.id.slice(0, 8).toUpperCase()}`,
      brand,
      saleDate: sale.sale_date,
      createdAt: sale.created_at,
      customerId: sale.customer_id,
      customerName: sale.customer_name,
      totalAmount: Number(sale.total_amount) || 0,
      operatorName: sale.created_by || 'Unknown',
      operatorRole,
      hasDbSaleItems: dbItems.length > 0,
      hasAuditCreateLog: Boolean(auditMatch),
      auditSaleItemsCount: auditItems.length,
      dbSaleItemsCount: dbItems.length,
      isUndoneInAudit: isUndone,
      hasReturns,
      hasBulkStockOverwriteAfterSale,
      classification: invClassification,
      proposedAction,
      proposedTotalQtyDeduction: invProposedDeductionTotal,
      items: itemAnalyses,
      evidenceNotes: invoiceEvidence,
    });
  }

  // Return newest first in report UI for operator readability
  analyzedInvoices.sort((a, b) => {
    const ta = new Date(a.createdAt || a.saleDate).getTime() || 0;
    const tb = new Date(b.createdAt || b.saleDate).getTime() || 0;
    return tb - ta;
  });

  const partSummaries = Array.from(partSummaryMap.values()).sort(
    (a, b) => b.proposedDeduction - a.proposedDeduction
  );

  const rootCauseFindings: string[] = [
    'Primary Code Cause (db.createSale): sale_items insert failures were caught and logged to console only without rolling back or aborting, leaving orphaned sales headers + Create Sale audit payloads while sale_items remained empty.',
    'Non-Atomic Write Sequence: Inventory updates, sales header, sale_items, customer_ledger, and audit logs ran as separate un-coordinated calls instead of a single atomic database transaction.',
    'Query & History Truncation: db.initialize / refreshAllData capped transaction_logs at 100 rows, loadBrandData capped sales at 250 rows, and loadAllHistory hit PostgREST 1000-row limits on sale_items, hiding historical items in Sales History.',
    'Schema & RLS Role Mismatches: Original RLS policies checked Owner (excluding Admin) or Manager narrowly, while sales.created_by_role was missing on hyundai.sales and mahindra.sales.',
  ];

  if (missingSaleItemsCount > 0) {
    rootCauseFindings.push(
      `Detected ${missingSaleItemsCount} invoice(s) with missing sale_items in ${brand} (${recoverableMissingItemsCount} recoverable directly from Audit Trail payloads).`
    );
  }
  if (!brandDataset.hasInventoryMovementsTable || !dataset.hasReconciliationTables) {
    rootCauseFindings.push(
      'Database migration supabase_stock_integrity_and_reconciliation.sql is not yet applied for inventory_movements / stock_reconciliation_entries; run it in Supabase SQL Editor for DB-level atomic transactions and unique recovery locks.'
    );
  }

  return {
    scanId: makeUuid(),
    brand,
    scannedAt: new Date().toISOString(),
    auditLogCoverageTotal: dataset.transaction_logs.length,
    earliestAuditLogDate: sortedAuditDates[0] || null,
    latestAuditLogDate: sortedAuditDates[sortedAuditDates.length - 1] || null,
    hasInventoryMovementsTable: brandDataset.hasInventoryMovementsTable,
    hasReconciliationTables: dataset.hasReconciliationTables,
    totalInvoicesScanned: analyzedInvoices.length,
    healthyInvoicesCount,
    missingSaleItemsCount,
    recoverableMissingItemsCount,
    alreadyDeductedItemsCount,
    missingStockDeductionsCount,
    partialStockDeductionsCount,
    unverifiedTransactionsCount,
    recoveredInvoicesCount,
    totalProposedUnitsDeduction,
    negativeStockPartsCount: partSummaries.filter((p) => p.negativeStockRisk).length,
    roleBreakdown,
    rootCauseFindings,
    invoices: analyzedInvoices,
    partSummaries,
  };
}

function getEarliestMovementTimestamp(movements: InventoryMovement[]): number {
  let min = Number.POSITIVE_INFINITY;
  for (const m of movements) {
    const t = new Date(m.created_at).getTime();
    if (!Number.isNaN(t) && t < min) min = t;
  }
  return Number.isFinite(min) ? min : Number.POSITIVE_INFINITY;
}

const inFlightRecoveryLocks = new Set<string>();

/**
 * Executes an Owner-approved recovery run idempotently in atomic batches.
 * Concurrent calls, duplicate runs, retries, and non-Owner invocations are blocked.
 */
export async function executeApprovedRecovery(params: {
  report: ReconciliationScanReport;
  selectedItemKeys: Set<string>;
  operator: User;
  allowApply: boolean;
  backupConfirmed: boolean;
  adapter: RecoveryStorageAdapter;
  onProgress?: (processed: number, total: number) => void;
}): Promise<RecoveryExecutionResult> {
  const { report, selectedItemKeys, operator, allowApply, backupConfirmed, adapter, onProgress } =
    params;

  if (!allowApply) {
    throw new Error('Execution aborted: explicit Owner approval flag (allowApply) is false.');
  }
  if (String(operator.role || '').trim().toLowerCase() !== 'owner') {
    throw new Error('Access denied: Only Owners are permitted to apply historical stock recovery.');
  }
  if (!backupConfirmed) {
    throw new Error('Pre-recovery safety check failed: Complete database backup confirmation is required before applying changes.');
  }

  const lockKey = `${report.brand}:${report.scanId}`;
  if (inFlightRecoveryLocks.has(lockKey)) {
    throw new Error('A recovery operation for this scan is already running. Duplicate concurrent execution blocked.');
  }

  inFlightRecoveryLocks.add(lockKey);
  try {
    const itemsToApply: RecoveryExecutionItemInput[] = [];
    const seenKeys = new Set<string>();

    for (const inv of report.invoices) {
      for (const item of inv.items) {
        const key = `${item.saleId}::${item.saleItemId}`;
        if (!selectedItemKeys.has(key) || seenKeys.has(key)) continue;

        const needsItemRestore = Boolean(item.missingInSaleItemsTable && item.recoveredSaleItem);
        const needsStockDeduct = item.proposedDeduction > 0 && !item.negativeStockRisk;

        if (!needsItemRestore && !needsStockDeduct) continue;
        seenKeys.add(key);

        const action_type: ReconciliationActionType =
          needsItemRestore && needsStockDeduct
            ? 'RECOVER_AND_DEDUCT'
            : needsItemRestore
              ? 'RECOVER_ITEMS'
              : 'DEDUCT_STOCK';

        itemsToApply.push({
          sale_id: item.saleId,
          sale_item_id: item.saleItemId,
          invoice_no: item.invoiceNo,
          part_id: item.partId,
          part_no: item.partNo,
          part_name: item.partName,
          action_type,
          adjustment_qty: needsStockDeduct ? item.proposedDeduction : 0,
          sale_item: needsItemRestore ? item.recoveredSaleItem : undefined,
          notes: item.evidenceNotes.join(' | '),
        });
      }
    }

    const runId = makeUuid();
    const now = new Date().toISOString();
    const runRecord: StockReconciliationRun = {
      id: runId,
      brand: report.brand,
      mode: 'apply',
      operator_id: operator.id,
      operator_name: operator.name,
      operator_role: operator.role,
      backup_confirmed: true,
      total_invoices_scanned: report.totalInvoicesScanned,
      missing_sale_items_count: report.missingSaleItemsCount,
      already_deducted_count: report.alreadyDeductedItemsCount,
      missing_deductions_count: report.missingStockDeductionsCount,
      partial_deductions_count: report.partialStockDeductionsCount,
      unverified_count: report.unverifiedTransactionsCount,
      recovered_invoices_count: 0,
      total_units_recovered: 0,
      status: 'partial',
      summary_notes: `Owner-approved recovery for ${itemsToApply.length} items from scan ${report.scanId}`,
      created_at: now,
      completed_at: null,
    };

    if (adapter.saveRun) {
      await adapter.saveRun(runRecord);
    }

    let appliedCount = 0;
    let skippedDuplicateCount = 0;
    let skippedInsufficientStockCount = 0;
    let failedCount = 0;
    let totalUnitsRecovered = 0;
    const recoveredSaleIds = new Set<string>();
    const ledgerEntries: StockReconciliationEntry[] = [];
    const errors: string[] = [];

    const total = itemsToApply.length;
    onProgress?.(0, total);

    if (adapter.hasBatchRpc && adapter.applyBatchRpc && itemsToApply.length > 0) {
      const batchSize = 25;
      for (let i = 0; i < itemsToApply.length; i += batchSize) {
        const chunk = itemsToApply.slice(i, i + batchSize);
        const batchRes = await adapter.applyBatchRpc(runRecord, chunk);
        appliedCount += batchRes.appliedCount;
        skippedDuplicateCount += batchRes.skippedDuplicateCount;
        skippedInsufficientStockCount += batchRes.skippedInsufficientStockCount;

        for (const r of batchRes.results) {
          const orig = chunk.find(
            (c) => c.sale_id === r.sale_id && c.sale_item_id === r.sale_item_id
          );
          if (r.status === 'applied') {
            recoveredSaleIds.add(r.sale_id);
            totalUnitsRecovered += r.adjustment_qty || 0;
          }
          ledgerEntries.push({
            id: makeUuid(),
            run_id: runId,
            brand: report.brand,
            sale_id: r.sale_id,
            sale_item_id: r.sale_item_id,
            invoice_no: orig?.invoice_no || '',
            part_id: orig?.part_id || null,
            part_no: r.part_no,
            part_name: orig?.part_name || r.part_no,
            adjustment_qty: r.adjustment_qty,
            action_type: orig?.action_type || 'DEDUCT_STOCK',
            status: r.status,
            operator_id: operator.id,
            operator_name: operator.name,
            notes: orig?.notes,
            created_at: new Date().toISOString(),
          });
        }
        onProgress?.(Math.min(total, i + chunk.length), total);
      }
    } else if (adapter.applySingleFallback) {
      for (let i = 0; i < itemsToApply.length; i++) {
        const item = itemsToApply[i];
        try {
          const singleRes = await adapter.applySingleFallback(runRecord, item);
          if (singleRes.status === 'applied') {
            appliedCount += 1;
            recoveredSaleIds.add(item.sale_id);
            totalUnitsRecovered += singleRes.adjustment_qty;
          } else if (singleRes.status === 'skipped_already_recovered') {
            skippedDuplicateCount += 1;
          } else if (singleRes.status === 'skipped_insufficient_stock') {
            skippedInsufficientStockCount += 1;
          }
          ledgerEntries.push({
            id: makeUuid(),
            run_id: runId,
            brand: report.brand,
            sale_id: item.sale_id,
            sale_item_id: item.sale_item_id,
            invoice_no: item.invoice_no,
            part_id: item.part_id || null,
            part_no: item.part_no,
            part_name: item.part_name,
            adjustment_qty: singleRes.adjustment_qty,
            action_type: item.action_type,
            status: singleRes.status,
            operator_id: operator.id,
            operator_name: operator.name,
            notes: item.notes,
            created_at: new Date().toISOString(),
          });
        } catch (err: any) {
          failedCount += 1;
          errors.push(`${item.invoice_no} / ${item.part_no}: ${err.message || 'Recovery failed'}`);
        }
        onProgress?.(i + 1, total);
      }
    }

    runRecord.recovered_invoices_count = recoveredSaleIds.size;
    runRecord.total_units_recovered = totalUnitsRecovered;
    runRecord.status = failedCount > 0 ? 'partial' : 'completed';
    runRecord.completed_at = new Date().toISOString();

    if (adapter.saveRun) {
      await adapter.saveRun(runRecord);
    }

    return {
      run: runRecord,
      appliedCount,
      skippedDuplicateCount,
      skippedInsufficientStockCount,
      failedCount,
      entries: ledgerEntries,
      errors,
    };
  } finally {
    inFlightRecoveryLocks.delete(lockKey);
  }
}

export function exportReconciliationReportExcel(report: ReconciliationScanReport): void {
  const wb = XLSX.utils.book_new();
  const summaryRows = [
    { Metric: 'Brand', Value: report.brand },
    { Metric: 'Scanned At', Value: report.scannedAt },
    { Metric: 'Total Invoices Scanned', Value: report.totalInvoicesScanned },
    { Metric: 'Healthy Invoices', Value: report.healthyInvoicesCount },
    { Metric: 'Missing Sale Items (Invoices)', Value: report.missingSaleItemsCount },
    { Metric: 'Recoverable Missing Items (Invoices)', Value: report.recoverableMissingItemsCount },
    { Metric: 'Already Deducted (Items)', Value: report.alreadyDeductedItemsCount },
    { Metric: 'Missing Stock Deductions (Items)', Value: report.missingStockDeductionsCount },
    { Metric: 'Partial Stock Deductions (Items)', Value: report.partialStockDeductionsCount },
    { Metric: 'Unverified / Manual Review (Invoices)', Value: report.unverifiedTransactionsCount },
    { Metric: 'Previously Recovered Invoices', Value: report.recoveredInvoicesCount },
    { Metric: 'Total Proposed Units Deduction', Value: report.totalProposedUnitsDeduction },
    { Metric: 'Audit Logs Coverage', Value: report.auditLogCoverageTotal },
  ];
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summaryRows), 'Summary');

  const invoiceRows: Record<string, string | number>[] = report.invoices.flatMap(
    (inv): Record<string, string | number>[] =>
      inv.items.length === 0
      ? [
          {
            InvoiceNo: inv.invoiceNo,
            SaleID: inv.saleId,
            SaleDate: inv.saleDate,
            Customer: inv.customerName,
            BillAmount: inv.totalAmount,
            Operator: inv.operatorName,
            OperatorRole: inv.operatorRole,
            InvoiceStatus: inv.classification,
            ProposedAction: inv.proposedAction,
            PartNo: '(MISSING)',
            PartName: '(MISSING)',
            SoldQty: 0,
            ReturnedQty: 0,
            AlreadyDeducted: 0,
            AlreadyRecovered: 0,
            CurrentStock: '',
            ProposedDeduction: 0,
            ProjectedStock: '',
            NegativeStockRisk: 'NO',
            ItemClassification: inv.classification,
            Confidence: 'low',
            Evidence: inv.evidenceNotes.join(' | '),
          },
        ]
      : inv.items.map((it) => ({
          InvoiceNo: inv.invoiceNo,
          SaleID: inv.saleId,
          SaleDate: inv.saleDate,
          Customer: inv.customerName,
          BillAmount: inv.totalAmount,
          Operator: inv.operatorName,
          OperatorRole: inv.operatorRole,
          InvoiceStatus: inv.classification,
          ProposedAction: inv.proposedAction,
          PartNo: it.partNo,
          PartName: it.partName,
          SoldQty: it.soldQty,
          ReturnedQty: it.returnedQty,
          AlreadyDeducted: it.alreadyDeductedQty,
          AlreadyRecovered: it.alreadyRecoveredQty,
          CurrentStock: it.currentStock ?? '',
          ProposedDeduction: it.proposedDeduction,
          ProjectedStock: it.projectedStock ?? '',
          NegativeStockRisk: it.negativeStockRisk ? 'YES' : 'NO',
          ItemClassification: it.classification,
          Confidence: it.confidence,
          Evidence: it.evidenceNotes.join(' | '),
        }))
  );
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(invoiceRows), 'Invoice_Item_Report');

  const partRows = report.partSummaries.map((p) => ({
    PartNo: p.partNo,
    PartName: p.partName,
    CurrentStock: p.currentStock,
    NetSoldUnitsAffected: p.totalSoldUnitsAffected,
    AlreadyDeductedUnits: p.alreadyDeductedUnits,
    ProposedDeduction: p.proposedDeduction,
    ProjectedStock: p.projectedStock,
    NegativeStockRisk: p.negativeStockRisk ? 'YES' : 'NO',
    AffectedInvoices: p.affectedInvoiceCount,
    UncertainInvoices: p.uncertainInvoiceCount,
  }));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(partRows), 'Part_Wise_Summary');

  const stamp = report.scannedAt.slice(0, 19).replace(/[:T]/g, '-');
  XLSX.writeFile(wb, `Sparezy_${report.brand}_Stock_Reconciliation_${stamp}.xlsx`);
}

export function exportReconciliationReportCsv(report: ReconciliationScanReport): void {
  const rows: string[] = [
    [
      'InvoiceNo',
      'SaleID',
      'SaleDate',
      'Customer',
      'Operator',
      'OperatorRole',
      'InvoiceClassification',
      'PartNo',
      'PartName',
      'SoldQty',
      'ReturnedQty',
      'AlreadyDeducted',
      'CurrentStock',
      'ProposedDeduction',
      'ProjectedStock',
      'ItemClassification',
      'Evidence',
    ].join(','),
  ];

  const esc = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`;

  for (const inv of report.invoices) {
    if (inv.items.length === 0) {
      rows.push(
        [
          esc(inv.invoiceNo),
          esc(inv.saleId),
          esc(inv.saleDate),
          esc(inv.customerName),
          esc(inv.operatorName),
          esc(inv.operatorRole),
          esc(inv.classification),
          esc('(MISSING)'),
          esc('(MISSING)'),
          0,
          0,
          0,
          '',
          0,
          '',
          esc('UNRECOVERABLE'),
          esc(inv.evidenceNotes.join(' | ')),
        ].join(',')
      );
      continue;
    }
    for (const it of inv.items) {
      rows.push(
        [
          esc(inv.invoiceNo),
          esc(inv.saleId),
          esc(inv.saleDate),
          esc(inv.customerName),
          esc(inv.operatorName),
          esc(inv.operatorRole),
          esc(inv.classification),
          esc(it.partNo),
          esc(it.partName),
          it.soldQty,
          it.returnedQty,
          it.alreadyDeductedQty,
          it.currentStock ?? '',
          it.proposedDeduction,
          it.projectedStock ?? '',
          esc(it.classification),
          esc(it.evidenceNotes.join(' | ')),
        ].join(',')
      );
    }
  }

  const blob = new Blob([rows.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const stamp = report.scannedAt.slice(0, 19).replace(/[:T]/g, '-');
  a.download = `Sparezy_${report.brand}_Stock_Reconciliation_${stamp}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
