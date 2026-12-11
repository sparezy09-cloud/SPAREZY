import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  DatabaseBackup,
  Download,
  FileSpreadsheet,
  History,
  Lock,
  RefreshCw,
  Search,
  ShieldCheck,
  Terminal,
  X,
} from 'lucide-react';
import {
  Brand,
  DatabaseBackupSnapshot,
  ReconciliationInvoiceAnalysis,
  ReconciliationScanReport,
  StockReconciliationEntry,
  StockReconciliationRun,
  User,
} from '../types';
import { db } from '../dbStore';
import {
  downloadBackupExcel,
  downloadBackupJson,
  exportReconciliationReportCsv,
  exportReconciliationReportExcel,
  RecoveryExecutionResult,
} from '../lib/stockReconciliation';
import sqlMigrationRaw from '../../supabase_stock_integrity_and_reconciliation.sql?raw';

interface StockReconciliationPanelProps {
  activeBrand: Brand;
  user: User;
  onNotice?: (message: string) => void;
}

type ReportTab = 'invoices' | 'parts' | 'history';
type InvoiceFilter =
  | 'ALL'
  | 'ACTIONABLE'
  | 'MISSING_ITEMS'
  | 'MISSING_STOCK'
  | 'UNCERTAIN'
  | 'RECOVERED'
  | 'HEALTHY';

const CLASSIFICATION_LABEL: Record<ReconciliationInvoiceAnalysis['classification'], string> = {
  HEALTHY: 'Verified Healthy',
  MISSING_SALE_ITEMS_RECOVERABLE: 'Missing Sale Items (Recoverable)',
  UNRECOVERABLE_MISSING_ITEMS: 'Unrecoverable Missing Items',
  MISSING_STOCK_DEDUCTION: 'Missing Stock Deduction',
  PARTIAL_STOCK_DEDUCTION: 'Partial Stock Deduction',
  UNCERTAIN_NEEDS_REVIEW: 'Uncertain — Manual Review',
  ALREADY_RECOVERED: 'Recovered Permanently',
  RETURNED_OR_UNDONE: 'Returned / Undone',
};

export default function StockReconciliationPanel({
  activeBrand,
  user,
  onNotice,
}: StockReconciliationPanelProps) {
  const isOwner = String(user.role || '').trim().toLowerCase() === 'owner';

  const [selectedBrand, setSelectedBrand] = useState<Brand>(activeBrand);
  const [scanning, setScanning] = useState(false);
  const [backingUp, setBackingUp] = useState(false);
  const [report, setReport] = useState<ReconciliationScanReport | null>(null);
  const [lastBackup, setLastBackup] = useState<DatabaseBackupSnapshot | null>(null);
  const [backupConfirmed, setBackupConfirmed] = useState(false);

  const [reportTab, setReportTab] = useState<ReportTab>('invoices');
  const [invoiceFilter, setInvoiceFilter] = useState<InvoiceFilter>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedInvoiceIds, setExpandedInvoiceIds] = useState<Record<string, boolean>>({});
  const [selectedItemKeys, setSelectedItemKeys] = useState<Set<string>>(new Set());

  const [historyRuns, setHistoryRuns] = useState<StockReconciliationRun[]>([]);
  const [historyEntries, setHistoryEntries] = useState<StockReconciliationEntry[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(false);

  const [isApprovalModalOpen, setIsApprovalModalOpen] = useState(false);
  const [approvalText, setApprovalText] = useState('');
  const [applying, setApplying] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number }>({ done: 0, total: 0 });
  const [lastResult, setLastResult] = useState<RecoveryExecutionResult | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [showSqlModal, setShowSqlModal] = useState(false);
  const [sqlText, setSqlText] = useState<string>('');
  const [sqlCopied, setSqlCopied] = useState(false);

  useEffect(() => {
    setSelectedBrand(activeBrand);
  }, [activeBrand]);

  const loadHistory = async (targetBrand?: Brand) => {
    if (!isOwner) return;
    setLoadingHistory(true);
    try {
      const [runs, entries] = await Promise.all([
        db.getStockReconciliationRuns(targetBrand || selectedBrand),
        db.getStockReconciliationEntries(),
      ]);
      setHistoryRuns(runs);
      setHistoryEntries(entries);
    } catch (err: any) {
      setErrorBanner(err.message || 'Could not load permanent recovery history.');
    } finally {
      setLoadingHistory(false);
    }
  };

  useEffect(() => {
    if (isOwner) {
      loadHistory(selectedBrand);
    }
  }, [selectedBrand, isOwner]);

  // Strict Owner-only render guard
  if (!isOwner) {
    return null;
  }

  const handleOpenSqlMigration = () => {
    setSqlText(sqlMigrationRaw);
    setShowSqlModal(true);
  };

  const handleCopySql = () => {
    navigator.clipboard.writeText(sqlText);
    setSqlCopied(true);
    setTimeout(() => setSqlCopied(false), 2500);
  };

  const handleDownloadBackup = async (format: 'json' | 'excel') => {
    setErrorBanner(null);
    setBackingUp(true);
    try {
      const snapshot = await db.exportFullDatabaseBackup(user);
      setLastBackup(snapshot);
      if (format === 'json') {
        downloadBackupJson(snapshot);
      } else {
        downloadBackupExcel(snapshot);
      }
      setBackupConfirmed(true);
      onNotice?.(`Complete database backup exported (${format.toUpperCase()}).`);
    } catch (err: any) {
      setErrorBanner(`Backup export failed: ${err.message || 'Unknown error'}`);
    } finally {
      setBackingUp(false);
    }
  };

  const handleScanAllHistorical = async () => {
    setErrorBanner(null);
    setLastResult(null);
    setScanning(true);
    try {
      const { report: scanReport } = await db.scanHistoricalStockReconciliation(selectedBrand, user);
      setReport(scanReport);

      // Default-select ONLY high-confidence actionable items (never auto-select UNCERTAIN or negative-risk items)
      const defaultKeys = new Set<string>();
      for (const inv of scanReport.invoices) {
        for (const item of inv.items) {
          const canAutoRestoreItems = Boolean(item.missingInSaleItemsTable && item.recoveredSaleItem);
          const canAutoDeduct =
            (item.classification === 'CONFIRMED_MISSING' ||
              item.classification === 'PARTIAL_DEDUCTION') &&
            item.proposedDeduction > 0 &&
            !item.negativeStockRisk;
          if (canAutoRestoreItems || canAutoDeduct) {
            defaultKeys.add(`${item.saleId}::${item.saleItemId}`);
          }
        }
      }
      setSelectedItemKeys(defaultKeys);
      setReportTab('invoices');
      await loadHistory(selectedBrand);
      onNotice?.(
        `Dry-run scan finished for ${selectedBrand}: ${scanReport.totalInvoicesScanned} invoices analyzed (no inventory modified).`
      );
    } catch (err: any) {
      setErrorBanner(`Historical scan failed: ${err.message || 'Unknown error'}`);
    } finally {
      setScanning(false);
    }
  };

  const eligibleItemCount = useMemo(() => {
    if (!report) return 0;
    let count = 0;
    for (const inv of report.invoices) {
      for (const item of inv.items) {
        const key = `${item.saleId}::${item.saleItemId}`;
        if (!selectedItemKeys.has(key)) continue;
        const needsItem = Boolean(item.missingInSaleItemsTable && item.recoveredSaleItem);
        const needsStock = item.proposedDeduction > 0 && !item.negativeStockRisk;
        if (needsItem || needsStock) count += 1;
      }
    }
    return count;
  }, [report, selectedItemKeys]);

  const selectedUnitsTotal = useMemo(() => {
    if (!report) return 0;
    let units = 0;
    for (const inv of report.invoices) {
      for (const item of inv.items) {
        const key = `${item.saleId}::${item.saleItemId}`;
        if (selectedItemKeys.has(key) && item.proposedDeduction > 0 && !item.negativeStockRisk) {
          units += item.proposedDeduction;
        }
      }
    }
    return units;
  }, [report, selectedItemKeys]);

  const filteredInvoices = useMemo(() => {
    if (!report) return [];
    const q = searchQuery.trim().toLowerCase();
    return report.invoices.filter((inv) => {
      if (invoiceFilter === 'ACTIONABLE') {
        if (
          inv.classification === 'HEALTHY' ||
          inv.classification === 'ALREADY_RECOVERED' ||
          inv.classification === 'RETURNED_OR_UNDONE'
        ) {
          return false;
        }
      } else if (invoiceFilter === 'MISSING_ITEMS') {
        if (
          inv.classification !== 'MISSING_SALE_ITEMS_RECOVERABLE' &&
          inv.classification !== 'UNRECOVERABLE_MISSING_ITEMS'
        ) {
          return false;
        }
      } else if (invoiceFilter === 'MISSING_STOCK') {
        if (
          inv.classification !== 'MISSING_STOCK_DEDUCTION' &&
          inv.classification !== 'PARTIAL_STOCK_DEDUCTION'
        ) {
          return false;
        }
      } else if (invoiceFilter === 'UNCERTAIN') {
        if (
          inv.classification !== 'UNCERTAIN_NEEDS_REVIEW' &&
          inv.classification !== 'UNRECOVERABLE_MISSING_ITEMS'
        ) {
          return false;
        }
      } else if (invoiceFilter === 'RECOVERED') {
        if (inv.classification !== 'ALREADY_RECOVERED') return false;
      } else if (invoiceFilter === 'HEALTHY') {
        if (inv.classification !== 'HEALTHY') return false;
      }

      if (!q) return true;
      return (
        inv.invoiceNo.toLowerCase().includes(q) ||
        inv.saleId.toLowerCase().includes(q) ||
        inv.customerName.toLowerCase().includes(q) ||
        inv.operatorName.toLowerCase().includes(q) ||
        inv.items.some(
          (it) =>
            it.partNo.toLowerCase().includes(q) || it.partName.toLowerCase().includes(q)
        )
      );
    });
  }, [report, invoiceFilter, searchQuery]);

  const filteredPartSummaries = useMemo(() => {
    if (!report) return [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return report.partSummaries;
    return report.partSummaries.filter(
      (p) => p.partNo.toLowerCase().includes(q) || p.partName.toLowerCase().includes(q)
    );
  }, [report, searchQuery]);

  const toggleItemSelection = (saleId: string, saleItemId: string) => {
    const key = `${saleId}::${saleItemId}`;
    setSelectedItemKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleConfirmAndApplyRecovery = async () => {
    if (!report || applying) return;
    if (approvalText.trim().toUpperCase() !== 'CONFIRM RECOVERY') {
      setErrorBanner('Please type CONFIRM RECOVERY in uppercase to authorize execution.');
      return;
    }

    setErrorBanner(null);
    setApplying(true);
    setProgress({ done: 0, total: eligibleItemCount });

    try {
      const result = await db.applyHistoricalStockReconciliation({
        report,
        selectedItemKeys,
        operator: user,
        allowApply: true,
        backupConfirmed,
        onProgress: (done, total) => setProgress({ done, total }),
      });

      setLastResult(result);
      setIsApprovalModalOpen(false);
      setApprovalText('');

      // Re-scan cleanly in Dry-Run mode so metrics reflect updated recovered state (and 0 pending duplicates)
      const { report: postReport } = await db.scanHistoricalStockReconciliation(selectedBrand, user);
      setReport(postReport);
      setSelectedItemKeys(new Set());
      await loadHistory(selectedBrand);
      onNotice?.(
        `Recovery applied: ${result.appliedCount} items processed, ${result.run.total_units_recovered} units adjusted.`
      );
    } catch (err: any) {
      setErrorBanner(err.message || 'Failed to apply approved recovery.');
    } finally {
      setApplying(false);
    }
  };

  const displayedHistoryEntries = useMemo(() => {
    if (!selectedRunId) return historyEntries.filter((e) => e.brand === selectedBrand).slice(0, 100);
    return historyEntries.filter((e) => e.run_id === selectedRunId);
  }, [historyEntries, selectedRunId, selectedBrand]);

  return (
    <section
      aria-label="Owner Stock Reconciliation and Historical Recovery"
      className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden"
    >
      {/* Top Bar Contract: Title/Subtitle — Brand Selector — Primary Actions */}
      <div className="p-5 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-xs text-slate-500">
            <Lock className="w-3.5 h-3.5 text-slate-700" />
            <span>Owner-Only Integrity Console</span>
            <span aria-hidden="true">·</span>
            <span>Dry-Run Safe</span>
            <span aria-hidden="true">·</span>
            <span>Idempotent Recovery Ledger</span>
          </div>
          <h3 className="text-lg font-bold text-slate-900 tracking-tight">
            Stock Reconciliation &amp; Historical Sales Recovery
          </h3>
          <p className="text-xs text-slate-500 max-w-2xl">
            Scans all historical invoices and audit logs without truncation, restores missing{' '}
            <code className="font-mono text-slate-700">sale_items</code>, previews verified stock
            adjustments, and applies approved deductions atomically with permanent duplicate protection.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {/* Brand Segmented Control */}
          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg border border-slate-200">
            {(['Hyundai', 'Mahindra'] as Brand[]).map((b) => (
              <button
                key={b}
                type="button"
                onClick={() => {
                  setSelectedBrand(b);
                  setReport(null);
                  setLastResult(null);
                }}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md transition whitespace-nowrap shrink-0 cursor-pointer ${
                  selectedBrand === b
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {b}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={handleOpenSqlMigration}
            className="px-3 py-2 text-xs font-semibold text-slate-700 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-lg transition flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Terminal className="w-3.5 h-3.5 text-slate-600" />
            Integrity SQL
          </button>

          <button
            type="button"
            onClick={handleScanAllHistorical}
            disabled={scanning}
            className="px-4 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition flex items-center gap-1.5 whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${scanning ? 'animate-spin' : ''}`} />
            {scanning ? `Scanning ${selectedBrand}...` : 'Scan All Historical Sales'}
          </button>
        </div>
      </div>

      <div className="p-5 space-y-5">
        {/* Step 1: Complete Pre-Recovery Backup & Schema Check */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 p-4 rounded-xl bg-slate-50 border border-slate-200">
          <div className="space-y-1 text-xs">
            <p className="font-bold text-slate-900 flex items-center gap-1.5">
              <DatabaseBackup className="w-4 h-4 text-slate-700" />
              Pre-Recovery Full Database Backup
            </p>
            <p className="text-slate-600">
              Export all tables across <code className="font-mono">public</code>,{' '}
              <code className="font-mono">hyundai</code>, and{' '}
              <code className="font-mono">mahindra</code> before approving any historical stock changes.
              {lastBackup && (
                <span className="text-emerald-700 font-semibold ml-1.5">
                  Backup saved at {new Date(lastBackup.createdAt).toLocaleTimeString()} ({Object.values(lastBackup.counts).reduce((a, b) => a + b, 0)} rows).
                </span>
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => handleDownloadBackup('json')}
              disabled={backingUp}
              className="px-3 py-2 text-xs font-semibold text-slate-700 bg-white hover:bg-slate-100 border border-slate-200 rounded-lg flex items-center gap-1.5 whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              {backingUp ? 'Exporting...' : 'Download JSON Backup'}
            </button>
            <button
              type="button"
              onClick={() => handleDownloadBackup('excel')}
              disabled={backingUp}
              className="px-3 py-2 text-xs font-semibold text-slate-700 bg-white hover:bg-slate-100 border border-slate-200 rounded-lg flex items-center gap-1.5 whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer"
            >
              <FileSpreadsheet className="w-3.5 h-3.5" />
              Download Excel Backup
            </button>
            <label className="flex items-center gap-1.5 text-xs font-medium text-slate-700 pl-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={backupConfirmed}
                onChange={(e) => setBackupConfirmed(e.target.checked)}
                className="rounded border-slate-300 text-slate-900"
              />
              Backup confirmed
            </label>
          </div>
        </div>

        {/* Error & Post-Execution Result Notices */}
        {errorBanner && (
          <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-900 text-xs flex items-start justify-between gap-3">
            <div className="flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <span>{errorBanner}</span>
            </div>
            <button
              type="button"
              onClick={() => setErrorBanner(null)}
              className="text-rose-600 hover:text-rose-900 cursor-pointer"
              aria-label="Dismiss error"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {lastResult && (
          <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-950 text-xs space-y-1">
            <div className="flex items-center justify-between gap-2">
              <p className="font-bold flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                Recovery Run Completed ({lastResult.run.brand})
              </p>
              <span className="font-mono tabular-nums text-emerald-800">
                Run ID: {lastResult.run.id.slice(0, 8).toUpperCase()}
              </span>
            </div>
            <p className="text-emerald-800 tabular-nums">
              Applied entries: <strong>{lastResult.appliedCount}</strong> · Units deducted:{' '}
              <strong>{lastResult.run.total_units_recovered}</strong> · Duplicates skipped:{' '}
              <strong>{lastResult.skippedDuplicateCount}</strong> · Insufficient-stock skipped:{' '}
              <strong>{lastResult.skippedInsufficientStockCount}</strong>
            </p>
          </div>
        )}

        {applying && (
          <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-2 text-xs">
            <div className="flex items-center justify-between font-semibold text-slate-800 tabular-nums">
              <span>Applying Owner-approved recovery in atomic batches...</span>
              <span>
                {progress.done} / {progress.total}
              </span>
            </div>
            <div className="w-full h-2 bg-slate-200 rounded-full overflow-hidden">
              <div
                className="h-full bg-slate-900 transition-all duration-200"
                style={{
                  width: `${progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0}%`,
                }}
              />
            </div>
          </div>
        )}

        {/* Dry-Run Scan Metrics & Findings */}
        {report && (
          <div className="space-y-5">
            {/* Dry Run Banner */}
            <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
              <div className="space-y-0.5 text-amber-950">
                <p className="font-bold flex items-center gap-1.5">
                  <ShieldCheck className="w-4 h-4 text-amber-700" />
                  Dry-Run Preview Active — Zero Inventory Changes Applied
                </p>
                <p className="text-amber-800">
                  Scanned {report.brand} · {report.auditLogCoverageTotal.toLocaleString()} audit logs analyzed
                  {report.earliestAuditLogDate
                    ? ` (since ${new Date(report.earliestAuditLogDate).toLocaleDateString()})`
                    : ''}
                  {!report.hasReconciliationTables &&
                    ' · Run Integrity SQL migration to enable server-side recovery locks.'}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => exportReconciliationReportExcel(report)}
                  className="px-3 py-1.5 text-xs font-semibold text-slate-800 bg-white hover:bg-slate-100 border border-slate-300 rounded-lg flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5" />
                  Export Excel
                </button>
                <button
                  type="button"
                  onClick={() => exportReconciliationReportCsv(report)}
                  className="px-3 py-1.5 text-xs font-semibold text-slate-800 bg-white hover:bg-slate-100 border border-slate-300 rounded-lg flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  Export CSV
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setApprovalText('');
                    setErrorBanner(null);
                    setIsApprovalModalOpen(true);
                  }}
                  disabled={applying || eligibleItemCount === 0}
                  className="px-4 py-1.5 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-lg transition disabled:opacity-40 whitespace-nowrap cursor-pointer"
                >
                  Approve &amp; Apply ({eligibleItemCount} items / {selectedUnitsTotal} units)
                </button>
              </div>
            </div>

            {/* 7 Required KPI Summary Cards (tabular-nums, single-elevation hairline border) */}
            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3">
              <div className="p-3.5 rounded-xl border border-slate-200 bg-white">
                <p className="text-[11px] font-medium text-slate-500">Total Invoices</p>
                <p className="text-xl font-bold text-slate-900 font-mono tabular-nums mt-1">
                  {report.totalInvoicesScanned}
                </p>
              </div>
              <div className="p-3.5 rounded-xl border border-slate-200 bg-white">
                <p className="text-[11px] font-medium text-slate-500">Missing Sale Items</p>
                <p className="text-xl font-bold text-amber-700 font-mono tabular-nums mt-1">
                  {report.missingSaleItemsCount}
                </p>
              </div>
              <div className="p-3.5 rounded-xl border border-slate-200 bg-white">
                <p className="text-[11px] font-medium text-slate-500">Already Deducted</p>
                <p className="text-xl font-bold text-emerald-700 font-mono tabular-nums mt-1">
                  {report.alreadyDeductedItemsCount}
                </p>
              </div>
              <div className="p-3.5 rounded-xl border border-slate-200 bg-white">
                <p className="text-[11px] font-medium text-slate-500">Missing Deductions</p>
                <p className="text-xl font-bold text-rose-700 font-mono tabular-nums mt-1">
                  {report.missingStockDeductionsCount}
                </p>
              </div>
              <div className="p-3.5 rounded-xl border border-slate-200 bg-white">
                <p className="text-[11px] font-medium text-slate-500">Partial Deductions</p>
                <p className="text-xl font-bold text-amber-700 font-mono tabular-nums mt-1">
                  {report.partialStockDeductionsCount}
                </p>
              </div>
              <div className="p-3.5 rounded-xl border border-slate-200 bg-white">
                <p className="text-[11px] font-medium text-slate-500">Unverified</p>
                <p className="text-xl font-bold text-slate-900 font-mono tabular-nums mt-1">
                  {report.unverifiedTransactionsCount}
                </p>
              </div>
              <div className="p-3.5 rounded-xl border border-slate-200 bg-white">
                <p className="text-[11px] font-medium text-slate-500">Recovered Invoices</p>
                <p className="text-xl font-bold text-emerald-700 font-mono tabular-nums mt-1">
                  {report.recoveredInvoicesCount}
                </p>
              </div>
            </div>

            {/* Role Breakdown & Root Causes */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
              <div className="p-4 rounded-xl border border-slate-200 bg-slate-50 space-y-2">
                <p className="font-bold text-slate-900">Root-Cause Investigation Summary</p>
                <ul className="space-y-1.5 text-slate-600 list-disc pl-4 leading-relaxed">
                  {report.rootCauseFindings.map((finding, idx) => (
                    <li key={idx}>{finding}</li>
                  ))}
                </ul>
              </div>

              <div className="p-4 rounded-xl border border-slate-200 bg-slate-50 space-y-2">
                <p className="font-bold text-slate-900">Operator Role Attribution ({report.brand})</p>
                <div className="overflow-x-auto">
                  <table className="min-w-full text-left text-xs">
                    <thead>
                      <tr className="text-slate-500 border-b border-slate-200">
                        <th className="py-1.5 pr-3">Role</th>
                        <th className="py-1.5 px-2 text-right">Invoices</th>
                        <th className="py-1.5 px-2 text-right">Affected</th>
                        <th className="py-1.5 px-2 text-right">Missing Items</th>
                        <th className="py-1.5 pl-2 text-right">Unverified</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 font-mono tabular-nums text-slate-700">
                      {(['Owner', 'Admin', 'Manager', 'Unknown'] as const).map((r) => {
                        const row = report.roleBreakdown[r];
                        return (
                          <tr key={r}>
                            <td className="py-1.5 pr-3 font-sans font-semibold text-slate-900">{r}</td>
                            <td className="py-1.5 px-2 text-right">{row.total}</td>
                            <td className="py-1.5 px-2 text-right">{row.affected}</td>
                            <td className="py-1.5 px-2 text-right">{row.missingItems}</td>
                            <td className="py-1.5 pl-2 text-right">{row.uncertain}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Navigation Tabs: Invoice Report / Part-Wise Adjustment / Permanent History */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 pb-3">
          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg border border-slate-200 self-start">
            <button
              type="button"
              onClick={() => setReportTab('invoices')}
              className={`px-3 py-1.5 text-xs font-semibold rounded-md transition whitespace-nowrap cursor-pointer ${
                reportTab === 'invoices' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
              }`}
            >
              Invoice-Wise Report {report ? `(${filteredInvoices.length})` : ''}
            </button>
            <button
              type="button"
              onClick={() => setReportTab('parts')}
              className={`px-3 py-1.5 text-xs font-semibold rounded-md transition whitespace-nowrap cursor-pointer ${
                reportTab === 'parts' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
              }`}
            >
              Part-Wise Adjustments {report ? `(${filteredPartSummaries.length})` : ''}
            </button>
            <button
              type="button"
              onClick={() => {
                setReportTab('history');
                loadHistory(selectedBrand);
              }}
              className={`px-3 py-1.5 text-xs font-semibold rounded-md transition whitespace-nowrap flex items-center gap-1.5 cursor-pointer ${
                reportTab === 'history' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
              }`}
            >
              <History className="w-3.5 h-3.5" />
              Recovery History ({historyRuns.length})
            </button>
          </div>

          {report && reportTab !== 'history' && (
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search invoice, customer, part no..."
                  className="pl-8 pr-3 py-1.5 text-xs border border-slate-200 rounded-lg bg-white text-slate-800 w-56 focus:outline-none focus:ring-1 focus:ring-slate-400"
                />
              </div>

              {reportTab === 'invoices' && (
                <select
                  value={invoiceFilter}
                  onChange={(e) => setInvoiceFilter(e.target.value as InvoiceFilter)}
                  className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-white text-slate-700 font-medium cursor-pointer"
                >
                  <option value="ALL">All Invoices</option>
                  <option value="ACTIONABLE">Actionable &amp; Review Only</option>
                  <option value="MISSING_ITEMS">Missing Sale Items</option>
                  <option value="MISSING_STOCK">Missing / Partial Stock</option>
                  <option value="UNCERTAIN">Uncertain / Manual Review</option>
                  <option value="RECOVERED">Recovered Permanently</option>
                  <option value="HEALTHY">Verified Healthy</option>
                </select>
              )}
            </div>
          )}
        </div>

        {/* Tab 1: Invoice-Wise Dry-Run Report */}
        {reportTab === 'invoices' && (
          !report ? (
            <div className="p-10 text-center border border-dashed border-slate-200 rounded-xl space-y-3">
              <p className="text-sm font-semibold text-slate-800">
                No historical scan executed yet for {selectedBrand}
              </p>
              <p className="text-xs text-slate-500 max-w-md mx-auto">
                Click <strong>Scan All Historical Sales</strong> to run a non-destructive audit across
                all historical invoices, sale items, returns, bulk updates, and inventory movements.
              </p>
            </div>
          ) : filteredInvoices.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-500 border border-slate-200 rounded-xl">
              No invoices match the current filter criteria.
            </div>
          ) : (
            <div className="border border-slate-200 rounded-xl overflow-hidden">
              <div className="overflow-x-auto">
                <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                  <thead className="bg-slate-50 text-slate-500 font-semibold">
                    <tr>
                      <th className="p-3 w-8"></th>
                      <th className="p-3">Invoice</th>
                      <th className="p-3">Date</th>
                      <th className="p-3">Customer</th>
                      <th className="p-3">Operator</th>
                      <th className="p-3 text-right">Bill Total</th>
                      <th className="p-3">DB / Audit Items</th>
                      <th className="p-3">Status</th>
                      <th className="p-3 text-right">Proposed Deduction</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 text-slate-700">
                    {filteredInvoices.slice(0, 200).map((inv) => {
                      const isExpanded = !!expandedInvoiceIds[inv.saleId];
                      return (
                        <React.Fragment key={inv.saleId}>
                          <tr className="hover:bg-slate-50">
                            <td className="p-3">
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedInvoiceIds((prev) => ({
                                    ...prev,
                                    [inv.saleId]: !prev[inv.saleId],
                                  }))
                                }
                                className="p-1 rounded hover:bg-slate-200/70 text-slate-600 cursor-pointer"
                                aria-label="Toggle invoice details"
                              >
                                {isExpanded ? (
                                  <ChevronDown className="w-4 h-4" />
                                ) : (
                                  <ChevronRight className="w-4 h-4" />
                                )}
                              </button>
                            </td>
                            <td className="p-3 font-mono font-semibold text-slate-900">
                              {inv.invoiceNo}
                            </td>
                            <td className="p-3 font-mono tabular-nums text-slate-500">
                              {new Date(inv.saleDate).toLocaleDateString()}
                            </td>
                            <td className="p-3 font-medium text-slate-900">{inv.customerName}</td>
                            <td className="p-3 text-slate-600">
                              {inv.operatorName} · {inv.operatorRole}
                            </td>
                            <td className="p-3 text-right font-mono tabular-nums font-semibold text-slate-900">
                              ₹{inv.totalAmount.toFixed(2)}
                            </td>
                            <td className="p-3 font-mono tabular-nums text-slate-600">
                              DB: {inv.dbSaleItemsCount} / Audit: {inv.auditSaleItemsCount}
                            </td>
                            <td className="p-3 font-medium">
                              <span
                                className={
                                  inv.classification === 'HEALTHY' ||
                                  inv.classification === 'ALREADY_RECOVERED'
                                    ? 'text-emerald-700'
                                    : inv.classification === 'MISSING_STOCK_DEDUCTION' ||
                                      inv.classification === 'UNRECOVERABLE_MISSING_ITEMS'
                                    ? 'text-rose-700'
                                    : 'text-amber-700'
                                }
                              >
                                {CLASSIFICATION_LABEL[inv.classification]}
                              </span>
                            </td>
                            <td className="p-3 text-right font-mono tabular-nums font-bold text-slate-900">
                              {inv.proposedTotalQtyDeduction > 0
                                ? `-${inv.proposedTotalQtyDeduction} pcs`
                                : '0 pcs'}
                            </td>
                          </tr>

                          {isExpanded && (
                            <tr className="bg-slate-50/80">
                              <td colSpan={9} className="p-4 space-y-3">
                                <div className="text-xs text-slate-600 space-y-1">
                                  {inv.evidenceNotes.map((n, i) => (
                                    <p key={i}>• {n}</p>
                                  ))}
                                </div>

                                {inv.items.length > 0 && (
                                  <table className="min-w-full bg-white border border-slate-200 rounded-lg overflow-hidden text-xs">
                                    <thead className="bg-slate-100 text-slate-600 font-semibold">
                                      <tr>
                                        <th className="p-2.5 w-10 text-center">Apply</th>
                                        <th className="p-2.5">Part No</th>
                                        <th className="p-2.5">Part Name</th>
                                        <th className="p-2.5 text-right">Sold</th>
                                        <th className="p-2.5 text-right">Returned</th>
                                        <th className="p-2.5 text-right">Deducted</th>
                                        <th className="p-2.5 text-right">Current</th>
                                        <th className="p-2.5 text-right">Proposed</th>
                                        <th className="p-2.5 text-right">Projected</th>
                                        <th className="p-2.5">Evidence &amp; Status</th>
                                      </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-200 tabular-nums">
                                      {inv.items.map((it) => {
                                        const key = `${it.saleId}::${it.saleItemId}`;
                                        const canSelect =
                                          Boolean(it.missingInSaleItemsTable && it.recoveredSaleItem) ||
                                          (it.proposedDeduction > 0 && !it.negativeStockRisk);
                                        return (
                                          <tr key={it.saleItemId}>
                                            <td className="p-2.5 text-center">
                                              <input
                                                type="checkbox"
                                                disabled={!canSelect}
                                                checked={selectedItemKeys.has(key)}
                                                onChange={() =>
                                                  toggleItemSelection(it.saleId, it.saleItemId)
                                                }
                                                className="rounded border-slate-300 text-slate-900 disabled:opacity-40 cursor-pointer"
                                              />
                                            </td>
                                            <td className="p-2.5 font-mono font-semibold text-slate-900">
                                              {it.partNo}
                                            </td>
                                            <td className="p-2.5 text-slate-700">{it.partName}</td>
                                            <td className="p-2.5 text-right font-mono">{it.soldQty}</td>
                                            <td className="p-2.5 text-right font-mono">{it.returnedQty}</td>
                                            <td className="p-2.5 text-right font-mono">
                                              {it.alreadyDeductedQty}
                                            </td>
                                            <td className="p-2.5 text-right font-mono">
                                              {it.currentStock ?? 'N/A'}
                                            </td>
                                            <td className="p-2.5 text-right font-mono font-bold text-rose-700">
                                              {it.proposedDeduction > 0
                                                ? `-${it.proposedDeduction}`
                                                : it.negativeStockRisk && it.missingDeductQty > 0
                                                ? `0 (Need -${it.missingDeductQty})`
                                                : '0'}
                                            </td>
                                            <td
                                              className={`p-2.5 text-right font-mono font-bold ${
                                                it.negativeStockRisk
                                                  ? 'text-rose-700'
                                                  : 'text-slate-900'
                                              }`}
                                            >
                                              {it.negativeStockRisk
                                                ? `${it.currentStock ?? 0} (Would be ${it.projectedStock})`
                                                : it.projectedStock ?? 'N/A'}
                                            </td>
                                            <td className="p-2.5 text-slate-600">
                                              <span className="font-semibold text-slate-900">
                                                {it.classification}
                                              </span>
                                              {it.missingInSaleItemsTable && ' · Recover DB row'}
                                              {it.evidenceNotes[0] ? ` · ${it.evidenceNotes[0]}` : ''}
                                            </td>
                                          </tr>
                                        );
                                      })}
                                    </tbody>
                                  </table>
                                )}
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {filteredInvoices.length > 200 && (
                <div className="p-3 bg-slate-50 border-t border-slate-200 text-xs text-slate-500 text-center">
                  Showing first 200 of {filteredInvoices.length} matching invoices. Use Export Excel or
                  CSV for the complete invoice-item report.
                </div>
              )}
            </div>
          )
        )}

        {/* Tab 2: Part-Wise Adjustment Summary */}
        {reportTab === 'parts' && (
          !report ? (
            <div className="p-8 text-center text-xs text-slate-500 border border-dashed border-slate-200 rounded-xl">
              Run <strong>Scan All Historical Sales</strong> to inspect part-wise current stock vs
              projected post-recovery stock.
            </div>
          ) : filteredPartSummaries.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-500 border border-slate-200 rounded-xl">
              No parts require adjustment or manual review in {selectedBrand}.
            </div>
          ) : (
            <div className="border border-slate-200 rounded-xl overflow-hidden">
              <div className="overflow-x-auto">
                <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                  <thead className="bg-slate-50 text-slate-500 font-semibold">
                    <tr>
                      <th className="p-3">Part No</th>
                      <th className="p-3">Part Name</th>
                      <th className="p-3 text-right">Current Stock</th>
                      <th className="p-3 text-right">Net Sold Affected</th>
                      <th className="p-3 text-right">Already Deducted</th>
                      <th className="p-3 text-right">Proposed Deduction</th>
                      <th className="p-3 text-right">Projected Stock</th>
                      <th className="p-3 text-right">Invoices / Review</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 tabular-nums text-slate-700">
                    {filteredPartSummaries.map((p) => (
                      <tr key={p.partNo} className="hover:bg-slate-50">
                        <td className="p-3 font-mono font-semibold text-slate-900">{p.partNo}</td>
                        <td className="p-3">{p.partName}</td>
                        <td className="p-3 text-right font-mono">{p.currentStock}</td>
                        <td className="p-3 text-right font-mono">{p.totalSoldUnitsAffected}</td>
                        <td className="p-3 text-right font-mono">{p.alreadyDeductedUnits}</td>
                        <td className="p-3 text-right font-mono font-bold text-rose-700">
                          {p.proposedDeduction > 0 ? `-${p.proposedDeduction}` : '0'}
                        </td>
                        <td
                          className={`p-3 text-right font-mono font-bold ${
                            p.negativeStockRisk ? 'text-rose-700' : 'text-emerald-700'
                          }`}
                        >
                          {p.projectedStock}
                          {p.negativeStockRisk ? ' (Shortfall Blocked < 0)' : ''}
                        </td>
                        <td className="p-3 text-right font-mono text-slate-600">
                          {p.affectedInvoiceCount} / {p.uncertainInvoiceCount}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )
        )}

        {/* Tab 3: Permanent Recovery History Ledger */}
        {reportTab === 'history' && (
          <div className="space-y-4">
            {loadingHistory ? (
              <div className="p-8 text-center text-xs text-slate-500">
                Loading permanent reconciliation history...
              </div>
            ) : historyRuns.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500 border border-dashed border-slate-200 rounded-xl">
                No historical recovery runs have been applied yet for {selectedBrand}.
              </div>
            ) : (
              <div className="border border-slate-200 rounded-xl overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                    <thead className="bg-slate-50 text-slate-500 font-semibold">
                      <tr>
                        <th className="p-3">Date &amp; Time</th>
                        <th className="p-3">Brand</th>
                        <th className="p-3">Operator</th>
                        <th className="p-3 text-right">Scanned</th>
                        <th className="p-3 text-right">Recovered Invoices</th>
                        <th className="p-3 text-right">Units Deducted</th>
                        <th className="p-3">Status</th>
                        <th className="p-3 text-right">Details</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 tabular-nums text-slate-700">
                      {historyRuns.map((run) => (
                        <tr key={run.id} className="hover:bg-slate-50">
                          <td className="p-3 font-mono text-slate-600">
                            {new Date(run.created_at).toLocaleString()}
                          </td>
                          <td className="p-3 font-semibold text-slate-900">{run.brand}</td>
                          <td className="p-3">
                            {run.operator_name} · {run.operator_role}
                          </td>
                          <td className="p-3 text-right font-mono">{run.total_invoices_scanned}</td>
                          <td className="p-3 text-right font-mono font-semibold">
                            {run.recovered_invoices_count}
                          </td>
                          <td className="p-3 text-right font-mono font-bold text-slate-900">
                            {run.total_units_recovered}
                          </td>
                          <td className="p-3 font-semibold text-emerald-700 capitalize">
                            {run.status}
                          </td>
                          <td className="p-3 text-right">
                            <button
                              type="button"
                              onClick={() =>
                                setSelectedRunId((prev) => (prev === run.id ? null : run.id))
                              }
                              className="px-2.5 py-1 text-xs font-semibold text-slate-700 border border-slate-200 rounded-md hover:bg-slate-100 cursor-pointer"
                            >
                              {selectedRunId === run.id ? 'Hide Entries' : 'View Entries'}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {displayedHistoryEntries.length > 0 && (
              <div className="border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 text-xs font-bold text-slate-800">
                  Recovery Ledger Entries ({displayedHistoryEntries.length})
                </div>
                <div className="overflow-x-auto max-h-72">
                  <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                    <thead className="bg-slate-50 text-slate-500 font-semibold sticky top-0">
                      <tr>
                        <th className="p-2.5">Invoice</th>
                        <th className="p-2.5">Part No</th>
                        <th className="p-2.5">Action</th>
                        <th className="p-2.5 text-right">Qty Adjusted</th>
                        <th className="p-2.5">Status</th>
                        <th className="p-2.5">Timestamp</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 tabular-nums text-slate-700">
                      {displayedHistoryEntries.map((ent) => (
                        <tr key={ent.id}>
                          <td className="p-2.5 font-mono font-semibold text-slate-900">
                            {ent.invoice_no}
                          </td>
                          <td className="p-2.5 font-mono">{ent.part_no}</td>
                          <td className="p-2.5">{ent.action_type}</td>
                          <td className="p-2.5 text-right font-mono font-bold">
                            {ent.adjustment_qty}
                          </td>
                          <td className="p-2.5 font-medium">{ent.status}</td>
                          <td className="p-2.5 font-mono text-slate-500">
                            {new Date(ent.created_at).toLocaleString()}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Explicit Owner Approval Confirmation Modal */}
      {isApprovalModalOpen && report && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-lg w-full overflow-hidden">
            <div className="p-5 border-b border-slate-200 flex items-center justify-between">
              <h4 className="text-base font-bold text-slate-900">
                Confirm Owner-Approved Stock Recovery ({report.brand})
              </h4>
              <button
                type="button"
                onClick={() => setIsApprovalModalOpen(false)}
                className="p-1 text-slate-500 hover:text-slate-900 cursor-pointer"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs text-slate-700">
              <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-1.5 tabular-nums">
                <p>
                  Selected line items to process: <strong>{eligibleItemCount}</strong>
                </p>
                <p>
                  Confirmed stock units to deduct: <strong>{selectedUnitsTotal}</strong>
                </p>
                <p>
                  Already-recovered &amp; negative-risk items: <strong>Skipped automatically</strong>
                </p>
              </div>

              {!backupConfirmed && (
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 space-y-2">
                  <p className="font-semibold">
                    Pre-recovery backup must be downloaded or confirmed before proceeding.
                  </p>
                  <label className="flex items-center gap-2 font-medium cursor-pointer">
                    <input
                      type="checkbox"
                      checked={backupConfirmed}
                      onChange={(e) => setBackupConfirmed(e.target.checked)}
                    />
                    I confirm a complete database backup has been saved.
                  </label>
                </div>
              )}

              <div>
                <label className="block font-semibold text-slate-800 mb-1.5">
                  Type <code className="font-mono text-rose-700">CONFIRM RECOVERY</code> to proceed
                </label>
                <input
                  type="text"
                  value={approvalText}
                  onChange={(e) => setApprovalText(e.target.value)}
                  placeholder="CONFIRM RECOVERY"
                  className="w-full p-2.5 border border-slate-300 rounded-lg font-mono text-xs focus:outline-none focus:ring-1 focus:ring-slate-900"
                />
              </div>
            </div>

            <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setIsApprovalModalOpen(false)}
                className="px-3.5 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-100 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmAndApplyRecovery}
                disabled={
                  applying ||
                  !backupConfirmed ||
                  approvalText.trim().toUpperCase() !== 'CONFIRM RECOVERY'
                }
                className="px-4 py-2 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-lg disabled:opacity-40 cursor-pointer"
              >
                {applying ? 'Applying Recovery...' : 'Execute Idempotent Recovery'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* SQL Migration Modal */}
      {showSqlModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-3xl w-full max-h-[88vh] flex flex-col overflow-hidden">
            <div className="p-4 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h4 className="text-sm font-bold text-slate-900">
                  Supabase Stock Integrity &amp; Atomic Transaction SQL Migration
                </h4>
                <p className="text-xs text-slate-500">
                  Run <code className="font-mono">supabase_stock_integrity_and_reconciliation.sql</code>{' '}
                  in Supabase SQL Editor to activate atomic sales RPCs and recovery locks.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleCopySql}
                  className="px-3 py-1.5 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg flex items-center gap-1.5 cursor-pointer"
                >
                  {sqlCopied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  {sqlCopied ? 'Copied' : 'Copy SQL'}
                </button>
                <button
                  type="button"
                  onClick={() => setShowSqlModal(false)}
                  className="p-1.5 text-slate-500 hover:text-slate-900 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <pre className="p-4 bg-slate-950 text-slate-200 font-mono text-[11px] leading-relaxed overflow-auto flex-1 select-all">
              {sqlText}
            </pre>
          </div>
        </div>
      )}
    </section>
  );
}
