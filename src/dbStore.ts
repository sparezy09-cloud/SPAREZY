import { supabase, isSupabaseConfigured } from './lib/supabaseClient';
import { idbStore } from './lib/idbStore';
import { egressTracker } from './lib/egressTracker';
import {
  normalizePartNo,
  findInventoryIndexByPartNo,
  scrubDatabaseRow,
  mergeRecordsById,
  fetchAllPaginatedPages,
  fetchChildItemsForParentIds,
  computeSafeDeltaCursor,
  isMissingColumnError,
  toCoreSaleItemPayload,
  toCorePurchaseItemPayload,
  buildBrandStockTransitionMap,
  StockChangeSnapshot,
  StockCountTransition,
} from './lib/inventorySyncHelpers';
import { 
  User, InventoryItem, Customer, Sale, SaleItem, ReturnRecord, 
  Purchase, PurchaseItem, BulkUpdateHistory, MRPHistory, TransactionLog, PartInventoryEdit, Brand, CustomerCategory, PaymentStatus, UserRole,
  ScanSource, CustomerLedgerEntry, OrderRequest, StaffAttendance, PaymentType, DailyCashHandover, Estimate, EstimateItem
} from './types';

// Storage keys for active preferences and local storage fallback
const KEY_USERS = 'sparezy_public_users_fb';
const KEY_CUSTOMERS = 'sparezy_public_customers_fb';
const KEY_LEDGER = 'sparezy_public_ledger_fb';
const KEY_ORDER_REQUESTS = 'sparezy_public_orders_fb';
const KEY_ATTENDANCE = 'sparezy_public_attendance_fb';
const KEY_DAILY_HANDOVERS = 'sparezy_public_daily_handovers_fb';
const KEY_OWNER_WHATSAPP_PHONE = 'sparezy_owner_whatsapp_phone';
const KEY_LOGS = 'sparezy_public_logs_fb';
const KEY_ESTIMATES = 'sparezy_public_estimates_fb';
const KEY_ACTIVE_USER = 'sparezy_active_user_fb';
const KEY_ACTIVE_BRAND = 'sparezy_active_brand_fb';

export const TAB_SYNC_ID = `tab_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

// Safe LocalStorage wrapper to prevent quota/limit errors when database partitions grow large
try {
  if (typeof window !== 'undefined' && typeof Storage !== 'undefined') {
    const originalSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      try {
        originalSetItem.call(this, key, value);
      } catch (err: any) {
        console.warn(`[Local Storage Cache Quota Exceeded] Could not write key "${key}". Continuing in-memory without persistent local storage caching.`, err);
      }
    };
  }
} catch (e) {
  console.warn("[Local Storage Safe-Guard Error] Failed to override Storage.prototype.setItem:", e);
}


// Helpers
const uuid = () => {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return 'id-' + Math.random().toString(36).substr(2, 9) + '-' + Date.now().toString(36);
};

const safeParseJSON = (str: any) => {
  if (!str) return null;
  if (typeof str === 'string') {
    try {
      return JSON.parse(str);
    } catch {
      return str;
    }
  }
  return str;
};

// Local Caches maintaining near-instant live state updates
let cache = {
  users: [] as User[],
  customers: [] as Customer[],
  customer_ledger: [] as CustomerLedgerEntry[],
  order_requests: [] as OrderRequest[],
  staff_attendance: [] as StaffAttendance[],
  daily_handovers: [] as DailyCashHandover[],
  transaction_logs: [] as TransactionLog[],
  estimates: [] as Estimate[],
  hyundai: {
    inventory: [] as InventoryItem[],
    sales: [] as Sale[],
    sale_items: [] as SaleItem[],
    returns: [] as ReturnRecord[],
    purchases: [] as Purchase[],
    purchase_items: [] as PurchaseItem[],
    bulk_update_history: [] as BulkUpdateHistory[],
    mrp_history: [] as MRPHistory[],
  },
  mahindra: {
    inventory: [] as InventoryItem[],
    sales: [] as Sale[],
    sale_items: [] as SaleItem[],
    returns: [] as ReturnRecord[],
    purchases: [] as Purchase[],
    purchase_items: [] as PurchaseItem[],
    bulk_update_history: [] as BulkUpdateHistory[],
    mrp_history: [] as MRPHistory[],
  }
};

// DB Subscribers list
type DBListener = () => void;
const listeners = new Set<DBListener>();
let isRealtimeSubscribed = false;
let isSilentUpdating = false;
const subscribedSchemas = new Set<string>();
const loadedBrands = new Set<'hyundai' | 'mahindra'>();
let activeBrandChannel: any = null;
let activeBrandName: 'hyundai' | 'mahindra' | null = null;

// Concurrency lock for in-flight purchase syncs to prevent double-click / multiple stock addition
const inFlightPurchases = new Set<string>();

// Caching meta-states to prevent excessive network bandwidth consumption
let lastPublicFetchTime = 0;
const lastBrandFetchTime: Record<string, number> = { hyundai: 0, mahindra: 0 };
const CACHE_STALE_MS = 60 * 1000; // 1 minute in-memory stale cache duration

// Global connection state
let connectionStatus: 'checking' | 'connected' | 'failed' = 'checking';
let connectionError: string | null = null;

// Global error reporters
// Global error reporters
let lastError: { table: string; schema: string; operation: string; message: string } | null = null;
const errorListeners = new Set<(err: typeof lastError) => void>();
let activeSchemaErrors: Record<string, string> = {};

export function getErrorCategory(code?: string, message?: string): string {
  const msg = (message || '').toLowerCase();
  const c = String(code || '').toLowerCase();
  
  if (
    c === '42501' || 
    c === '401' || 
    c === '403' || 
    c === 'pgrst301' || 
    msg.includes('permission') || 
    msg.includes('row-level security') || 
    msg.includes('rls') || 
    msg.includes('access denied') || 
    msg.includes('not permitted') || 
    msg.includes('forbidden')
  ) {
    return 'Permission/RLS error';
  }
  if (c === '42703' || msg.includes('column') && msg.includes('does not exist')) {
    return 'Database column mismatch: column does not exist';
  }
  if (c === '42p01' || msg.includes('relation') && msg.includes('does not exist')) {
    return 'Missing table';
  }
  if (c === 'pgrst106' || msg.includes('schema') && msg.includes('not exposed')) {
    return 'Schema not exposed';
  }
  if (c === '23505' || msg.includes('duplicate key') || msg.includes('already exists')) {
    return 'Duplicate value';
  }
  if (c === '23503' || msg.includes('foreign key constraint')) {
    return 'Foreign key error';
  }
  return 'Database operation error';
}

// Diagnostics statistics state
let diagnosticStats = {
  activeUserEmail: null as string | null,
  currentSchemaResult: null as string | null,
  currentSchemaError: null as string | null,
  hyundaiInventoryOk: null as boolean | null,
  hyundaiInventoryError: null as string | null,
  mahindraInventoryOk: null as boolean | null,
  mahindraInventoryError: null as string | null,

  // Detail queries for active brand:
  inventoryTest: { success: null as boolean | null, error: null as string | null },
  salesTest: { success: null as boolean | null, error: null as string | null },
  purchaseTest: { success: null as boolean | null, error: null as string | null },
  mrpHistoryTest: { success: null as boolean | null, error: null as string | null },
  bulkUpdateHistoryTest: { success: null as boolean | null, error: null as string | null },
  returnsTest: { success: null as boolean | null, error: null as string | null },
  realtimeStatus: (isSupabaseConfigured ? 'Checking' : 'Disabled') as 'Checking' | 'Connected' | 'Disabled' | 'Failed',
};

export function reportSupabaseError(schema: string, table: string, operation: string, message?: string, code?: string) {
  const cleanMsg = (message && message.trim()) || 'Permission denied or database access error';
  const category = getErrorCategory(code, cleanMsg);
  
  let mappedMessage = cleanMsg;
  if (category === 'Database column mismatch: column does not exist') {
    mappedMessage = `Database column mismatch: column does not exist (Original: ${cleanMsg})`;
  } else {
    mappedMessage = `${category}: ${cleanMsg}`;
  }

  const errPayload = { schema, table, operation, message: mappedMessage };
  lastError = errPayload;
  
  const errKey = `${schema}.${table}`;
  const isNew = activeSchemaErrors[errKey] !== mappedMessage;
  activeSchemaErrors[errKey] = mappedMessage;

  if (isNew) {
    console.warn(`[Supabase Service Schema Notice - Schema: ${schema}, Table: ${table}, Op: ${operation}]:`, mappedMessage);
  }
  errorListeners.forEach(l => {
    try { l(errPayload); } catch (e) { console.warn("Error in error listener:", e); }
  });
  db.notify();
}

export function clearSchemaError(schema: string, table: string) {
  const errKey = `${schema}.${table}`;
  if (activeSchemaErrors[errKey]) {
    delete activeSchemaErrors[errKey];
    if (lastError && lastError.schema === schema && lastError.table === table) {
      lastError = null;
    }
  }
}

export function clearAllSchemaErrors() {
  activeSchemaErrors = {};
  lastError = null;
  db.notify();
}

// Initialize fallback structures in localStorage to protect against missing credentials
function initLocalFallback() {
  if (typeof window === 'undefined') return;
  // If no env variables are configured, set failed state immediately
  if (!isSupabaseConfigured) {
    connectionStatus = 'failed';
    connectionError = 'VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY are missing. Please add them inside environmental secrets in your workspace configuration settings.';
  }
}

// Convert schema fields to JS numeric variables safely
const scrubRow = (row: any) => scrubDatabaseRow(row);

// Update an inventory row in Supabase and verify at least one row was actually modified.
// Falls back to case-insensitive part_no match if the cached row id drifted, and throws
// clearly if RLS or missing rows prevented the stock update from taking effect.
async function updateInventoryRowInSupabase(
  b: 'hyundai' | 'mahindra',
  invItem: InventoryItem,
  fields: Record<string, any>
): Promise<InventoryItem> {
  if (!isSupabaseConfigured || !supabase) return invItem;

  const { data: updatedById, error: errById } = await supabase
    .schema(b)
    .from('inventory')
    .update(fields)
    .eq('id', invItem.id)
    .select('id, part_no, quantity, mrp, is_active, archived_at, updated_at');

  if (errById) {
    throw new Error(`Failed to update inventory stock for ${invItem.part_no}: ${errById.message}`);
  }

  if (updatedById && updatedById.length > 0) {
    return { ...invItem, ...scrubRow(updatedById[0]) };
  }

  // Fallback: look up by trimmed part_no (handles stale cached IDs after bulk re-import)
  const cleanPartNo = invItem.part_no.trim();
  const { data: updatedByPartNo, error: errByPart } = await supabase
    .schema(b)
    .from('inventory')
    .update(fields)
    .ilike('part_no', cleanPartNo)
    .select('id, part_no, quantity, mrp, is_active, archived_at, updated_at');

  if (errByPart) {
    throw new Error(`Failed to update inventory stock for ${invItem.part_no}: ${errByPart.message}`);
  }

  if (updatedByPartNo && updatedByPartNo.length > 0) {
    return { ...invItem, ...scrubRow(updatedByPartNo[0]) };
  }

  throw new Error(
    `Stock update for part "${invItem.part_no}" did not modify any row in Supabase (${b}.inventory). Please check Supabase RLS UPDATE permissions or refresh inventory.`
  );
}

// Handle incoming realtime signals to propagate changes instantly across browser ports
function handleRealtimePayload(schema: string, payload: any) {
  isSilentUpdating = true;
  try {
    const { table, eventType, new: newRow, old: oldRow } = payload;
    console.log(`📡 realtime: schema=${schema} table=${table} type=${eventType}`, payload);

    let currentArray: any[] | null = null;
    let setArray: ((next: any[]) => void) | null = null;
    let partitionKey = '';

    if (schema === 'public') {
      if (table === 'users') { currentArray = cache.users; setArray = (n) => { cache.users = n; }; partitionKey = 'public_users'; }
      else if (table === 'customers') { currentArray = cache.customers; setArray = (n) => { cache.customers = n; }; partitionKey = 'public_customers'; }
      else if (table === 'customer_ledger') { currentArray = cache.customer_ledger; setArray = (n) => { cache.customer_ledger = n; }; partitionKey = 'public_ledger'; }
      else if (table === 'order_requests') { currentArray = cache.order_requests; setArray = (n) => { cache.order_requests = n; }; partitionKey = 'public_orders'; }
      else if (table === 'staff_attendance') { currentArray = cache.staff_attendance; setArray = (n) => { cache.staff_attendance = n; }; partitionKey = 'public_attendance'; }
      else if (table === 'transaction_logs') { currentArray = cache.transaction_logs; setArray = (n) => { cache.transaction_logs = n; }; partitionKey = 'public_logs'; }
    } else if (schema === 'hyundai' || schema === 'mahindra') {
      const brandCache = cache[schema] as any;
      if (Array.isArray(brandCache[table])) {
        currentArray = brandCache[table];
        setArray = (n) => { brandCache[table] = n; };
        partitionKey = `${schema}_${table}`;
      }
    }

    if (!currentArray || !setArray) return;

    const processedNewRow = scrubRow(newRow);
    let nextArray = [...currentArray];

    if (eventType === 'INSERT' && processedNewRow?.id) {
      const existsIdx = nextArray.findIndex(x => x.id === processedNewRow.id);
      if (existsIdx === -1) {
        nextArray = [processedNewRow, ...nextArray];
      } else {
        nextArray[existsIdx] = { ...nextArray[existsIdx], ...processedNewRow };
      }
    } else if (eventType === 'UPDATE' && processedNewRow?.id) {
      const idx = nextArray.findIndex(x => x.id === processedNewRow.id);
      if (idx > -1) {
        nextArray[idx] = { ...nextArray[idx], ...processedNewRow };
      } else {
        nextArray = [processedNewRow, ...nextArray];
      }
    } else if (eventType === 'DELETE' && oldRow?.id) {
      nextArray = nextArray.filter(x => x.id !== oldRow.id);
    }

    setArray(nextArray);

    // Persist to offline IndexedDB partition
    if (partitionKey) {
      idbStore.set('cache_partitions', partitionKey, nextArray);
    }
    egressTracker.recordRealtimeDelta(250);

    db.notify();
  } finally {
    isSilentUpdating = false;
  }
}

// Initial sample order requests across multiple recent dates for testing & demo
function getInitialOrderRequests(): OrderRequest[] {
  const now = new Date();
  const todayISO = now.toISOString();
  const yesterdayISO = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const twoDaysAgoISO = new Date(now.getTime() - 48 * 60 * 60 * 1000).toISOString();
  const threeDaysAgoISO = new Date(now.getTime() - 72 * 60 * 60 * 1000).toISOString();

  return [
    // Today Hyundai
    {
      id: 'req-h-1',
      brand: 'Hyundai',
      part_no: '58101-1RA00',
      part_name: 'Front Brake Pad Set (Verna/i20)',
      quantity: 4,
      urgency: 'High',
      reason: 'Customer Demand',
      customer_name: 'Rajesh Sharma',
      customer_phone: '9876543210',
      notes: 'Customer car waiting for brake overhaul',
      requested_by: 'Manager Rajesh',
      requested_by_role: 'Manager',
      status: 'Pending',
      created_at: todayISO,
      updated_at: todayISO
    },
    {
      id: 'req-h-2',
      brand: 'Hyundai',
      part_no: '26300-35505',
      part_name: 'Engine Oil Filter Cartridge',
      quantity: 12,
      urgency: 'Medium',
      reason: 'Out of Stock',
      requested_by: 'Manager Rajesh',
      requested_by_role: 'Manager',
      status: 'Accepted',
      accepted_by: 'Owner Amit',
      reviewed_by: 'Owner Amit',
      action_notes: 'Approved for weekly supplier order',
      created_at: todayISO,
      updated_at: todayISO
    },
    // Yesterday Hyundai
    {
      id: 'req-h-3',
      brand: 'Hyundai',
      part_no: '28113-1R100',
      part_name: 'Air Cleaner Filter Element',
      quantity: 6,
      urgency: 'Medium',
      reason: 'Regular Reorder',
      requested_by: 'Manager Rajesh',
      requested_by_role: 'Manager',
      status: 'Pending',
      created_at: yesterdayISO,
      updated_at: yesterdayISO
    },
    {
      id: 'req-h-4',
      brand: 'Hyundai',
      part_no: '97133-2E210',
      part_name: 'Cabin AC Air Filter Pollen',
      quantity: 8,
      urgency: 'Low',
      reason: 'Regular Reorder',
      requested_by: 'Manager Rajesh',
      requested_by_role: 'Manager',
      status: 'Accepted',
      accepted_by: 'Owner Amit',
      reviewed_by: 'Owner Amit',
      created_at: yesterdayISO,
      updated_at: yesterdayISO
    },
    {
      id: 'req-h-5',
      brand: 'Hyundai',
      part_no: '54651-1R000',
      part_name: 'Front Strut Shock Absorber LH',
      quantity: 2,
      urgency: 'Critical',
      reason: 'Emergency',
      customer_name: 'Vikas Patel',
      customer_phone: '9822334455',
      notes: 'Car broken down on hoist',
      requested_by: 'Manager Rajesh',
      requested_by_role: 'Manager',
      status: 'Accepted',
      accepted_by: 'Owner Amit',
      reviewed_by: 'Owner Amit',
      created_at: yesterdayISO,
      updated_at: yesterdayISO
    },
    // 2 Days Ago Hyundai
    {
      id: 'req-h-6',
      brand: 'Hyundai',
      part_no: '21421-2B020',
      part_name: 'Crankshaft Front Oil Seal',
      quantity: 5,
      urgency: 'Medium',
      reason: 'Regular Reorder',
      requested_by: 'Manager Rajesh',
      requested_by_role: 'Manager',
      status: 'Ordered with Dealer',
      accepted_by: 'Owner Amit',
      reviewed_by: 'Owner Amit',
      action_notes: 'PO-2026-HYU-88 sent to authorized dealer',
      created_at: twoDaysAgoISO,
      updated_at: twoDaysAgoISO
    },
    {
      id: 'req-h-7',
      brand: 'Hyundai',
      part_no: '18855-10060',
      part_name: 'Nickel Spark Plug Set (Pack of 4)',
      quantity: 10,
      urgency: 'Low',
      reason: 'Out of Stock',
      requested_by: 'Manager Rajesh',
      requested_by_role: 'Manager',
      status: 'Accepted',
      accepted_by: 'Owner Amit',
      reviewed_by: 'Owner Amit',
      created_at: twoDaysAgoISO,
      updated_at: twoDaysAgoISO
    },
    // Today Mahindra
    {
      id: 'req-m-1',
      brand: 'Mahindra',
      part_no: '0303BC0081N',
      part_name: 'Oil Filter Cartridge Scorpio CRDe',
      quantity: 10,
      urgency: 'High',
      reason: 'Out of Stock',
      requested_by: 'Manager Rajesh',
      requested_by_role: 'Manager',
      status: 'Pending',
      created_at: todayISO,
      updated_at: todayISO
    },
    {
      id: 'req-m-2',
      brand: 'Mahindra',
      part_no: '0603AAB00221N',
      part_name: 'Front Disc Brake Pad Set Bolero',
      quantity: 6,
      urgency: 'Critical',
      reason: 'Customer Demand',
      customer_name: 'Suresh Kumar',
      customer_phone: '9988776655',
      notes: 'Taxi operator vehicle repair urgent',
      requested_by: 'Manager Rajesh',
      requested_by_role: 'Manager',
      status: 'Accepted',
      accepted_by: 'Owner Amit',
      reviewed_by: 'Owner Amit',
      created_at: todayISO,
      updated_at: todayISO
    },
    // Yesterday Mahindra
    {
      id: 'req-m-3',
      brand: 'Mahindra',
      part_no: '0305AA0190N',
      part_name: 'Diesel Fuel Filter Element XUV500',
      quantity: 8,
      urgency: 'Medium',
      reason: 'Regular Reorder',
      requested_by: 'Manager Rajesh',
      requested_by_role: 'Manager',
      status: 'Accepted',
      accepted_by: 'Owner Amit',
      reviewed_by: 'Owner Amit',
      created_at: yesterdayISO,
      updated_at: yesterdayISO
    },
    {
      id: 'req-m-4',
      brand: 'Mahindra',
      part_no: '0401AB0050N',
      part_name: 'Clutch Release Bearing Bolero Camper',
      quantity: 3,
      urgency: 'High',
      reason: 'Customer Demand',
      customer_name: 'Anil Verma',
      requested_by: 'Manager Rajesh',
      requested_by_role: 'Manager',
      status: 'Pending',
      created_at: yesterdayISO,
      updated_at: yesterdayISO
    },
    // 2 Days Ago Mahindra
    {
      id: 'req-m-5',
      brand: 'Mahindra',
      part_no: '0067645',
      part_name: 'Fan Belt Poly-V Scorpio mHawk',
      quantity: 10,
      urgency: 'Low',
      reason: 'Regular Reorder',
      requested_by: 'Manager Rajesh',
      requested_by_role: 'Manager',
      status: 'Ordered with Dealer',
      accepted_by: 'Owner Amit',
      reviewed_by: 'Owner Amit',
      created_at: twoDaysAgoISO,
      updated_at: twoDaysAgoISO
    }
  ];
}

export const db = {
  // Listeners to trigger React updates
  subscribe: (listener: DBListener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  notify: (broadcast: boolean = true) => {
    listeners.forEach(l => {
      try { l(); } catch (e) { console.error("Error invoking listener:", e); }
    });
    if (broadcast && !isSilentUpdating) {
      try {
        if (typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
          const channel = new BroadcastChannel('sparezy_data_sync_channel');
          channel.postMessage({ type: 'sync_trigger', senderId: TAB_SYNC_ID });
          channel.close();
        }
      } catch (e) {
        console.warn("[Sync Broadcast Channel] Failed to send update message:", e);
      }
    }
  },

  // Support fetching current health connection indicators React-side
  getConnectionStatus: () => connectionStatus,
  getConnectionError: () => connectionError,
  getLastError: () => lastError,
  clearLastError: () => {
    lastError = null;
    db.notify();
  },
  getActiveSchemaErrors: () => activeSchemaErrors,
  clearAllSchemaErrors: () => clearAllSchemaErrors(),
  getDiagnostics: () => diagnosticStats,
  isSupabaseConfigured: () => isSupabaseConfigured,
  isInventoryAccessSuccessful: (brand: Brand): boolean => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    return b === 'hyundai' ? !!diagnosticStats.hyundaiInventoryOk : !!diagnosticStats.mahindraInventoryOk;
  },

  refreshAllData: async (brand: Brand | null, force: boolean = false): Promise<void> => {
    isSilentUpdating = true;
    try {
      if (!isSupabaseConfigured || !supabase) {
        db.notify();
        return;
      }
      
      const now = Date.now();
      const shouldRefreshPublic = force || (now - lastPublicFetchTime >= CACHE_STALE_MS);

      if (shouldRefreshPublic) {
        try {
          console.log("[Refresh Engine] Purging stale metadata & reloading public tables...");
          const [usersRes, customersRes, logsRes] = await Promise.all([
            supabase.from('users').select('id, name, email, role, status, created_at'),
            supabase.from('customers').select('id, customer_name, customer_category, phone, created_at'),
            supabase.from('transaction_logs')
              .select('id, user_id, user_name, action_type, module_name, description, created_at, old_data, new_data')
              .order('created_at', { ascending: false })
              .limit(100),
          ]);
          if (usersRes.data) {
            cache.users = usersRes.data.map(scrubRow) as User[];
            idbStore.set('cache_partitions', 'public_users', cache.users);
          }
          if (customersRes.data) {
            cache.customers = customersRes.data.map(scrubRow) as Customer[];
            idbStore.set('cache_partitions', 'public_customers', cache.customers);
          }
          if (logsRes.data) {
            cache.transaction_logs = logsRes.data.map(scrubRow) as TransactionLog[];
            idbStore.set('cache_partitions', 'public_logs', cache.transaction_logs);
          }
          lastPublicFetchTime = now;
        } catch (err) {
          console.error("[Refresh Engine] Error refreshing public tables:", err);
        }
      } else {
        console.log("[Refresh Engine] Using cached public tables (active within 5m)");
        egressTracker.recordCacheHit();
      }

      if (brand) {
        try {
          console.log(`[Refresh Engine] Re-fetching active brand partitions for: ${brand}`);
          await db.loadBrandData(brand, force);
        } catch (err) {
          console.error(`[Refresh Engine] Error refreshing brand data for ${brand}:`, err);
        }
      } else {
        db.notify();
      }
    } finally {
      isSilentUpdating = false;
    }
  },

  // Load and bootstrap Supabase integration async (public tables only)
  initialize: async () => {
    isSilentUpdating = true;
    try {
      initLocalFallback();
      
      // Fast hydration from IndexedDB for zero-egress initial UI render
      try {
        const [cachedUsers, cachedCustomers, cachedLogs, cachedLedger, cachedOrders, cachedAtt, cachedEstimates] = await Promise.all([
          idbStore.get<User[]>('cache_partitions', 'public_users'),
          idbStore.get<Customer[]>('cache_partitions', 'public_customers'),
          idbStore.get<TransactionLog[]>('cache_partitions', 'public_logs'),
          idbStore.get<CustomerLedgerEntry[]>('cache_partitions', 'public_ledger'),
          idbStore.get<OrderRequest[]>('cache_partitions', 'public_orders'),
          idbStore.get<StaffAttendance[]>('cache_partitions', 'public_attendance'),
          idbStore.get<Estimate[]>('cache_partitions', 'public_estimates')
        ]);
        if (cachedUsers && cachedUsers.length > 0) cache.users = cachedUsers;
        if (cachedCustomers && cachedCustomers.length > 0) cache.customers = cachedCustomers;
        if (cachedLogs && cachedLogs.length > 0) cache.transaction_logs = cachedLogs;
        if (cachedLedger && cachedLedger.length > 0) cache.customer_ledger = cachedLedger;
        if (cachedOrders && cachedOrders.length > 0) cache.order_requests = cachedOrders;
        if (cachedAtt && cachedAtt.length > 0) cache.staff_attendance = cachedAtt;
        if (cachedEstimates && cachedEstimates.length > 0) cache.estimates = cachedEstimates;
        if (cachedUsers || cachedCustomers) {
          egressTracker.recordCacheHit();
          db.notify();
        }
      } catch (idbErr) {
        console.warn("[Egress Hydration IDB Warning]:", idbErr);
      }

      // Also read from localStorage fallback if available
      try {
        const localLedger = localStorage.getItem(KEY_LEDGER);
        if (localLedger && cache.customer_ledger.length === 0) {
          cache.customer_ledger = JSON.parse(localLedger).map(scrubRow);
        }
        const localOrders = localStorage.getItem(KEY_ORDER_REQUESTS);
        if (localOrders && cache.order_requests.length === 0) {
          cache.order_requests = JSON.parse(localOrders).map(scrubRow);
        }
        const localAtt = localStorage.getItem(KEY_ATTENDANCE);
        if (localAtt && cache.staff_attendance.length === 0) {
          cache.staff_attendance = JSON.parse(localAtt).map(scrubRow);
        }
        const localHandovers = localStorage.getItem(KEY_DAILY_HANDOVERS);
        if (localHandovers && cache.daily_handovers.length === 0) {
          cache.daily_handovers = JSON.parse(localHandovers).map(scrubRow);
        }
        const localEstimates = localStorage.getItem(KEY_ESTIMATES);
        if (localEstimates && cache.estimates.length === 0) {
          cache.estimates = JSON.parse(localEstimates).map(scrubRow);
        }
      } catch (e) {}

      if (!isSupabaseConfigured || !supabase) {
        connectionStatus = 'failed';
        connectionError = 'VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY are missing. Please add them inside environmental secrets in your workspace configuration settings.';
        db.notify();
        return;
      }

      try {
        console.log("Supabase configured! Fast-bootstrapping public tables and diagnostics in parallel...");
        if (connectionStatus !== 'connected') {
          connectionStatus = 'checking';
        }

        // Execute all independent initialization queries in parallel to maximize login & checkout speed
        const [
          usersRes,
          customersRes,
          logsRes,
          sessionRes,
          curSchRes,
          hInvRes,
          mInvRes,
          ledgerRes,
          ordersRes,
          attRes,
          estimatesRes
        ] = await Promise.all([
          supabase.from('users').select('id, name, email, role, status, created_at, per_day_salary'),
          supabase.from('customers').select('id, customer_name, customer_category, phone, address, starting_balance, starting_balance_type, created_at'),
          supabase.from('transaction_logs').select('id, user_id, user_name, action_type, module_name, description, created_at, old_data, new_data').order('created_at', { ascending: false }).limit(100),
          supabase.auth.getSession(),
          supabase.rpc('current_schema'),
          supabase.schema('hyundai').from('inventory').select('id').limit(1),
          supabase.schema('mahindra').from('inventory').select('id').limit(1),
          supabase.from('customer_ledger').select('*').order('date', { ascending: false }).limit(500),
          supabase.from('order_requests').select('*').order('created_at', { ascending: false }).limit(200),
          supabase.from('staff_attendance').select('*').order('date', { ascending: false }).limit(500),
          supabase.from('estimates').select('*').order('created_at', { ascending: false }).limit(300)
        ]);
        
        const usersData = usersRes.data;
        const usersError = usersRes.error;
        if (usersError) {
          if (usersError.message && (usersError.message.includes('fetch') || usersError.message.includes('Network') || usersError.message.includes('network') || usersError.message.includes('Failed to fetch'))) {
            throw usersError;
          }
          reportSupabaseError('public', 'users', 'select', usersError.message);
        }

        const customersData = customersRes.data;
        const customersError = customersRes.error;
        if (customersError) {
          reportSupabaseError('public', 'customers', 'select', customersError.message);
        }

        const logsData = logsRes.data;
        const logsError = logsRes.error;
        if (logsError) {
          reportSupabaseError('public', 'transaction_logs', 'select', logsError.message);
        }

        cache.users = (usersData || []).map(scrubRow) as User[];
        cache.customers = (customersData || []).map(scrubRow) as Customer[];
        cache.transaction_logs = (logsData || []).map(scrubRow) as TransactionLog[];

        if (ledgerRes.data && ledgerRes.data.length > 0) {
          cache.customer_ledger = ledgerRes.data.map(scrubRow) as CustomerLedgerEntry[];
          idbStore.set('cache_partitions', 'public_ledger', cache.customer_ledger);
        }
        if (ordersRes.data && ordersRes.data.length > 0) {
          cache.order_requests = ordersRes.data.map(scrubRow) as OrderRequest[];
          idbStore.set('cache_partitions', 'public_orders', cache.order_requests);
        }
        if (attRes.data && attRes.data.length > 0) {
          cache.staff_attendance = attRes.data.map(scrubRow) as StaffAttendance[];
          idbStore.set('cache_partitions', 'public_attendance', cache.staff_attendance);
        }
        if (estimatesRes.data && estimatesRes.data.length > 0) {
          cache.estimates = estimatesRes.data.map(scrubRow) as Estimate[];
          idbStore.set('cache_partitions', 'public_estimates', cache.estimates);
        }

        // Asynchronously persist to IndexedDB
        idbStore.set('cache_partitions', 'public_users', cache.users);
        idbStore.set('cache_partitions', 'public_customers', cache.customers);
        idbStore.set('cache_partitions', 'public_logs', cache.transaction_logs);

        // Check live Supabase Auth session from the parallel auth result
        const session = (sessionRes as any).data?.session;
        if (session && session.user) {
          const userEmail = session.user.email;
          diagnosticStats.activeUserEmail = userEmail;
          let profile = cache.users.find(u => u.email.toLowerCase() === userEmail?.toLowerCase());
          
          if (!profile && userEmail) {
            const { data: directProfile } = await supabase
              .from('users')
              .select('*')
              .eq('email', userEmail.toLowerCase())
              .maybeSingle();
            if (directProfile) {
              profile = scrubRow(directProfile) as User;
            }
          }

          const cleanEmail = userEmail ? userEmail.trim().toLowerCase() : '';
          const isAdminEmail = cleanEmail === 'mittalsahab2003@gmail.com' || cleanEmail.includes('admin');

          if (!profile && userEmail) {
            profile = {
              id: session.user.id,
              name: session.user.user_metadata?.full_name || cleanEmail.split('@')[0],
              email: cleanEmail,
              role: isAdminEmail ? 'Admin' : 'Manager',
              status: 'Active',
              created_at: session.user.created_at || new Date().toISOString()
            };
            if (!cache.users.some(u => u.id === profile?.id)) {
              cache.users.push(profile);
            }
            supabase.from('users').upsert(profile).then();
          }

          if (profile) {
            if (isAdminEmail && profile.role === 'Manager') {
              profile.role = 'Admin';
              supabase.from('users').update({ role: 'Admin' }).eq('id', profile.id).then();
            }

            if (profile.status === 'Disabled') {
              await supabase.auth.signOut();
              sessionStorage.removeItem(KEY_ACTIVE_USER);
            } else {
              sessionStorage.setItem(KEY_ACTIVE_USER, JSON.stringify(profile));
            }
          } else {
            await supabase.auth.signOut();
            sessionStorage.removeItem(KEY_ACTIVE_USER);
          }
        } else {
          sessionStorage.removeItem(KEY_ACTIVE_USER);
        }

        // Handle Current Schema RPC result
        const curSch = curSchRes.data;
        const curSchErr = curSchRes.error;
        if (curSchErr) {
          if (curSchErr.message && (curSchErr.message.toLowerCase().includes('could not find the function') || curSchErr.message.toLowerCase().includes('does not exist'))) {
            console.log("⚠️ SUPABASE INFO - public.current_schema() RPC function not defined in SQL yet. Falling back to default public schema.");
            diagnosticStats.currentSchemaResult = "public (Default)";
            diagnosticStats.currentSchemaError = null;
          } else {
            console.warn("[Diagnostic Notice - SELECT current_schema() failed]:", curSchErr.message);
            diagnosticStats.currentSchemaError = curSchErr.message;
            diagnosticStats.currentSchemaResult = null;
          }
        } else {
          console.log("✅ SUPABASE CONSOLE LOG - SELECT current_schema() succeeded:", curSch);
          diagnosticStats.currentSchemaResult = curSch ? String(curSch) : "public (Default)";
          diagnosticStats.currentSchemaError = null;
        }

        // Handle Hyundai Inventory Diagnostic
        const hInvCheck = hInvRes.data;
        const hInvErr = hInvRes.error;
        if (hInvErr) {
          console.warn("⚠️ SUPABASE DIAGNOSTIC INFO - hyundai.inventory query feedback on startup:", hInvErr.message);
          diagnosticStats.hyundaiInventoryError = hInvErr.message;
          diagnosticStats.hyundaiInventoryOk = false;
        } else {
          console.log("✅ SUPABASE CONSOLE LOG - hyundai.inventory query succeeded. Row count:", hInvCheck?.length);
          diagnosticStats.hyundaiInventoryOk = true;
          diagnosticStats.hyundaiInventoryError = null;
        }

        // Handle Mahindra Inventory Diagnostic
        const mInvCheck = mInvRes.data;
        const mInvErr = mInvRes.error;
        if (mInvErr) {
          console.warn("⚠️ SUPABASE DIAGNOSTIC INFO - mahindra.inventory query feedback on startup:", mInvErr.message);
          diagnosticStats.mahindraInventoryError = mInvErr.message;
          diagnosticStats.mahindraInventoryOk = false;
        } else {
          console.log("✅ SUPABASE CONSOLE LOG - mahindra.inventory query succeeded. Row count:", mInvCheck?.length);
          diagnosticStats.mahindraInventoryOk = true;
          diagnosticStats.mahindraInventoryError = null;
        }
        // -------------------------------------------------

        console.log("Supabase public schema initialization success.");
        connectionStatus = 'connected';
        connectionError = null;
        lastPublicFetchTime = Date.now();

        // Subscribe strictly to public schema channel initially
        try {
          if (!subscribedSchemas.has('public')) {
            subscribedSchemas.add('public');
            diagnosticStats.realtimeStatus = 'Checking';
            const publicChannel = supabase.channel('public-realtime');
            publicChannel
              .on('postgres_changes', { event: '*', schema: 'public' }, (payload) => {
                handleRealtimePayload('public', payload);
              })
              .subscribe((status) => {
                console.log(`[Supabase Realtime Status] public schema channel update: ${status}`);
                if (status === 'SUBSCRIBED') {
                  diagnosticStats.realtimeStatus = 'Connected';
                } else if (status === 'CLOSED') {
                  diagnosticStats.realtimeStatus = 'Disabled';
                } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
                  diagnosticStats.realtimeStatus = 'Failed';
                }
                db.notify();
              });
          } else {
            diagnosticStats.realtimeStatus = 'Connected';
          }
        } catch (err: any) {
          console.warn("[Realtime Setup Notice] Supabase Realtime subscription optional connection failed:", err);
          diagnosticStats.realtimeStatus = 'Failed';
        }

        // Lazy load saved active brand on mount if it exists
        const savedBrand = db.getActiveBrand();
        if (savedBrand) {
          db.loadBrandData(savedBrand).catch(err => {
            console.error("Delayed load brand data notice:", err);
          });
        }

        db.notify();
      } catch (err: any) {
        console.error("Failed to sync datasets from Supabase:", err);
        connectionStatus = 'failed';
        connectionError = err.message || "Failed to reach your active Supabase endpoint. Check your VITE_SUPABASE_URL network connection, API variables, or firewall guidelines.";
        db.notify();
      }
    } finally {
      isSilentUpdating = false;
    }
  },

  // Lazy-load a selective brand dynamic data schema partition
  loadBrandData: async (brand: Brand, force: boolean = false) => {
    isSilentUpdating = true;
    try {
      const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
      console.log(`[Schema Select Diagnostic] Schema selected: ${brand}`);
      
      const activeUser = db.getActiveUser();
      console.log(`[User Active Diagnostic] User email requested access: ${activeUser?.email || "No session email"}`);
      diagnosticStats.activeUserEmail = activeUser?.email || null;

      // 0. ZERO-EGRESS HYDRATION: Hydrate active brand immediately from IndexedDB cache if in-memory list is empty
      if (cache[b].inventory.length === 0) {
        try {
          const [cInv, cSales, cSaleItems, cReturns, cPurchases, cPItems, cBulk, cMrp] = await Promise.all([
            idbStore.get<InventoryItem[]>('cache_partitions', `${b}_inventory`),
            idbStore.get<Sale[]>('cache_partitions', `${b}_sales`),
            idbStore.get<SaleItem[]>('cache_partitions', `${b}_sale_items`),
            idbStore.get<ReturnRecord[]>('cache_partitions', `${b}_returns`),
            idbStore.get<Purchase[]>('cache_partitions', `${b}_purchases`),
            idbStore.get<PurchaseItem[]>('cache_partitions', `${b}_purchase_items`),
            idbStore.get<BulkUpdateHistory[]>('cache_partitions', `${b}_bulk`),
            idbStore.get<MRPHistory[]>('cache_partitions', `${b}_mrp`)
          ]);
          if (cInv && cInv.length > 0) cache[b].inventory = cInv;
          if (cSales && cSales.length > 0) cache[b].sales = cSales;
          if (cSaleItems && cSaleItems.length > 0) cache[b].sale_items = cSaleItems;
          if (cReturns && cReturns.length > 0) cache[b].returns = cReturns;
          if (cPurchases && cPurchases.length > 0) cache[b].purchases = cPurchases;
          if (cPItems && cPItems.length > 0) cache[b].purchase_items = cPItems;
          if (cBulk && cBulk.length > 0) cache[b].bulk_update_history = cBulk;
          if (cMrp && cMrp.length > 0) cache[b].mrp_history = cMrp;

          if (cInv && cInv.length > 0) {
            diagnosticStats.inventoryTest = { success: true, error: null };
            if (b === 'hyundai') diagnosticStats.hyundaiInventoryOk = true;
            else diagnosticStats.mahindraInventoryOk = true;
            egressTracker.recordCacheHit();
            db.notify();
          }
        } catch (idbErr) {
          console.warn("[Egress Hydration IDB Error]:", idbErr);
        }
      }

      const now = Date.now();
      const shouldFetchBrand = force || (now - lastBrandFetchTime[b] >= CACHE_STALE_MS);

      if (!shouldFetchBrand) {
        console.log(`[Cache Engine] Using cached brand data for ${brand} (active within 5m)`);
        egressTracker.recordCacheHit();
        
        // Ensure realtime subscription is active for the current brand even if cached
        if (isSupabaseConfigured && supabase) {
          // Unsubscribe from other brand's channel if it exists
          if (activeBrandName && activeBrandName !== b && activeBrandChannel) {
            console.log(`[Realtime Cleanup] Unsubscribing from ${activeBrandName}-realtime channel...`);
            supabase.removeChannel(activeBrandChannel);
            subscribedSchemas.delete(activeBrandName);
            activeBrandChannel = null;
          }
          try {
            if (!subscribedSchemas.has(b)) {
              subscribedSchemas.add(b);
              activeBrandName = b;
              const brandChannel = supabase.channel(`${b}-realtime`);
              activeBrandChannel = brandChannel;
              brandChannel
                .on('postgres_changes', { event: '*', schema: b }, (payload) => {
                  handleRealtimePayload(b, payload);
                })
                .subscribe((status) => {
                  console.log(`[Supabase Realtime Status] Schema ${b} channel update: ${status}`);
                  if (status === 'SUBSCRIBED') {
                    diagnosticStats.realtimeStatus = 'Connected';
                  } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
                    if (diagnosticStats.realtimeStatus !== 'Connected') {
                      diagnosticStats.realtimeStatus = 'Failed';
                    }
                  }
                  db.notify();
                });
            }
          } catch (subErr) {
            console.warn(`[Realtime Optional Setup] Failed to subscribe to brand ${b} schema channel:`, subErr);
          }
        }
        db.notify();
        return;
      }

      if (isSupabaseConfigured && supabase) {
        try {
          // Unsubscribe from other brand's channel if it exists
          if (activeBrandName && activeBrandName !== b && activeBrandChannel) {
            console.log(`[Realtime Cleanup] Unsubscribing from ${activeBrandName}-realtime channel...`);
            supabase.removeChannel(activeBrandChannel);
            subscribedSchemas.delete(activeBrandName);
            activeBrandChannel = null;
          }

          // 1. INVENTORY ACCESS CHECK - EGRESS-OPTIMIZED DELTA SYNC
          console.log(`[Query Diagnostic] Running inventory query for schema: ${b}`);
          
          let bInv: any[] = [];
          let errInv: any = null;
          let deltaSyncSuccess = false;

          const lastSyncTimestamp = await idbStore.get<string>('sync_metadata', `${b}_inventory_synced_at`);

          // Attempt Delta Sync if we already have parts cached in memory or IDB
          if (!force && lastSyncTimestamp && cache[b].inventory.length > 0) {
            const safeDeltaCursor = computeSafeDeltaCursor(lastSyncTimestamp);
            console.log(`[Egress Optimizer] Executing Delta Sync for ${b}.inventory (fetching parts modified after ${safeDeltaCursor})...`);
            try {
              const { data: deltaData, error: deltaErr } = await fetchAllPaginatedPages<any>(
                async (from, to) =>
                  await supabase!
                    .schema(b)
                    .from('inventory')
                    .select('id, part_no, part_name, quantity, hsn, mrp, brand, is_active, archived_at, created_at, updated_at')
                    .gte('updated_at', safeDeltaCursor)
                    .order('id', { ascending: true })
                    .range(from, to),
                1000
              );

              if (!deltaErr && deltaData) {
                deltaSyncSuccess = true;
                if (deltaData.length > 0) {
                  const scrubbedDelta = deltaData.map(scrubRow);
                  cache[b].inventory = mergeRecordsById(cache[b].inventory, scrubbedDelta, true);
                  const estimatedFullBytes = (cache[b].inventory.length || 500) * 220;
                  const deltaBytes = deltaData.length * 220;
                  egressTracker.recordDatabaseDeltaSync(estimatedFullBytes, deltaBytes, deltaData.length, cache[b].inventory.length);
                  console.log(`[Egress Optimizer] Delta sync applied: ${deltaData.length} modified parts. Egress saved: ~${egressTracker.formatBytes(estimatedFullBytes - deltaBytes)}`);
                } else {
                  const estimatedFullBytes = cache[b].inventory.length * 220;
                  egressTracker.recordAvoidedFullFetch(estimatedFullBytes);
                  console.log(`[Egress Optimizer] 0 parts modified since last sync. Full download skipped! Saved: ~${egressTracker.formatBytes(estimatedFullBytes)}`);
                }

                const syncNow = new Date().toISOString();
                idbStore.set('sync_metadata', `${b}_inventory_synced_at`, syncNow);
                idbStore.set('cache_partitions', `${b}_inventory`, cache[b].inventory);
                diagnosticStats.inventoryTest = { success: true, error: null };
                if (b === 'hyundai') {
                  diagnosticStats.hyundaiInventoryOk = true;
                  diagnosticStats.hyundaiInventoryError = null;
                } else {
                  diagnosticStats.mahindraInventoryOk = true;
                  diagnosticStats.mahindraInventoryError = null;
                }
                clearSchemaError(b, 'inventory');
              }
            } catch (deltaExc) {
              console.warn("[Egress Optimizer] Delta sync failed, falling back to full range query:", deltaExc);
            }
          }

          // Fallback to full range download if delta sync was not applicable or failed
          if (!deltaSyncSuccess) {
            try {
              const { count, error: countErr } = await supabase
                .schema(b)
                .from('inventory')
                .select('id', { count: 'exact', head: true });
                
              if (countErr) {
                errInv = countErr;
              } else {
                const totalRows = count || 0;
                console.log(`[Optimized Sync] Found total ${totalRows} parts in '${b}.inventory'. Initiating parallel range downloads...`);
                
                if (totalRows === 0) {
                  bInv = [];
                } else {
                  const pageSize = 1000;
                  const pages = Math.ceil(totalRows / pageSize);
                  const rangePromises = [];
                  
                  for (let i = 0; i < pages; i++) {
                    const from = i * pageSize;
                    const to = (i + 1) * pageSize - 1;
                    rangePromises.push(
                      supabase.schema(b).from('inventory')
                        .select('id, part_no, part_name, quantity, hsn, mrp, brand, is_active, archived_at, created_at, updated_at')
                        .order('id', { ascending: true })
                        .range(from, to)
                    );
                  }
                  
                  const rangeResults = await Promise.all(rangePromises);
                  for (const res of rangeResults) {
                    if (res.error) {
                      errInv = res.error;
                      break;
                    }
                    if (res.data) {
                      bInv = bInv.concat(res.data);
                    }
                  }
                }
              }
            } catch (fetchExc: any) {
              errInv = fetchExc;
            }

            if (errInv) {
              const errMessage = errInv.message || errInv.details || errInv.hint || 'Permission denied for table inventory';
              const category = getErrorCategory(errInv.code, errMessage);
              console.error(`❌ [${category}] Schema: ${b}, Table: inventory, Error: ${errMessage}`, errInv);
              reportSupabaseError(b, 'inventory', 'select', errMessage, errInv.code);
              diagnosticStats.inventoryTest = { success: false, error: errMessage };
              
              if (b === 'hyundai') {
                diagnosticStats.hyundaiInventoryOk = false;
                diagnosticStats.hyundaiInventoryError = errMessage;
              } else {
                diagnosticStats.mahindraInventoryOk = false;
                diagnosticStats.mahindraInventoryError = errMessage;
              }
              if (!cache[b].inventory) cache[b].inventory = [];
            } else {
              console.log(`✅ [Query Result] Schema: ${b}, Table: inventory, Count: ${bInv?.length || 0}`);
              diagnosticStats.inventoryTest = { success: true, error: null };
              
              if (b === 'hyundai') {
                diagnosticStats.hyundaiInventoryOk = true;
                diagnosticStats.hyundaiInventoryError = null;
              } else {
                diagnosticStats.mahindraInventoryOk = true;
                diagnosticStats.mahindraInventoryError = null;
              }
              clearSchemaError(b, 'inventory');
              cache[b].inventory = (bInv || []).map(scrubRow);
              idbStore.set('cache_partitions', `${b}_inventory`, cache[b].inventory);
              idbStore.set('sync_metadata', `${b}_inventory_synced_at`, new Date().toISOString());
            }
          }

          // 2. SALES ACCESS CHECK (Egress bounded query to active working window; select('*') avoids schema-drift failures)
          console.log(`[Query Diagnostic] Running sales select for schema: ${b}`);
          const { data: bSales, error: errSales } = await supabase.schema(b).from('sales')
            .select('*')
            .order('created_at', { ascending: false })
            .limit(250);
          if (errSales) {
            const errMessage = errSales.message || errSales.details || errSales.hint || 'Permission denied for table sales';
            const category = getErrorCategory(errSales.code, errMessage);
            console.error(`❌ [${category}] Schema: ${b}, Table: sales, Error: ${errMessage}`, errSales);
            reportSupabaseError(b, 'sales', 'select', errMessage, errSales.code);
            diagnosticStats.salesTest = { success: false, error: errMessage };
            if (!cache[b].sales) cache[b].sales = [];
          } else {
            console.log(`✅ [Query Result] Schema: ${b}, Table: sales, Count: ${bSales?.length || 0}`);
            diagnosticStats.salesTest = { success: true, error: null };
            clearSchemaError(b, 'sales');
            cache[b].sales = (bSales || []).map(scrubRow);
            idbStore.set('cache_partitions', `${b}_sales`, cache[b].sales);
          }

          // 3. SALE ITEMS ACCESS CHECK (Chunked + paginated so PostgREST 1,000-row limit never truncates recent invoices)
          console.log(`[Query Diagnostic] Running sale_items select for schema: ${b}`);
          const recentSaleIds = (bSales || []).map((s: any) => s.id);
          const { data: bSaleItems, error: errSalesItems } = await fetchChildItemsForParentIds<any>(
            recentSaleIds,
            async (chunk, from, to) =>
              await supabase!
                .schema(b)
                .from('sale_items')
                .select('*')
                .in('sale_id', chunk)
                .order('id', { ascending: true })
                .range(from, to),
            40,
            1000
          );

          if (errSalesItems) {
            const errMessage = errSalesItems.message || errSalesItems.details || errSalesItems.hint || 'Permission denied for table sale_items';
            const category = getErrorCategory(errSalesItems.code, errMessage);
            console.error(`❌ [${category}] Schema: ${b}, Table: sale_items, Error: ${errMessage}`, errSalesItems);
            reportSupabaseError(b, 'sale_items', 'select', errMessage, errSalesItems.code);
            if (!cache[b].sale_items) cache[b].sale_items = [];
          } else {
            console.log(`✅ [Query Result] Schema: ${b}, Table: sale_items, Count: ${bSaleItems?.length || 0}`);
            clearSchemaError(b, 'sale_items');
            cache[b].sale_items = (bSaleItems || []).map(scrubRow);
            idbStore.set('cache_partitions', `${b}_sale_items`, cache[b].sale_items);
          }

          // 4. RETURNS ACCESS CHECK (Egress bounded)
          console.log(`[Query Diagnostic] Running returns select for schema: ${b}`);
          const { data: bReturns, error: errReturns } = await supabase.schema(b).from('returns')
            .select('*')
            .order('return_date', { ascending: false })
            .limit(200);
          if (errReturns) {
            const errMessage = errReturns.message || errReturns.details || errReturns.hint || 'Permission denied for table returns';
            const category = getErrorCategory(errReturns.code, errMessage);
            console.error(`❌ [${category}] Schema: ${b}, Table: returns, Error: ${errMessage}`, errReturns);
            reportSupabaseError(b, 'returns', 'select', errMessage, errReturns.code);
            if (!cache[b].returns) cache[b].returns = [];
          } else {
            console.log(`✅ [Query Result] Schema: ${b}, Table: returns, Count: ${bReturns?.length || 0}`);
            clearSchemaError(b, 'returns');
            cache[b].returns = (bReturns || []).map(scrubRow);
            idbStore.set('cache_partitions', `${b}_returns`, cache[b].returns);
          }

          // 4b. RETURNS DIAGNOSTICS ACCESS CHECK
          console.log(`[Query Diagnostic] Running returns diagnostic select for schema: ${b}`);
          const { error: errReturnsDiag } = await supabase
            .schema(b)
            .from('returns')
            .select('id, return_date')
            .order('return_date', { ascending: false })
            .limit(1);
          if (errReturnsDiag) {
            diagnosticStats.returnsTest = { success: false, error: errReturnsDiag.message };
          } else {
            diagnosticStats.returnsTest = { success: true, error: null };
          }

          // 5. PURCHASES ACCESS CHECK (Egress bounded)
          console.log(`[Query Diagnostic] Running purchases select for schema: ${b}`);
          const { data: bPurchases, error: errPurchases } = await supabase.schema(b).from('purchases')
            .select('*')
            .order('invoice_date', { ascending: false })
            .limit(200);
          if (errPurchases) {
            const errMessage = errPurchases.message || errPurchases.details || errPurchases.hint || 'Permission denied for table purchases';
            const category = getErrorCategory(errPurchases.code, errMessage);
            console.error(`❌ [${category}] Schema: ${b}, Table: purchases, Error: ${errMessage}`, errPurchases);
            reportSupabaseError(b, 'purchases', 'select', errMessage, errPurchases.code);
            diagnosticStats.purchaseTest = { success: false, error: errMessage };
            if (!cache[b].purchases) cache[b].purchases = [];
          } else {
            console.log(`✅ [Query Result] Schema: ${b}, Table: purchases, Count: ${bPurchases?.length || 0}`);
            diagnosticStats.purchaseTest = { success: true, error: null };
            clearSchemaError(b, 'purchases');
            cache[b].purchases = (bPurchases || []).map(scrubRow);
            idbStore.set('cache_partitions', `${b}_purchases`, cache[b].purchases);
          }

          // 6. PURCHASE ITEMS ACCESS CHECK (Chunked + paginated for ALL loaded purchases)
          console.log(`[Query Diagnostic] Running purchase_items select for schema: ${b}`);
          const recentPurchaseIds = (bPurchases || []).map((p: any) => p.id);
          const { data: bPItems, error: errPItems } = await fetchChildItemsForParentIds<any>(
            recentPurchaseIds,
            async (chunk, from, to) =>
              await supabase!
                .schema(b)
                .from('purchase_items')
                .select('*')
                .in('purchase_id', chunk)
                .order('id', { ascending: true })
                .range(from, to),
            40,
            1000
          );

          if (errPItems) {
            const errMessage = errPItems.message || errPItems.details || errPItems.hint || 'Permission denied for table purchase_items';
            const category = getErrorCategory(errPItems.code, errMessage);
            console.error(`❌ [${category}] Schema: ${b}, Table: purchase_items, Error: ${errMessage}`, errPItems);
            reportSupabaseError(b, 'purchase_items', 'select', errMessage, errPItems.code);
            if (!cache[b].purchase_items) cache[b].purchase_items = [];
          } else {
            console.log(`✅ [Query Result] Schema: ${b}, Table: purchase_items, Count: ${bPItems?.length || 0}`);
            clearSchemaError(b, 'purchase_items');
            cache[b].purchase_items = (bPItems || []).map(scrubRow);
            idbStore.set('cache_partitions', `${b}_purchase_items`, cache[b].purchase_items);
          }

          // 7. BULK UPDATE HISTORY ACCESS CHECK (Egress bounded)
          console.log(`[Query Diagnostic] Running bulk_update_history select for schema: ${b}`);
          const { data: bBulk, error: errBulk } = await supabase.schema(b).from('bulk_update_history')
            .select('id, update_type, file_name, total_rows, success_rows, failed_rows, created_by, created_at, can_undo')
            .order('created_at', { ascending: false })
            .limit(50);
          if (errBulk) {
            const errMessage = errBulk.message || errBulk.details || errBulk.hint || 'Permission denied for table bulk_update_history';
            const category = getErrorCategory(errBulk.code, errMessage);
            console.error(`❌ [${category}] Schema: ${b}, Table: bulk_update_history, Error: ${errMessage}`, errBulk);
            reportSupabaseError(b, 'bulk_update_history', 'select', errMessage, errBulk.code);
            diagnosticStats.bulkUpdateHistoryTest = { success: false, error: errMessage };
            if (!cache[b].bulk_update_history) cache[b].bulk_update_history = [];
          } else {
            console.log(`✅ [Query Result] Schema: ${b}, Table: bulk_update_history, Count: ${bBulk?.length || 0}`);
            diagnosticStats.bulkUpdateHistoryTest = { success: true, error: null };
            clearSchemaError(b, 'bulk_update_history');
            cache[b].bulk_update_history = (bBulk || []).map(scrubRow);
            idbStore.set('cache_partitions', `${b}_bulk`, cache[b].bulk_update_history);
          }

          // 8. MRP HISTORY ACCESS CHECK (Egress bounded)
          console.log(`[Query Diagnostic] Running mrp_history select for schema: ${b}`);
          const { data: bMrp, error: errMrp } = await supabase.schema(b).from('mrp_history')
            .select('id, part_no, old_mrp, new_mrp, changed_by, changed_at')
            .order('changed_at', { ascending: false })
            .limit(150);
          if (errMrp) {
            const errMessage = errMrp.message || errMrp.details || errMrp.hint || 'Permission denied for table mrp_history';
            const category = getErrorCategory(errMrp.code, errMessage);
            console.error(`❌ [${category}] Schema: ${b}, Table: mrp_history, Error: ${errMessage}`, errMrp);
            reportSupabaseError(b, 'mrp_history', 'select', errMessage, errMrp.code);
            diagnosticStats.mrpHistoryTest = { success: false, error: errMessage };
            if (!cache[b].mrp_history) cache[b].mrp_history = [];
          } else {
            console.log(`✅ [Query Result] Schema: ${b}, Table: mrp_history, Count: ${bMrp?.length || 0}`);
            diagnosticStats.mrpHistoryTest = { success: true, error: null };
            clearSchemaError(b, 'mrp_history');
            cache[b].mrp_history = (bMrp || []).map(scrubRow);
            idbStore.set('cache_partitions', `${b}_mrp`, cache[b].mrp_history);
          }

          // Subscribing specifically to this active brand's schema channels
          try {
            if (!subscribedSchemas.has(b)) {
              subscribedSchemas.add(b);
              activeBrandName = b;
              const brandChannel = supabase.channel(`${b}-realtime`);
              activeBrandChannel = brandChannel;
              brandChannel
                .on('postgres_changes', { event: '*', schema: b }, (payload) => {
                  handleRealtimePayload(b, payload);
                })
                .subscribe((status) => {
                  console.log(`[Supabase Realtime Status] Schema ${b} channel update: ${status}`);
                  if (status === 'SUBSCRIBED') {
                    diagnosticStats.realtimeStatus = 'Connected';
                  } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
                    if (diagnosticStats.realtimeStatus !== 'Connected') {
                      diagnosticStats.realtimeStatus = 'Failed';
                    }
                  }
                  db.notify();
                });
            }
          } catch (subErr) {
            console.warn(`[Realtime Optional Setup] Failed to subscribe to brand ${b} schema channel:`, subErr);
          }

          console.log(`Lazy-loaded brand schema for ${brand} successfully.`);
          lastBrandFetchTime[b] = now;
          loadedBrands.add(b);
          db.notify();
        } catch (err: any) {
          console.error(`Failed to load dynamic schema partition for ${brand}:`, err);
          throw err;
        }
      } else {
        console.warn(`Offline load brand data invocation blocked for ${brand}.`);
      }
    } finally {
      isSilentUpdating = false;
    }
  },

  // Active Preference Helpers
  getActiveUser: (): User | null => {
    const active = sessionStorage.getItem(KEY_ACTIVE_USER);
    if (active) {
      try {
        return JSON.parse(active);
      } catch {
        return null;
      }
    }
    return null;
  },

  setActiveUser: (user: User | null) => {
    if (user) {
      sessionStorage.setItem(KEY_ACTIVE_USER, JSON.stringify(user));
    } else {
      sessionStorage.removeItem(KEY_ACTIVE_USER);
    }
    db.notify();
  },

  getUsers: (): User[] => {
    return cache.users;
  },

  fetchUsers: async (): Promise<User[]> => {
    if (isSupabaseConfigured && supabase) {
      const { data, error } = await supabase.from('users').select('id, name, email, role, status, created_at');
      if (error) {
        console.error("Failed to fetch users from public.users:", error.message);
        throw error;
      }
      cache.users = (data || []).map(scrubRow) as User[];
      db.notify();
    }
    return cache.users;
  },

  saveUsers: (users: User[]) => {
    cache.users = users;
    if (!isSupabaseConfigured) {
      localStorage.setItem(KEY_USERS, JSON.stringify(users));
    }
    db.notify();
  },

  getActiveBrand: (): Brand | null => {
    const brand = localStorage.getItem(KEY_ACTIVE_BRAND);
    return brand as Brand | null;
  },

  setActiveBrand: (brand: Brand | null) => {
    if (brand) {
      localStorage.setItem(KEY_ACTIVE_BRAND, brand);
    } else {
      localStorage.removeItem(KEY_ACTIVE_BRAND);
    }
    db.notify();
  },

  // Audit Logs
  getLogs: (): TransactionLog[] => {
    return cache.transaction_logs;
  },

  getTransactionLogs: (): TransactionLog[] => {
    return cache.transaction_logs;
  },

  logTransaction: (
    userId: string, userName: string, actionType: string, moduleName: string, 
    description: string, oldData: any = null, newData: any = null
  ) => {
    if (actionType === 'Login') {
      return;
    }
    const newLog: TransactionLog = {
      id: uuid(),
      user_id: userId,
      user_name: userName,
      action_type: actionType,
      module_name: moduleName,
      description,
      old_data: oldData ? (typeof oldData === 'string' ? oldData : JSON.stringify(oldData)) : null,
      new_data: newData ? (typeof newData === 'string' ? newData : JSON.stringify(newData)) : null,
      created_at: new Date().toISOString()
    };
    
    cache.transaction_logs.unshift(newLog);
    if (cache.transaction_logs.length > 500) {
      cache.transaction_logs = cache.transaction_logs.slice(0, 500);
    }

    if (isSupabaseConfigured && supabase) {
      supabase.from('transaction_logs').insert({
        id: newLog.id,
        user_id: newLog.user_id,
        user_name: newLog.user_name,
        action_type: newLog.action_type,
        module_name: newLog.module_name,
        description: newLog.description,
        old_data: oldData ? safeParseJSON(oldData) : null,
        new_data: newData ? safeParseJSON(newData) : null,
        created_at: newLog.created_at
      }).then(({ error }) => {
        if (error) {
          console.error("❌ Failed to insert transaction log in DB:", error.message);
        }
      });
    } else {
      localStorage.setItem(KEY_LOGS, JSON.stringify(cache.transaction_logs));
    }
    db.notify();
  },

  // Operator user settings
  updateUserRole: async (id: string, role: UserRole, currentEditor: User): Promise<void> => {
    let user = cache.users.find(u => u.id === id);
    if (!user) {
      if (currentEditor.id === id) {
        user = { ...currentEditor, role };
        cache.users.push(user);
      }
    }
    if (user) {
      const oldVal = { ...user };
      user.role = role;
      
      if (isSupabaseConfigured && supabase) {
        const { error } = await supabase.from('users').update({ role }).eq('id', id);
        if (error) {
          console.warn("Notice: Database role update encountered RLS/policy constraint:", error.message);
        }
      }
      localStorage.setItem(KEY_USERS, JSON.stringify(cache.users));

      // Keep active session state synchronized
      const active = db.getActiveUser();
      if (active && (active.id === id || active.email.toLowerCase() === user.email.toLowerCase())) {
        db.setActiveUser({ ...active, role });
      }
      
      db.logTransaction(currentEditor.id, currentEditor.name, 'Update Role', 'User Management', `Updated user ${user.name} role to ${role}`, oldVal, user);
      db.notify();
    }
  },

  toggleUserStatus: async (id: string, currentEditor: User): Promise<void> => {
    const user = cache.users.find(u => u.id === id);
    if (user) {
      if (user.id === currentEditor.id) {
        throw new Error("You cannot disable your own account.");
      }
      const oldVal = { ...user };
      user.status = user.status === 'Active' ? 'Disabled' : 'Active';
      
      if (isSupabaseConfigured && supabase) {
        const { error } = await supabase.from('users').update({ status: user.status }).eq('id', id);
        if (error) {
          throw new Error("Failed to update user status on database: " + error.message);
        }
      } else {
        localStorage.setItem(KEY_USERS, JSON.stringify(cache.users));
      }
      
      db.logTransaction(currentEditor.id, currentEditor.name, 'Toggle Status', 'User Management', `Toggled user ${user.name} status to ${user.status}`, oldVal, user);
      db.notify();
    }
  },

  addUser: async (name: string, email: string, role: UserRole, currentEditor: User, customId?: string, password?: string): Promise<User> => {
    const newUser: User = {
      id: customId && customId.trim() ? customId.trim() : uuid(),
      name,
      email,
      role,
      status: 'Active',
      created_at: new Date().toISOString(),
      password: password || ''
    };
    
    if (isSupabaseConfigured && supabase) {
      const dbRow = {
        id: newUser.id,
        name: newUser.name,
        email: newUser.email.toLowerCase(),
        role: newUser.role,
        status: newUser.status,
        created_at: newUser.created_at
      };

      if (password && password.trim()) {
        try {
          const { data, error } = await supabase.auth.signUp({
            email: newUser.email,
            password: password,
          });

          if (error) {
            console.warn("Auto sign up in Supabase Auth failed/skipped:", error.message);
            // Insert user profile into users table
            const { error: insertErr } = await supabase.from('users').insert(dbRow);
            if (insertErr) {
              throw new Error("Failed to insert user profile: " + insertErr.message);
            }
          } else if (data?.user) {
            console.log("Registered operator auth account successfully in Supabase auth:", data);
            newUser.id = data.user.id;
            const dbRowWithAuthId = {
              ...dbRow,
              id: data.user.id
            };
            
            const { error: insertErr } = await supabase.from('users').insert(dbRowWithAuthId);
            if (insertErr) {
              throw new Error("Failed to insert user profile linked to correct ID: " + insertErr.message);
            }
          } else {
            const { error: insertErr } = await supabase.from('users').insert(dbRow);
            if (insertErr) {
              throw new Error("Failed to insert user profile: " + insertErr.message);
            }
          }
        } catch (authErr: any) {
          console.error("Auth sign up exception occurred:", authErr);
          const { error: insertErr } = await supabase.from('users').insert(dbRow);
          if (insertErr) {
            throw new Error("Failed to insert user profile: " + insertErr.message);
          }
        }
      } else {
        const { error: insertErr } = await supabase.from('users').insert(dbRow);
        if (insertErr) {
          throw new Error("Failed to insert user profile: " + insertErr.message);
        }
      }

      // Re-query users to ensure we have the absolute latest committed entries globally
      const { data: latestUsers, error: fetchErr } = await supabase.from('users').select('id, name, email, role, status, created_at');
      if (!fetchErr && latestUsers) {
        cache.users = latestUsers.map(scrubRow) as User[];
      } else {
        // Fallback: manually push/update current user in state cache
        const existIdx = cache.users.findIndex(u => u.id === newUser.id || u.email.toLowerCase() === newUser.email.toLowerCase());
        if (existIdx > -1) {
          cache.users[existIdx] = newUser;
        } else {
          cache.users.push(newUser);
        }
      }
    } else {
      cache.users.push(newUser);
    }
    
    localStorage.setItem(KEY_USERS, JSON.stringify(cache.users));
    
    db.logTransaction(currentEditor.id, currentEditor.name, 'Create User', 'User Management', `Created new user ${name} with ID ${newUser.id} and role ${role}`, null, newUser);
    db.notify();
    return newUser;
  },

  // Customer & Khatabook Ledger
  getCustomers: (): Customer[] => {
    return cache.customers;
  },

  addCustomer: async (
    name: string, 
    category: CustomerCategory, 
    phone?: string,
    address?: string,
    startingBalance: number = 0,
    startingBalanceType: 'To Receive' | 'To Give' = 'To Receive',
    user?: User,
    notes?: string
  ): Promise<Customer> => {
    const activeUser = user || db.getActiveUser();
    const userId = activeUser ? activeUser.id : 'system';
    const userName = activeUser ? activeUser.name : 'System';

    // Normalize opening balance (can be supplied as positive or negative number, or via type)
    let rawBal = Number(startingBalance) || 0;
    let resolvedType: 'To Receive' | 'To Give' = startingBalanceType || 'To Receive';
    if (rawBal < 0) {
      resolvedType = 'To Give';
    }
    const numericBal = Math.abs(rawBal);
    const isDebit = resolvedType === 'To Receive';
    const signedCurrentBal = isDebit ? numericBal : -numericBal;

    const newCust: Customer = {
      id: uuid(),
      customer_name: name.trim(),
      customer_category: category,
      phone: phone?.trim() || '',
      address: address?.trim() || '',
      starting_balance: numericBal,
      starting_balance_type: resolvedType,
      current_balance: signedCurrentBal,
      created_at: new Date().toISOString()
    };
    cache.customers.unshift(newCust);
    
    if (isSupabaseConfigured && supabase) {
      const { error } = await supabase.from('customers').insert({
        id: newCust.id,
        customer_name: newCust.customer_name,
        customer_category: newCust.customer_category,
        phone: newCust.phone,
        address: newCust.address,
        starting_balance: newCust.starting_balance,
        starting_balance_type: newCust.starting_balance_type,
        created_at: newCust.created_at
      });
      if (error) {
        console.error("❌ Error inserting customer into Supabase:", error);
      }
    } else {
      localStorage.setItem(KEY_CUSTOMERS, JSON.stringify(cache.customers));
    }

    // If starting balance is provided, automatically record a Starting Balance entry in customer_ledger
    if (numericBal > 0) {
      const ledgerEntry: CustomerLedgerEntry = {
        id: uuid(),
        customer_id: newCust.id,
        customer_name: newCust.customer_name,
        brand: 'Hyundai',
        date: newCust.created_at,
        entry_type: 'Starting Balance',
        reference_no: 'START-BAL',
        debit: isDebit ? numericBal : 0,
        credit: isDebit ? 0 : numericBal,
        balance: signedCurrentBal,
        notes: notes?.trim() || `Opening balance (${isDebit ? 'Customer Owes / Debit' : 'Advance Credit / To Give'})`,
        created_by: userName,
        created_at: newCust.created_at
      };
      cache.customer_ledger.unshift(ledgerEntry);
      if (isSupabaseConfigured && supabase) {
        supabase.from('customer_ledger').insert(ledgerEntry).then();
      } else {
        localStorage.setItem(KEY_LEDGER, JSON.stringify(cache.customer_ledger));
      }
    }
    
    db.logTransaction(userId, userName, 'Create Customer', 'Customer Ledger', `Created customer ${name} (${category}) with opening balance ${isDebit ? '+' : '-'}₹${numericBal} (${resolvedType})`, null, newCust);
    db.notify();
    return newCust;
  },

  updateCustomerStartingBalance: async (
    customerId: string,
    balance: number,
    type: 'To Receive' | 'To Give',
    user: User,
    notes?: string
  ): Promise<void> => {
    const cust = cache.customers.find(c => c.id === customerId);
    if (!cust) throw new Error("Customer not found");

    let rawBal = Number(balance) || 0;
    let resolvedType = type || 'To Receive';
    if (rawBal < 0) {
      resolvedType = 'To Give';
    }
    const numericBal = Math.abs(rawBal);
    const isDebit = resolvedType === 'To Receive';
    const signedCurrentBal = isDebit ? numericBal : -numericBal;

    const oldBalance = cust.starting_balance;
    const oldType = cust.starting_balance_type;
    cust.starting_balance = numericBal;
    cust.starting_balance_type = resolvedType;
    cust.current_balance = signedCurrentBal;

    if (isSupabaseConfigured && supabase) {
      await supabase.from('customers').update({
        starting_balance: numericBal,
        starting_balance_type: resolvedType
      }).eq('id', customerId);
    } else {
      localStorage.setItem(KEY_CUSTOMERS, JSON.stringify(cache.customers));
    }

    // Also update or add the starting balance ledger entry
    const existingStartEntry = cache.customer_ledger.find(e => e.customer_id === customerId && e.entry_type === 'Starting Balance');
    if (existingStartEntry) {
      existingStartEntry.debit = isDebit ? numericBal : 0;
      existingStartEntry.credit = isDebit ? 0 : numericBal;
      existingStartEntry.balance = signedCurrentBal;
      existingStartEntry.notes = notes?.trim() || `Updated opening balance (${resolvedType})`;
      if (isSupabaseConfigured && supabase) {
        supabase.from('customer_ledger').update(existingStartEntry).eq('id', existingStartEntry.id).then();
      }
    } else if (numericBal > 0) {
      const newEntry: CustomerLedgerEntry = {
        id: uuid(),
        customer_id: cust.id,
        customer_name: cust.customer_name,
        brand: 'Hyundai',
        date: new Date().toISOString(),
        entry_type: 'Starting Balance',
        reference_no: 'START-BAL',
        debit: isDebit ? numericBal : 0,
        credit: isDebit ? 0 : numericBal,
        balance: signedCurrentBal,
        notes: notes?.trim() || `Opening balance record (${resolvedType})`,
        created_by: user.name,
        created_at: new Date().toISOString()
      };
      cache.customer_ledger.unshift(newEntry);
      if (isSupabaseConfigured && supabase) {
        supabase.from('customer_ledger').insert(newEntry).then();
      }
    }
    localStorage.setItem(KEY_LEDGER, JSON.stringify(cache.customer_ledger));
    db.logTransaction(user.id, user.name, 'Update Customer Balance', 'Customer Ledger', `Updated starting balance for ${cust.customer_name} from ₹${oldBalance} (${oldType}) to ${isDebit ? '+' : '-'}₹${numericBal} (${resolvedType})`, null, cust);
    db.notify();
  },

  // Khatabook Ledger Entries
  getCustomerLedger: (customerId?: string): CustomerLedgerEntry[] => {
    if (customerId) {
      return cache.customer_ledger.filter(e => e.customer_id === customerId);
    }
    return cache.customer_ledger;
  },

  addCustomerLedgerEntry: async (
    entry: Omit<CustomerLedgerEntry, 'id' | 'created_at'>,
    user?: User
  ): Promise<CustomerLedgerEntry> => {
    const activeUser = user || db.getActiveUser();
    const userId = activeUser ? activeUser.id : 'system';
    const userName = activeUser ? activeUser.name : (entry.created_by || 'System');

    const newEntry: CustomerLedgerEntry = {
      ...entry,
      id: uuid(),
      created_by: userName,
      created_at: new Date().toISOString()
    };
    cache.customer_ledger.unshift(newEntry);

    if (isSupabaseConfigured && supabase) {
      const { error } = await supabase.from('customer_ledger').insert(newEntry);
      if (error) {
        console.error("❌ Error inserting ledger entry into Supabase:", error);
      }
    } else {
      localStorage.setItem(KEY_LEDGER, JSON.stringify(cache.customer_ledger));
    }

    db.logTransaction(
      userId,
      userName,
      'Ledger Entry',
      'Customer Ledger',
      `Recorded ${entry.entry_type} for ${entry.customer_name} (Debit: ₹${entry.debit || 0}, Credit: ₹${entry.credit || 0})`,
      null,
      newEntry
    );

    db.notify();
    return newEntry;
  },

  recordCustomerPayment: async (
    customerId: string,
    amount: number,
    paymentMode: string,
    notes: string,
    user: User,
    brand: Brand = 'Hyundai'
  ): Promise<CustomerLedgerEntry> => {
    const cust = cache.customers.find(c => c.id === customerId);
    const custName = cust ? cust.customer_name : 'Unknown Customer';

    const entry: CustomerLedgerEntry = {
      id: uuid(),
      customer_id: customerId,
      customer_name: custName,
      brand,
      date: new Date().toISOString(),
      entry_type: 'Payment Received',
      reference_no: `PAY-${Date.now().toString().slice(-6)}`,
      debit: 0,
      credit: amount,
      balance: 0,
      payment_mode: paymentMode,
      notes: notes || `Direct Payment Received via ${paymentMode}`,
      created_by: user.name,
      created_at: new Date().toISOString()
    };

    cache.customer_ledger.unshift(entry);

    if (isSupabaseConfigured && supabase) {
      const { error } = await supabase.from('customer_ledger').insert(entry);
      if (error) console.error("❌ Error recording customer payment in Supabase:", error);
    } else {
      localStorage.setItem(KEY_LEDGER, JSON.stringify(cache.customer_ledger));
    }

    db.logTransaction(user.id, user.name, 'Customer Payment', 'Customer Ledger', `Recorded payment of ₹${amount} for ${custName} via ${paymentMode}`, null, entry);
    db.notify();
    return entry;
  },

  // Order Requests (Manager creates, Owner accepts without changing inventory)
  getOrderRequests: (brand?: Brand): OrderRequest[] => {
    if (cache.order_requests.length === 0) {
      const local = typeof window !== 'undefined' ? localStorage.getItem(KEY_ORDER_REQUESTS) : null;
      if (local) {
        try { cache.order_requests = JSON.parse(local).map(scrubRow); } catch (e) {}
      }
      if (cache.order_requests.length === 0) {
        cache.order_requests = getInitialOrderRequests();
        try {
          localStorage.setItem(KEY_ORDER_REQUESTS, JSON.stringify(cache.order_requests));
        } catch (e) {}
      }
    }
    if (brand) {
      return cache.order_requests.filter(r => r.brand === brand);
    }
    return cache.order_requests;
  },

  createOrderRequest: async (
    req: Omit<OrderRequest, 'id' | 'created_at' | 'updated_at' | 'status' | 'requested_by' | 'manager_id'>,
    user: User
  ): Promise<OrderRequest> => {
    const now = new Date().toISOString();
    const newReq: OrderRequest = {
      ...req,
      id: uuid(),
      status: 'Pending',
      requested_by: user.name,
      requested_by_role: user.role,
      manager_id: user.id,
      created_at: now,
      updated_at: now
    };

    cache.order_requests.unshift(newReq);

    if (isSupabaseConfigured && supabase) {
      const { error } = await supabase.from('order_requests').insert(newReq);
      if (error) console.error("❌ Error inserting order request into Supabase:", error);
    } else {
      localStorage.setItem(KEY_ORDER_REQUESTS, JSON.stringify(cache.order_requests));
    }

    db.logTransaction(user.id, user.name, 'Order Request', 'Orders', `Created order request for ${req.quantity}x ${req.part_no} (${req.part_name}) [${req.brand}]`, null, newReq);
    db.notify();
    return newReq;
  },

  updateOrderRequestStatus: async (
    id: string,
    status: OrderRequest['status'],
    user: User,
    actionNotes?: string
  ): Promise<void> => {
    const req = cache.order_requests.find(r => r.id === id);
    if (!req) throw new Error("Order request not found");

    const oldStatus = req.status;
    req.status = status;
    req.accepted_by = user.name;
    req.action_notes = actionNotes || (status === 'Accepted' ? 'Approved by Owner' : (status === 'Ordered' ? 'Placed with Dealer' : 'Rejected by Owner'));
    req.updated_at = new Date().toISOString();

    if (isSupabaseConfigured && supabase) {
      await supabase.from('order_requests').update({
        status: req.status,
        accepted_by: req.accepted_by,
        action_notes: req.action_notes,
        updated_at: req.updated_at
      }).eq('id', id);
    } else {
      localStorage.setItem(KEY_ORDER_REQUESTS, JSON.stringify(cache.order_requests));
    }

    db.logTransaction(user.id, user.name, 'Update Order Status', 'Orders', `Updated order request ${req.part_no} from ${oldStatus} to ${status}`, { status: oldStatus }, { status, accepted_by: user.name, notes: actionNotes });
    db.notify();
  },

  updateBatchOrderRequestStatus: async (
    ids: string[],
    status: OrderRequest['status'],
    user: User,
    actionNotes?: string
  ): Promise<number> => {
    if (!ids || ids.length === 0) return 0;
    const now = new Date().toISOString();
    const updatedReqs: OrderRequest[] = [];

    cache.order_requests.forEach(req => {
      if (ids.includes(req.id)) {
        req.status = status;
        req.accepted_by = user.name;
        req.action_notes = actionNotes || (status === 'Accepted' ? 'Approved in Bulk by Owner' : `Bulk status updated to ${status}`);
        req.updated_at = now;
        updatedReqs.push(req);
      }
    });

    if (isSupabaseConfigured && supabase) {
      const defaultNote = actionNotes || (status === 'Accepted' ? 'Approved in Bulk by Owner' : `Bulk status updated to ${status}`);
      await supabase.from('order_requests').update({
        status,
        accepted_by: user.name,
        action_notes: defaultNote,
        updated_at: now
      }).in('id', ids);
    } else {
      localStorage.setItem(KEY_ORDER_REQUESTS, JSON.stringify(cache.order_requests));
    }

    db.logTransaction(
      user.id, 
      user.name, 
      'Batch Update Order Status', 
      'Orders', 
      `Bulk updated ${updatedReqs.length} order requests to status: ${status}`, 
      null, 
      { count: updatedReqs.length, status, ids }
    );
    db.notify();
    return updatedReqs.length;
  },

  deleteOrderRequest: async (
    id: string,
    user: User
  ): Promise<boolean> => {
    const idx = cache.order_requests.findIndex(r => r.id === id);
    if (idx === -1) return false;
    const deleted = cache.order_requests[idx];
    cache.order_requests.splice(idx, 1);

    if (isSupabaseConfigured && supabase) {
      const { error } = await supabase.from('order_requests').delete().eq('id', id);
      if (error) console.error("❌ Error deleting order request from Supabase:", error);
    } else {
      localStorage.setItem(KEY_ORDER_REQUESTS, JSON.stringify(cache.order_requests));
    }

    db.logTransaction(
      user.id,
      user.name,
      'Delete Order Request',
      'Orders',
      `Deleted order request for ${deleted.quantity}x ${deleted.part_no} (${deleted.part_name}) [${deleted.brand}]`,
      deleted,
      null
    );
    db.notify();
    return true;
  },

  deleteBatchOrderRequests: async (
    ids: string[],
    user: User
  ): Promise<number> => {
    if (!ids || ids.length === 0) return 0;
    const idSet = new Set(ids);
    const deletedReqs: OrderRequest[] = [];

    cache.order_requests = cache.order_requests.filter(r => {
      if (idSet.has(r.id)) {
        deletedReqs.push(r);
        return false;
      }
      return true;
    });

    if (isSupabaseConfigured && supabase) {
      const { error } = await supabase.from('order_requests').delete().in('id', ids);
      if (error) console.error("❌ Error batch deleting order requests from Supabase:", error);
    } else {
      localStorage.setItem(KEY_ORDER_REQUESTS, JSON.stringify(cache.order_requests));
    }

    db.logTransaction(
      user.id,
      user.name,
      'Batch Delete Order Requests',
      'Orders',
      `Deleted ${deletedReqs.length} order requests in bulk`,
      deletedReqs,
      null
    );
    db.notify();
    return deletedReqs.length;
  },

  // Staff Attendance & Monthly Salary System
  getAttendance: (month?: string, userId?: string): StaffAttendance[] => {
    let list = cache.staff_attendance;
    if (userId) {
      list = list.filter(a => a.user_id === userId);
    }
    if (month) {
      // month formatted as 'YYYY-MM'
      list = list.filter(a => a.date.startsWith(month));
    }
    return list;
  },

  markAttendance: async (
    record: Omit<StaffAttendance, 'id' | 'created_at'>,
    user: User
  ): Promise<StaffAttendance> => {
    const existingIdx = cache.staff_attendance.findIndex(a => a.user_id === record.user_id && a.date === record.date);
    let item: StaffAttendance;

    // Calculate earned salary for this day based on status
    let multiplier = 1.0;
    if (record.status === 'Absent') multiplier = 0.0;
    else if (record.status === 'Half Day') multiplier = 0.5;
    else if (record.status === 'Paid Leave') multiplier = 1.0;
    else if (record.status === 'Present') multiplier = 1.0;

    const salaryEarned = record.per_day_salary * multiplier;

    if (existingIdx > -1) {
      item = {
        ...cache.staff_attendance[existingIdx],
        status: record.status,
        per_day_salary: record.per_day_salary,
        salary_earned: salaryEarned,
        notes: record.notes,
        marked_by: user.name
      };
      cache.staff_attendance[existingIdx] = item;
      if (isSupabaseConfigured && supabase) {
        supabase.from('staff_attendance').update(item).eq('id', item.id).then();
      }
    } else {
      item = {
        ...record,
        id: uuid(),
        salary_earned: salaryEarned,
        marked_by: user.name,
        created_at: new Date().toISOString()
      };
      cache.staff_attendance.unshift(item);
      if (isSupabaseConfigured && supabase) {
        supabase.from('staff_attendance').insert(item).then();
      }
    }

    localStorage.setItem(KEY_ATTENDANCE, JSON.stringify(cache.staff_attendance));
    db.logTransaction(user.id, user.name, 'Mark Attendance', 'Attendance', `Marked ${record.user_name} as ${record.status} on ${record.date} (₹${salaryEarned})`, null, item);
    db.notify();
    return item;
  },

  updateStaffSalary: async (userId: string, perDaySalary: number, user: User): Promise<void> => {
    const staff = cache.users.find(u => u.id === userId);
    if (!staff) throw new Error("Staff user not found");
    const oldSalary = staff.per_day_salary || 600;
    staff.per_day_salary = perDaySalary;

    if (isSupabaseConfigured && supabase) {
      await supabase.from('users').update({ per_day_salary: perDaySalary }).eq('id', userId);
    } else {
      localStorage.setItem(KEY_USERS, JSON.stringify(cache.users));
    }

    db.logTransaction(user.id, user.name, 'Update Staff Salary', 'Attendance', `Updated daily salary rate for ${staff.name} from ₹${oldSalary} to ₹${perDaySalary}/day`, null, { userId, perDaySalary });
    db.notify();
  },

  // Daily Cash Handover & Reconcile methods
  getDailyHandovers: (brand?: Brand): DailyCashHandover[] => {
    if (!brand) return cache.daily_handovers;
    return cache.daily_handovers.filter(h => h.brand.toLowerCase() === brand.toLowerCase());
  },

  saveDailyHandover: async (handoverData: Omit<DailyCashHandover, 'id' | 'created_at'>, user: User): Promise<DailyCashHandover> => {
    const newHandover: DailyCashHandover = {
      ...handoverData,
      id: uuid(),
      created_at: new Date().toISOString()
    };
    const existingIdx = cache.daily_handovers.findIndex(
      h => h.brand.toLowerCase() === handoverData.brand.toLowerCase() && h.date === handoverData.date
    );
    if (existingIdx > -1) {
      cache.daily_handovers[existingIdx] = newHandover;
    } else {
      cache.daily_handovers.unshift(newHandover);
    }
    localStorage.setItem(KEY_DAILY_HANDOVERS, JSON.stringify(cache.daily_handovers));
    db.logTransaction(
      user.id,
      user.name,
      'Cash Handover Reconcile',
      'Sales',
      `Daily cash handover submitted for ${handoverData.brand} on ${handoverData.date}: Expected ₹${handoverData.expected_cash}, Actual ₹${handoverData.actual_cash}, Diff ₹${handoverData.discrepancy} (${handoverData.status})`,
      null,
      newHandover
    );
    db.notify();
    return newHandover;
  },

  verifyDailyHandover: async (id: string, user: User): Promise<void> => {
    const idx = cache.daily_handovers.findIndex(h => h.id === id);
    if (idx === -1) throw new Error("Handover record not found");
    cache.daily_handovers[idx].verified_by_owner = true;
    cache.daily_handovers[idx].verified_at = new Date().toISOString();
    cache.daily_handovers[idx].verified_by_name = user.name;
    localStorage.setItem(KEY_DAILY_HANDOVERS, JSON.stringify(cache.daily_handovers));
    db.logTransaction(
      user.id,
      user.name,
      'Verify Cash Handover',
      'Sales',
      `Owner verified daily cash handover for ${cache.daily_handovers[idx].brand} on ${cache.daily_handovers[idx].date}`,
      null,
      cache.daily_handovers[idx]
    );
    db.notify();
  },

  getOwnerPhone: (): string => {
    try {
      return localStorage.getItem(KEY_OWNER_WHATSAPP_PHONE) || '';
    } catch (_) {
      return '';
    }
  },

  setOwnerPhone: (phone: string): void => {
    try {
      localStorage.setItem(KEY_OWNER_WHATSAPP_PHONE, phone.trim());
      db.notify();
    } catch (_) {}
  },

  // Inventory lists (always return fresh array reference so React state updates reliably)
  getInventory: (brand: Brand, includeArchived: boolean = false): InventoryItem[] => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    if (includeArchived) {
      return [...(cache[b].inventory || [])];
    }
    return (cache[b].inventory || []).filter(item => item.is_active !== false);
  },

  saveInventory: (brand: Brand, items: InventoryItem[]) => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    cache[b].inventory = items;
    if (!isSupabaseConfigured) {
      localStorage.setItem(`sparezy_schema_${b}_inventory`, JSON.stringify(items));
    }
    db.notify();
  },

  addOrUpdateInventoryPart: (brand: Brand, part: Partial<InventoryItem>, user: User) => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    const list = cache[b].inventory;
    const existingIdx = list.findIndex(item => item.part_no.trim().toLowerCase() === part.part_no?.trim().toLowerCase());
    
    if (existingIdx > -1) {
      const oldItem = { ...list[existingIdx] };
      const updated: InventoryItem = {
        ...list[existingIdx],
        part_name: part.part_name ?? list[existingIdx].part_name,
        hsn: part.hsn ?? list[existingIdx].hsn,
        // MRP can strictly only be updated by the MRP update tool in the bulk update system
        mrp: list[existingIdx].mrp,
        quantity: part.quantity ?? list[existingIdx].quantity,
        is_active: part.is_active ?? list[existingIdx].is_active,
        archived_at: part.is_active === false ? new Date().toISOString() : null,
        updated_at: new Date().toISOString()
      };
      
      if (part.quantity !== undefined && part.quantity > oldItem.quantity && !oldItem.is_active) {
        updated.is_active = true;
        updated.archived_at = null;
      }
      
      list[existingIdx] = updated;
      
      if (isSupabaseConfigured && supabase) {
        supabase.schema(b).from('inventory').update({
          part_name: updated.part_name,
          hsn: updated.hsn,
          quantity: updated.quantity,
          is_active: updated.is_active,
          archived_at: updated.archived_at,
          updated_at: updated.updated_at
        }).eq('id', updated.id).then();
      } else {
        localStorage.setItem(`sparezy_schema_${b}_inventory`, JSON.stringify(list));
      }
      idbStore.set('cache_partitions', `${b}_inventory`, list);
      
      db.logTransaction(user.id, user.name, 'Edit Inventory', 'Inventory', `Manual update of part ${part.part_no}`, oldItem, updated);
      
      db.notify();
      return updated;
    } else {
      const newItem: InventoryItem = {
        id: uuid(),
        part_no: part.part_no || '',
        part_name: part.part_name || 'Unnamed Part',
        quantity: part.quantity ?? 0,
        hsn: part.hsn ?? '',
        mrp: part.mrp ?? 0,
        brand,
        is_active: true,
        archived_at: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      list.push(newItem);
      
      if (isSupabaseConfigured && supabase) {
        supabase.schema(b).from('inventory').insert(newItem).then();
      } else {
        localStorage.setItem(`sparezy_schema_${b}_inventory`, JSON.stringify(list));
      }
      
      db.logTransaction(user.id, user.name, 'Create Inventory', 'Inventory', `Manual creation of part ${part.part_no}`, null, newItem);
      db.notify();
      return newItem;
    }
  },

  archiveParts: (brand: Brand, ids: string[], isArchive: boolean, user: User) => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    const list = cache[b].inventory;
    const updatedItems: InventoryItem[] = [];
    const oldItems: InventoryItem[] = [];
    
    const idSet = new Set(ids);
    const archivedStr = isArchive ? new Date().toISOString() : null;
    const updatedStr = new Date().toISOString();
    const isActiveVal = !isArchive;

    list.forEach((item, idx) => {
      if (idSet.has(item.id)) {
        oldItems.push({ ...item });
        list[idx].is_active = isActiveVal;
        list[idx].archived_at = archivedStr;
        list[idx].updated_at = updatedStr;
        updatedItems.push(list[idx]);
      }
    });

    if (isSupabaseConfigured && supabase) {
      // Chunk bulk updates of IDs to stay perfectly within PostgreSQL bounds (chunk size of 200 as requested for standard user selection)
      const chunkSize = 200;
      for (let i = 0; i < ids.length; i += chunkSize) {
        const chunk = ids.slice(i, i + chunkSize);
        (async () => {
          try {
            const { error } = await supabase.schema(b).from('inventory').update({
              is_active: isActiveVal,
              archived_at: archivedStr,
              updated_at: updatedStr
            }).in('id', chunk);
            if (error) {
              console.error(`Bulk database archive/unarchive notice:`, error.message);
              reportSupabaseError(b, 'inventory', 'update', error.message);
            }
          } catch (err: any) {
            console.error(`Bulk database archive/unarchive network notice:`, err?.message || err);
            reportSupabaseError(b, 'inventory', 'update', err?.message || String(err));
          }
        })();
      }
    } else {
      localStorage.setItem(`sparezy_schema_${b}_inventory`, JSON.stringify(list));
    }
    
    db.logTransaction(
      user.id, user.name, 
      isArchive ? 'Archive Parts' : 'Unarchive Parts', 
      'Inventory', 
      `${isArchive ? 'Archived' : 'Unarchived'} ${ids.length} parts in ${brand} inventory`, 
      oldItems, 
      updatedItems
    );
    db.notify();
  },

  deleteInventoryPart: (brand: Brand, partId: string, user: User) => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    const list = cache[b].inventory;
    const existingIdx = list.findIndex(item => item.id === partId);
    
    if (existingIdx > -1) {
      const deletedItem = { ...list[existingIdx] };
      list.splice(existingIdx, 1);
      
      if (isSupabaseConfigured && supabase) {
        supabase.schema(b).from('inventory').delete().eq('id', partId).then(({ error }) => {
          if (error) {
            console.error(`Database deletion notice of part ID ${partId}:`, error.message);
            reportSupabaseError(b, "inventory", "delete", error.message);
          }
        });
      } else {
        localStorage.setItem(`sparezy_schema_${b}_inventory`, JSON.stringify(list));
      }
      
      db.logTransaction(
        user.id, user.name, 
        'Delete Part', 
        'Inventory', 
        `Deleted part ${deletedItem.part_no} ("${deletedItem.part_name}") from ${brand} inventory`, 
        deletedItem, 
        null
      );
      db.notify();
      return deletedItem;
    }
    return null;
  },

  getPartEditHistory: (brand: Brand, partNo: string): PartInventoryEdit[] => {
    if (!partNo) return [];
    const targetNo = partNo.trim().toLowerCase();
    const b = brand.toLowerCase();
    const logs = cache.transaction_logs || [];
    const results: PartInventoryEdit[] = [];

    logs.forEach(log => {
      if (log.module_name !== 'Inventory') return;

      const desc = (log.description || '').toLowerCase();
      let oldData: any = null;
      let newData: any = null;
      try {
        oldData = log.old_data ? (typeof log.old_data === 'string' ? JSON.parse(log.old_data) : log.old_data) : null;
      } catch (e) {
        oldData = null;
      }
      try {
        newData = log.new_data ? (typeof log.new_data === 'string' ? JSON.parse(log.new_data) : log.new_data) : null;
      } catch (e) {
        newData = null;
      }

      // Check if this log relates to the part
      let matched = false;
      let action: 'edit' | 'create' | 'delete' | 'archive' | 'unarchive' = 'edit';
      let summary = log.description;

      if (log.action_type === 'Edit Inventory') {
        const oldNo = (oldData?.part_no || '').trim().toLowerCase();
        const newNo = (newData?.part_no || '').trim().toLowerCase();
        if (oldNo === targetNo || newNo === targetNo || desc.includes(`part ${targetNo}`)) {
          matched = true;
          action = 'edit';
          const changes: string[] = [];
          if (oldData?.quantity !== undefined && newData?.quantity !== undefined && oldData.quantity !== newData.quantity) {
            changes.push(`Stock: ${oldData.quantity} → ${newData.quantity} units (${newData.quantity >= oldData.quantity ? '+' : ''}${newData.quantity - oldData.quantity})`);
          }
          if (oldData?.part_name !== undefined && newData?.part_name !== undefined && oldData.part_name !== newData.part_name) {
            changes.push(`Name: "${oldData.part_name}" → "${newData.part_name}"`);
          }
          if (oldData?.hsn !== undefined && newData?.hsn !== undefined && oldData.hsn !== newData.hsn) {
            changes.push(`HSN: "${oldData.hsn || 'None'}" → "${newData.hsn || 'None'}"`);
          }
          if (oldData?.mrp !== undefined && newData?.mrp !== undefined && oldData.mrp !== newData.mrp) {
            changes.push(`MRP: ₹${oldData.mrp} → ₹${newData.mrp}`);
          }
          if (oldData?.is_active !== undefined && newData?.is_active !== undefined && oldData.is_active !== newData.is_active) {
            changes.push(`Status: ${oldData.is_active ? 'Active' : 'Archived'} → ${newData.is_active ? 'Active' : 'Archived'}`);
          }
          summary = changes.length > 0 ? changes.join(' | ') : log.description;
        }
      } else if (log.action_type === 'Create Inventory') {
        const itemNo = (newData?.part_no || '').trim().toLowerCase();
        if (itemNo === targetNo || desc.includes(`part ${targetNo}`)) {
          matched = true;
          action = 'create';
          summary = `Part Created in Master (Stock: ${newData?.quantity ?? 0} units, MRP: ₹${newData?.mrp ?? 0})`;
        }
      } else if (log.action_type === 'Delete Part') {
        const itemNo = (oldData?.part_no || '').trim().toLowerCase();
        if (itemNo === targetNo || desc.includes(`part ${targetNo}`)) {
          matched = true;
          action = 'delete';
          summary = `Part Deleted from Inventory by Owner`;
        }
      } else if (log.action_type === 'Archive Parts' || log.action_type === 'Unarchive Parts') {
        const isArch = log.action_type === 'Archive Parts';
        action = isArch ? 'archive' : 'unarchive';
        // old_data and new_data might be arrays of items
        if (Array.isArray(oldData)) {
          const found = oldData.find((it: any) => (it?.part_no || '').trim().toLowerCase() === targetNo);
          if (found) {
            matched = true;
            summary = isArch ? 'Part Archived (Hidden from billing)' : 'Part Unarchived (Restored to active)';
          }
        } else if (desc.includes(targetNo)) {
          matched = true;
          summary = isArch ? 'Part Archived' : 'Part Unarchived';
        }
      }

      if (matched) {
        results.push({
          id: log.id,
          brand,
          part_no: partNo,
          action,
          user_id: log.user_id,
          user_name: log.user_name,
          user_role: 'Owner / Admin',
          old_quantity: oldData?.quantity,
          new_quantity: newData?.quantity,
          old_part_name: oldData?.part_name,
          new_part_name: newData?.part_name,
          old_hsn: oldData?.hsn,
          new_hsn: newData?.hsn,
          old_mrp: oldData?.mrp,
          new_mrp: newData?.mrp,
          old_status: oldData?.is_active,
          new_status: newData?.is_active,
          summary,
          created_at: log.created_at
        });
      }
    });

    return results;
  },

  archivePartsFiltered: async (brand: Brand, searchText: string, user: User, onProgress?: (count: number) => void): Promise<number> => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    const archivedStr = new Date().toISOString();
    const updatedStr = new Date().toISOString();
    
    if (isSupabaseConfigured && supabase) {
      try {
        let totalArchived = 0;
        const maxLimit = 1000000; // Protection guardrail
        
        while (true) {
          const { data, error } = await supabase
            .schema(b)
            .rpc('archive_inventory_batch', {
              p_search: searchText || null,
              p_batch_size: 1000
            });
            
          if (error) {
            console.error("Supabase RPC failed for bulk archive batch:", error.message);
            reportSupabaseError(b, 'inventory', 'rpc', error.message, error.code);
            throw new Error(error.message);
          }
          
          const batchCount = typeof data === 'number' ? data : 0;
          totalArchived += batchCount;
          
          if (onProgress) {
            onProgress(totalArchived);
          }
          
          // Break loop if no more items are mutated or batch size wasn't fully consumed
          if (batchCount < 1000 || totalArchived >= maxLimit) {
            break;
          }
          
          // Yield to main thread to prevent blocking
          await new Promise(resolve => setTimeout(resolve, 100));
        }

        // Create exactly one unified transaction log entry
        db.logTransaction(
          user.id,
          user.name,
          'BULK_ARCHIVE',
          'Inventory',
          `Bulk archived ${totalArchived} ${brand} inventory parts via batched filtered execution`,
          { search: searchText, mode: 'all_filtered' },
          { affected_count: totalArchived }
        );

        // Synchronize our local memory cache in-place without reloading 100,000+ items
        const list = cache[b].inventory;
        const lowerSearch = searchText ? searchText.toLowerCase() : '';
        
        list.forEach((item, idx) => {
          if (item.is_active !== false) {
            const matchesSearch = !lowerSearch ||
              item.part_no.toLowerCase().includes(lowerSearch) ||
              item.part_name.toLowerCase().includes(lowerSearch);

            if (matchesSearch) {
              list[idx].is_active = false;
              list[idx].archived_at = archivedStr;
              list[idx].updated_at = updatedStr;
            }
          }
        });

        db.notify();
        return totalArchived;
      } catch (err: any) {
        console.error("Error executing network bulk filtered archive:", err);
        throw err;
      }
    } else {
      // Local fallback
      const list = cache[b].inventory;
      const lowerSearch = searchText ? searchText.toLowerCase() : '';
      let matchCount = 0;
      const oldItems: InventoryItem[] = [];
      const updatedItems: InventoryItem[] = [];

      list.forEach((item, idx) => {
        if (item.is_active !== false) {
          const matchesSearch = !lowerSearch ||
            item.part_no.toLowerCase().includes(lowerSearch) ||
            item.part_name.toLowerCase().includes(lowerSearch);

          if (matchesSearch) {
            oldItems.push({ ...item });
            list[idx].is_active = false;
            list[idx].archived_at = archivedStr;
            list[idx].updated_at = updatedStr;
            updatedItems.push(list[idx]);
            matchCount++;
          }
        }
      });

      localStorage.setItem(`sparezy_schema_${b}_inventory`, JSON.stringify(list));

      db.logTransaction(
        user.id, user.name,
        'Archive Parts',
        'Inventory',
        `Bulk archived ${matchCount} parts in ${brand} inventory via offline filter`,
        oldItems,
        updatedItems
      );

      db.notify();
      return matchCount;
    }
  },

  // Estimates (Quotation / Estimate Maker)
  getEstimates: (brand?: Brand): Estimate[] => {
    if (!brand) return cache.estimates || [];
    return (cache.estimates || []).filter(e => e.brand.toLowerCase() === brand.toLowerCase());
  },

  createEstimate: (
    brand: Brand,
    customerName: string,
    customerCategory: CustomerCategory,
    items: EstimateItem[],
    discountPercentage: number,
    notes: string | undefined,
    user: User,
    customerPhone?: string,
    customerId?: string
  ): Estimate => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    const subtotal = items.reduce((acc, curr) => acc + (curr.final_amount || (curr.mrp * curr.quantity)), 0);
    const discountAmount = subtotal * (discountPercentage / 100);
    const totalAmount = subtotal - discountAmount;

    const nextSeq = (cache.estimates || []).filter(e => e.brand.toLowerCase() === b).length + 101;
    const estimateNo = `EST-${b.slice(0, 3).toUpperCase()}-${nextSeq}`;

    const newEstimate: Estimate = {
      id: uuid(),
      estimate_no: estimateNo,
      brand,
      customer_id: customerId,
      customer_name: customerName.trim(),
      customer_phone: customerPhone?.trim() || undefined,
      customer_category: customerCategory,
      items,
      subtotal,
      discount_percentage: discountPercentage,
      discount_amount: discountAmount,
      total_amount: totalAmount,
      notes: notes?.trim() || undefined,
      status: 'Draft',
      created_by: user.name,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };

    cache.estimates.unshift(newEstimate);
    localStorage.setItem(KEY_ESTIMATES, JSON.stringify(cache.estimates));
    idbStore.set('cache_partitions', 'public_estimates', cache.estimates);

    if (isSupabaseConfigured && supabase) {
      supabase.from('estimates').insert(newEstimate).then(({ error }) => {
        if (error) {
          console.warn("Supabase public.estimates insert notice:", error.message);
        }
      });
    }

    db.logTransaction(
      user.id,
      user.name,
      'Create Estimate',
      'Estimates',
      `Created estimate ${estimateNo} for ${customerName} (Total: ₹${totalAmount.toFixed(2)}, Items: ${items.length})`,
      null,
      newEstimate
    );
    db.notify();
    return newEstimate;
  },

  updateEstimate: (
    estimateId: string,
    updates: Partial<Estimate>,
    user: User
  ): Estimate => {
    const idx = (cache.estimates || []).findIndex(e => e.id === estimateId);
    if (idx === -1) {
      throw new Error(`Estimate with ID ${estimateId} not found.`);
    }
    const oldEstimate = { ...cache.estimates[idx] };
    const updated: Estimate = {
      ...cache.estimates[idx],
      ...updates,
      updated_at: new Date().toISOString()
    };

    // If items or discount changed, recompute totals
    if (updates.items || updates.discount_percentage !== undefined) {
      const items = updated.items;
      const subtotal = items.reduce((acc, curr) => acc + (curr.final_amount || (curr.mrp * curr.quantity)), 0);
      const discountAmount = subtotal * (updated.discount_percentage / 100);
      updated.subtotal = subtotal;
      updated.discount_amount = discountAmount;
      updated.total_amount = subtotal - discountAmount;
    }

    cache.estimates[idx] = updated;
    localStorage.setItem(KEY_ESTIMATES, JSON.stringify(cache.estimates));
    idbStore.set('cache_partitions', 'public_estimates', cache.estimates);

    if (isSupabaseConfigured && supabase) {
      supabase.from('estimates').update(updated).eq('id', estimateId).then(({ error }) => {
        if (error) {
          console.warn("Supabase public.estimates update notice:", error.message);
        }
      });
    }

    db.logTransaction(
      user.id,
      user.name,
      'Update Estimate',
      'Estimates',
      `Updated estimate ${updated.estimate_no} (${updated.status})`,
      oldEstimate,
      updated
    );
    db.notify();
    return updated;
  },

  deleteEstimate: (estimateId: string, user: User): boolean => {
    const idx = (cache.estimates || []).findIndex(e => e.id === estimateId);
    if (idx === -1) return false;
    const deleted = cache.estimates[idx];
    cache.estimates.splice(idx, 1);
    localStorage.setItem(KEY_ESTIMATES, JSON.stringify(cache.estimates));
    idbStore.set('cache_partitions', 'public_estimates', cache.estimates);

    if (isSupabaseConfigured && supabase) {
      supabase.from('estimates').delete().eq('id', estimateId).then(({ error }) => {
        if (error) {
          console.warn("Supabase public.estimates delete notice:", error.message);
        }
      });
    }

    db.logTransaction(
      user.id,
      user.name,
      'Delete Estimate',
      'Estimates',
      `Deleted estimate ${deleted.estimate_no}`,
      deleted,
      null
    );
    db.notify();
    return true;
  },

  // Sales (return fresh array copies so React subscribers always detect changes)
  getSales: (brand: Brand): Sale[] => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    return [...(cache[b].sales || [])];
  },

  saveSales: (brand: Brand, sales: Sale[]) => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    cache[b].sales = [...sales];
    if (!isSupabaseConfigured) {
      localStorage.setItem(`sparezy_schema_${b}_sales`, JSON.stringify(cache[b].sales));
    }
    idbStore.set('cache_partitions', `${b}_sales`, cache[b].sales);
    db.notify();
  },

  getSaleItems: (brand: Brand): SaleItem[] => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    return [...(cache[b].sale_items || [])];
  },

  saveSaleItems: (brand: Brand, items: SaleItem[]) => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    cache[b].sale_items = [...items];
    if (!isSupabaseConfigured) {
      localStorage.setItem(`sparezy_schema_${b}_sale_items`, JSON.stringify(cache[b].sale_items));
    }
    idbStore.set('cache_partitions', `${b}_sale_items`, cache[b].sale_items);
    db.notify();
  },

  createSale: async (
    brand: Brand, 
    customerId: string, 
    customerName: string, 
    customerCategory: CustomerCategory,
    items: { part_no: string; quantity: number; discount_percentage: number; mrp?: number; is_net_price?: boolean; net_price?: number }[],
    discountPercentage: number,
    paymentStatus: PaymentStatus,
    paidAmount: number,
    user: User,
    paymentType: PaymentType = 'Cash',
    customInvoiceNo?: string
  ): Promise<Sale> => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    const nextInventory = cache[b].inventory.map(inv => ({ ...inv }));
    const saleId = uuid();

    // Auto-generate human-readable invoice number if not provided
    const nextInvSeq = cache[b].sales.length + 1001;
    const invoiceNo = customInvoiceNo?.trim() || `INV-${b.slice(0, 3).toUpperCase()}-${nextInvSeq}`;

    // Validate all requested items before mutating any stock in DB
    const resolvedLines: { shopItem: (typeof items)[number]; invIdx: number }[] = [];
    const requestedPerIdx = new Map<number, number>();
    for (const shopItem of items) {
      const invIdx = findInventoryIndexByPartNo(nextInventory, shopItem.part_no);
      if (invIdx === -1) {
        throw new Error(`Part number ${shopItem.part_no} not found in inventory.`);
      }
      const invItem = nextInventory[invIdx];
      const totalRequested = (requestedPerIdx.get(invIdx) || 0) + Number(shopItem.quantity || 0);
      if (invItem.quantity < totalRequested) {
        throw new Error(`Insufficient stock for Part No ${invItem.part_no}. Available: ${invItem.quantity}, Requested: ${totalRequested}`);
      }
      requestedPerIdx.set(invIdx, totalRequested);
      resolvedLines.push({ shopItem, invIdx });
    }

    let subtotal = 0;
    const itemsToSave: SaleItem[] = [];
    const saleStockChanges: StockChangeSnapshot[] = [];
    const appliedStockRollbacks: { idx: number; prev: InventoryItem }[] = [];

    const rollbackInventoryUpdates = async () => {
      for (const entry of appliedStockRollbacks.reverse()) {
        nextInventory[entry.idx] = entry.prev;
        if (isSupabaseConfigured && supabase) {
          try {
            await updateInventoryRowInSupabase(b, entry.prev, {
              quantity: entry.prev.quantity,
              is_active: entry.prev.is_active,
              archived_at: entry.prev.archived_at,
              updated_at: new Date().toISOString()
            });
          } catch (rbErr) {
            console.error('❌ Failed to rollback inventory item during createSale recovery:', rbErr);
          }
        }
      }
    };

    try {
      for (const { shopItem, invIdx } of resolvedLines) {
        const prevInv = { ...nextInventory[invIdx] };
        const updatedInv: InventoryItem = {
          ...prevInv,
          is_active: true,
          archived_at: null,
          quantity: prevInv.quantity - Number(shopItem.quantity || 0),
          updated_at: new Date().toISOString(),
        };

        const syncedInv = await updateInventoryRowInSupabase(b, updatedInv, {
          quantity: updatedInv.quantity,
          is_active: updatedInv.is_active,
          archived_at: updatedInv.archived_at,
          updated_at: updatedInv.updated_at,
        });
        nextInventory[invIdx] = syncedInv;
        appliedStockRollbacks.push({ idx: invIdx, prev: prevInv });

        const partMrp = shopItem.mrp !== undefined ? Number(shopItem.mrp) : Number(syncedInv.mrp || 0);
        const isNetPrice = Boolean(shopItem.is_net_price);
        const effectivePrice = isNetPrice && shopItem.net_price !== undefined ? Number(shopItem.net_price) : partMrp;
        const qty = Number(shopItem.quantity || 0);
        const itemSubtotal = effectivePrice * qty;
        const effectiveDiscountPct = isNetPrice ? 0 : Number(shopItem.discount_percentage || 0);
        const disAmount = itemSubtotal * (effectiveDiscountPct / 100);
        const finalAmount = itemSubtotal - disAmount;

        subtotal += finalAmount;

        const saleItem: SaleItem = {
          id: uuid(),
          sale_id: saleId,
          part_no: syncedInv.part_no,
          part_name: syncedInv.part_name,
          quantity: qty,
          mrp: partMrp,
          is_net_price: isNetPrice,
          net_price: isNetPrice ? effectivePrice : undefined,
          discount_percentage: effectiveDiscountPct,
          final_amount: finalAmount,
          returned_quantity: 0,
          created_at: new Date().toISOString()
        };

        itemsToSave.push(saleItem);
        saleStockChanges.push({
          part_no: syncedInv.part_no,
          past_count: Number(prevInv.quantity || 0),
          updated_count: Number(syncedInv.quantity || 0),
          delta: Number(syncedInv.quantity || 0) - Number(prevInv.quantity || 0),
          ref_id: saleItem.id,
        });
      }
    } catch (stockErr) {
      await rollbackInventoryUpdates();
      throw stockErr;
    }

    const discountAmount = subtotal * (discountPercentage / 100);
    const totalAmount = subtotal - discountAmount;

    let calculatedPaid = totalAmount;
    let calculatedPending = 0;
    let resolvedPaymentStatus: PaymentStatus = 'Paid';

    if (paymentType === 'Payment Pending') {
      calculatedPaid = 0;
      calculatedPending = totalAmount;
      resolvedPaymentStatus = 'Pending';
    } else if (paymentType === 'Half Payment') {
      calculatedPaid = Math.round(totalAmount / 2);
      calculatedPending = totalAmount - calculatedPaid;
      resolvedPaymentStatus = 'Custom Amount';
    } else if (paymentType === 'Custom Payment') {
      calculatedPaid = paidAmount;
      calculatedPending = Math.max(0, totalAmount - paidAmount);
      resolvedPaymentStatus = calculatedPending === 0 ? 'Paid' : (calculatedPaid === 0 ? 'Pending' : 'Custom Amount');
    } else {
      calculatedPaid = totalAmount;
      calculatedPending = 0;
      resolvedPaymentStatus = 'Paid';
    }

    const sale: Sale = {
      id: saleId,
      invoice_no: invoiceNo,
      customer_id: customerId,
      customer_name: customerName,
      customer_category: customerCategory,
      sale_date: new Date().toISOString(),
      subtotal,
      discount_percentage: discountPercentage,
      discount_amount: discountAmount,
      total_amount: totalAmount,
      payment_type: paymentType,
      payment_status: resolvedPaymentStatus,
      paid_amount: calculatedPaid,
      pending_amount: calculatedPending,
      has_return: false,
      returned_items_count: 0,
      created_by: user.name,
      created_by_role: user.role,
      created_at: new Date().toISOString(),
      items: itemsToSave
    };

    if (isSupabaseConfigured && supabase) {
      const { error: saleErr } = await supabase.schema(b).from('sales').insert({
        id: sale.id,
        invoice_no: sale.invoice_no,
        customer_id: sale.customer_id,
        customer_name: sale.customer_name,
        customer_category: sale.customer_category,
        sale_date: sale.sale_date,
        subtotal: sale.subtotal,
        discount_percentage: sale.discount_percentage,
        discount_amount: sale.discount_amount,
        total_amount: sale.total_amount,
        payment_type: sale.payment_type,
        payment_status: sale.payment_status,
        paid_amount: sale.paid_amount,
        pending_amount: sale.pending_amount,
        has_return: false,
        returned_items_count: 0,
        created_by: sale.created_by,
        created_at: sale.created_at
      });
      if (saleErr) {
        console.error("❌ Error inserting sale into Supabase:", saleErr);
        await rollbackInventoryUpdates();
        throw new Error(`Failed to save invoice in database: ${saleErr.message}`);
      }

      let { error: itemsErr } = await supabase.schema(b).from('sale_items').insert(itemsToSave);
      if (itemsErr && isMissingColumnError(itemsErr)) {
        console.warn("⚠️ Retrying sale_items insert with core columns due to schema drift:", itemsErr.message);
        const retryRes = await supabase
          .schema(b)
          .from('sale_items')
          .insert(itemsToSave.map(toCoreSaleItemPayload));
        itemsErr = retryRes.error;
      }

      if (itemsErr) {
        console.error("❌ Error inserting sale items into Supabase:", itemsErr);
        await supabase.schema(b).from('sales').delete().eq('id', sale.id);
        await rollbackInventoryUpdates();
        throw new Error(`Failed to save billed parts in database: ${itemsErr.message}`);
      }
    }

    // Commit immutable cache updates so React subscribers re-render immediately
    cache[b].inventory = nextInventory;
    cache[b].sales = [sale, ...cache[b].sales];
    cache[b].sale_items = mergeRecordsById(cache[b].sale_items, itemsToSave, false);

    if (!isSupabaseConfigured) {
      localStorage.setItem(`sparezy_schema_${b}_inventory`, JSON.stringify(cache[b].inventory));
      localStorage.setItem(`sparezy_schema_${b}_sales`, JSON.stringify(cache[b].sales));
      localStorage.setItem(`sparezy_schema_${b}_sale_items`, JSON.stringify(cache[b].sale_items));
    }

    idbStore.set('cache_partitions', `${b}_inventory`, cache[b].inventory);
    idbStore.set('cache_partitions', `${b}_sales`, cache[b].sales);
    idbStore.set('cache_partitions', `${b}_sale_items`, cache[b].sale_items);
    idbStore.set('sync_metadata', `${b}_inventory_synced_at`, new Date().toISOString());

    // Auto-record sale in Khatabook Customer Ledger (Debit for the bill)
    const billLedgerEntry: CustomerLedgerEntry = {
      id: uuid(),
      customer_id: customerId,
      customer_name: customerName,
      brand,
      date: sale.sale_date,
      entry_type: 'Sale Bill',
      reference_no: invoiceNo,
      debit: totalAmount,
      credit: 0,
      balance: 0,
      notes: `Sale Bill ${invoiceNo} (${items.length} items)`,
      created_by: user.name,
      created_at: sale.created_at
    };
    cache.customer_ledger = [billLedgerEntry, ...cache.customer_ledger];

    // If customer paid part or full amount, record payment in Khatabook ledger (Credit)
    let payLedgerEntry: CustomerLedgerEntry | null = null;
    if (calculatedPaid > 0) {
      payLedgerEntry = {
        id: uuid(),
        customer_id: customerId,
        customer_name: customerName,
        brand,
        date: sale.sale_date,
        entry_type: 'Payment Received',
        reference_no: invoiceNo,
        debit: 0,
        credit: calculatedPaid,
        balance: 0,
        payment_mode: paymentType === 'UPI' ? 'UPI' : (paymentType === 'Cash' ? 'Cash' : 'Mixed'),
        notes: `Payment received (${paymentType}) for ${invoiceNo}`,
        created_by: user.name,
        created_at: new Date(Date.now() + 100).toISOString()
      };
      cache.customer_ledger = [payLedgerEntry, ...cache.customer_ledger];
    }

    if (isSupabaseConfigured && supabase) {
      supabase.from('customer_ledger').insert(billLedgerEntry).then();
      if (payLedgerEntry) {
        supabase.from('customer_ledger').insert(payLedgerEntry).then();
      }
    } else {
      localStorage.setItem(KEY_LEDGER, JSON.stringify(cache.customer_ledger));
    }

    db.logTransaction(user.id, user.name, 'Create Sale', 'Sales', `Created invoice ${invoiceNo} for ${customerName} (₹${totalAmount.toFixed(2)}, Mode: ${paymentType})`, null, { ...sale, stock_changes: saleStockChanges });
    db.notify();
    return sale;
  },

  updateSalePayment: (
    brand: Brand,
    saleId: string,
    paidAmount: number,
    paymentStatus: PaymentStatus,
    user: User
  ): Sale => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    const sales = cache[b].sales;
    const saleIdx = sales.findIndex(s => s.id === saleId);
    if (saleIdx === -1) {
      throw new Error(`Sale ID ${saleId} not found.`);
    }
    const sale = sales[saleIdx];
    const oldSale = { ...sale };

    sale.paid_amount = paidAmount;
    sale.pending_amount = Math.max(0, sale.total_amount - paidAmount);
    sale.payment_status = paymentStatus;
    
    if (isSupabaseConfigured && supabase) {
      supabase.schema(b).from('sales').update({
        paid_amount: sale.paid_amount,
        pending_amount: sale.pending_amount,
        payment_status: sale.payment_status
      }).eq('id', sale.id).then();
    } else {
      localStorage.setItem(`sparezy_schema_${b}_sales`, JSON.stringify(sales));
    }

    const paymentDiff = paidAmount - (oldSale.paid_amount || 0);
    if (paymentDiff > 0) {
      const payLedgerEntry: CustomerLedgerEntry = {
        id: uuid(),
        customer_id: sale.customer_id,
        customer_name: sale.customer_name,
        brand,
        date: new Date().toISOString(),
        entry_type: 'Payment Received',
        reference_no: sale.invoice_no || saleId.slice(0, 8),
        debit: 0,
        credit: paymentDiff,
        balance: 0,
        payment_mode: 'Pending Payment Cleared',
        notes: `Payment received for ${sale.invoice_no || saleId}`,
        created_by: user.name,
        created_at: new Date().toISOString()
      };
      cache.customer_ledger.unshift(payLedgerEntry);
      if (isSupabaseConfigured && supabase) {
        supabase.from('customer_ledger').insert(payLedgerEntry).then();
      } else {
        localStorage.setItem(KEY_LEDGER, JSON.stringify(cache.customer_ledger));
      }
    }

    db.logTransaction(user.id, user.name, 'Receive Payment', 'Sales', `Received payment for invoice ${sale.invoice_no || saleId} (Total: ₹${sale.total_amount}, Paid: ₹${paidAmount}, Pending: ₹${sale.pending_amount})`, oldSale, sale);
    db.notify();
    return sale;
  },

  undoSale: async (
    brand: Brand,
    saleId: string,
    user: User
  ): Promise<void> => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    const sales = cache[b].sales;
    const saleIdx = sales.findIndex(s => s.id === saleId);
    if (saleIdx === -1) {
      throw new Error(`Sale ID ${saleId} not found.`);
    }
    const sale = sales[saleIdx];

    // Find all sale items for this sale (fetch from Supabase on-demand if not cached yet)
    let saleItems = cache[b].sale_items.filter(item => item.sale_id === saleId);
    if (saleItems.length === 0 && isSupabaseConfigured && supabase) {
      saleItems = await db.fetchSaleItemsBySaleId(brand, saleId);
    }

    // Verify inventory items exist and update quantities immutably
    const nextInventory = cache[b].inventory.map(inv => ({ ...inv }));

    for (const item of saleItems) {
      const invIdx = findInventoryIndexByPartNo(nextInventory, item.part_no);
      if (invIdx === -1) {
        throw new Error(`Part number ${item.part_no} from sale not found in inventory. Cannot undo.`);
      }
    }

    const undoStockChanges: StockChangeSnapshot[] = [];
    for (const item of saleItems) {
      const invIdx = findInventoryIndexByPartNo(nextInventory, item.part_no);
      const currentInv = nextInventory[invIdx];
      const pastCount = Number(currentInv.quantity || 0);
      const updatedInv: InventoryItem = {
        ...currentInv,
        quantity: pastCount + Number(item.quantity || 0),
        is_active: true,
        archived_at: null,
        updated_at: new Date().toISOString()
      };
      nextInventory[invIdx] = await updateInventoryRowInSupabase(b, updatedInv, {
        quantity: updatedInv.quantity,
        is_active: updatedInv.is_active,
        archived_at: updatedInv.archived_at,
        updated_at: updatedInv.updated_at
      });
      undoStockChanges.push({
        part_no: nextInventory[invIdx].part_no,
        past_count: pastCount,
        updated_count: Number(nextInventory[invIdx].quantity || 0),
        delta: Number(nextInventory[invIdx].quantity || 0) - pastCount,
        ref_id: item.id,
      });
    }

    if (isSupabaseConfigured && supabase) {
      const { error: sItemsErr } = await supabase.schema(b).from('sale_items').delete().eq('sale_id', saleId);
      if (sItemsErr) {
        console.error("❌ Error deleting sale items from database:", sItemsErr);
      }

      const { error: saleErr } = await supabase.schema(b).from('sales').delete().eq('id', saleId);
      if (saleErr) {
        throw new Error(`Failed to delete sale invoice from database: ${saleErr.message}`);
      }
    }

    cache[b].inventory = nextInventory;
    cache[b].sale_items = cache[b].sale_items.filter(item => item.sale_id !== saleId);
    cache[b].sales = cache[b].sales.filter(s => s.id !== saleId);

    if (!isSupabaseConfigured) {
      localStorage.setItem(`sparezy_schema_${b}_inventory`, JSON.stringify(cache[b].inventory));
      localStorage.setItem(`sparezy_schema_${b}_sales`, JSON.stringify(cache[b].sales));
      localStorage.setItem(`sparezy_schema_${b}_sale_items`, JSON.stringify(cache[b].sale_items));
    }
    idbStore.set('cache_partitions', `${b}_inventory`, cache[b].inventory);
    idbStore.set('cache_partitions', `${b}_sales`, cache[b].sales);
    idbStore.set('cache_partitions', `${b}_sale_items`, cache[b].sale_items);
    idbStore.set('sync_metadata', `${b}_inventory_synced_at`, new Date().toISOString());

    db.logTransaction(
      user.id,
      user.name,
      'Undo Sale',
      'Sales',
      `Undid sale invoice ${sale.invoice_no || saleId} for ${sale.customer_name}. Returned ${saleItems.length} items (total parts quantity: ${saleItems.reduce((acc, curr) => acc + curr.quantity, 0)}) to inventory.`,
      sale,
      { stock_changes: undoStockChanges }
    );

    db.notify();
  },

  // Returns
  getReturns: (brand: Brand): ReturnRecord[] => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    return [...(cache[b].returns || [])];
  },

  saveReturns: (brand: Brand, records: ReturnRecord[]) => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    cache[b].returns = [...records];
    if (!isSupabaseConfigured) {
      localStorage.setItem(`sparezy_schema_${b}_returns`, JSON.stringify(cache[b].returns));
    }
    idbStore.set('cache_partitions', `${b}_returns`, cache[b].returns);
    db.notify();
  },

  processReturn: (
    brand: Brand, 
    saleId: string, 
    saleItemId: string, 
    returnedQty: number, 
    refundAmount: number, 
    user: User,
    paymentTreatment: 'Refund Paid (Cash/UPI)' | 'Kept in Customer Ledger (Credit)' = 'Refund Paid (Cash/UPI)',
    notes: string = ''
  ) => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    const nextSaleItems = cache[b].sale_items.map(si => ({ ...si }));
    const nextSales = cache[b].sales.map(s => ({ ...s }));
    const nextInventory = cache[b].inventory.map(inv => ({ ...inv }));

    const sItemIdx = nextSaleItems.findIndex(si => si.id === saleItemId);
    if (sItemIdx === -1) throw new Error("Sale item not found");
    const sItem = nextSaleItems[sItemIdx];

    const saleIdx = nextSales.findIndex(s => s.id === saleId);
    if (saleIdx === -1) throw new Error("Parent sale not found");
    const sale = nextSales[saleIdx];

    const maxReturnable = sItem.quantity - (sItem.returned_quantity || 0);
    if (returnedQty > maxReturnable) {
      throw new Error(`Cannot return ${returnedQty}. Maximum returnable left is ${maxReturnable}`);
    }

    sItem.returned_quantity = (sItem.returned_quantity || 0) + returnedQty;
    if (isSupabaseConfigured && supabase) {
      supabase.schema(b).from('sale_items').update({ returned_quantity: sItem.returned_quantity }).eq('id', sItem.id).then();
    }

    const invIdx = findInventoryIndexByPartNo(nextInventory, sItem.part_no);
    let returnPastCount = 0;
    let returnUpdatedCount = 0;
    if (invIdx > -1) {
      const invElement = nextInventory[invIdx];
      returnPastCount = Number(invElement.quantity || 0);
      invElement.quantity = returnPastCount + Number(returnedQty || 0);
      returnUpdatedCount = invElement.quantity;
      if (!invElement.is_active) {
        invElement.is_active = true;
        invElement.archived_at = null;
      }
      invElement.updated_at = new Date().toISOString();
      if (isSupabaseConfigured && supabase) {
        updateInventoryRowInSupabase(b, invElement, {
          quantity: invElement.quantity,
          is_active: invElement.is_active,
          archived_at: invElement.archived_at,
          updated_at: invElement.updated_at
        }).catch(err => console.error('❌ Error updating inventory during return:', err));
      }
    }

    const oldSale = { ...sale };
    sale.has_return = true;
    sale.returned_items_count = (sale.returned_items_count || 0) + returnedQty;

    if (sale.pending_amount > 0) {
      if (sale.pending_amount >= refundAmount) {
        sale.pending_amount -= refundAmount;
      } else {
        const leftRefund = refundAmount - sale.pending_amount;
        sale.pending_amount = 0;
        sale.paid_amount = Math.max(0, sale.paid_amount - leftRefund);
      }
    } else {
      sale.paid_amount = Math.max(0, sale.paid_amount - refundAmount);
    }
    sale.total_amount = Math.max(0, sale.total_amount - refundAmount);

    if (isSupabaseConfigured && supabase) {
      supabase.schema(b).from('sales').update({
        pending_amount: sale.pending_amount,
        paid_amount: sale.paid_amount,
        total_amount: sale.total_amount,
        has_return: true,
        returned_items_count: sale.returned_items_count
      }).eq('id', sale.id).then();
    }

    const returnRec: ReturnRecord = {
      id: uuid(),
      sale_id: saleId,
      sale_item_id: saleItemId,
      customer_id: sale.customer_id,
      customer_name: sale.customer_name,
      part_no: sItem.part_no,
      part_name: sItem.part_name,
      returned_quantity: returnedQty,
      unit_price: sItem.mrp,
      refund_amount: refundAmount,
      payment_treatment: paymentTreatment,
      return_date: new Date().toISOString(),
      notes: notes || undefined,
      created_by: user.name,
      created_at: new Date().toISOString()
    };

    cache[b].sale_items = nextSaleItems;
    cache[b].sales = nextSales;
    cache[b].inventory = nextInventory;
    cache[b].returns = [returnRec, ...cache[b].returns];

    if (isSupabaseConfigured && supabase) {
      supabase.schema(b).from('returns').insert(returnRec).then();
    } else {
      localStorage.setItem(`sparezy_schema_${b}_sale_items`, JSON.stringify(cache[b].sale_items));
      localStorage.setItem(`sparezy_schema_${b}_sales`, JSON.stringify(cache[b].sales));
      localStorage.setItem(`sparezy_schema_${b}_inventory`, JSON.stringify(cache[b].inventory));
      localStorage.setItem(`sparezy_schema_${b}_returns`, JSON.stringify(cache[b].returns));
    }
    idbStore.set('cache_partitions', `${b}_sale_items`, cache[b].sale_items);
    idbStore.set('cache_partitions', `${b}_sales`, cache[b].sales);
    idbStore.set('cache_partitions', `${b}_inventory`, cache[b].inventory);
    idbStore.set('cache_partitions', `${b}_returns`, cache[b].returns);
    idbStore.set('sync_metadata', `${b}_inventory_synced_at`, new Date().toISOString());

    // Record return credit in Customer Khatabook Ledger
    const ledgerEntry: CustomerLedgerEntry = {
      id: uuid(),
      customer_id: sale.customer_id,
      customer_name: sale.customer_name,
      brand,
      date: returnRec.return_date,
      entry_type: paymentTreatment === 'Kept in Customer Ledger (Credit)' ? 'Item Return Credit' : 'Item Return Refund',
      reference_no: sale.invoice_no || saleId.slice(0, 8),
      debit: 0,
      credit: refundAmount,
      balance: 0,
      payment_mode: paymentTreatment === 'Refund Paid (Cash/UPI)' ? 'Cash/UPI Refund' : 'Ledger Credit',
      notes: `Returned ${returnedQty}x ${sItem.part_no} (${paymentTreatment}). ${notes ? 'Note: ' + notes : ''}`.trim(),
      created_by: user.name,
      created_at: new Date().toISOString()
    };
    cache.customer_ledger = [ledgerEntry, ...cache.customer_ledger];
    if (isSupabaseConfigured && supabase) {
      supabase.from('customer_ledger').insert(ledgerEntry).then();
    } else {
      localStorage.setItem(KEY_LEDGER, JSON.stringify(cache.customer_ledger));
    }

    const returnStockChanges: StockChangeSnapshot[] = invIdx > -1 ? [{
      part_no: sItem.part_no,
      past_count: returnPastCount,
      updated_count: returnUpdatedCount,
      delta: returnUpdatedCount - returnPastCount,
      ref_id: returnRec.id,
    }] : [];
    db.logTransaction(user.id, user.name, 'Sale Return', 'Returns', `Processed return for ${sale.invoice_no || saleId}: Returned ${returnedQty}x ${sItem.part_no} (${paymentTreatment}, Refund: ₹${refundAmount})`, oldSale, { ...sale, stock_changes: returnStockChanges });
    db.notify();
    return returnRec;
  },

  // Purchases - automatically sorted by bill date (invoice_date) descending
  getPurchases: (brand: Brand): Purchase[] => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    const list = [...(cache[b].purchases || [])];
    return list.sort((a, b) => {
      const timeA = new Date(a.invoice_date).getTime() || 0;
      const timeB = new Date(b.invoice_date).getTime() || 0;
      if (timeB !== timeA) return timeB - timeA;
      const createdA = new Date(a.created_at || 0).getTime() || 0;
      const createdB = new Date(b.created_at || 0).getTime() || 0;
      return createdB - createdA;
    });
  },

  savePurchases: (brand: Brand, purchases: Purchase[]) => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    cache[b].purchases = [...purchases];
    if (!isSupabaseConfigured) {
      localStorage.setItem(`sparezy_schema_${b}_purchases`, JSON.stringify(cache[b].purchases));
    }
    idbStore.set('cache_partitions', `${b}_purchases`, cache[b].purchases);
    db.notify();
  },

  getPurchaseItems: (brand: Brand): PurchaseItem[] => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    return [...(cache[b].purchase_items || [])];
  },

  savePurchaseItems: (brand: Brand, items: PurchaseItem[]) => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    cache[b].purchase_items = [...items];
    if (!isSupabaseConfigured) {
      localStorage.setItem(`sparezy_schema_${b}_purchase_items`, JSON.stringify(cache[b].purchase_items));
    }
    idbStore.set('cache_partitions', `${b}_purchase_items`, cache[b].purchase_items);
    db.notify();
  },

  createPurchase: async (
    brand: Brand, 
    dealerName: string, 
    invoiceNo: string, 
    invoiceDate: string,
    subtotal: number,
    discountPercentage: number,
    items: { part_no: string; part_name: string; quantity: number; mrp: number; hsn: string; is_new_part?: boolean; update_mrp?: boolean }[],
    scanSource: ScanSource,
    user: User,
    updateInventoryMrp: boolean = true
  ): Promise<Purchase> => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    const cleanInvoice = (invoiceNo || '').trim();
    const cleanDealer = (dealerName || '').trim();
    const syncKey = `${b}:${cleanDealer.toLowerCase()}:${cleanInvoice.toLowerCase()}`;

    // Concurrency Lock: Prevent multiple simultaneous sync calls from double-adding stock
    if (inFlightPurchases.has(syncKey)) {
      throw new Error(`Invoice No "${cleanInvoice}" for dealer "${cleanDealer}" is already actively saving. Duplicate sync attempt blocked to protect inventory stock.`);
    }

    inFlightPurchases.add(syncKey);

    try {
      const existingPurchases = cache[b].purchases;
      const nextInventory = cache[b].inventory.map(inv => ({ ...inv }));

      if (existingPurchases.some(p => p.invoice_no.trim().toLowerCase() === cleanInvoice.toLowerCase() && p.dealer_name.trim().toLowerCase() === cleanDealer.toLowerCase())) {
        throw new Error(`Invoice No "${cleanInvoice}" already exists for dealer "${cleanDealer}". To adjust stock quantities or fix this bill, please use the "Fix / Edit Bill" option in Purchase History.`);
      }

      const discountAmount = subtotal * (discountPercentage / 100);
      const totalAfterDiscount = subtotal - discountAmount;

      const purchaseId = uuid();
      const pItemsToSave: PurchaseItem[] = [];
      const purchaseStockChanges: StockChangeSnapshot[] = [];
      const mrpLogsToInsert: MRPHistory[] = [];

      for (const pItem of items) {
        const cleanPartNo = (pItem.part_no || '').trim();
        const invIdx = findInventoryIndexByPartNo(nextInventory, cleanPartNo);
        const hasMatched = invIdx > -1;
        const shouldUpdateThisMrp = pItem.update_mrp !== undefined ? pItem.update_mrp : updateInventoryMrp;
        const newMrp = Number(pItem.mrp) || 0;
        const addQty = Number(pItem.quantity) || 0;
        const pastStockCount = hasMatched ? Number(nextInventory[invIdx].quantity || 0) : 0;

        if (hasMatched) {
          const prevPart = nextInventory[invIdx];
          const oldMrp = Number(prevPart.mrp || 0);
          const updatedPart: InventoryItem = {
            ...prevPart,
            quantity: Number(prevPart.quantity || 0) + addQty,
            is_active: true,
            archived_at: null,
            updated_at: new Date().toISOString(),
          };

          if (shouldUpdateThisMrp && newMrp > 0 && oldMrp !== newMrp) {
            updatedPart.mrp = newMrp;
            const mrpLog: MRPHistory = {
              id: uuid(),
              part_no: updatedPart.part_no,
              old_mrp: oldMrp,
              new_mrp: newMrp,
              changed_by: `${user.name} (Purchase ${cleanInvoice})`,
              changed_at: new Date().toISOString()
            };
            mrpLogsToInsert.push(mrpLog);
          }

          nextInventory[invIdx] = await updateInventoryRowInSupabase(b, updatedPart, {
            quantity: updatedPart.quantity,
            mrp: updatedPart.mrp,
            is_active: updatedPart.is_active,
            archived_at: updatedPart.archived_at,
            updated_at: updatedPart.updated_at
          });
        } else {
          const initialPartMrp = newMrp > 0 ? newMrp : 0;
          const newInv: InventoryItem = {
            id: uuid(),
            part_no: cleanPartNo,
            part_name: (pItem.part_name || '').trim() || 'New Spares Part',
            quantity: addQty,
            hsn: pItem.hsn || '',
            mrp: initialPartMrp,
            brand,
            is_active: true,
            archived_at: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
          };
          if (initialPartMrp > 0) {
            const mrpLog: MRPHistory = {
              id: uuid(),
              part_no: newInv.part_no,
              old_mrp: 0,
              new_mrp: initialPartMrp,
              changed_by: `${user.name} (New Part Purchase ${cleanInvoice})`,
              changed_at: new Date().toISOString()
            };
            mrpLogsToInsert.push(mrpLog);
          }
          if (isSupabaseConfigured && supabase) {
            const { data: insertedInv, error: invErr } = await supabase
              .schema(b)
              .from('inventory')
              .insert(newInv)
              .select('*');
            if (invErr) {
              throw new Error(`Failed to add new part ${cleanPartNo} to DB: ${invErr.message}`);
            }
            nextInventory.push(insertedInv && insertedInv.length > 0 ? scrubRow(insertedInv[0]) : newInv);
          } else {
            nextInventory.push(newInv);
          }
          db.logTransaction(user.id, user.name, 'Create Inventory', 'Inventory', `Auto-added new part ${cleanPartNo} (MRP ₹${initialPartMrp}) from Purchase ${cleanInvoice}`, null, newInv);
        }

        const matchedInvPart = hasMatched ? nextInventory[invIdx] : nextInventory[nextInventory.length - 1];
        const purchaseItemRec: PurchaseItem = {
          id: uuid(),
          purchase_id: purchaseId,
          part_no: matchedInvPart?.part_no || cleanPartNo,
          part_name: pItem.part_name || matchedInvPart?.part_name || 'Spares Part',
          hsn: pItem.hsn || '',
          quantity: addQty,
          mrp: newMrp,
          is_new_part: !hasMatched,
          matched_inventory: hasMatched,
          created_at: new Date().toISOString()
        };

        pItemsToSave.push(purchaseItemRec);
        const updatedStockCount = Number(matchedInvPart?.quantity ?? (pastStockCount + addQty));
        purchaseStockChanges.push({
          part_no: purchaseItemRec.part_no,
          past_count: pastStockCount,
          updated_count: updatedStockCount,
          delta: updatedStockCount - pastStockCount,
          ref_id: purchaseItemRec.id,
        });
      }

      if (mrpLogsToInsert.length > 0) {
        cache[b].mrp_history = [...mrpLogsToInsert, ...cache[b].mrp_history];
        if (isSupabaseConfigured && supabase) {
          supabase.schema(b).from('mrp_history').insert(mrpLogsToInsert).then(({ error }) => {
            if (error) console.warn("Supabase mrp_history purchase update notice:", error.message);
          });
        } else {
          localStorage.setItem(`sparezy_schema_${b}_mrp_history`, JSON.stringify(cache[b].mrp_history));
        }
        idbStore.set('cache_partitions', `${b}_mrp`, cache[b].mrp_history);
      }

      const purchase: Purchase = {
        id: purchaseId,
        dealer_name: cleanDealer,
        invoice_no: cleanInvoice,
        invoice_date: new Date(invoiceDate).toISOString(),
        subtotal,
        dealer_discount_percentage: discountPercentage,
        discount_amount: discountAmount,
        total_after_discount: totalAfterDiscount,
        scan_source: scanSource,
        created_by: user.name,
        created_at: new Date().toISOString(),
        items: pItemsToSave
      };

      if (isSupabaseConfigured && supabase) {
        const { items: _omitItems, ...purchaseDbRow } = purchase;
        const { error: pErr } = await supabase.schema(b).from('purchases').insert(purchaseDbRow);
        if (pErr) {
          throw new Error(`Failed to save purchase details: ${pErr.message}`);
        }
        let { error: itemsErr } = await supabase.schema(b).from('purchase_items').insert(pItemsToSave);
        if (itemsErr && isMissingColumnError(itemsErr)) {
          console.warn("⚠️ Retrying purchase_items insert with core columns due to schema drift:", itemsErr.message);
          const retryRes = await supabase
            .schema(b)
            .from('purchase_items')
            .insert(pItemsToSave.map(toCorePurchaseItemPayload));
          itemsErr = retryRes.error;
        }
        if (itemsErr) {
          throw new Error(`Purchase main record saved, but line items failed: ${itemsErr.message}`);
        }
      }

      cache[b].inventory = nextInventory;
      cache[b].purchases = [purchase, ...cache[b].purchases];
      cache[b].purchase_items = mergeRecordsById(cache[b].purchase_items, pItemsToSave, false);

      if (!isSupabaseConfigured) {
        localStorage.setItem(`sparezy_schema_${b}_inventory`, JSON.stringify(cache[b].inventory));
        localStorage.setItem(`sparezy_schema_${b}_purchases`, JSON.stringify(cache[b].purchases));
        localStorage.setItem(`sparezy_schema_${b}_purchase_items`, JSON.stringify(cache[b].purchase_items));
        localStorage.setItem(`sparezy_schema_${b}_mrp_history`, JSON.stringify(cache[b].mrp_history));
      }
      idbStore.set('cache_partitions', `${b}_inventory`, cache[b].inventory);
      idbStore.set('cache_partitions', `${b}_purchases`, cache[b].purchases);
      idbStore.set('cache_partitions', `${b}_purchase_items`, cache[b].purchase_items);
      idbStore.set('sync_metadata', `${b}_inventory_synced_at`, new Date().toISOString());

      const mrpChangeSummary = mrpLogsToInsert.length > 0 ? ` (${mrpLogsToInsert.length} inventory MRPs updated)` : '';
      db.logTransaction(user.id, user.name, 'Create Purchase', 'Purchases', `Added brand purchase invoice ${cleanInvoice} for dealer ${cleanDealer}${mrpChangeSummary}`, null, { ...purchase, stock_changes: purchaseStockChanges });
      db.notify();
      return purchase;
    } finally {
      inFlightPurchases.delete(syncKey);
    }
  },

  updatePurchase: async (
    brand: Brand,
    purchaseId: string,
    updatedData: {
      dealer_name: string;
      invoice_no: string;
      invoice_date: string;
      dealer_discount_percentage: number;
      subtotal: number;
      total_after_discount: number;
      items: {
        id?: string;
        part_no: string;
        part_name: string;
        hsn?: string;
        quantity: number;
        mrp: number;
        update_mrp?: boolean;
      }[];
    },
    user: User
  ): Promise<Purchase> => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    const nextPurchases = [...cache[b].purchases];
    const nextInventory = cache[b].inventory.map(inv => ({ ...inv }));

    const existingIdx = nextPurchases.findIndex(p => p.id === purchaseId);
    if (existingIdx === -1) {
      throw new Error(`Purchase invoice with ID ${purchaseId} not found.`);
    }

    const oldPurchase = nextPurchases[existingIdx];
    const cleanInvoice = updatedData.invoice_no.trim();
    const cleanDealer = updatedData.dealer_name.trim();

    const duplicate = nextPurchases.find(p => 
      p.id !== purchaseId &&
      p.invoice_no.trim().toLowerCase() === cleanInvoice.toLowerCase() &&
      p.dealer_name.trim().toLowerCase() === cleanDealer.toLowerCase()
    );
    if (duplicate) {
      throw new Error(`Another purchase invoice with number "${cleanInvoice}" already exists for dealer "${cleanDealer}".`);
    }

    let oldItems = cache[b].purchase_items.filter(pi => pi.purchase_id === purchaseId);
    if (oldItems.length === 0 && isSupabaseConfigured && supabase) {
      oldItems = await db.fetchPurchaseItemsByPurchaseId(brand, purchaseId);
    }

    const partDeltas = new Map<string, { part_no: string; part_name: string; oldQty: number; newQty: number; mrp: number; update_mrp?: boolean }>();

    for (const oi of oldItems) {
      const key = normalizePartNo(oi.part_no);
      partDeltas.set(key, {
        part_no: oi.part_no,
        part_name: oi.part_name,
        oldQty: (partDeltas.get(key)?.oldQty || 0) + Number(oi.quantity || 0),
        newQty: 0,
        mrp: Number(oi.mrp || 0)
      });
    }

    for (const ni of updatedData.items) {
      const key = normalizePartNo(ni.part_no);
      const existing = partDeltas.get(key);
      if (existing) {
        existing.newQty += Number(ni.quantity || 0);
        existing.mrp = Number(ni.mrp || 0);
        existing.update_mrp = ni.update_mrp;
      } else {
        partDeltas.set(key, {
          part_no: ni.part_no.trim(),
          part_name: ni.part_name || 'Spares Part',
          oldQty: 0,
          newQty: Number(ni.quantity || 0),
          mrp: Number(ni.mrp || 0),
          update_mrp: ni.update_mrp
        });
      }
    }

    const mrpLogsToInsert: MRPHistory[] = [];

    for (const [key, info] of partDeltas.entries()) {
      const deltaQty = info.newQty - info.oldQty;
      const invIdx = findInventoryIndexByPartNo(nextInventory, key);

      if (invIdx > -1) {
        const invPart = { ...nextInventory[invIdx] };
        let changed = false;
        if (deltaQty !== 0) {
          invPart.quantity = Math.max(0, Number(invPart.quantity || 0) + deltaQty);
          invPart.updated_at = new Date().toISOString();
          changed = true;
        }

        if (info.update_mrp && info.mrp > 0 && invPart.mrp !== info.mrp) {
          const oldMrp = invPart.mrp;
          invPart.mrp = info.mrp;
          invPart.updated_at = new Date().toISOString();
          changed = true;
          const mrpLog: MRPHistory = {
            id: uuid(),
            part_no: invPart.part_no,
            old_mrp: oldMrp,
            new_mrp: info.mrp,
            changed_by: `${user.name} (Fixed Purchase ${cleanInvoice})`,
            changed_at: new Date().toISOString()
          };
          mrpLogsToInsert.push(mrpLog);
        }

        if (changed) {
          nextInventory[invIdx] = await updateInventoryRowInSupabase(b, invPart, {
            quantity: invPart.quantity,
            mrp: invPart.mrp,
            updated_at: invPart.updated_at
          });
        }
      } else if (info.newQty > 0) {
        const newInv: InventoryItem = {
          id: uuid(),
          part_no: info.part_no,
          part_name: info.part_name,
          quantity: info.newQty,
          hsn: '',
          mrp: info.mrp || 0,
          brand,
          is_active: true,
          archived_at: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        };
        if (isSupabaseConfigured && supabase) {
          const { error: insErr } = await supabase.schema(b).from('inventory').insert(newInv);
          if (insErr) throw new Error(`Failed to add new part ${info.part_no} during bill fix: ${insErr.message}`);
        }
        nextInventory.push(newInv);
      }
    }

    const newPurchaseItems: PurchaseItem[] = updatedData.items.map(it => ({
      id: it.id || uuid(),
      purchase_id: purchaseId,
      part_no: it.part_no.trim(),
      part_name: it.part_name,
      hsn: it.hsn || '',
      quantity: Number(it.quantity) || 0,
      mrp: Number(it.mrp) || 0,
      is_new_part: false,
      matched_inventory: true,
      created_at: new Date().toISOString()
    }));

    if (isSupabaseConfigured && supabase) {
      await supabase.schema(b).from('purchase_items').delete().eq('purchase_id', purchaseId);
      if (newPurchaseItems.length > 0) {
        let { error: itemsErr } = await supabase.schema(b).from('purchase_items').insert(newPurchaseItems);
        if (itemsErr && isMissingColumnError(itemsErr)) {
          const retryRes = await supabase
            .schema(b)
            .from('purchase_items')
            .insert(newPurchaseItems.map(toCorePurchaseItemPayload));
          itemsErr = retryRes.error;
        }
        if (itemsErr) {
          throw new Error(`Failed to save updated purchase items: ${itemsErr.message}`);
        }
      }
    }

    const discountAmount = updatedData.subtotal * (updatedData.dealer_discount_percentage / 100);
    const updatedPurchase: Purchase = {
      ...oldPurchase,
      dealer_name: cleanDealer,
      invoice_no: cleanInvoice,
      invoice_date: new Date(updatedData.invoice_date).toISOString(),
      subtotal: updatedData.subtotal,
      dealer_discount_percentage: updatedData.dealer_discount_percentage,
      discount_amount: discountAmount,
      total_after_discount: updatedData.total_after_discount,
      items: newPurchaseItems
    };

    if (isSupabaseConfigured && supabase) {
      const { error: pUpdErr } = await supabase.schema(b).from('purchases').update({
        dealer_name: updatedPurchase.dealer_name,
        invoice_no: updatedPurchase.invoice_no,
        invoice_date: updatedPurchase.invoice_date,
        subtotal: updatedPurchase.subtotal,
        dealer_discount_percentage: updatedPurchase.dealer_discount_percentage,
        discount_amount: updatedPurchase.discount_amount,
        total_after_discount: updatedPurchase.total_after_discount
      }).eq('id', purchaseId);
      if (pUpdErr) {
        throw new Error(`Failed to update purchase invoice header: ${pUpdErr.message}`);
      }
    }

    nextPurchases[existingIdx] = updatedPurchase;
    const remainingItems = [
      ...cache[b].purchase_items.filter(pi => pi.purchase_id !== purchaseId),
      ...newPurchaseItems
    ];
    cache[b].purchases = nextPurchases;
    cache[b].purchase_items = remainingItems;
    cache[b].inventory = nextInventory;

    if (!isSupabaseConfigured) {
      localStorage.setItem(`sparezy_schema_${b}_purchase_items`, JSON.stringify(remainingItems));
      localStorage.setItem(`sparezy_schema_${b}_purchases`, JSON.stringify(nextPurchases));
      localStorage.setItem(`sparezy_schema_${b}_inventory`, JSON.stringify(nextInventory));
    }

    idbStore.set('cache_partitions', `${b}_purchases`, nextPurchases);
    idbStore.set('cache_partitions', `${b}_purchase_items`, remainingItems);
    idbStore.set('cache_partitions', `${b}_inventory`, nextInventory);
    idbStore.set('sync_metadata', `${b}_inventory_synced_at`, new Date().toISOString());

    if (mrpLogsToInsert.length > 0) {
      cache[b].mrp_history = [...mrpLogsToInsert, ...cache[b].mrp_history];
      if (isSupabaseConfigured && supabase) {
        supabase.schema(b).from('mrp_history').insert(mrpLogsToInsert).then();
      } else {
        localStorage.setItem(`sparezy_schema_${b}_mrp_history`, JSON.stringify(cache[b].mrp_history));
      }
      idbStore.set('cache_partitions', `${b}_mrp`, cache[b].mrp_history);
    }

    const modifiedCount = Array.from(partDeltas.values()).filter(d => d.newQty !== d.oldQty).length;
    db.logTransaction(
      user.id,
      user.name,
      'Fix Purchase Bill',
      'Purchases',
      `Fixed & corrected purchase bill ${cleanInvoice} (Adjusted stock for ${modifiedCount} parts)`,
      oldPurchase,
      updatedPurchase
    );
    db.notify();
    return updatedPurchase;
  },

  deletePurchase: async (brand: Brand, purchaseId: string, user: User): Promise<void> => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    const deletedPurchase = cache[b].purchases.find(p => p.id === purchaseId);
    if (!deletedPurchase) throw new Error("Purchase not found");

    let itemsRelated = cache[b].purchase_items.filter(pi => pi.purchase_id === purchaseId);
    if (itemsRelated.length === 0 && isSupabaseConfigured && supabase) {
      itemsRelated = await db.fetchPurchaseItemsByPurchaseId(brand, purchaseId);
    }

    const nextInventory = cache[b].inventory.map(inv => ({ ...inv }));
    const deleteStockChanges: StockChangeSnapshot[] = [];

    for (const ri of itemsRelated) {
      const invIdx = findInventoryIndexByPartNo(nextInventory, ri.part_no);
      if (invIdx > -1) {
        const invElement = { ...nextInventory[invIdx] };
        const pastCount = Number(invElement.quantity || 0);
        invElement.quantity = Math.max(0, pastCount - Number(ri.quantity || 0));
        invElement.updated_at = new Date().toISOString();
        nextInventory[invIdx] = await updateInventoryRowInSupabase(b, invElement, {
          quantity: invElement.quantity,
          updated_at: invElement.updated_at
        });
        deleteStockChanges.push({
          part_no: nextInventory[invIdx].part_no,
          past_count: pastCount,
          updated_count: Number(nextInventory[invIdx].quantity || 0),
          delta: Number(nextInventory[invIdx].quantity || 0) - pastCount,
          ref_id: ri.id,
        });
      }
    }

    if (isSupabaseConfigured && supabase) {
      await supabase.schema(b).from('purchase_items').delete().eq('purchase_id', purchaseId);
      const { error: delErr } = await supabase.schema(b).from('purchases').delete().eq('id', purchaseId);
      if (delErr) {
        throw new Error(`Failed to delete purchase invoice from database: ${delErr.message}`);
      }
    }

    cache[b].inventory = nextInventory;
    cache[b].purchases = cache[b].purchases.filter(p => p.id !== purchaseId);
    cache[b].purchase_items = cache[b].purchase_items.filter(pi => pi.purchase_id !== purchaseId);

    if (!isSupabaseConfigured) {
      localStorage.setItem(`sparezy_schema_${b}_purchases`, JSON.stringify(cache[b].purchases));
      localStorage.setItem(`sparezy_schema_${b}_purchase_items`, JSON.stringify(cache[b].purchase_items));
      localStorage.setItem(`sparezy_schema_${b}_inventory`, JSON.stringify(cache[b].inventory));
    }
    idbStore.set('cache_partitions', `${b}_purchases`, cache[b].purchases);
    idbStore.set('cache_partitions', `${b}_purchase_items`, cache[b].purchase_items);
    idbStore.set('cache_partitions', `${b}_inventory`, cache[b].inventory);
    idbStore.set('sync_metadata', `${b}_inventory_synced_at`, new Date().toISOString());

    db.logTransaction(user.id, user.name, 'Delete Purchase', 'Purchases', `Deleted purchase invoice ${deletedPurchase.invoice_no} and restored inventory quantities`, deletedPurchase, { stock_changes: deleteStockChanges });
    db.notify();
  },

  getStockTransitionMap: (brand: Brand): Map<string, StockCountTransition> => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    return buildBrandStockTransitionMap({
      inventory: cache[b].inventory || [],
      sales: cache[b].sales || [],
      saleItems: cache[b].sale_items || [],
      purchases: cache[b].purchases || [],
      purchaseItems: cache[b].purchase_items || [],
      returns: cache[b].returns || [],
      logs: cache.transaction_logs || [],
    });
  },

  getBulkHistory: (brand: Brand): BulkUpdateHistory[] => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    return [...(cache[b].bulk_update_history || [])];
  },

  saveBulkHistory: (brand: Brand, history: BulkUpdateHistory[]) => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    cache[b].bulk_update_history = [...history];
    if (!isSupabaseConfigured) {
      localStorage.setItem(`sparezy_schema_${b}_bulk_update_history`, JSON.stringify(cache[b].bulk_update_history));
    }
    db.notify();
  },

  getMRPHistory: (brand: Brand): MRPHistory[] => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    return [...(cache[b].mrp_history || [])];
  },

  saveMRPHistory: (brand: Brand, history: MRPHistory[]) => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    cache[b].mrp_history = [...history];
    if (!isSupabaseConfigured) {
      localStorage.setItem(`sparezy_schema_${b}_mrp_history`, JSON.stringify(cache[b].mrp_history));
    }
    db.notify();
  },

  // Bulk processings (Excel/CSV sheets uploads)
  mrpBulkUpdate: async (brand: Brand, rows: { part_no: string; part_name?: string; hsn?: string; mrp: number }[], fileName: string, user: User, onProgress?: (progress: number, status?: string) => void): Promise<BulkUpdateHistory> => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    const inventory = cache[b].inventory;
    const mrpHistory = cache[b].mrp_history;
    const bulkHistory = cache[b].bulk_update_history;
    
    let successCount = 0;
    let failedCount = 0;
    
    onProgress?.(5, `Analyzing ${rows.length} rows and matching with inventory...`);
    
    if (isSupabaseConfigured && supabase) {
      const itemsToUpdateMap = new Map<string, any>();
      const itemsToInsertMap = new Map<string, any>();
      const mrpHistoryToInsert: any[] = [];

      const localUpdatedInventoryItemsMap = new Map<number, { item: any; mrpRec: any }>();
      const updatedOriginals: any[] = [];
      const insertedIds: string[] = [];

      // Build inventory lookup maps O(1) with exact trimmed lowercase + alphanumeric fallback
      const inventoryLookupMap = new Map<string, { item: InventoryItem; idx: number }>();
      const inventoryAlphaMap = new Map<string, { item: InventoryItem; idx: number }>();
      for (let i = 0; i < inventory.length; i++) {
        const item = inventory[i];
        if (!item || !item.part_no) continue;
        const cleanNo = String(item.part_no).trim().toLowerCase();
        const alphaNo = cleanNo.replace(/[^a-z0-9]/g, '');
        if (!inventoryLookupMap.has(cleanNo)) {
          inventoryLookupMap.set(cleanNo, { item, idx: i });
        }
        if (alphaNo && !inventoryAlphaMap.has(alphaNo)) {
          inventoryAlphaMap.set(alphaNo, { item, idx: i });
        }
      }

      for (let rIdx = 0; rIdx < rows.length; rIdx++) {
        const row = rows[rIdx];
        if (rIdx % 50 === 0 || rIdx === rows.length - 1) {
          const rowPct = 5 + Math.round(((rIdx + 1) / rows.length) * 20); // 5% to 25%
          onProgress?.(rowPct, `Audited ${rIdx + 1} of ${rows.length} rows...`);
        }
        if (!row.part_no) {
          failedCount++;
          continue;
        }

        const cleanPartNo = String(row.part_no).trim();
        const lowerPartNo = cleanPartNo.toLowerCase();
        const alphaPartNo = lowerPartNo.replace(/[^a-z0-9]/g, '');

        // Match against exact lowercase first, then alphanumeric fallback
        const matched = inventoryLookupMap.get(lowerPartNo) || (alphaPartNo ? inventoryAlphaMap.get(alphaPartNo) : undefined);

        if (matched) {
          const matchedItem = matched.item;
          const invIdx = matched.idx;
          
          // Use map to inspect if it was modified within this processing run
          const previousUpdate = itemsToUpdateMap.get(matchedItem.id);
          const oldMrp = previousUpdate ? previousUpdate.mrp : matchedItem.mrp;
          const newMrp = row.mrp;

          if (oldMrp !== newMrp) {
            const updatedItem: InventoryItem = {
              ...matchedItem,
              // Strictly overwrite only MRP; keep part_name, part_no, hsn, and quantity untouched
              part_name: matchedItem.part_name,
              part_no: matchedItem.part_no,
              hsn: matchedItem.hsn,
              quantity: matchedItem.quantity,
              mrp: newMrp,
              // If part is archived, keep it archived (do NOT unarchive)
              is_active: matchedItem.is_active,
              archived_at: matchedItem.archived_at,
              updated_at: new Date().toISOString()
            };

            itemsToUpdateMap.set(matchedItem.id, updatedItem);

            const mrpRec = {
              id: uuid(),
              part_no: matchedItem.part_no || cleanPartNo,
              old_mrp: oldMrp,
              new_mrp: newMrp,
              changed_by: `${user.name} (Bulk UPDATE)`,
              changed_at: new Date().toISOString()
            };

            mrpHistoryToInsert.push(mrpRec);
            if (!itemsToUpdateMap.has(matchedItem.id) || !updatedOriginals.some(o => o.id === matchedItem.id)) {
              updatedOriginals.push({ ...matchedItem });
            }

            localUpdatedInventoryItemsMap.set(invIdx, { item: updatedItem, mrpRec });
          }
          successCount++;
        } else {
          const previousInsert = itemsToInsertMap.get(lowerPartNo);
          const initialQty = (row as any).quantity !== undefined ? Number((row as any).quantity) : 0;
          const isZeroQty = initialQty === 0;

          if (previousInsert) {
            previousInsert.mrp = row.mrp;
            if (row.part_name?.trim()) previousInsert.part_name = row.part_name.trim();
            if (row.hsn?.trim()) previousInsert.hsn = row.hsn.trim();
            if ((row as any).quantity !== undefined) {
              const q = Number((row as any).quantity);
              previousInsert.quantity = q;
              previousInsert.is_active = q > 0;
              previousInsert.archived_at = q > 0 ? null : (previousInsert.archived_at || new Date().toISOString());
            }
            previousInsert.updated_at = new Date().toISOString();
          } else {
            const newId = uuid();
            const newPartItem: InventoryItem = {
              id: newId,
              part_no: cleanPartNo,
              part_name: row.part_name?.trim() || 'Bulk Introduced Part',
              quantity: initialQty,
              hsn: row.hsn?.trim() || '',
              mrp: row.mrp,
              brand,
              // If new part added and has zero quantity then archive that part (don't add in active list)
              is_active: !isZeroQty,
              archived_at: isZeroQty ? new Date().toISOString() : null,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString()
            };

            itemsToInsertMap.set(lowerPartNo, newPartItem);
            insertedIds.push(newId);
          }
          successCount++;
        }
      }

      const itemsToUpdate = Array.from(itemsToUpdateMap.values());
      const itemsToInsert = Array.from(itemsToInsertMap.values());

      const CHUNK_SIZE = 500;
      const CONCURRENCY_LIMIT = 5;

      const chunkMyArray = <T>(arr: T[], size: number): T[][] => {
        const result: T[][] = [];
        for (let i = 0; i < arr.length; i += size) {
          result.push(arr.slice(i, i + size));
        }
        return result;
      };

      const updateChunks = itemsToUpdate.length > 0 ? chunkMyArray(itemsToUpdate, CHUNK_SIZE) : [];
      const historyChunks = mrpHistoryToInsert.length > 0 ? chunkMyArray(mrpHistoryToInsert, CHUNK_SIZE) : [];
      const insertChunks = itemsToInsert.length > 0 ? chunkMyArray(itemsToInsert, CHUNK_SIZE) : [];
      const totalDbChunks = updateChunks.length + historyChunks.length + insertChunks.length;
      let completedDbChunks = 0;

      const reportDbChunkProgress = (stage: string) => {
        completedDbChunks++;
        const pct = 25 + Math.round((completedDbChunks / Math.max(1, totalDbChunks)) * 60); // 25% to 85%
        onProgress?.(Math.min(85, pct), `${stage} (Batch ${completedDbChunks}/${totalDbChunks})...`);
      };

      try {
        onProgress?.(25, "Transacting database updates with Supabase...");
        // 1. Process Updates in chunks
        if (updateChunks.length > 0) {
          for (let i = 0; i < updateChunks.length; i += CONCURRENCY_LIMIT) {
            const batch = updateChunks.slice(i, i + CONCURRENCY_LIMIT).map(chunk => 
              supabase.schema(b).from('inventory').upsert(chunk, { onConflict: 'id' }).then(({ error }) => {
                if (error) throw new Error("Batch update chunk failed: " + error.message);
                reportDbChunkProgress("Updating inventory MRP records");
              })
            );
            await Promise.all(batch);
          }
        }

        // 2. Process MRP History in chunks
        if (historyChunks.length > 0) {
          for (let i = 0; i < historyChunks.length; i += CONCURRENCY_LIMIT) {
            const batch = historyChunks.slice(i, i + CONCURRENCY_LIMIT).map(chunk => 
              supabase.schema(b).from('mrp_history').insert(chunk).then(({ error }) => {
                if (error) throw new Error("Batch MRP history chunk failed: " + error.message);
                reportDbChunkProgress("Writing MRP price history logs");
              })
            );
            await Promise.all(batch);
          }
        }

        // 3. Process Inserts in chunks
        if (insertChunks.length > 0) {
          for (let i = 0; i < insertChunks.length; i += CONCURRENCY_LIMIT) {
            const batch = insertChunks.slice(i, i + CONCURRENCY_LIMIT).map(chunk => 
              supabase.schema(b).from('inventory').insert(chunk).then(({ error }) => {
                if (error) throw new Error("Batch insert chunk failed: " + error.message);
                reportDbChunkProgress("Inserting new inventory parts");
              })
            );
            await Promise.all(batch);
          }
        }

        onProgress?.(88, "Synchronizing local caches and IndexedDB storage...");

        // Only update local caches if all database calls committed successfully
        const mrpRecsToPrep: any[] = [];
        for (const [idx, up] of localUpdatedInventoryItemsMap.entries()) {
          inventory[idx] = up.item;
          if (up.mrpRec) {
            mrpRecsToPrep.push(up.mrpRec);
          }
        }

        if (mrpRecsToPrep.length > 0) {
          mrpHistory.unshift(...mrpRecsToPrep);
        }

        for (const ins of itemsToInsert) {
          inventory.push(ins);
        }
        idbStore.set('cache_partitions', `${b}_inventory`, inventory);
        idbStore.set('cache_partitions', `${b}_mrp`, mrpHistory);
      } catch (dbError: any) {
        reportSupabaseError(b, 'inventory_bulk_mrp', 'batch', dbError.message || String(dbError));
        throw new Error("Bulk MRP batch commit failed: " + (dbError.message || dbError));
      }

      onProgress?.(94, "Recording bulk update transaction audit log...");
      const backupData = JSON.stringify({ updatedOriginals, insertedIds });

      const bulkId = uuid();
      const bulkRec: BulkUpdateHistory = {
        id: bulkId,
        update_type: 'MRP Update',
        file_name: fileName,
        total_rows: rows.length,
        success_rows: successCount,
        failed_rows: failedCount,
        created_by: user.name,
        created_at: new Date().toISOString(),
        can_undo: true,
        backup_data_json: backupData
      };
      
      const { error: bulkErr } = await supabase.schema(b).from('bulk_update_history').insert(bulkRec);
      if (bulkErr) {
        reportSupabaseError(b, 'bulk_update_history', 'insert', bulkErr.message);
      } else {
        bulkHistory.unshift(bulkRec);
      }
      
      db.logTransaction(user.id, user.name, 'Bulk Update', 'Bulk Updates', `Completed bulk MRP update using ${fileName}: ${successCount} successful rows, ${failedCount} failing`, null, bulkRec);
      onProgress?.(100, "MRP Bulk update completed successfully!");
      db.notify();
      return bulkRec;
    } else {
      // Offline / Local storage fallback
      const inventoryLookupMap = new Map<string, { item: InventoryItem; idx: number }>();
      const inventoryAlphaMap = new Map<string, { item: InventoryItem; idx: number }>();
      for (let i = 0; i < inventory.length; i++) {
        const item = inventory[i];
        if (!item || !item.part_no) continue;
        const cleanNo = String(item.part_no).trim().toLowerCase();
        const alphaNo = cleanNo.replace(/[^a-z0-9]/g, '');
        if (!inventoryLookupMap.has(cleanNo)) inventoryLookupMap.set(cleanNo, { item, idx: i });
        if (alphaNo && !inventoryAlphaMap.has(alphaNo)) inventoryAlphaMap.set(alphaNo, { item, idx: i });
      }

      const updatedOriginals: any[] = [];
      const insertedIds: string[] = [];

      for (let rIdx = 0; rIdx < rows.length; rIdx++) {
        const row = rows[rIdx];
        if (!row.part_no) { failedCount++; continue; }
        const cleanPartNo = String(row.part_no).trim();
        const lowerPartNo = cleanPartNo.toLowerCase();
        const alphaPartNo = lowerPartNo.replace(/[^a-z0-9]/g, '');
        const matched = inventoryLookupMap.get(lowerPartNo) || (alphaPartNo ? inventoryAlphaMap.get(alphaPartNo) : undefined);

        if (matched) {
          const matchedItem = matched.item;
          const oldMrp = matchedItem.mrp;
          const newMrp = row.mrp;
          if (oldMrp !== newMrp) {
            updatedOriginals.push({ ...matchedItem });
            matchedItem.mrp = newMrp;
            matchedItem.updated_at = new Date().toISOString();
            const mrpRec = {
              id: uuid(),
              part_no: matchedItem.part_no,
              old_mrp: oldMrp,
              new_mrp: newMrp,
              changed_by: `${user.name} (Bulk UPDATE)`,
              changed_at: new Date().toISOString()
            };
            mrpHistory.unshift(mrpRec);
          }
          successCount++;
        } else {
          const newId = uuid();
          const initialQty = (row as any).quantity !== undefined ? Number((row as any).quantity) : 0;
          const isZeroQty = initialQty === 0;
          const newPartItem: InventoryItem = {
            id: newId,
            part_no: cleanPartNo,
            part_name: row.part_name?.trim() || 'Bulk Introduced Part',
            quantity: initialQty,
            hsn: row.hsn?.trim() || '',
            mrp: row.mrp,
            brand,
            is_active: !isZeroQty,
            archived_at: isZeroQty ? new Date().toISOString() : null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
          };
          inventory.push(newPartItem);
          insertedIds.push(newId);
          successCount++;
        }
      }

      localStorage.setItem(`sparezy_schema_${b}_inventory`, JSON.stringify(inventory));
      localStorage.setItem(`sparezy_schema_${b}_mrp_history`, JSON.stringify(mrpHistory));
      idbStore.set('cache_partitions', `${b}_inventory`, inventory);
      idbStore.set('cache_partitions', `${b}_mrp`, mrpHistory);

      const bulkId = uuid();
      const backupData = JSON.stringify({ updatedOriginals, insertedIds });
      const bulkRec: BulkUpdateHistory = {
        id: bulkId,
        update_type: 'MRP Update',
        file_name: fileName,
        total_rows: rows.length,
        success_rows: successCount,
        failed_rows: failedCount,
        created_by: user.name,
        created_at: new Date().toISOString(),
        can_undo: true,
        backup_data_json: backupData
      };
      bulkHistory.unshift(bulkRec);
      localStorage.setItem(`sparezy_schema_${b}_bulk_update_history`, JSON.stringify(bulkHistory));
      db.logTransaction(user.id, user.name, 'Bulk Update', 'Bulk Updates', `Completed bulk MRP update using ${fileName}: ${successCount} successful rows, ${failedCount} failing`, null, bulkRec);
      onProgress?.(100, "MRP Bulk update completed successfully!");
      db.notify();
      return bulkRec;
    }
  },

  stockBulkUpdate: async (brand: Brand, rows: { part_no: string; part_name?: string; hsn?: string; quantity: number }[], fileName: string, user: User, onProgress?: (progress: number, status?: string) => void): Promise<BulkUpdateHistory> => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    const inventory = cache[b].inventory;
    const bulkHistory = cache[b].bulk_update_history;
    
    let successCount = 0;
    let failedCount = 0;
    
    onProgress?.(5, `Analyzing ${rows.length} rows and matching with inventory stock...`);
    
    if (isSupabaseConfigured && supabase) {
      const itemsToUpdateMap = new Map<string, any>();
      const itemsToInsertMap = new Map<string, any>();
      const localUpdatedInventoryItemsMap = new Map<number, { item: any }>();
      const updatedOriginals: any[] = [];
      const insertedIds: string[] = [];

      // Build inventory lookup maps O(1) with exact trimmed lowercase + alphanumeric fallback
      const inventoryLookupMap = new Map<string, { item: InventoryItem; idx: number }>();
      const inventoryAlphaMap = new Map<string, { item: InventoryItem; idx: number }>();
      for (let i = 0; i < inventory.length; i++) {
        const item = inventory[i];
        if (!item || !item.part_no) continue;
        const cleanNo = String(item.part_no).trim().toLowerCase();
        const alphaNo = cleanNo.replace(/[^a-z0-9]/g, '');
        if (!inventoryLookupMap.has(cleanNo)) {
          inventoryLookupMap.set(cleanNo, { item, idx: i });
        }
        if (alphaNo && !inventoryAlphaMap.has(alphaNo)) {
          inventoryAlphaMap.set(alphaNo, { item, idx: i });
        }
      }

      for (let rIdx = 0; rIdx < rows.length; rIdx++) {
        const row = rows[rIdx];
        if (rIdx % 50 === 0 || rIdx === rows.length - 1) {
          const rowPct = 5 + Math.round(((rIdx + 1) / rows.length) * 20); // 5% to 25%
          onProgress?.(rowPct, `Audited ${rIdx + 1} of ${rows.length} rows...`);
        }
        if (!row.part_no) {
          failedCount++;
          continue;
        }

        const cleanPartNo = String(row.part_no).trim();
        const lowerPartNo = cleanPartNo.toLowerCase();
        const alphaPartNo = lowerPartNo.replace(/[^a-z0-9]/g, '');

        // Match against exact lowercase first, then alphanumeric fallback
        const matched = inventoryLookupMap.get(lowerPartNo) || (alphaPartNo ? inventoryAlphaMap.get(alphaPartNo) : undefined);

        if (matched) {
          const matchedItem = matched.item;
          const invIdx = matched.idx;
          
          const updatedItem: InventoryItem = {
            ...matchedItem,
            // Strictly overwrite only stock quantity; neither part_name nor part_no nor HSN code
            part_name: matchedItem.part_name,
            part_no: matchedItem.part_no,
            hsn: matchedItem.hsn,
            quantity: row.quantity,
            // If part was in archive, just unarchive it and add quantity
            is_active: true,
            archived_at: null,
            updated_at: new Date().toISOString()
          };

          itemsToUpdateMap.set(matchedItem.id, updatedItem);
          if (!itemsToUpdateMap.has(matchedItem.id) || !updatedOriginals.some(o => o.id === matchedItem.id)) {
            updatedOriginals.push({ ...matchedItem });
          }

          localUpdatedInventoryItemsMap.set(invIdx, { item: updatedItem });
          successCount++;
        } else {
          // New part present in Excel - add directly to inventory in active mode
          const previousInsert = itemsToInsertMap.get(lowerPartNo);
          if (previousInsert) {
            previousInsert.quantity = row.quantity;
            if (row.part_name?.trim()) previousInsert.part_name = row.part_name.trim();
            if (row.hsn?.trim()) previousInsert.hsn = row.hsn.trim();
            previousInsert.is_active = true;
            previousInsert.archived_at = null;
            previousInsert.updated_at = new Date().toISOString();
          } else {
            const newId = uuid();
            const newPartItem: InventoryItem = {
              id: newId,
              part_no: cleanPartNo,
              part_name: row.part_name?.trim() || 'New Spares Part',
              quantity: row.quantity,
              hsn: row.hsn?.trim() || '',
              mrp: 0,
              brand,
              // If new part detected, just add in inventory in active mode
              is_active: true,
              archived_at: null,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString()
            };

            itemsToInsertMap.set(lowerPartNo, newPartItem);
            insertedIds.push(newId);
          }
          successCount++;
        }
      }

      const itemsToUpdate = Array.from(itemsToUpdateMap.values());
      const itemsToInsert = Array.from(itemsToInsertMap.values());

      const CHUNK_SIZE = 500;
      const CONCURRENCY_LIMIT = 5;

      const chunkMyArray = <T>(arr: T[], size: number): T[][] => {
        const result: T[][] = [];
        for (let i = 0; i < arr.length; i += size) {
          result.push(arr.slice(i, i + size));
        }
        return result;
      };

      const updateChunks = itemsToUpdate.length > 0 ? chunkMyArray(itemsToUpdate, CHUNK_SIZE) : [];
      const insertChunks = itemsToInsert.length > 0 ? chunkMyArray(itemsToInsert, CHUNK_SIZE) : [];
      const totalDbChunks = updateChunks.length + insertChunks.length;
      let completedDbChunks = 0;

      const reportDbChunkProgress = (stage: string) => {
        completedDbChunks++;
        const pct = 25 + Math.round((completedDbChunks / Math.max(1, totalDbChunks)) * 60); // 25% to 85%
        onProgress?.(Math.min(85, pct), `${stage} (Batch ${completedDbChunks}/${totalDbChunks})...`);
      };

      try {
        onProgress?.(25, "Transacting stock overwrites with Supabase...");
        if (updateChunks.length > 0) {
          for (let i = 0; i < updateChunks.length; i += CONCURRENCY_LIMIT) {
            const batch = updateChunks.slice(i, i + CONCURRENCY_LIMIT).map(chunk => 
              supabase.schema(b).from('inventory').upsert(chunk, { onConflict: 'id' }).then(({ error }) => {
                if (error) throw new Error("Batch update chunk failed: " + error.message);
                reportDbChunkProgress("Updating inventory stock quantities");
              })
            );
            await Promise.all(batch);
          }
        }

        if (insertChunks.length > 0) {
          for (let i = 0; i < insertChunks.length; i += CONCURRENCY_LIMIT) {
            const batch = insertChunks.slice(i, i + CONCURRENCY_LIMIT).map(chunk => 
              supabase.schema(b).from('inventory').insert(chunk).then(({ error }) => {
                if (error) throw new Error("Batch insert chunk failed: " + error.message);
                reportDbChunkProgress("Inserting new active parts");
              })
            );
            await Promise.all(batch);
          }
        }

        onProgress?.(88, "Synchronizing local caches and IndexedDB storage...");

        // Apply to local memory only after successful database save
        for (const [idx, up] of localUpdatedInventoryItemsMap.entries()) {
          inventory[idx] = up.item;
        }
        for (const ins of itemsToInsert) {
          inventory.push(ins);
        }
        idbStore.set('cache_partitions', `${b}_inventory`, inventory);
      } catch (batchErr: any) {
        reportSupabaseError(b, 'inventory_bulk_stock', 'batch', batchErr.message || String(batchErr));
        throw new Error("Bulk stock update batch commit failed: " + (batchErr.message || batchErr));
      }

      onProgress?.(94, "Recording bulk update transaction audit log...");
      const backupData = JSON.stringify({ updatedOriginals, insertedIds });

      const bulkId = uuid();
      const bulkRec: BulkUpdateHistory = {
        id: bulkId,
        update_type: 'Stock Update',
        file_name: fileName,
        total_rows: rows.length,
        success_rows: successCount,
        failed_rows: failedCount,
        created_by: user.name,
        created_at: new Date().toISOString(),
        can_undo: true,
        backup_data_json: backupData
      };
      
      const { error: bulkErr } = await supabase.schema(b).from('bulk_update_history').insert(bulkRec);
      if (bulkErr) {
        reportSupabaseError(b, 'bulk_update_history', 'insert', bulkErr.message);
      } else {
        bulkHistory.unshift(bulkRec);
      }
      
      db.logTransaction(user.id, user.name, 'Bulk Update', 'Bulk Updates', `Completed bulk Stock update using ${fileName}: ${successCount} items processed (${itemsToUpdate.length} updated, ${itemsToInsert.length} new parts created), ${failedCount} failed`, null, bulkRec);
      onProgress?.(100, "Stock Bulk update completed successfully!");
      db.notify();
      return bulkRec;
    } else {
      // Offline / Local storage fallback
      const inventoryLookupMap = new Map<string, { item: InventoryItem; idx: number }>();
      const inventoryAlphaMap = new Map<string, { item: InventoryItem; idx: number }>();
      for (let i = 0; i < inventory.length; i++) {
        const item = inventory[i];
        if (!item || !item.part_no) continue;
        const cleanNo = String(item.part_no).trim().toLowerCase();
        const alphaNo = cleanNo.replace(/[^a-z0-9]/g, '');
        if (!inventoryLookupMap.has(cleanNo)) inventoryLookupMap.set(cleanNo, { item, idx: i });
        if (alphaNo && !inventoryAlphaMap.has(alphaNo)) inventoryAlphaMap.set(alphaNo, { item, idx: i });
      }

      const updatedOriginals: any[] = [];
      const insertedIds: string[] = [];

      for (let rIdx = 0; rIdx < rows.length; rIdx++) {
        const row = rows[rIdx];
        if (!row.part_no) { failedCount++; continue; }
        const cleanPartNo = String(row.part_no).trim();
        const lowerPartNo = cleanPartNo.toLowerCase();
        const alphaPartNo = lowerPartNo.replace(/[^a-z0-9]/g, '');
        const matched = inventoryLookupMap.get(lowerPartNo) || (alphaPartNo ? inventoryAlphaMap.get(alphaPartNo) : undefined);

        if (matched) {
          const matchedItem = matched.item;
          updatedOriginals.push({ ...matchedItem });
          // Overwrite ONLY quantity, unarchive if archived, keep part_name, part_no, hsn untouched
          matchedItem.quantity = row.quantity;
          matchedItem.is_active = true;
          matchedItem.archived_at = null;
          matchedItem.updated_at = new Date().toISOString();
          successCount++;
        } else {
          const newId = uuid();
          const newPartItem: InventoryItem = {
            id: newId,
            part_no: cleanPartNo,
            part_name: row.part_name?.trim() || 'New Spares Part',
            quantity: row.quantity,
            hsn: row.hsn?.trim() || '',
            mrp: 0,
            brand,
            is_active: true,
            archived_at: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
          };
          inventory.push(newPartItem);
          insertedIds.push(newId);
          successCount++;
        }
      }

      localStorage.setItem(`sparezy_schema_${b}_inventory`, JSON.stringify(inventory));
      idbStore.set('cache_partitions', `${b}_inventory`, inventory);

      const bulkId = uuid();
      const backupData = JSON.stringify({ updatedOriginals, insertedIds });
      const bulkRec: BulkUpdateHistory = {
        id: bulkId,
        update_type: 'Stock Update',
        file_name: fileName,
        total_rows: rows.length,
        success_rows: successCount,
        failed_rows: failedCount,
        created_by: user.name,
        created_at: new Date().toISOString(),
        can_undo: true,
        backup_data_json: backupData
      };
      bulkHistory.unshift(bulkRec);
      localStorage.setItem(`sparezy_schema_${b}_bulk_update_history`, JSON.stringify(bulkHistory));
      db.logTransaction(user.id, user.name, 'Bulk Update', 'Bulk Updates', `Completed bulk Stock update using ${fileName}: ${successCount} items processed, ${failedCount} failed`, null, bulkRec);
      onProgress?.(100, "Stock Bulk update completed successfully!");
      db.notify();
      return bulkRec;
    }
  },

  undoBulkUpdate: async (brand: Brand, bulkId: string, user: User): Promise<void> => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    const bulkHistory = cache[b].bulk_update_history;
    let record = bulkHistory.find(h => h.id === bulkId);
    
    if (!record) throw new Error("Bulk change history not found");
    
    // Fetch backup_data_json on-demand if it isn't loaded in cache yet
    if (!record.backup_data_json && isSupabaseConfigured && supabase) {
      console.log(`[Undo Diagnostic] Fetching backup_data_json on-demand for bulk history ID: ${bulkId}...`);
      const { data, error } = await supabase
        .schema(b)
        .from('bulk_update_history')
        .select('backup_data_json')
        .eq('id', bulkId)
        .single();
      if (error) {
        throw new Error("Failed to load revert metadata: " + error.message);
      }
      record.backup_data_json = data?.backup_data_json || null;
    }
    
    if (!record.can_undo || !record.backup_data_json) {
      throw new Error("This bulk action cannot be reverted or has already been undone.");
    }
    
    if (isSupabaseConfigured && supabase) {
      try {
        let updatedOriginals: InventoryItem[] = [];
        let insertedIds: string[] = [];

        try {
          const backupObj = JSON.parse(record.backup_data_json);
          if (backupObj && Array.isArray(backupObj)) {
            // Legacy full inventory backup compatibility
            updatedOriginals = backupObj;
          } else if (backupObj && typeof backupObj === 'object') {
            updatedOriginals = backupObj.updatedOriginals || [];
            insertedIds = backupObj.insertedIds || [];
          }
        } catch (e) {
          console.error("Failed to parse bulk backup data:", e);
        }

        // Disable undo state in DB first
        const { error: bulkErr } = await supabase.schema(b).from('bulk_update_history').update({ can_undo: false }).eq('id', bulkId);
        if (bulkErr) {
          reportSupabaseError(b, 'bulk_update_history', 'update', bulkErr.message);
          throw bulkErr;
        }

        const CHUNK_SIZE = 2000;
        const CONCURRENCY_LIMIT = 10;
        
        const chunkMyArray = <T>(arr: T[], size: number): T[][] => {
          const result: T[][] = [];
          for (let i = 0; i < arr.length; i += size) {
            result.push(arr.slice(i, i + size));
          }
          return result;
        };

        // 1. Restore/Upsert original items in bulk chunks
        if (updatedOriginals.length > 0) {
          const originalChunks = chunkMyArray(updatedOriginals, CHUNK_SIZE);
          for (let i = 0; i < originalChunks.length; i += CONCURRENCY_LIMIT) {
            const batch = originalChunks.slice(i, i + CONCURRENCY_LIMIT).map(chunk => 
              supabase.schema(b).from('inventory').upsert(chunk, { onConflict: 'id' }).then(({ error }) => {
                if (error) throw new Error("Batch undo upsert chunk failed: " + error.message);
              })
            );
            await Promise.all(batch);
          }
        }

        // 2. Delete newly created parts on undo in bulk chunks
        if (insertedIds.length > 0) {
          const deleteChunks = chunkMyArray(insertedIds, CHUNK_SIZE);
          for (let i = 0; i < deleteChunks.length; i += CONCURRENCY_LIMIT) {
            const batch = deleteChunks.slice(i, i + CONCURRENCY_LIMIT).map(chunk => 
              supabase.schema(b).from('inventory').delete().in('id', chunk).then(({ error }) => {
                if (error) throw new Error("Batch undo delete chunk failed: " + error.message);
              })
            );
            await Promise.all(batch);
          }
        }

        // 3. Sync database state with cache
        await db.loadBrandData(brand);
        record.can_undo = false;
        
        db.logTransaction(user.id, user.name, 'Undo Bulk Update', 'Bulk Updates', `Reverted bulk update ${record.update_type} done via ${record.file_name}`, record, null);
        db.notify();
      } catch (err: any) {
        throw new Error(`Undo failed: ${err.message}`);
      }
    } else {
      throw new Error("Supabase is not configured. Live database transactions are required.");
    }
  },

  // On-demand targeted fetchers so invoice line items & part movement history always display
  fetchSaleItemsBySaleId: async (brand: Brand, saleId: string): Promise<SaleItem[]> => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    if (!isSupabaseConfigured || !supabase || !saleId) {
      return cache[b].sale_items.filter(si => si.sale_id === saleId);
    }

    const { data, error } = await fetchAllPaginatedPages<any>(
      async (from, to) =>
        await supabase!
          .schema(b)
          .from('sale_items')
          .select('*')
          .eq('sale_id', saleId)
          .order('id', { ascending: true })
          .range(from, to),
      1000
    );

    if (error) {
      console.error(`❌ Error fetching sale_items for sale ${saleId}:`, error);
      return cache[b].sale_items.filter(si => si.sale_id === saleId);
    }

    const scrubbed = (data || []).map(scrubRow) as SaleItem[];
    if (scrubbed.length > 0) {
      cache[b].sale_items = mergeRecordsById(cache[b].sale_items, scrubbed, false);
      idbStore.set('cache_partitions', `${b}_sale_items`, cache[b].sale_items);
      db.notify(false);
    }
    return scrubbed;
  },

  fetchPurchaseItemsByPurchaseId: async (brand: Brand, purchaseId: string): Promise<PurchaseItem[]> => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    if (!isSupabaseConfigured || !supabase || !purchaseId) {
      return cache[b].purchase_items.filter(pi => pi.purchase_id === purchaseId);
    }

    const { data, error } = await fetchAllPaginatedPages<any>(
      async (from, to) =>
        await supabase!
          .schema(b)
          .from('purchase_items')
          .select('*')
          .eq('purchase_id', purchaseId)
          .order('id', { ascending: true })
          .range(from, to),
      1000
    );

    if (error) {
      console.error(`❌ Error fetching purchase_items for purchase ${purchaseId}:`, error);
      return cache[b].purchase_items.filter(pi => pi.purchase_id === purchaseId);
    }

    const scrubbed = (data || []).map(scrubRow) as PurchaseItem[];
    if (scrubbed.length > 0) {
      cache[b].purchase_items = mergeRecordsById(cache[b].purchase_items, scrubbed, false);
      idbStore.set('cache_partitions', `${b}_purchase_items`, cache[b].purchase_items);
      db.notify(false);
    }
    return scrubbed;
  },

  fetchPartHistory: async (brand: Brand, partNo: string): Promise<void> => {
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    const cleanPartNo = (partNo || '').trim();
    if (!isSupabaseConfigured || !supabase || !cleanPartNo) return;

    const [invRes, saleItemsRes, purchaseItemsRes, returnsRes] = await Promise.all([
      supabase.schema(b).from('inventory').select('*').ilike('part_no', cleanPartNo),
      fetchAllPaginatedPages<any>(
        async (from, to) =>
          await supabase!
            .schema(b)
            .from('sale_items')
            .select('*')
            .ilike('part_no', cleanPartNo)
            .order('id', { ascending: true })
            .range(from, to),
        1000
      ),
      fetchAllPaginatedPages<any>(
        async (from, to) =>
          await supabase!
            .schema(b)
            .from('purchase_items')
            .select('*')
            .ilike('part_no', cleanPartNo)
            .order('id', { ascending: true })
            .range(from, to),
        1000
      ),
      fetchAllPaginatedPages<any>(
        async (from, to) =>
          await supabase!
            .schema(b)
            .from('returns')
            .select('*')
            .ilike('part_no', cleanPartNo)
            .order('return_date', { ascending: false })
            .range(from, to),
        1000
      ),
    ]);

    let mutated = false;

    if (!invRes.error && invRes.data && invRes.data.length > 0) {
      const scrubbedInv = invRes.data.map(scrubRow);
      cache[b].inventory = mergeRecordsById(cache[b].inventory, scrubbedInv, false);
      idbStore.set('cache_partitions', `${b}_inventory`, cache[b].inventory);
      mutated = true;
    }

    const fetchedSaleItems = (!saleItemsRes.error ? saleItemsRes.data : []).map(scrubRow) as SaleItem[];
    if (fetchedSaleItems.length > 0) {
      cache[b].sale_items = mergeRecordsById(cache[b].sale_items, fetchedSaleItems, false);
      idbStore.set('cache_partitions', `${b}_sale_items`, cache[b].sale_items);
      mutated = true;

      // Also fetch any missing parent sales so customer names / invoice numbers appear in part history
      const cachedSaleIds = new Set(cache[b].sales.map(s => s.id));
      const missingSaleIds = Array.from(new Set(fetchedSaleItems.map(si => si.sale_id).filter(id => id && !cachedSaleIds.has(id))));
      if (missingSaleIds.length > 0) {
        const { data: missingSales } = await fetchChildItemsForParentIds<any>(
          missingSaleIds,
          async (chunk, from, to) =>
            await supabase!.schema(b).from('sales').select('*').in('id', chunk).range(from, to),
          50,
          1000
        );
        if (missingSales.length > 0) {
          cache[b].sales = mergeRecordsById(cache[b].sales, missingSales.map(scrubRow), false);
          idbStore.set('cache_partitions', `${b}_sales`, cache[b].sales);
        }
      }
    }

    const fetchedPurchaseItems = (!purchaseItemsRes.error ? purchaseItemsRes.data : []).map(scrubRow) as PurchaseItem[];
    if (fetchedPurchaseItems.length > 0) {
      cache[b].purchase_items = mergeRecordsById(cache[b].purchase_items, fetchedPurchaseItems, false);
      idbStore.set('cache_partitions', `${b}_purchase_items`, cache[b].purchase_items);
      mutated = true;

      // Also fetch any missing parent purchases so dealer names / invoice numbers appear in part history
      const cachedPurchaseIds = new Set(cache[b].purchases.map(p => p.id));
      const missingPurchaseIds = Array.from(new Set(fetchedPurchaseItems.map(pi => pi.purchase_id).filter(id => id && !cachedPurchaseIds.has(id))));
      if (missingPurchaseIds.length > 0) {
        const { data: missingPurchases } = await fetchChildItemsForParentIds<any>(
          missingPurchaseIds,
          async (chunk, from, to) =>
            await supabase!.schema(b).from('purchases').select('*').in('id', chunk).range(from, to),
          50,
          1000
        );
        if (missingPurchases.length > 0) {
          cache[b].purchases = mergeRecordsById(cache[b].purchases, missingPurchases.map(scrubRow), false);
          idbStore.set('cache_partitions', `${b}_purchases`, cache[b].purchases);
        }
      }
    }

    const fetchedReturns = (!returnsRes.error ? returnsRes.data : []).map(scrubRow) as ReturnRecord[];
    if (fetchedReturns.length > 0) {
      cache[b].returns = mergeRecordsById(cache[b].returns, fetchedReturns, false);
      idbStore.set('cache_partitions', `${b}_returns`, cache[b].returns);
      mutated = true;
    }

    if (mutated) {
      db.notify(false);
    }
  },

  // Egress optimization helpers (paginated so >1,000 rows are never truncated)
  loadAllHistory: async (brand: Brand): Promise<void> => {
    if (!isSupabaseConfigured || !supabase) return;
    const b = brand.toLowerCase() as 'hyundai' | 'mahindra';
    console.log(`[Egress Optimizer] Loading complete historical archive for ${brand}...`);
    const [salesRes, saleItemsRes, purchasesRes, purchaseItemsRes, returnsRes] = await Promise.all([
      fetchAllPaginatedPages<any>(
        async (from, to) =>
          await supabase!.schema(b).from('sales').select('*').order('created_at', { ascending: false }).range(from, to),
        1000
      ),
      fetchAllPaginatedPages<any>(
        async (from, to) =>
          await supabase!.schema(b).from('sale_items').select('*').order('id', { ascending: true }).range(from, to),
        1000
      ),
      fetchAllPaginatedPages<any>(
        async (from, to) =>
          await supabase!.schema(b).from('purchases').select('*').order('created_at', { ascending: false }).range(from, to),
        1000
      ),
      fetchAllPaginatedPages<any>(
        async (from, to) =>
          await supabase!.schema(b).from('purchase_items').select('*').order('id', { ascending: true }).range(from, to),
        1000
      ),
      fetchAllPaginatedPages<any>(
        async (from, to) =>
          await supabase!.schema(b).from('returns').select('*').order('return_date', { ascending: false }).range(from, to),
        1000
      )
    ]);
    if (!salesRes.error && salesRes.data.length > 0) cache[b].sales = salesRes.data.map(scrubRow);
    if (!saleItemsRes.error && saleItemsRes.data.length > 0) cache[b].sale_items = saleItemsRes.data.map(scrubRow);
    if (!purchasesRes.error && purchasesRes.data.length > 0) cache[b].purchases = purchasesRes.data.map(scrubRow);
    if (!purchaseItemsRes.error && purchaseItemsRes.data.length > 0) cache[b].purchase_items = purchaseItemsRes.data.map(scrubRow);
    if (!returnsRes.error && returnsRes.data.length > 0) cache[b].returns = returnsRes.data.map(scrubRow);
    idbStore.set('cache_partitions', `${b}_sales`, cache[b].sales);
    idbStore.set('cache_partitions', `${b}_sale_items`, cache[b].sale_items);
    idbStore.set('cache_partitions', `${b}_purchases`, cache[b].purchases);
    idbStore.set('cache_partitions', `${b}_purchase_items`, cache[b].purchase_items);
    idbStore.set('cache_partitions', `${b}_returns`, cache[b].returns);
    db.notify();
  },

  clearOfflineCache: async (): Promise<void> => {
    await idbStore.clear('cache_partitions');
    await idbStore.clear('sync_metadata');
    console.log("[Egress Optimizer] Offline IndexedDB cache cleared.");
  },

  ensureAllBrandsLoaded: async (): Promise<void> => {
    try {
      await Promise.all([
        db.loadBrandData('Hyundai'),
        db.loadBrandData('Mahindra')
      ]);
    } catch (e) {
      console.warn("Failed to preload all brand datasets:", e);
    }
  }
};

export { egressTracker } from './lib/egressTracker';
export { idbStore } from './lib/idbStore';

