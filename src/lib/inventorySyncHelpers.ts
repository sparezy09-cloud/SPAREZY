import type {
  InventoryItem,
  Sale,
  SaleItem,
  Purchase,
  PurchaseItem,
  ReturnRecord,
} from '../types';

/**
 * Normalize a spare part number for consistent matching across sales,
 * purchases, returns, and inventory lookups.
 */
export function normalizePartNo(partNo?: string | null): string {
  return String(partNo ?? '').trim().toLowerCase();
}

/**
 * Find the index of an inventory item matching a part number (trimmed, case-insensitive).
 */
export function findInventoryIndexByPartNo(
  inventory: readonly InventoryItem[],
  partNo?: string | null
): number {
  const target = normalizePartNo(partNo);
  if (!target) return -1;
  return inventory.findIndex(item => normalizePartNo(item.part_no) === target);
}

/**
 * Safely coerce a numeric field from PostgREST / Postgres (which frequently returns
 * NUMERIC columns as strings) without producing NaN.
 */
export function toSafeNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : fallback;
  }
  if (value === null || value === undefined || value === '') {
    return fallback;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const NUMERIC_FIELDS = [
  'mrp',
  'quantity',
  'subtotal',
  'discount_percentage',
  'dealer_discount_percentage',
  'discount_amount',
  'total_amount',
  'total_after_discount',
  'final_amount',
  'paid_amount',
  'pending_amount',
  'returned_quantity',
  'returned_items_count',
  'refund_amount',
  'old_mrp',
  'new_mrp',
  'starting_balance',
  'debit',
  'credit',
  'balance',
  'per_day_salary',
  'salary_earned',
] as const;

const NULLABLE_NUMERIC_FIELDS = ['net_price', 'unit_price'] as const;

/**
 * Convert database row numeric columns (including PostgREST NUMERIC strings like
 * `final_amount` and `dealer_discount_percentage`) into JS numbers and normalize JSON fields.
 */
export function scrubDatabaseRow<T extends Record<string, any>>(row: T): T {
  if (!row || typeof row !== 'object') return row;
  const r: Record<string, any> = { ...row };

  for (const field of NUMERIC_FIELDS) {
    if (r[field] !== undefined && r[field] !== null) {
      r[field] = toSafeNumber(r[field], 0);
    }
  }

  for (const field of NULLABLE_NUMERIC_FIELDS) {
    if (r[field] !== undefined && r[field] !== null) {
      r[field] = toSafeNumber(r[field], 0);
    }
  }

  if (r.old_data !== undefined) {
    r.old_data = r.old_data
      ? typeof r.old_data === 'string'
        ? r.old_data
        : JSON.stringify(r.old_data)
      : null;
  }
  if (r.new_data !== undefined) {
    r.new_data = r.new_data
      ? typeof r.new_data === 'string'
        ? r.new_data
        : JSON.stringify(r.new_data)
      : null;
  }
  if (r.backup_data_json !== undefined) {
    r.backup_data_json = r.backup_data_json
      ? typeof r.backup_data_json === 'string'
        ? r.backup_data_json
        : JSON.stringify(r.backup_data_json)
      : undefined;
  }

  return r as T;
}

/**
 * Merge incoming records into an existing cache array by `id`, returning a brand-new
 * array reference so React state / `useMemo` always detects updates.
 */
export function mergeRecordsById<T extends { id: string }>(
  existing: readonly T[],
  incoming: readonly T[],
  prependNew: boolean = false
): T[] {
  if (incoming.length === 0) {
    return [...existing];
  }

  const incomingMap = new Map<string, T>();
  for (const row of incoming) {
    if (row && row.id) {
      incomingMap.set(row.id, row);
    }
  }

  const seen = new Set<string>();
  const updatedExisting = existing.map(item => {
    seen.add(item.id);
    const replacement = incomingMap.get(item.id);
    return replacement ? { ...item, ...replacement } : item;
  });

  const brandNew: T[] = [];
  for (const row of incoming) {
    if (row && row.id && !seen.has(row.id)) {
      seen.add(row.id);
      brandNew.push(row);
    }
  }

  return prependNew
    ? [...brandNew, ...updatedExisting]
    : [...updatedExisting, ...brandNew];
}

/**
 * Split an array into fixed-size chunks (used to avoid PostgREST URL length limits
 * and keep `.in(...)` queries well-bounded).
 */
export function chunkIds<T>(items: readonly T[], chunkSize: number): T[][] {
  const safeSize = Math.max(1, Math.floor(chunkSize));
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += safeSize) {
    chunks.push(items.slice(i, i + safeSize));
  }
  return chunks;
}

/**
 * Fetch every row for a paginated query (overcoming PostgREST's 1,000-row default cap)
 * by repeatedly advancing `.range(from, to)` until a page returns fewer than `pageSize` rows.
 */
export async function fetchAllPaginatedPages<T>(
  fetchPage: (from: number, to: number) => Promise<{ data: T[] | null; error: any }>,
  pageSize: number = 1000,
  maxPages: number = 50
): Promise<{ data: T[]; error: any }> {
  const allRows: T[] = [];
  for (let page = 0; page < maxPages; page++) {
    const from = page * pageSize;
    const to = from + pageSize - 1;
    const { data, error } = await fetchPage(from, to);
    if (error) {
      return { data: allRows, error };
    }
    const rows = data || [];
    allRows.push(...rows);
    if (rows.length < pageSize) {
      break;
    }
  }
  return { data: allRows, error: null };
}

/**
 * Fetch all child rows (e.g. `sale_items` or `purchase_items`) belonging to a list of
 * parent IDs, combining ID chunking AND per-chunk pagination so the 1,000-row PostgREST
 * limit can never silently truncate recent invoice parts.
 */
export async function fetchChildItemsForParentIds<T>(
  parentIds: readonly string[],
  fetchChunkPage: (
    idChunk: string[],
    from: number,
    to: number
  ) => Promise<{ data: T[] | null; error: any }>,
  idChunkSize: number = 40,
  pageSize: number = 1000
): Promise<{ data: T[]; error: any }> {
  const uniqueIds = Array.from(new Set(parentIds.filter(Boolean)));
  if (uniqueIds.length === 0) {
    return { data: [], error: null };
  }

  const chunks = chunkIds(uniqueIds, idChunkSize);
  const allRows: T[] = [];

  for (const chunk of chunks) {
    const { data, error } = await fetchAllPaginatedPages<T>(
      (from, to) => fetchChunkPage(chunk, from, to),
      pageSize
    );
    if (error) {
      return { data: allRows, error };
    }
    allRows.push(...data);
  }

  return { data: allRows, error: null };
}

/**
 * Compute a safe delta-sync cursor by subtracting an overlap buffer (default 2 minutes)
 * so client/server clock skew never skips recently updated inventory rows.
 */
export function computeSafeDeltaCursor(
  lastSyncIso: string,
  overlapMs: number = 2 * 60 * 1000
): string {
  const parsed = Date.parse(lastSyncIso);
  if (!Number.isFinite(parsed)) {
    return lastSyncIso;
  }
  return new Date(Math.max(0, parsed - overlapMs)).toISOString();
}

/**
 * Detect whether a Supabase/PostgREST error is caused by an optional/newer column
 * missing from the remote table schema.
 */
export function isMissingColumnError(error: any): boolean {
  if (!error) return false;
  const code = String(error.code || '');
  const msg = String(error.message || error.details || '').toLowerCase();
  return (
    code === '42703' ||
    code === 'PGRST204' ||
    msg.includes('does not exist') ||
    msg.includes('could not find the') ||
    msg.includes('schema cache')
  );
}

/**
 * Strip optional newer columns from `sale_items` payloads when retrying against an
 * older Supabase schema that hasn't run the net-price migration yet.
 */
export function toCoreSaleItemPayload(item: SaleItem): Record<string, any> {
  return {
    id: item.id,
    sale_id: item.sale_id,
    part_no: item.part_no,
    part_name: item.part_name,
    quantity: item.quantity,
    mrp: item.mrp,
    discount_percentage: item.discount_percentage,
    final_amount: item.final_amount,
    returned_quantity: item.returned_quantity ?? 0,
    created_at: item.created_at,
  };
}

/**
 * Strip optional newer columns from `purchase_items` payloads when retrying against an
 * older Supabase schema.
 */
export function toCorePurchaseItemPayload(item: PurchaseItem): Record<string, any> {
  return {
    id: item.id,
    purchase_id: item.purchase_id,
    part_no: item.part_no,
    part_name: item.part_name,
    hsn: item.hsn ?? '',
    quantity: item.quantity,
    mrp: item.mrp,
    created_at: item.created_at,
  };
}

export interface PartEditMovementInput {
  id: string;
  created_at: string;
  user_name?: string;
  summary: string;
  old_quantity?: number;
  new_quantity?: number;
  new_mrp?: number;
}

export interface StockChangeSnapshot {
  part_no: string;
  past_count: number;
  updated_count: number;
  delta: number;
  ref_id?: string;
}

export interface StockCountTransition {
  pastCount: number;
  updatedCount: number;
  delta: number;
}

export interface PartMovementEntry {
  id: string;
  type: 'sale' | 'purchase' | 'return' | 'edit';
  date: string;
  quantity: number;
  quantityChange?: number;
  pastCount: number;
  updatedCount: number;
  delta: number;
  mrp: number;
  total: number;
  info: string;
  referenceId: string;
  operator: string;
}

function safeParseJsonObject(raw: any): any {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Extract recorded past_count -> updated_count stock transitions from a TransactionLog entry's
 * old_data / new_data payloads (supports explicit `stock_changes` arrays as well as single-part
 * Edit Inventory / Create Inventory / Delete Part payloads).
 */
export function extractStockChangesFromLog(log: {
  old_data?: any;
  new_data?: any;
  action_type?: string;
}): StockChangeSnapshot[] {
  const oldObj = safeParseJsonObject(log?.old_data);
  const newObj = safeParseJsonObject(log?.new_data);

  if (newObj && Array.isArray(newObj.stock_changes)) {
    return newObj.stock_changes
      .filter((entry: any) => entry && entry.part_no !== undefined)
      .map((entry: any) => {
        const past = toSafeNumber(entry.past_count, 0);
        const updated = toSafeNumber(entry.updated_count, past);
        return {
          part_no: String(entry.part_no),
          past_count: past,
          updated_count: updated,
          delta: entry.delta !== undefined ? toSafeNumber(entry.delta, updated - past) : updated - past,
          ref_id: entry.ref_id ? String(entry.ref_id) : undefined,
        };
      });
  }

  // Single-part inventory edit: both old and new have quantity
  if (
    oldObj &&
    newObj &&
    oldObj.quantity !== undefined &&
    newObj.quantity !== undefined &&
    (oldObj.part_no || newObj.part_no)
  ) {
    const past = toSafeNumber(oldObj.quantity, 0);
    const updated = toSafeNumber(newObj.quantity, 0);
    if (past !== updated || String(log?.action_type || '').toLowerCase().includes('inventory')) {
      return [
        {
          part_no: String(newObj.part_no || oldObj.part_no),
          past_count: past,
          updated_count: updated,
          delta: updated - past,
        },
      ];
    }
  }

  // Single-part inventory creation
  if (!oldObj && newObj && newObj.part_no && newObj.quantity !== undefined) {
    const updated = toSafeNumber(newObj.quantity, 0);
    return [
      {
        part_no: String(newObj.part_no),
        past_count: 0,
        updated_count: updated,
        delta: updated,
      },
    ];
  }

  // Single-part inventory deletion
  if (oldObj && !newObj && oldObj.part_no && oldObj.quantity !== undefined) {
    const past = toSafeNumber(oldObj.quantity, 0);
    return [
      {
        part_no: String(oldObj.part_no),
        past_count: past,
        updated_count: 0,
        delta: -past,
      },
    ];
  }

  return [];
}

/**
 * Build a lookup map of recorded stock snapshots from TransactionLogs keyed by
 * `${refId}:${normalizedPartNo}`.
 */
export function buildLoggedStockSnapshotMap(
  logs: readonly { id?: string; old_data?: any; new_data?: any; action_type?: string }[] = []
): Map<string, StockCountTransition> {
  const map = new Map<string, StockCountTransition>();
  for (const log of logs) {
    const newObj = safeParseJsonObject(log?.new_data);
    const parentId = newObj?.id ? String(newObj.id) : undefined;
    const changes = extractStockChangesFromLog(log);
    for (const ch of changes) {
      const normPart = normalizePartNo(ch.part_no);
      if (!normPart) continue;
      const transition: StockCountTransition = {
        pastCount: ch.past_count,
        updatedCount: ch.updated_count,
        delta: ch.delta,
      };
      if (ch.ref_id) {
        map.set(`${ch.ref_id}:${normPart}`, transition);
      }
      if (parentId) {
        map.set(`${parentId}:${normPart}`, transition);
      }
    }
  }
  return map;
}

/**
 * Build the complete movement history for a single inventory part by normalizing
 * `part_no` across sales, purchases, returns, and direct inventory edits, and
 * computing exact/reconstructed `pastCount` -> `updatedCount` for every entry.
 */
export function buildPartMovements(params: {
  part: Pick<InventoryItem, 'part_no' | 'mrp' | 'quantity'>;
  sales: readonly Sale[];
  saleItems: readonly SaleItem[];
  purchases: readonly Purchase[];
  purchaseItems: readonly PurchaseItem[];
  returns: readonly ReturnRecord[];
  edits: readonly PartEditMovementInput[];
  loggedSnapshots?: ReadonlyMap<string, StockCountTransition>;
}): {
  sales: PartMovementEntry[];
  purchases: PartMovementEntry[];
  returns: PartMovementEntry[];
  edits: PartMovementEntry[];
  unified: PartMovementEntry[];
} {
  const { part, sales, saleItems, purchases, purchaseItems, returns, edits, loggedSnapshots } = params;
  const targetNo = normalizePartNo(part.part_no);

  const salesById = new Map<string, Sale>();
  for (const s of sales) {
    salesById.set(s.id, s);
  }

  const purchasesById = new Map<string, Purchase>();
  for (const p of purchases) {
    purchasesById.set(p.id, p);
  }

  type InternalMovement = PartMovementEntry & {
    explicitPastCount?: number;
    explicitUpdatedCount?: number;
  };

  const salesRaw: InternalMovement[] = saleItems
    .filter(item => normalizePartNo(item.part_no) === targetNo)
    .map(item => {
      const parentSale = salesById.get(item.sale_id);
      const saleDate =
        parentSale?.sale_date ||
        parentSale?.created_at ||
        item.created_at ||
        new Date().toISOString();
      const qty = toSafeNumber(item.quantity, 0);
      const mrp = toSafeNumber(item.mrp, toSafeNumber(part.mrp, 0));
      const total = toSafeNumber(item.final_amount, qty * mrp);
      const invoiceLabel = parentSale?.invoice_no || (parentSale?.id ? parentSale.id.substring(0, 8).toUpperCase() : item.sale_id.substring(0, 8).toUpperCase());
      const snap =
        loggedSnapshots?.get(`${item.id}:${targetNo}`) ||
        loggedSnapshots?.get(`${item.sale_id}:${targetNo}`);
      return {
        id: item.id,
        type: 'sale' as const,
        date: saleDate,
        quantity: qty,
        pastCount: snap?.pastCount ?? 0,
        updatedCount: snap?.updatedCount ?? 0,
        delta: -qty,
        explicitPastCount: snap?.pastCount,
        explicitUpdatedCount: snap?.updatedCount,
        mrp,
        total,
        info: parentSale
          ? `Sold to ${parentSale.customer_name} (Invoice: ${invoiceLabel})`
          : `Sale Record (Ref: ${invoiceLabel})`,
        referenceId: item.sale_id,
        operator: parentSale?.created_by || 'Staff',
      };
    });

  const purchasesRaw: InternalMovement[] = purchaseItems
    .filter(item => normalizePartNo(item.part_no) === targetNo)
    .map(item => {
      const parentPurchase = purchasesById.get(item.purchase_id);
      const purchaseDate =
        parentPurchase?.invoice_date ||
        parentPurchase?.created_at ||
        item.created_at ||
        new Date().toISOString();
      const qty = toSafeNumber(item.quantity, 0);
      const mrp = toSafeNumber(item.mrp, toSafeNumber(part.mrp, 0));
      const invLabel = parentPurchase?.invoice_no || (parentPurchase?.id ? parentPurchase.id.substring(0, 8).toUpperCase() : item.purchase_id.substring(0, 8).toUpperCase());
      const snap =
        loggedSnapshots?.get(`${item.id}:${targetNo}`) ||
        loggedSnapshots?.get(`${item.purchase_id}:${targetNo}`);
      return {
        id: item.id,
        type: 'purchase' as const,
        date: purchaseDate,
        quantity: qty,
        pastCount: snap?.pastCount ?? 0,
        updatedCount: snap?.updatedCount ?? 0,
        delta: qty,
        explicitPastCount: snap?.pastCount,
        explicitUpdatedCount: snap?.updatedCount,
        mrp,
        total: qty * mrp,
        info: parentPurchase
          ? `Inward Stock: ${parentPurchase.dealer_name} (Inv: ${invLabel})`
          : `Purchase Stock Inward (Ref: ${invLabel})`,
        referenceId: item.purchase_id,
        operator: parentPurchase?.created_by || 'Staff',
      };
    });

  const returnsRaw: InternalMovement[] = returns
    .filter(item => normalizePartNo(item.part_no) === targetNo)
    .map(item => {
      const returnDate = item.return_date || item.created_at || new Date().toISOString();
      const qty = toSafeNumber(item.returned_quantity, 0);
      const refund = toSafeNumber(item.refund_amount, 0);
      const mrp = qty > 0 ? refund / qty : toSafeNumber(part.mrp, 0);
      const snap = loggedSnapshots?.get(`${item.id}:${targetNo}`);
      return {
        id: item.id,
        type: 'return' as const,
        date: returnDate,
        quantity: qty,
        pastCount: snap?.pastCount ?? 0,
        updatedCount: snap?.updatedCount ?? 0,
        delta: qty,
        explicitPastCount: snap?.pastCount,
        explicitUpdatedCount: snap?.updatedCount,
        mrp,
        total: refund,
        info: `Returned by Customer (Ref Sale: ${item.sale_id.substring(0, 8).toUpperCase()})`,
        referenceId: item.sale_id,
        operator: item.created_by || 'Staff',
      };
    });

  const editsRaw: InternalMovement[] = edits.map(edit => {
    const hasExactCounts =
      edit.old_quantity !== undefined && edit.new_quantity !== undefined;
    const qtyChange = hasExactCounts
      ? edit.new_quantity! - edit.old_quantity!
      : edit.new_quantity ?? 0;
    const displayQty = Math.abs(qtyChange);
    const unitMrp = edit.new_mrp ?? part.mrp;

    return {
      id: edit.id,
      type: 'edit' as const,
      date: edit.created_at,
      quantity: displayQty,
      quantityChange: qtyChange,
      pastCount: hasExactCounts ? toSafeNumber(edit.old_quantity, 0) : 0,
      updatedCount: hasExactCounts ? toSafeNumber(edit.new_quantity, 0) : 0,
      delta: qtyChange,
      explicitPastCount: hasExactCounts ? toSafeNumber(edit.old_quantity, 0) : undefined,
      explicitUpdatedCount: hasExactCounts ? toSafeNumber(edit.new_quantity, 0) : undefined,
      mrp: unitMrp,
      total: unitMrp * displayQty,
      info: `Inventory Update: ${edit.summary}`,
      referenceId: edit.id,
      operator: edit.user_name || 'Owner',
    };
  });

  // Sort strictly newest-first, breaking identical-timestamp ties deterministically by id
  const unifiedRaw = [
    ...salesRaw,
    ...purchasesRaw,
    ...returnsRaw,
    ...editsRaw,
  ].sort((a, b) => {
    const timeDiff = (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0);
    if (timeDiff !== 0) return timeDiff;
    return String(b.id).localeCompare(String(a.id));
  });

  // Walk backwards from live current inventory stock to populate pastCount & updatedCount on every entry
  let runningAfter = Math.max(0, toSafeNumber(part.quantity, 0));
  const unified: PartMovementEntry[] = unifiedRaw.map(entry => {
    let pastCount: number;
    let updatedCount: number;

    if (
      entry.explicitPastCount !== undefined &&
      entry.explicitUpdatedCount !== undefined
    ) {
      pastCount = entry.explicitPastCount;
      updatedCount = entry.explicitUpdatedCount;
    } else {
      updatedCount = runningAfter;
      pastCount = Math.max(0, runningAfter - entry.delta);
    }

    runningAfter = pastCount;

    const { explicitPastCount: _ep, explicitUpdatedCount: _eu, ...clean } = entry;
    return {
      ...clean,
      pastCount,
      updatedCount,
    };
  });

  return {
    sales: unified.filter(m => m.type === 'sale'),
    purchases: unified.filter(m => m.type === 'purchase'),
    returns: unified.filter(m => m.type === 'return'),
    edits: unified.filter(m => m.type === 'edit'),
    unified,
  };
}

/**
 * Build a fast brand-wide lookup map from any transaction item key (`sale:<saleItemId>`,
 * `purchase:<purchaseItemId>`, `return:<returnId>`, `edit:<editId>`) to its `{ pastCount, updatedCount, delta }`.
 * Only processes parts that actually have transactions so it runs in milliseconds even on 20k+ inventory catalogs.
 */
export function buildBrandStockTransitionMap(params: {
  inventory: readonly InventoryItem[];
  sales: readonly Sale[];
  saleItems: readonly SaleItem[];
  purchases: readonly Purchase[];
  purchaseItems: readonly PurchaseItem[];
  returns: readonly ReturnRecord[];
  logs?: readonly {
    id: string;
    created_at: string;
    user_name?: string;
    action_type?: string;
    module_name?: string;
    description?: string;
    old_data?: any;
    new_data?: any;
  }[];
}): Map<string, StockCountTransition> {
  const { inventory, sales, saleItems, purchases, purchaseItems, returns, logs = [] } = params;
  const result = new Map<string, StockCountTransition>();

  const loggedSnapshots = buildLoggedStockSnapshotMap(logs);

  // Group items by normalized part_no in a single pass
  const saleItemsByPart = new Map<string, SaleItem[]>();
  for (const si of saleItems) {
    const key = normalizePartNo(si.part_no);
    if (!key) continue;
    const arr = saleItemsByPart.get(key);
    if (arr) arr.push(si);
    else saleItemsByPart.set(key, [si]);
  }

  const purchaseItemsByPart = new Map<string, PurchaseItem[]>();
  for (const pi of purchaseItems) {
    const key = normalizePartNo(pi.part_no);
    if (!key) continue;
    const arr = purchaseItemsByPart.get(key);
    if (arr) arr.push(pi);
    else purchaseItemsByPart.set(key, [pi]);
  }

  const returnsByPart = new Map<string, ReturnRecord[]>();
  for (const ret of returns) {
    const key = normalizePartNo(ret.part_no);
    if (!key) continue;
    const arr = returnsByPart.get(key);
    if (arr) arr.push(ret);
    else returnsByPart.set(key, [ret]);
  }

  const editsByPart = new Map<string, PartEditMovementInput[]>();
  for (const log of logs) {
    if (log.module_name !== 'Inventory') continue;
    const oldObj = safeParseJsonObject(log.old_data);
    const newObj = safeParseJsonObject(log.new_data);
    const partNo = newObj?.part_no || oldObj?.part_no;
    if (!partNo) continue;
    if (oldObj?.quantity === undefined || newObj?.quantity === undefined) continue;
    const key = normalizePartNo(partNo);
    const edit: PartEditMovementInput = {
      id: log.id,
      created_at: log.created_at,
      user_name: log.user_name,
      summary: log.description || 'Inventory edit',
      old_quantity: toSafeNumber(oldObj.quantity, 0),
      new_quantity: toSafeNumber(newObj.quantity, 0),
      new_mrp: newObj?.mrp !== undefined ? toSafeNumber(newObj.mrp, 0) : undefined,
    };
    const arr = editsByPart.get(key);
    if (arr) arr.push(edit);
    else editsByPart.set(key, [edit]);
  }

  // Collect all unique parts that appear in at least one transaction
  const activePartKeys = new Set<string>([
    ...saleItemsByPart.keys(),
    ...purchaseItemsByPart.keys(),
    ...returnsByPart.keys(),
    ...editsByPart.keys(),
  ]);

  const inventoryByPart = new Map<string, InventoryItem>();
  for (const inv of inventory) {
    const key = normalizePartNo(inv.part_no);
    if (key && activePartKeys.has(key)) {
      inventoryByPart.set(key, inv);
    }
  }

  for (const partKey of activePartKeys) {
    const inv = inventoryByPart.get(partKey);
    const partMovements = buildPartMovements({
      part: inv
        ? { part_no: inv.part_no, mrp: inv.mrp, quantity: inv.quantity }
        : { part_no: partKey, mrp: 0, quantity: 0 },
      sales,
      saleItems: saleItemsByPart.get(partKey) || [],
      purchases,
      purchaseItems: purchaseItemsByPart.get(partKey) || [],
      returns: returnsByPart.get(partKey) || [],
      edits: editsByPart.get(partKey) || [],
      loggedSnapshots,
    });

    for (const mv of partMovements.unified) {
      const transition: StockCountTransition = {
        pastCount: mv.pastCount,
        updatedCount: mv.updatedCount,
        delta: mv.delta,
      };
      result.set(`${mv.type}:${mv.id}`, transition);
      if (mv.type === 'sale' || mv.type === 'purchase') {
        result.set(`${mv.type}:${mv.referenceId}:${partKey}`, transition);
      }
    }
  }

  return result;
}

