/**
 * Sparezy MIS Dashboard - TypeScript Types and Schemas
 */

export type UserRole = 'Owner' | 'Admin' | 'Manager';

export function isOwnerOrAdmin(role?: UserRole | string | null): boolean {
  if (!role) return false;
  const r = role.trim().toLowerCase();
  return r === 'owner' || r === 'admin';
}

export type UserStatus = 'Active' | 'Disabled';
export type Brand = 'Hyundai' | 'Mahindra';
export type CustomerCategory = 'Mistri' | 'Garage' | 'Walk-in' | 'Retailer';
export type PaymentType = 'UPI' | 'Cash' | 'Payment Pending' | 'Half Payment' | 'Custom Payment';
export type PaymentStatus = 'Paid' | 'Pending' | 'Custom Amount';
export type ScanSource = 'manual' | 'image' | 'pdf' | 'excel';
export type BulkUpdateType = 'Stock Update' | 'MRP Update';

export const BRAND_PURCHASE_DISCOUNT: Record<Brand, number> = {
  Hyundai: 12.0,      // Fixed 12% dealer discount
  Mahindra: 19.36     // Fixed 19.36% dealer discount
};

export interface User {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  status: UserStatus;
  per_day_salary?: number;
  created_at: string;
  password?: string;
}

export interface InventoryItem {
  id: string;
  part_no: string;
  part_name: string;
  quantity: number;
  hsn: string;
  mrp: number;
  brand: Brand;
  is_active: boolean;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface Customer {
  id: string;
  customer_name: string;
  customer_category: CustomerCategory;
  phone?: string;
  address?: string;
  starting_balance: number; // Amount they owe (positive = customer has to pay/pending; negative = advance)
  starting_balance_type?: 'To Receive' | 'To Give'; // Khatabook format: To Receive (Customer owes) or To Give (Advance)
  current_balance?: number;
  created_at: string;
}

export interface CustomerLedgerEntry {
  id: string;
  customer_id: string;
  customer_name: string;
  brand: Brand;
  date: string;
  entry_type: 'Starting Balance' | 'Sale Bill' | 'Payment Received' | 'Item Return Refund' | 'Item Return Credit' | 'Manual Adjustment';
  reference_no?: string; // invoice_no or return_id
  debit: number; // Amount customer owes us (increases pending)
  credit: number; // Amount customer paid us or return credit (decreases pending)
  balance: number; // Net running balance after this transaction
  payment_mode?: string; // Cash, UPI, Bank Transfer
  notes?: string;
  created_by: string;
  created_at: string;
}

export interface SaleItem {
  id: string;
  sale_id: string;
  part_no: string;
  part_name: string;
  quantity: number;
  mrp: number;
  is_net_price?: boolean; // If true, sold at net price directly, overriding discount
  net_price?: number;
  discount_percentage: number;
  final_amount: number;
  returned_quantity: number;
  created_at: string;
}

export interface Sale {
  id: string;
  invoice_no: string;
  customer_id: string;
  customer_name: string;
  customer_category: CustomerCategory;
  sale_date: string;
  subtotal: number;
  discount_percentage: number;
  discount_amount: number;
  total_amount: number;
  payment_type: PaymentType;
  payment_status: PaymentStatus;
  paid_amount: number;
  pending_amount: number;
  has_return?: boolean;
  returned_items_count?: number;
  created_by: string; // User Name
  created_by_role?: UserRole | string;
  created_at: string;
  items?: SaleItem[];
}

export interface HighValueSoldPart {
  part_no: string;
  part_name: string;
  quantity: number;
  mrp: number;
  final_amount: number;
  current_stock?: number;
  invoice_no?: string;
  customer_name?: string;
}

export interface DailyCashHandover {
  id: string;
  brand: Brand;
  date: string; // YYYY-MM-DD
  closed_by_name: string;
  closed_by_role: string;
  closed_by_id: string;
  total_sales_value: number;
  total_invoices_count: number;
  total_items_sold: number;
  expected_cash: number;
  actual_cash: number;
  discrepancy: number; // actual - expected
  status: 'Matched' | 'Shortage' | 'Surplus';
  cash_sales_total: number;
  online_upi_total: number;
  pending_credit_total: number;
  notes?: string;
  high_value_parts: HighValueSoldPart[];
  created_at: string;
  verified_by_owner?: boolean;
  verified_at?: string;
  verified_by_name?: string;
}

export interface ReturnRecord {
  id: string;
  sale_id: string;
  sale_item_id: string;
  customer_id: string;
  customer_name: string;
  part_no: string;
  part_name: string;
  returned_quantity: number;
  unit_price: number;
  refund_amount: number;
  payment_treatment: 'Refund Paid (Cash/UPI)' | 'Kept in Customer Ledger (Credit)';
  return_date: string;
  notes?: string;
  created_by: string;
  created_at: string;
}

export interface PurchaseItem {
  id: string;
  purchase_id: string;
  part_no: string;
  part_name: string;
  hsn: string;
  quantity: number;
  mrp: number;
  is_new_part: boolean;
  matched_inventory: boolean;
  created_at: string;
}

export interface Purchase {
  id: string;
  dealer_name: string;
  invoice_no: string;
  invoice_date: string;
  subtotal: number;
  dealer_discount_percentage: number;
  discount_amount: number;
  total_after_discount: number;
  scan_source: ScanSource;
  brand?: Brand;
  created_by: string;
  created_at: string;
  items?: PurchaseItem[];
}

export interface OrderRequest {
  id: string;
  brand: Brand;
  part_no: string;
  part_name: string;
  quantity: number;
  urgency?: 'Low' | 'Normal' | 'Medium' | 'High' | 'Emergency' | 'Critical';
  reason?: string;
  customer_name?: string;
  customer_phone?: string;
  notes?: string;
  requested_by: string; // User Name
  requested_by_role?: string;
  manager_id?: string;
  status: 'Pending' | 'Accepted' | 'Rejected' | 'Ordered' | 'Ordered with Dealer' | 'Received';
  accepted_by?: string;
  reviewed_by?: string;
  action_notes?: string;
  created_at: string;
  updated_at: string;
}

export interface StaffAttendance {
  id: string;
  user_id: string;
  user_name: string;
  date: string; // YYYY-MM-DD
  status: 'Present' | 'Absent' | 'Half Day' | 'Paid Leave';
  per_day_salary: number;
  salary_earned: number; // e.g. Present: 1x, Half Day: 0.5x, Absent: 0x
  notes?: string;
  marked_by: string;
  created_at: string;
}

export interface StaffSalaryProfile {
  user_id: string;
  user_name: string;
  per_day_salary: number;
  advance_deductions?: number;
  bonuses?: number;
}

export interface BulkUpdateHistory {
  id: string;
  update_type: BulkUpdateType;
  file_name: string;
  total_rows: number;
  success_rows: number;
  failed_rows: number;
  created_by: string;
  created_at: string;
  can_undo: boolean;
  backup_data_json?: string;
}

export interface MRPHistory {
  id: string;
  part_no: string;
  old_mrp: number;
  new_mrp: number;
  changed_by: string;
  changed_at: string;
}

export interface TransactionLog {
  id: string;
  user_id: string;
  user_name: string;
  action_type: string;
  module_name: string;
  description: string;
  old_data: string | null;
  new_data: string | null;
  created_at: string;
}

export interface PartInventoryEdit {
  id: string;
  brand: Brand;
  part_no: string;
  action: 'edit' | 'create' | 'delete' | 'archive' | 'unarchive';
  user_id: string;
  user_name: string;
  user_role: string;
  old_quantity?: number;
  new_quantity?: number;
  old_part_name?: string;
  new_part_name?: string;
  old_hsn?: string;
  new_hsn?: string;
  old_mrp?: number;
  new_mrp?: number;
  old_status?: boolean;
  new_status?: boolean;
  summary: string;
  created_at: string;
}

export interface EstimateItem {
  id: string;
  part_no: string;
  part_name: string;
  quantity: number;
  mrp: number;
  is_net_price?: boolean;
  net_price?: number;
  discount_percentage: number;
  final_amount: number;
  hsn?: string;
}

export type EstimateStatus = 'Draft' | 'Sent' | 'Converted to Bill' | 'Cancelled';

export interface Estimate {
  id: string;
  estimate_no: string;
  brand: Brand;
  customer_id?: string;
  customer_name: string;
  customer_phone?: string;
  customer_category: CustomerCategory;
  items: EstimateItem[];
  subtotal: number;
  discount_percentage: number;
  discount_amount: number;
  total_amount: number;
  notes?: string;
  status: EstimateStatus;
  converted_sale_id?: string;
  converted_invoice_no?: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export type InventoryMovementType =
  | 'sale'
  | 'sale_return'
  | 'sale_undo'
  | 'purchase'
  | 'purchase_delete'
  | 'manual_adjustment'
  | 'bulk_update'
  | 'historical_recovery';

export interface InventoryMovement {
  id: string;
  brand?: Brand;
  part_id?: string | null;
  part_no: string;
  part_name?: string;
  movement_type: InventoryMovementType;
  quantity_change: number;
  quantity_before?: number | null;
  quantity_after?: number | null;
  reference_type: 'sale' | 'return' | 'purchase' | 'bulk_update' | 'manual' | 'reconciliation';
  reference_id: string;
  reference_item_id?: string | null;
  operation_id?: string | null;
  created_by: string;
  created_by_role?: string;
  notes?: string;
  created_at: string;
}

export type ReconciliationItemClassification =
  | 'CONFIRMED_DEDUCTED'
  | 'CONFIRMED_MISSING'
  | 'PARTIAL_DEDUCTION'
  | 'UNCERTAIN'
  | 'ALREADY_RECOVERED'
  | 'RETURNED_OR_CANCELLED'
  | 'UNRECOVERABLE';

export type ReconciliationActionType =
  | 'RECOVER_ITEMS'
  | 'DEDUCT_STOCK'
  | 'RECOVER_AND_DEDUCT';

export interface StockReconciliationRun {
  id: string;
  brand: Brand;
  mode: 'dry_run' | 'apply';
  operator_id: string;
  operator_name: string;
  operator_role: string;
  backup_confirmed: boolean;
  total_invoices_scanned: number;
  missing_sale_items_count: number;
  already_deducted_count: number;
  missing_deductions_count: number;
  partial_deductions_count: number;
  unverified_count: number;
  recovered_invoices_count: number;
  total_units_recovered: number;
  status: 'completed' | 'partial' | 'failed' | 'dry_run';
  summary_notes?: string;
  created_at: string;
  completed_at?: string | null;
}

export interface StockReconciliationEntry {
  id: string;
  run_id: string;
  brand: Brand;
  sale_id: string;
  sale_item_id: string;
  invoice_no: string;
  part_id?: string | null;
  part_no: string;
  part_name: string;
  adjustment_qty: number;
  action_type: ReconciliationActionType;
  status: 'applied' | 'skipped_already_recovered' | 'skipped_insufficient_stock' | 'flagged_manual';
  operator_id: string;
  operator_name: string;
  notes?: string;
  created_at: string;
}

export interface ReconciliationItemAnalysis {
  saleId: string;
  invoiceNo: string;
  saleDate: string;
  saleItemId: string;
  partId?: string | null;
  partNo: string;
  partName: string;
  mrp: number;
  discountPercentage: number;
  finalAmount: number;
  isNetPrice?: boolean;
  netPrice?: number;
  soldQty: number;
  returnedQty: number;
  netSoldQty: number;
  alreadyDeductedQty: number;
  alreadyRecoveredQty: number;
  missingDeductQty: number;
  currentStock: number | null;
  proposedDeduction: number;
  projectedStock: number | null;
  negativeStockRisk: boolean;
  itemRecoveredFromAudit: boolean;
  missingInSaleItemsTable: boolean;
  classification: ReconciliationItemClassification;
  confidence: 'high' | 'medium' | 'low';
  evidenceNotes: string[];
  recoveredSaleItem?: SaleItem;
}

export interface ReconciliationInvoiceAnalysis {
  saleId: string;
  invoiceNo: string;
  brand: Brand;
  saleDate: string;
  createdAt: string;
  customerId: string;
  customerName: string;
  totalAmount: number;
  operatorName: string;
  operatorRole: 'Owner' | 'Admin' | 'Manager' | 'Unknown';
  hasDbSaleItems: boolean;
  hasAuditCreateLog: boolean;
  auditSaleItemsCount: number;
  dbSaleItemsCount: number;
  isUndoneInAudit: boolean;
  hasReturns: boolean;
  hasBulkStockOverwriteAfterSale: boolean;
  classification:
    | 'HEALTHY'
    | 'MISSING_SALE_ITEMS_RECOVERABLE'
    | 'UNRECOVERABLE_MISSING_ITEMS'
    | 'MISSING_STOCK_DEDUCTION'
    | 'PARTIAL_STOCK_DEDUCTION'
    | 'UNCERTAIN_NEEDS_REVIEW'
    | 'ALREADY_RECOVERED'
    | 'RETURNED_OR_UNDONE';
  proposedAction: 'NONE' | 'RECOVER_ITEMS_ONLY' | 'DEDUCT_STOCK_ONLY' | 'RECOVER_AND_DEDUCT' | 'MANUAL_REVIEW';
  proposedTotalQtyDeduction: number;
  items: ReconciliationItemAnalysis[];
  evidenceNotes: string[];
}

export interface ReconciliationPartSummary {
  partId?: string | null;
  partNo: string;
  partName: string;
  currentStock: number;
  totalSoldUnitsAffected: number;
  alreadyDeductedUnits: number;
  proposedDeduction: number;
  projectedStock: number;
  negativeStockRisk: boolean;
  affectedInvoiceCount: number;
  uncertainInvoiceCount: number;
}

export interface ReconciliationScanReport {
  scanId: string;
  brand: Brand;
  scannedAt: string;
  auditLogCoverageTotal: number;
  earliestAuditLogDate?: string | null;
  latestAuditLogDate?: string | null;
  hasInventoryMovementsTable: boolean;
  hasReconciliationTables: boolean;
  totalInvoicesScanned: number;
  healthyInvoicesCount: number;
  missingSaleItemsCount: number;
  recoverableMissingItemsCount: number;
  alreadyDeductedItemsCount: number;
  missingStockDeductionsCount: number;
  partialStockDeductionsCount: number;
  unverifiedTransactionsCount: number;
  recoveredInvoicesCount: number;
  totalProposedUnitsDeduction: number;
  negativeStockPartsCount: number;
  roleBreakdown: {
    Owner: { total: number; affected: number; missingItems: number; missingStock: number; uncertain: number };
    Admin: { total: number; affected: number; missingItems: number; missingStock: number; uncertain: number };
    Manager: { total: number; affected: number; missingItems: number; missingStock: number; uncertain: number };
    Unknown: { total: number; affected: number; missingItems: number; missingStock: number; uncertain: number };
  };
  rootCauseFindings: string[];
  invoices: ReconciliationInvoiceAnalysis[];
  partSummaries: ReconciliationPartSummary[];
}

export interface DatabaseBackupSnapshot {
  backupId: string;
  createdAt: string;
  createdBy: string;
  createdByRole: string;
  source: 'supabase' | 'local';
  counts: Record<string, number>;
  public: {
    users: User[];
    customers: Customer[];
    customer_ledger: CustomerLedgerEntry[];
    order_requests: OrderRequest[];
    staff_attendance: StaffAttendance[];
    estimates: Estimate[];
    transaction_logs: TransactionLog[];
    stock_reconciliation_runs: StockReconciliationRun[];
    stock_reconciliation_entries: StockReconciliationEntry[];
  };
  hyundai: {
    inventory: InventoryItem[];
    sales: Sale[];
    sale_items: SaleItem[];
    returns: ReturnRecord[];
    purchases: Purchase[];
    purchase_items: PurchaseItem[];
    bulk_update_history: BulkUpdateHistory[];
    mrp_history: MRPHistory[];
    inventory_movements: InventoryMovement[];
  };
  mahindra: {
    inventory: InventoryItem[];
    sales: Sale[];
    sale_items: SaleItem[];
    returns: ReturnRecord[];
    purchases: Purchase[];
    purchase_items: PurchaseItem[];
    bulk_update_history: BulkUpdateHistory[];
    mrp_history: MRPHistory[];
    inventory_movements: InventoryMovement[];
  };
}


