import { useState, useMemo, useEffect, DragEvent } from 'react';
import * as XLSX from 'xlsx';
import { Brand, User, BulkUpdateHistory, MRPHistory, isOwnerOrAdmin, InventoryItem } from '../types';
import { db } from '../dbStore';
import { 
  FileSpreadsheet, UploadCloud, RefreshCw, CheckCircle, 
  AlertTriangle, History, ArrowLeftRight, HelpCircle, Download 
} from 'lucide-react';

interface BulkUpdateModuleProps {
  brand: Brand;
  user: User;
}

interface ParsedBulkMRPRow {
  part_no: string;
  part_name?: string;
  hsn?: string;
  mrp: number;
  matched: boolean;
  is_archived?: boolean;
  current_mrp?: number;
}

interface ParsedBulkStockRow {
  part_no: string;
  part_name?: string;
  hsn?: string;
  quantity: number;
  matched: boolean;
  is_archived?: boolean;
  current_qty?: number;
}

interface UpdatedDataItem {
  part_no: string;
  part_name: string;
  hsn?: string;
  old_value: string;
  new_value: string;
  update_type: string;
  status: string;
}

export default function BulkUpdateModule({ brand, user }: BulkUpdateModuleProps) {
  if (!isOwnerOrAdmin(user.role)) {
    return (
      <div className="bg-white rounded-2xl border border-slate-200 p-8 text-center space-y-4 max-w-md mx-auto my-12 font-sans">
        <div className="w-12 h-12 bg-rose-50 border border-rose-200 text-rose-600 rounded-full flex items-center justify-center mx-auto">
          <AlertTriangle className="w-6 h-6" />
        </div>
        <h3 className="text-base font-bold text-slate-800">Access Denied</h3>
        <p className="text-slate-500 text-xs leading-relaxed">
          The Bulk Updates module is restricted to Owner and Admin roles only.
        </p>
      </div>
    );
  }

  const [updateType, setUpdateType] = useState<'MRP' | 'Stock'>('MRP');
  const [fileName, setFileName] = useState('');
  const [isParsing, setIsParsing] = useState(false);
  const [parsedLoaded, setParsedLoaded] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [isApplying, setIsApplying] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<number>(0);
  const [updateStatusMessage, setUpdateStatusMessage] = useState<string>('');

  // Completed update data modal & quick export
  const [completedUpdateModal, setCompletedUpdateModal] = useState<{
    type: 'MRP' | 'Stock';
    fileName: string;
    items: UpdatedDataItem[];
  } | null>(null);
  const [lastExportableUpdatedData, setLastExportableUpdatedData] = useState<{
    type: 'MRP' | 'Stock';
    fileName: string;
    items: UpdatedDataItem[];
  } | null>(null);

  // Lists
  const [bulkHistory, setBulkHistory] = useState<BulkUpdateHistory[]>(() => db.getBulkHistory(brand));
  const [mrpHistory, setMrpHistory] = useState<MRPHistory[]>(() => db.getMRPHistory(brand));
  const [toastMessageLocal, setToastMessageLocal] = useState<string | null>(null);

  // Parsed item previews
  const [parsedMRPs, setParsedMRPs] = useState<ParsedBulkMRPRow[]>([]);
  const [parsedStocks, setParsedStocks] = useState<ParsedBulkStockRow[]>([]);

  const refreshComponentData = () => {
    setBulkHistory(db.getBulkHistory(brand));
    setMrpHistory(db.getMRPHistory(brand));
  };

  useEffect(() => {
    refreshComponentData();
    return db.subscribe(refreshComponentData);
  }, [brand]);

  const triggerToast = (msg: string) => {
    setToastMessageLocal(msg);
    setTimeout(() => setToastMessageLocal(null), 3500);
  };

  const handleDragOver = (e: DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  };

  const handleDragLeave = () => {
    setIsDragging(false);
  };

  const handleDrop = (e: DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      handleFileUpload(file);
    }
  };

  const handleFileUpload = async (file: File) => {
    setFileName(file.name);
    setIsParsing(true);
    setParsedLoaded(false);

    // Pre-load current brand data into memory so all active & archived parts are available for matching
    try {
      await db.loadBrandData(brand);
    } catch (e) {
      console.warn("Brand preload notice:", e);
    }

    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const data = e.target?.result;
        if (!data) {
          throw new Error("Could not read file details.");
        }

        const arr = new Uint8Array(data as ArrayBuffer);
        const workbook = XLSX.read(arr, { type: 'array' });
        const sheetName = workbook.SheetNames[0];
        if (!sheetName) {
          throw new Error("No sheets found in this Excel workbook.");
        }

        const worksheet = workbook.Sheets[sheetName];
        const rawRows = XLSX.utils.sheet_to_json<any>(worksheet, { defval: '' });

        if (!rawRows || rawRows.length === 0) {
          throw new Error("The main worksheet is empty or contains no readable rows.");
        }

        // Get complete inventory list to match parts (including archived parts)
        const currentInventory = db.getInventory(brand, true);
        const exactMap = new Map<string, InventoryItem>();
        const alphaMap = new Map<string, InventoryItem>();

        for (const item of currentInventory) {
          if (!item || !item.part_no) continue;
          const cleanNo = String(item.part_no).trim().toUpperCase();
          const alphaNo = cleanNo.replace(/[^A-Z0-9]/g, '');

          if (!exactMap.has(cleanNo)) {
            exactMap.set(cleanNo, item);
          }
          if (alphaNo && !alphaMap.has(alphaNo)) {
            alphaMap.set(alphaNo, item);
          }
        }

        const findExistingPart = (rawPartNo: any): InventoryItem | undefined => {
          if (rawPartNo === null || rawPartNo === undefined) return undefined;
          let str = String(rawPartNo).trim().toUpperCase();
          if (!str) return undefined;
          // Strip trailing .0 from Excel numeric parsing
          if (/^\d+\.0$/.test(str)) {
            str = str.replace(/\.0$/, '');
          }
          if (exactMap.has(str)) return exactMap.get(str);
          const alpha = str.replace(/[^A-Z0-9]/g, '');
          if (alpha && alphaMap.has(alpha)) return alphaMap.get(alpha);
          return undefined;
        };

        const cleanKey = (k: string) => k.toLowerCase().replace(/[\r\n\t_.\-\s#]+/g, '');

        const findPartKey = (keys: string[]) => {
          // 1. Exact standard part number headers
          const p1 = keys.find(k => [
            'partno', 'partnumber', 'partnum', 'itemcode', 'itemno', 'itemnumber',
            'partcode', 'sku', 'materialno', 'materialnumber', 'sparepartno', 'sparespartno'
          ].includes(cleanKey(k)));
          if (p1) return p1;

          // 2. Headers containing part and no/number without being name or desc
          const p2 = keys.find(k => {
            const c = cleanKey(k);
            const isNonPart = c.includes('name') || c.includes('desc') || c.includes('qty') || c.includes('quantity') || c.includes('mrp') || c.includes('price') || c.includes('hsn') || c.includes('sr');
            return !isNonPart && (/^(part|item|spare|material|sku)/i.test(c));
          });
          if (p2) return p2;

          // 3. Regex matching part_no, part.no, etc.
          const p3 = keys.find(k => /part[_\-\s.]?no|item[_\-\s.]?no|part[_\-\s.]?num/i.test(k));
          if (p3) return p3;

          // 4. Headers with 'part' that are not name/description
          const p4 = keys.find(k => /part/i.test(k) && !/name|desc|title/i.test(k));
          if (p4) return p4;

          return undefined;
        };

        const findNameKey = (keys: string[], detectedPartKey: string) => {
          return keys.find(k => {
            if (k === detectedPartKey) return false;
            const c = cleanKey(k);
            return c.includes('name') || c.includes('desc') || c.includes('description') || c.includes('title');
          });
        };

        const findHsnKey = (keys: string[]) => {
          return keys.find(k => /hsn/i.test(cleanKey(k)));
        };

        const findQtyKey = (keys: string[]) => {
          return keys.find(k => {
            const c = cleanKey(k);
            return ['qty', 'quantity', 'stock', 'count', 'units', 'pcs', 'newqty', 'newquantity', 'physicalstock'].includes(c) ||
                   /^(qty|quantity|stock)/i.test(c);
          });
        };

        const findMrpKey = (keys: string[]) => {
          return keys.find(k => {
            const c = cleanKey(k);
            return ['mrp', 'price', 'newmrp', 'newprice', 'rate', 'unitprice', 'mrpprice'].includes(c) ||
                   /^(mrp|newmrp|price)/i.test(c);
          });
        };

        if (updateType === 'MRP') {
          const parsed: ParsedBulkMRPRow[] = [];
          
          for (let i = 0; i < rawRows.length; i++) {
            const row = rawRows[i];
            const keys = Object.keys(row);
            if (keys.length === 0) continue;

            const partKey = findPartKey(keys);
            if (!partKey) {
              throw new Error(`Part Number column not detected. Detected headers in your sheet: [${keys.join(', ')}]. Please ensure your sheet has a 'PART NO' or 'Part Number' column.`);
            }

            const mrpKey = findMrpKey(keys);
            if (!mrpKey) {
              throw new Error(`MRP price column not detected. Detected headers: [${keys.join(', ')}]. Please ensure your sheet has an 'MRP' or 'New Price' column.`);
            }

            const partNoVal = String(row[partKey] || '').trim().toUpperCase();
            if (!partNoVal) {
              continue;
            }

            const mrpValRaw = row[mrpKey];
            const mrpNum = parseFloat(String(mrpValRaw).replace(/[^0-9.]/g, ''));

            if (isNaN(mrpNum) || mrpNum < 0) {
              throw new Error(`Row ${i + 2}: Invalid MRP value "${mrpValRaw}" for part "${partNoVal}". MRP must be a positive number.`);
            }

            const nameKey = findNameKey(keys, partKey);
            const hsnKey = findHsnKey(keys);

            const partName = nameKey ? String(row[nameKey] || '').trim() : undefined;
            const hsn = hsnKey ? String(row[hsnKey] || '').trim() : undefined;

            const existingItem = findExistingPart(partNoVal);
            const isArchived = existingItem ? (existingItem.is_active === false || !!existingItem.archived_at) : false;

            parsed.push({
              part_no: existingItem ? existingItem.part_no : partNoVal,
              // For existing parts, preserve part name and HSN (do not overwrite)
              part_name: existingItem ? existingItem.part_name : (partName || 'Bulk Introduced Part'),
              hsn: existingItem ? existingItem.hsn : (hsn || ''),
              mrp: mrpNum,
              matched: !!existingItem,
              is_archived: isArchived,
              current_mrp: existingItem?.mrp
            });
          }

          if (parsed.length === 0) {
            throw new Error("Could not parse any valid row with part number and MRP columns.");
          }

          setParsedMRPs(parsed);
          setParsedStocks([]);
        } else {
          // Stock Updates
          const parsed: ParsedBulkStockRow[] = [];

          for (let i = 0; i < rawRows.length; i++) {
            const row = rawRows[i];
            const keys = Object.keys(row);
            if (keys.length === 0) continue;

            const partKey = findPartKey(keys);
            if (!partKey) {
              throw new Error(`Part Number column not detected. Detected headers in your sheet: [${keys.join(', ')}]. Please ensure your sheet has a 'PART NO' or 'Part Number' column.`);
            }

            const qtyKey = findQtyKey(keys);
            if (!qtyKey) {
              throw new Error(`Quantity column not detected. Detected headers: [${keys.join(', ')}]. Please ensure your sheet has a 'QUANTITY' or 'Qty' column.`);
            }

            const partNoVal = String(row[partKey] || '').trim().toUpperCase();
            if (!partNoVal) {
              continue;
            }

            const qtyValRaw = row[qtyKey];
            const qtyNum = parseInt(String(qtyValRaw).replace(/[^0-9]/g, ''), 10);

            if (isNaN(qtyNum) || qtyNum < 0) {
              throw new Error(`Row ${i + 2}: Invalid Quantity value "${qtyValRaw}" for part "${partNoVal}". Quantity must be a non-negative integer.`);
            }

            const nameKey = findNameKey(keys, partKey);
            const hsnKey = findHsnKey(keys);

            const partName = nameKey ? String(row[nameKey] || '').trim() : undefined;
            const hsn = hsnKey ? String(row[hsnKey] || '').trim() : undefined;

            const existingItem = findExistingPart(partNoVal);
            const isArchived = existingItem ? (existingItem.is_active === false || !!existingItem.archived_at) : false;

            parsed.push({
              part_no: existingItem ? existingItem.part_no : partNoVal,
              // For existing parts, strictly overwrite ONLY stock quantity; neither part name nor HSN code
              part_name: existingItem ? existingItem.part_name : (partName || 'New Spares Part'),
              hsn: existingItem ? existingItem.hsn : (hsn || ''),
              quantity: qtyNum,
              matched: !!existingItem,
              is_archived: isArchived,
              current_qty: existingItem?.quantity
            });
          }

          if (parsed.length === 0) {
            throw new Error("Could not parse any valid row with part number and Quantity columns.");
          }

          setParsedStocks(parsed);
          setParsedMRPs([]);
        }

        setParsedLoaded(true);
        triggerToast(`Excel sheet parsed successfully: found ${rawRows.length} items.`);
      } catch (err: any) {
        console.error(err);
        alert(`Validation Failure: ${err.message || 'The uploaded file does not match the required schema.'}`);
      } finally {
        setIsParsing(false);
      }
    };

    reader.onerror = () => {
      alert("Error reading file.");
      setIsParsing(false);
    };

    reader.readAsArrayBuffer(file);
  };

  // Generate and download a physical Sample Excel Sheet template containing correct headings and sample data
  const handleDownloadSample = () => {
    try {
      let data: any[] = [];
      let filename = '';
      
      if (updateType === 'MRP') {
        filename = `${brand.toLowerCase()}_mrp_price_samples.xlsx`;
        data = brand === 'Hyundai' ? [
          { 'PART NO.': 'HY-10023', 'PART NAME': 'Hyundai Elite i20 Front Brake Pads', 'HSN': '87089900', 'MRP': 2600 },
          { 'PART NO.': 'HY-20150', 'PART NAME': 'Hyundai Grand i10 Air Filter', 'HSN': '87089900', 'MRP': 480 },
          { 'PART NO.': 'HY-40992', 'PART NAME': 'Hyundai Creta Oil Filter', 'HSN': '87089900', 'MRP': 320 }
        ] : [
          { 'PART NO.': 'MA-10201', 'PART NAME': 'Mahindra Scorpio S11 Front Brake Rotor', 'HSN': '87089900', 'MRP': 3600 },
          { 'PART NO.': 'MA-20199', 'PART NAME': 'Mahindra Thar Diesel Fuel Filter', 'HSN': '87089900', 'MRP': 1950 },
          { 'PART NO.': 'MA-80024', 'PART NAME': 'Mahindra Thar Cabin Air Pollen Filter', 'HSN': '87089900', 'MRP': 550 }
        ];
      } else {
        filename = `${brand.toLowerCase()}_inventory_stock_overwrite_samples.xlsx`;
        data = brand === 'Hyundai' ? [
          { 'PART NO.': 'HY-10023', 'PART NAME': 'Hyundai Elite i20 Front Brake Pads', 'HSN': '87089900', 'QUANTITY': 60 },
          { 'PART NO.': 'HY-20150', 'PART NAME': 'Hyundai Grand i10 Air Filter', 'HSN': '87089900', 'QUANTITY': 150 },
          { 'PART NO.': 'HY-40992', 'PART NAME': 'Hyundai Creta Oil Filter', 'HSN': '87089900', 'QUANTITY': 85 },
          { 'PART NO.': 'HY-NEW01', 'PART NAME': 'Hyundai Verna Spark Plug (Sample New Part)', 'HSN': '85111000', 'QUANTITY': 40 }
        ] : [
          { 'PART NO.': 'MA-10201', 'PART NAME': 'Mahindra Scorpio S11 Front Brake Rotor', 'HSN': '87089900', 'QUANTITY': 35 },
          { 'PART NO.': 'MA-20199', 'PART NAME': 'Mahindra Thar Diesel Fuel Filter', 'HSN': '87089900', 'QUANTITY': 65 },
          { 'PART NO.': 'MA-80024', 'PART NAME': 'Mahindra Thar Cabin Air Pollen Filter', 'HSN': '87089900', 'QUANTITY': 50 },
          { 'PART NO.': 'MA-NEW01', 'PART NAME': 'Mahindra Thar Headlamp Bulb (Sample New Part)', 'HSN': '85392120', 'QUANTITY': 30 }
        ];
      }

      const worksheet = XLSX.utils.json_to_sheet(data);
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, worksheet, 'Template Sample');
      
      XLSX.writeFile(workbook, filename);
      triggerToast(`Fitted .xlsx template generated and saved!`);
    } catch (err: any) {
      console.error(err);
      alert(`Could not create client-side sample template: ${err.message}`);
    }
  };

  // Export all current inventory parts pre-formatted for bulk update
  const handleDownloadCurrentInventory = () => {
    try {
      const inventory = db.getInventory(brand, false); // Active inventory items
      if (!inventory || inventory.length === 0) {
        alert(`No active inventory items found for ${brand} to export.`);
        return;
      }

      const stamp = new Date().toISOString().split('T')[0];
      let data: any[] = [];
      let filename = '';

      if (updateType === 'MRP') {
        filename = `${brand.toLowerCase()}_current_inventory_mrp_${stamp}.xlsx`;
        data = inventory.map(item => ({
          'PART NO.': item.part_no,
          'PART NAME': item.part_name,
          'HSN': item.hsn || '',
          'MRP': item.mrp
        }));
      } else {
        filename = `${brand.toLowerCase()}_current_inventory_stock_${stamp}.xlsx`;
        data = inventory.map(item => ({
          'PART NO.': item.part_no,
          'PART NAME': item.part_name,
          'HSN': item.hsn || '',
          'QUANTITY': item.quantity
        }));
      }

      const worksheet = XLSX.utils.json_to_sheet(data);
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, worksheet, updateType === 'MRP' ? 'MRP Update' : 'Stock Update');

      XLSX.writeFile(workbook, filename);
      triggerToast(`Exported ${data.length.toLocaleString()} parts to ${filename}! Edit values and re-upload.`);
    } catch (err: any) {
      console.error(err);
      alert(`Could not export current inventory: ${err.message}`);
    }
  };

  // Export the parsed preview table to Excel
  const handleDownloadPreview = () => {
    try {
      const stamp = new Date().toISOString().split('T')[0];
      let data: any[] = [];
      let filename = '';

      if (updateType === 'MRP') {
        filename = `${brand.toLowerCase()}_bulk_mrp_preview_${stamp}.xlsx`;
        data = parsedMRPs.map(row => ({
          'Status': row.matched ? (row.is_archived ? 'Archived (Stays Archived)' : 'Existing Active Part') : 'New Part (Archived - 0 Qty)',
          'Part No.': row.part_no,
          'Part Name': row.part_name || '',
          'HSN': row.hsn || '',
          'Current MRP': row.current_mrp ?? '',
          'New MRP (To Apply)': row.mrp
        }));
      } else {
        filename = `${brand.toLowerCase()}_bulk_stock_preview_${stamp}.xlsx`;
        data = parsedStocks.map(row => ({
          'Status': row.matched ? (row.is_archived ? 'Archived (Will be Unarchived)' : 'Existing Active Part') : 'New Part (Active Mode)',
          'Part No.': row.part_no,
          'Part Name': row.part_name || '',
          'HSN': row.hsn || '',
          'Current Quantity': row.current_qty ?? '',
          'New Quantity (To Apply)': row.quantity
        }));
      }

      if (data.length === 0) {
        alert("No parsed preview rows available to download.");
        return;
      }

      const worksheet = XLSX.utils.json_to_sheet(data);
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, worksheet, 'Parsed Preview');

      XLSX.writeFile(workbook, filename);
      triggerToast(`Exported preview of ${data.length.toLocaleString()} rows to ${filename}!`);
    } catch (err: any) {
      console.error(err);
      alert(`Could not export preview: ${err.message}`);
    }
  };

  // Export past bulk update history details to Excel
  const handleDownloadHistoryLog = (h: BulkUpdateHistory) => {
    try {
      const stamp = new Date(h.created_at).toISOString().split('T')[0];
      const filename = `${brand.toLowerCase()}_${h.update_type.replace(/\s+/g, '_').toLowerCase()}_${stamp}_${h.id.slice(0, 8)}.xlsx`;
      
      let rows: any[] = [];
      if (h.backup_data_json) {
        try {
          const parsed = JSON.parse(h.backup_data_json);
          const originals = parsed.updatedOriginals || [];
          const inserted = parsed.insertedIds || [];

          if (originals.length > 0) {
            rows = originals.map((orig: any) => ({
              'Update Type': h.update_type,
              'Part No.': orig.part_no,
              'Part Name': orig.part_name || '',
              'Previous Value': h.update_type === 'MRP Update' ? `₹${orig.old_mrp ?? orig.mrp}` : `${orig.old_quantity ?? orig.quantity} pcs`,
              'Applied Value': h.update_type === 'MRP Update' ? `₹${orig.new_mrp ?? orig.mrp}` : `${orig.new_quantity ?? orig.quantity} pcs`,
              'Action': 'Updated Existing Part'
            }));
          }

          if (inserted.length > 0) {
            inserted.forEach((item: any) => {
              rows.push({
                'Update Type': h.update_type,
                'Part No.': typeof item === 'object' ? item.part_no : item,
                'Part Name': typeof item === 'object' ? (item.part_name || '') : '',
                'Previous Value': 'N/A (New)',
                'Applied Value': typeof item === 'object' ? (h.update_type === 'MRP Update' ? `₹${item.mrp}` : `${item.quantity} pcs`) : 'Added',
                'Action': 'New Part Created'
              });
            });
          }
        } catch {
          // If JSON parse fails, fallback to summary row
        }
      }

      if (rows.length === 0) {
        rows = [{
          'Update Type': h.update_type,
          'File Name': h.file_name,
          'Total Rows': h.total_rows,
          'Successful Rows': h.success_rows,
          'Failed Rows': h.failed_rows,
          'Uploaded By': h.created_by,
          'Date': new Date(h.created_at).toLocaleString(),
          'Can Undo': h.can_undo ? 'Yes' : 'No'
        }];
      }

      const worksheet = XLSX.utils.json_to_sheet(rows);
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, worksheet, 'Bulk Update Details');

      XLSX.writeFile(workbook, filename);
      triggerToast(`Downloaded bulk update report for ${h.file_name}!`);
    } catch (err: any) {
      console.error(err);
      alert(`Could not download history log: ${err.message}`);
    }
  };

  // Export full bulk history ledger
  const handleDownloadAllHistory = () => {
    try {
      if (bulkHistory.length === 0) {
        alert("No bulk update history to download.");
        return;
      }
      const stamp = new Date().toISOString().split('T')[0];
      const filename = `${brand.toLowerCase()}_bulk_updates_history_${stamp}.xlsx`;

      const rows = bulkHistory.map((h, idx) => ({
        '#': idx + 1,
        'Update Type': h.update_type,
        'File Name': h.file_name,
        'Total Rows': h.total_rows,
        'Success Rows': h.success_rows,
        'Failed Rows': h.failed_rows,
        'Uploaded By': h.created_by,
        'Date': new Date(h.created_at).toLocaleString(),
        'Status': h.can_undo ? 'Active (Reversible)' : 'Locked / Restored'
      }));

      const worksheet = XLSX.utils.json_to_sheet(rows);
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, worksheet, 'Bulk History');

      XLSX.writeFile(workbook, filename);
      triggerToast(`Exported ${rows.length} bulk history logs!`);
    } catch (err: any) {
      console.error(err);
      alert(`Could not export history logs: ${err.message}`);
    }
  };

  // Generic exporter for updated data items to Excel or CSV
  const exportItemsToExcel = (
    itemsToExport: UpdatedDataItem[], 
    title: string, 
    format: 'xlsx' | 'csv' = 'xlsx'
  ) => {
    try {
      if (!itemsToExport || itemsToExport.length === 0) {
        triggerToast("No updated data rows available to export.");
        return;
      }

      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const filename = `Sparezy_${brand}_Updated_Data_${title.replace(/[\s./\\]+/g, '_')}_${stamp}`;

      const rows = itemsToExport.map((item, idx) => ({
        '#': idx + 1,
        'Brand': brand,
        'Part Number': item.part_no,
        'Part Name': item.part_name,
        'HSN Code': item.hsn || '',
        'Previous Value': item.old_value,
        'Updated New Value': item.new_value,
        'Update Type': item.update_type,
        'Change Status': item.status,
        'Updated By': user.name,
        'Date & Time': new Date().toLocaleString()
      }));

      const worksheet = XLSX.utils.json_to_sheet(rows);
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, worksheet, 'Updated Parts');

      if (format === 'csv') {
        XLSX.writeFile(workbook, `${filename}.csv`, { bookType: 'csv' });
      } else {
        XLSX.writeFile(workbook, `${filename}.xlsx`);
      }
      triggerToast(`Exported ${rows.length.toLocaleString()} updated parts to ${format.toUpperCase()}!`);
    } catch (err: any) {
      console.error(err);
      alert(`Could not export updated data: ${err.message}`);
    }
  };

  // Quick export of the most recent bulk update data
  const handleExportLatestUpdatedData = (format: 'xlsx' | 'csv' = 'xlsx') => {
    if (lastExportableUpdatedData && lastExportableUpdatedData.items.length > 0) {
      exportItemsToExcel(
        lastExportableUpdatedData.items, 
        `${lastExportableUpdatedData.type}_Batch`, 
        format
      );
      return;
    }

    if (bulkHistory.length > 0) {
      handleDownloadHistoryLog(bulkHistory[0]);
      return;
    }

    triggerToast("No bulk updates found yet. You can download current inventory to edit & update.");
  };

  const handleApplyBulkUpdates = async () => {
    if (isApplying) return;
    setIsApplying(true);
    setUpdateProgress(0);
    setUpdateStatusMessage(`Initiating bulk ${updateType} update...`);
    try {
      let appliedItems: UpdatedDataItem[] = [];

      if (updateType === 'MRP') {
        if (parsedMRPs.length === 0) return;

        appliedItems = parsedMRPs.map(row => ({
          part_no: row.part_no,
          part_name: row.part_name || '',
          hsn: row.hsn || '',
          old_value: row.current_mrp !== undefined ? `₹${row.current_mrp.toFixed(2)}` : 'N/A (New Part)',
          new_value: `₹${row.mrp.toFixed(2)}`,
          update_type: 'MRP Price Overwrite',
          status: row.matched 
            ? (row.is_archived ? 'Archived (Kept Archived)' : 'Active Part Overwritten') 
            : 'New Part Added (Archived - 0 Qty)'
        }));
        
        const payload = parsedMRPs.map(row => ({
          part_no: row.part_no,
          part_name: row.part_name,
          hsn: row.hsn,
          mrp: row.mrp
        }));

        await db.mrpBulkUpdate(brand, payload, fileName, user, (progress, status) => {
          setUpdateProgress(progress);
          if (status) setUpdateStatusMessage(status);
        });
        setParsedMRPs([]);
      } else {
        if (parsedStocks.length === 0) return;

        appliedItems = parsedStocks.map(row => ({
          part_no: row.part_no,
          part_name: row.part_name || '',
          hsn: row.hsn || '',
          old_value: row.current_qty !== undefined ? `${row.current_qty} pcs` : 'N/A (New Part)',
          new_value: `${row.quantity} pcs`,
          update_type: 'Inventory Stock Overwrite',
          status: row.matched 
            ? (row.is_archived ? 'Unarchived & Restocked' : 'Existing Stock Overwritten') 
            : 'New Part Added (Active)'
        }));

        const payload = parsedStocks.map(row => ({
          part_no: row.part_no,
          part_name: row.part_name,
          hsn: row.hsn,
          quantity: row.quantity
        }));

        await db.stockBulkUpdate(brand, payload, fileName, user, (progress, status) => {
          setUpdateProgress(progress);
          if (status) setUpdateStatusMessage(status);
        });
        setParsedStocks([]);
      }

      setUpdateProgress(100);
      setUpdateStatusMessage("Bulk update 100% complete! Finalizing schema...");
      // Pause briefly so the user sees the progress bar reach 100%
      await new Promise(res => setTimeout(res, 600));

      setParsedLoaded(false);
      refreshComponentData();

      const completedBatch = {
        type: updateType,
        fileName: fileName || `${updateType}_Update.xlsx`,
        items: appliedItems
      };
      setCompletedUpdateModal(completedBatch);
      setLastExportableUpdatedData(completedBatch);

      triggerToast(`Bulk ${updateType} update committed to database! Export updated data ready.`);
    } catch (err: any) {
      console.error(err);
      alert(`Bulk update failed: ${err.message || 'Check database permissions or schema connectivity.'}`);
    } finally {
      setIsApplying(false);
      setUpdateProgress(0);
      setUpdateStatusMessage('');
    }
  };

  const handleUndoAction = async (recId: string) => {
    const record = bulkHistory.find(h => h.id === recId);
    if (!record) return;

    const confirmed = window.confirm(`Restore entire inventory to state prior to bulk update of ${record.file_name}? This action will write a transaction audit log.`);
    if (!confirmed) return;

    if (isApplying) return;
    setIsApplying(true);
    try {
      await db.undoBulkUpdate(brand, recId, user);
      refreshComponentData();
      triggerToast(`Reverted bulk action ${record.file_name} successfully! Stock levels restored.`);
    } catch (err: any) {
      alert(err.message);
    } finally {
      setIsApplying(false);
    }
  };

  // Math counts of previews
  const previewSummary = useMemo(() => {
    if (updateType === 'MRP') {
      const succ = parsedMRPs.length; 
      const matched = parsedMRPs.filter(r => r.matched).length;
      const archivedMatched = parsedMRPs.filter(r => r.matched && r.is_archived).length;
      const newParts = parsedMRPs.filter(r => !r.matched).length;
      return { total: parsedMRPs.length, matched, archivedMatched, unarchiving: 0, newParts, success: succ, failed: 0 };
    } else {
      const matched = parsedStocks.filter(r => r.matched).length;
      const unarchiving = parsedStocks.filter(r => r.matched && r.is_archived).length;
      const newParts = parsedStocks.filter(r => !r.matched).length;
      return { total: parsedStocks.length, matched, archivedMatched: 0, unarchiving, newParts, success: parsedStocks.length, failed: 0 };
    }
  }, [updateType, parsedMRPs, parsedStocks]);

  return (
    <div className="space-y-6">

      {/* Real-Time Modal Overlay Progress Bar (0% to 100%) */}
      {isApplying && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl shadow-2xl border border-slate-200 max-w-lg w-full p-6 space-y-5 animate-in fade-in zoom-in duration-200">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-indigo-50 border border-indigo-100 flex items-center justify-center text-indigo-600 shadow-sm">
                  <RefreshCw className="w-5 h-5 animate-spin" />
                </div>
                <div>
                  <h3 className="font-extrabold text-slate-900 text-base">
                    Applying Bulk {updateType} Update
                  </h3>
                  <p className="text-xs text-slate-500">
                    {updateType === 'Stock'
                      ? 'Updating inventory stock quantities & unarchiving items...'
                      : 'Updating MRP price list without unarchiving parts...'}
                  </p>
                </div>
              </div>
              <div className="text-right">
                <span className="font-mono font-black text-2xl text-indigo-600">
                  {Math.round(updateProgress)}%
                </span>
              </div>
            </div>

            {/* Dynamic Animated Progress Bar */}
            <div className="space-y-2">
              <div className="w-full bg-slate-100 rounded-full h-4 overflow-hidden p-0.5 border border-slate-200 shadow-inner">
                <div
                  className={`h-full rounded-full transition-all duration-300 ease-out shadow-sm ${
                    updateProgress === 100
                      ? 'bg-emerald-500'
                      : updateType === 'MRP'
                        ? 'bg-gradient-to-r from-emerald-500 via-teal-500 to-indigo-600'
                        : 'bg-gradient-to-r from-indigo-500 via-blue-500 to-cyan-500'
                  }`}
                  style={{ width: `${Math.min(100, Math.max(0, updateProgress))}%` }}
                />
              </div>
              <div className="flex justify-between items-center text-[11px] text-slate-400 font-medium px-1">
                <span>0% Initiated</span>
                <span className="font-semibold text-slate-700 truncate max-w-[280px]">
                  {updateStatusMessage || 'Synchronizing database...'}
                </span>
                <span>100% Completed</span>
              </div>
            </div>

            <div className="bg-slate-50 rounded-2xl p-3 border border-slate-100 text-[11px] text-slate-500 flex items-center justify-between">
              <span className="font-mono font-semibold text-slate-700 truncate">
                File: {fileName}
              </span>
              <span className="text-[10px] bg-indigo-50 text-indigo-700 font-bold px-2 py-0.5 rounded-full border border-indigo-100">
                Live Transaction Safe
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Local Toast banner */}
      {toastMessageLocal && (
        <div className="fixed top-4 right-4 z-50 bg-slate-900 text-white px-4 py-3 rounded-xl shadow-xl flex items-center gap-2 text-xs font-semibold animate-bounce mt-20">
          <CheckCircle className="w-4.5 h-4.5 text-emerald-450" />
          {toastMessageLocal}
        </div>
      )}

      {/* Headline & Quick Export Action */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold text-slate-900 tracking-tight flex items-center gap-2">
            <FileSpreadsheet className="w-5 h-5 text-indigo-650" />
            Bulk Excel Updates &amp; Revert Ledger ({brand})
          </h2>
          <p className="text-sm text-slate-500">
            Upload bulk stock sheets or complete price adjustment templates. All uploads include single-click undo.
          </p>
        </div>

        {/* Global Action: Export Updated Data */}
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => handleExportLatestUpdatedData('xlsx')}
            className="px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold transition flex items-center gap-2 shadow-xs cursor-pointer active:scale-95"
            title="Export all data from the latest bulk update as Excel spreadsheet"
          >
            <Download className="w-4 h-4" />
            <span>Export Updated Data (.xlsx)</span>
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        
        {/* Bulk Upload Sandboxes columns */}
        <div className="lg:col-span-2 space-y-6">
          
          <div className="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm space-y-4">
            <div className="flex justify-between items-center border-b border-slate-200 pb-3">
              <h3 className="font-bold text-slate-800 text-xs uppercase tracking-wider">Select Upload adjustment Mode</h3>
              
              <div className="flex gap-1">
                <button
                  onClick={() => {
                    setUpdateType('MRP');
                    setParsedLoaded(false);
                  }}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold ${
                    updateType === 'MRP' 
                      ? 'bg-indigo-600 text-white' 
                      : 'bg-slate-100 text-slate-650 hover:bg-slate-200'
                  }`}
                >
                  MRP Price Adjustments
                </button>
                <button
                  onClick={() => {
                    setUpdateType('Stock');
                    setParsedLoaded(false);
                  }}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold ${
                    updateType === 'Stock' 
                      ? 'bg-indigo-600 text-white' 
                      : 'bg-slate-100 text-slate-650 hover:bg-slate-200'
                  }`}
                >
                  Inventory Stock Overwrites
                </button>
              </div>
            </div>

            {/* Sandbox drop panel */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              
              <div 
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
                className={`border-2 border-dashed p-6 rounded-2xl text-center cursor-pointer flex flex-col items-center justify-center transition relative min-h-[170px] ${
                  isDragging 
                    ? 'border-indigo-600 bg-indigo-50/70 text-indigo-900 scale-[1.01]' 
                    : 'border-slate-200 bg-slate-50 hover:border-indigo-500 hover:bg-slate-100/50'
                }`}
              >
                <input 
                  type="file" 
                  accept=".xlsx,.xls,.csv"
                  className="absolute inset-0 opacity-0 cursor-pointer" 
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) {
                      handleFileUpload(file);
                    }
                  }}
                />
                <UploadCloud className={`w-8 h-8 mb-2 ${isDragging ? 'text-indigo-650 animate-bounce' : 'text-slate-400'}`} />
                <p className="font-bold text-slate-800 text-xs">
                  {fileName ? `Loaded: ${fileName}` : 'Drop or select spreadsheet file'}
                </p>
                <p className="text-[10px] text-slate-450 mt-1">Supports Excel (.xlsx, .xls) and CSV</p>
                <p className="text-[9px] text-indigo-650 font-bold mt-1.5 bg-indigo-50 px-2 py-0.5 rounded">
                  Mode: {updateType === 'MRP' ? 'MRP Price Sheet (PART NO., PART NAME, HSN, MRP)' : 'Stock Levels Overwrite (PART NO., PART NAME, HSN, QUANTITY)'}
                </p>
              </div>

              {/* Downloadable templates */}
              <div className="bg-emerald-50/60 rounded-2xl p-4 border border-emerald-150 flex flex-col justify-between space-y-3">
                <div>
                  <h4 className="text-emerald-950 font-bold text-xs flex items-center gap-1">
                    <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-700" />
                    Download Bulk Update Excel Sheets
                  </h4>
                  <p className="text-[11px] text-slate-550 leading-relaxed mt-1.5">
                    Download an Excel sheet formatted with required headers: <span className="font-bold font-mono text-[9.5px] bg-white px-1.5 py-0.5 rounded border border-emerald-200 text-emerald-800">
                      {updateType === 'MRP' ? 'PART NO., PART NAME, HSN, MRP' : 'PART NO., PART NAME, HSN, QUANTITY'}
                    </span>. You can download all your existing parts with current values pre-filled, or a blank template.
                  </p>
                  {updateType === 'Stock' ? (
                    <p className="text-[10.5px] text-emerald-900 mt-2 font-medium bg-emerald-100/60 px-2.5 py-1.5 rounded-lg leading-relaxed border border-emerald-200/60">
                      ✨ <strong>Inventory Stock Overwrite:</strong> Overwrites ONLY stock quantity for existing items. Part names, part numbers, and HSN codes are preserved untouched. If a part was in archive, it will be unarchived and its stock updated. Any newly detected part is added in active mode.
                    </p>
                  ) : (
                    <p className="text-[10.5px] text-emerald-900 mt-2 font-medium bg-emerald-100/60 px-2.5 py-1.5 rounded-lg leading-relaxed border border-emerald-200/60">
                      ✨ <strong>MRP Price Overwrite:</strong> Overwrites ONLY MRP price for existing items. If a part is archived, its MRP is updated without unarchiving it. Any newly detected part with 0 quantity is archived (not added to the active list).
                    </p>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                  <button
                    type="button"
                    onClick={handleDownloadCurrentInventory}
                    className="w-full bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold py-2.5 px-3 rounded-xl cursor-pointer text-center flex items-center justify-center gap-1.5 transition active:scale-[0.98] shadow-sm"
                    title="Download complete current inventory list with all parts pre-filled for bulk update"
                  >
                    <Download className="w-4 h-4 shrink-0" />
                    <span>Download Current Inventory (.xlsx)</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleDownloadSample}
                    className="w-full bg-white hover:bg-slate-50 text-slate-700 border border-emerald-300 text-xs font-semibold py-2.5 px-3 rounded-xl cursor-pointer text-center flex items-center justify-center gap-1.5 transition active:scale-[0.98]"
                    title="Download a clean sample template with column headers and 3 example rows"
                  >
                    <FileSpreadsheet className="w-4 h-4 text-emerald-600 shrink-0" />
                    <span>Download Sample Template (.xlsx)</span>
                  </button>
                </div>
              </div>

            </div>

            {isParsing && (
              <div className="p-4 bg-slate-100 rounded-xl text-center text-xs text-slate-550 animate-pulse">
                Parsing columns and checking part numbers match...
              </div>
            )}
          </div>

          {/* Parsed Preview lists */}
          {parsedLoaded && (
            <div className="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm space-y-4">
              <div className="flex justify-between items-center border-b border-slate-200 pb-3">
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="font-bold text-slate-900 text-sm">Bulk Sheet matched preview</h3>
                    <button
                      type="button"
                      onClick={handleDownloadPreview}
                      className="px-2.5 py-1 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 rounded-lg text-[10px] font-bold flex items-center gap-1 transition cursor-pointer"
                      title="Download matched preview as Excel file"
                    >
                      <Download className="w-3 h-3" />
                      <span>Download Preview (.xlsx)</span>
                    </button>
                  </div>
                  <p className="text-xs text-slate-400">Please audit calculated columns below before committing.</p>
                </div>

                <div className="flex flex-wrap gap-2 text-[10px] font-bold">
                  <span className="bg-indigo-50 text-indigo-700 px-2 py-1 rounded">
                    Total Rows: {previewSummary.total}
                  </span>
                  <span className="bg-emerald-50 text-emerald-700 px-2 py-1 rounded">
                    Existing Parts: {previewSummary.matched}
                  </span>
                  {updateType === 'Stock' && previewSummary.unarchiving > 0 && (
                    <span className="bg-purple-50 text-purple-700 px-2 py-1 rounded border border-purple-200">
                      Unarchiving: {previewSummary.unarchiving}
                    </span>
                  )}
                  {updateType === 'MRP' && previewSummary.archivedMatched > 0 && (
                    <span className="bg-slate-100 text-slate-700 px-2 py-1 rounded border border-slate-200">
                      Archived (Stays Archived): {previewSummary.archivedMatched}
                    </span>
                  )}
                  {previewSummary.newParts > 0 && (
                    <span className={`${updateType === 'MRP' ? 'bg-amber-50 text-amber-800 border border-amber-200' : 'bg-blue-50 text-blue-700 border border-blue-200'} px-2 py-1 rounded`}>
                      + New Parts: {previewSummary.newParts} {updateType === 'MRP' ? '(Archived - 0 Qty)' : '(Active Mode)'}
                    </span>
                  )}
                </div>
              </div>

              {/* Previews lists row details */}
              <div className="overflow-y-auto max-h-[350px] border border-slate-200 rounded-xl">
                <table className="min-w-full divide-y divide-slate-100 text-left text-xs font-semibold">
                  <thead className="bg-slate-50 text-slate-500 text-[9px] uppercase">
                    {updateType === 'MRP' ? (
                      <tr>
                        <th className="p-3">Status</th>
                        <th className="p-3">Part No.</th>
                        <th className="p-3">Part Name</th>
                        <th className="p-3 text-right">Old MRP</th>
                        <th className="p-3 text-right">New MRP (Overwrite)</th>
                      </tr>
                    ) : (
                      <tr>
                        <th className="p-3">Status</th>
                        <th className="p-3">Part No.</th>
                        <th className="p-3">Part Name</th>
                        <th className="p-3">HSN</th>
                        <th className="p-3 text-center">Current Qty</th>
                        <th className="p-3 text-center">New Qty (Overwrite)</th>
                      </tr>
                    )}
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-slate-705">
                    {updateType === 'MRP' ? (
                      parsedMRPs.slice(0, 100).map((row) => (
                        <tr key={row.part_no} className="hover:bg-slate-50/50">
                          <td className="p-3">
                            <span className={`inline-flex px-1.5 py-0.5 rounded text-[9px] font-bold ${
                              row.matched 
                                ? (row.is_archived ? 'bg-slate-100 text-slate-700 border border-slate-300' : 'bg-emerald-100 text-emerald-800') 
                                : 'bg-amber-100 text-amber-800'
                            }`}>
                              {row.matched 
                                ? (row.is_archived ? 'Existing (Archived - Keeps Archived)' : 'Existing (MRP Only)') 
                                : '+ New Part (Will Archive - 0 Qty)'}
                            </span>
                          </td>
                          <td className="p-3 font-mono font-bold">{row.part_no}</td>
                          <td className="p-3 text-slate-500 font-normal">{row.part_name || '-'}</td>
                          <td className="p-3 text-right text-slate-400">₹{row.current_mrp || '-'}</td>
                          <td className="p-3 text-right font-bold text-indigo-700">₹{row.mrp}</td>
                        </tr>
                      ))
                    ) : (
                      parsedStocks.slice(0, 100).map((row) => (
                        <tr key={row.part_no} className="hover:bg-slate-50/50">
                          <td className="p-3">
                            <span className={`inline-flex px-1.5 py-0.5 rounded text-[9px] font-bold ${
                              row.matched 
                                ? (row.is_archived ? 'bg-purple-100 text-purple-800 border border-purple-200' : 'bg-emerald-100 text-emerald-800') 
                                : 'bg-blue-100 text-blue-800'
                            }`}>
                              {row.matched 
                                ? (row.is_archived ? 'Existing (Unarchive & Set Qty)' : 'Existing (Qty Overwrite Only)') 
                                : '+ New Part (Active Mode)'}
                            </span>
                          </td>
                          <td className="p-3 font-mono font-bold text-slate-900">{row.part_no}</td>
                          <td className="p-3 text-slate-600">{row.part_name || '-'}</td>
                          <td className="p-3 font-mono text-slate-500 text-[11px]">{row.hsn || '-'}</td>
                          <td className="p-3 text-center text-slate-400">
                            {row.current_qty !== undefined ? `${row.current_qty} units` : '-'}
                          </td>
                          <td className="p-3 text-center font-bold">
                            <span className={row.matched ? 'text-indigo-700' : 'text-blue-700'}>
                              {row.quantity} units
                            </span>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>

              {((updateType === 'MRP' && parsedMRPs.length > 100) || (updateType === 'Stock' && parsedStocks.length > 100)) && (
                <div className="bg-slate-50 border border-slate-100 rounded-xl px-4 py-2.5 text-center text-[10.5px] text-slate-500">
                  ⚠️ Showing only the first <strong>100 preview rows</strong> out of <strong>{updateType === 'MRP' ? parsedMRPs.length : parsedStocks.length} total rows</strong> to optimize rendering. Rest assured, <strong>all {updateType === 'MRP' ? parsedMRPs.length : parsedStocks.length} records</strong> will be securely committed to Supabase.
                </div>
              )}

              {/* Real-time Progress Bar & Status (Inline) */}
              {isApplying && (
                <div className="bg-slate-50 border border-indigo-100 rounded-2xl p-4 space-y-2.5 shadow-sm">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <RefreshCw className="w-4 h-4 text-indigo-600 animate-spin" />
                      <span className="text-xs font-bold text-slate-800">
                        {updateStatusMessage || `Applying bulk ${updateType} update...`}
                      </span>
                    </div>
                    <span className="font-mono font-black text-sm text-indigo-600">
                      {Math.round(updateProgress)}%
                    </span>
                  </div>
                  <div className="w-full bg-slate-200/80 rounded-full h-3 overflow-hidden p-0.5 border border-slate-200">
                    <div
                      className={`h-full rounded-full transition-all duration-300 ease-out ${
                        updateProgress === 100
                          ? 'bg-emerald-500'
                          : updateType === 'MRP'
                            ? 'bg-gradient-to-r from-emerald-500 to-teal-500'
                            : 'bg-gradient-to-r from-indigo-500 to-blue-600'
                      }`}
                      style={{ width: `${Math.min(100, Math.max(0, updateProgress))}%` }}
                    />
                  </div>
                  <div className="flex justify-between text-[10px] text-slate-400 font-semibold">
                    <span>0% Start</span>
                    <span>Synchronizing with Supabase database</span>
                    <span>100% Complete</span>
                  </div>
                </div>
              )}

              {/* Action */}
              <div className="flex gap-2 justify-end">
                <button
                  onClick={() => setParsedLoaded(false)}
                  disabled={isApplying}
                  className="bg-slate-100 text-slate-600 px-4 py-2 rounded-xl disabled:opacity-50 hover:bg-slate-200 transition-colors"
                >
                  Clear Sheets
                </button>
                <button
                  onClick={handleApplyBulkUpdates}
                  disabled={isApplying}
                  className="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-5 py-2 rounded-xl shadow cursor-pointer disabled:opacity-50 flex items-center gap-1.5 transition-all"
                >
                  {isApplying && <RefreshCw className="w-4 h-4 animate-spin" />}
                  {isApplying ? `Applying (${Math.round(updateProgress)}%)...` : 'Apply & Confirm Overwrites'}
                </button>
              </div>

            </div>
          )}

        </div>

        {/* Column 3: Undo Revert history logs stack */}
        <div className="space-y-4">
          
          <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm space-y-4">
            <h3 className="font-bold text-slate-800 text-xs uppercase tracking-wide flex items-center justify-between">
              <span>Bulk History Logs</span>
              <div className="flex items-center gap-1.5">
                {bulkHistory.length > 0 && (
                  <button
                    type="button"
                    onClick={handleDownloadAllHistory}
                    className="text-[10px] bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold px-2 py-0.5 rounded-md flex items-center gap-1 transition cursor-pointer"
                    title="Export all bulk update history records to Excel"
                  >
                    <Download className="w-2.5 h-2.5" />
                    <span>Export All</span>
                  </button>
                )}
                <span className="text-[10px] text-slate-400">Allows Undo Reverts</span>
              </div>
            </h3>

            <div className="divide-y divide-slate-100 space-y-3.5 max-h-[70vh] overflow-y-auto">
              {bulkHistory.map((h) => (
                <div key={h.id} className="pt-3 text-xs space-y-1">
                  <div className="flex justify-between items-baseline">
                    <span className="font-bold text-slate-900">{h.update_type}</span>
                    <span className="text-[10px] text-slate-400 font-normal">{new Date(h.created_at).toLocaleDateString()}</span>
                  </div>
                  
                  <div className="text-[11px] text-slate-500 leading-normal">
                    <p>File: <span className="font-mono text-slate-700 font-semibold">{h.file_name}</span></p>
                    <p>Success rows: {h.success_rows} | Failed: {h.failed_rows}</p>
                  </div>

                  <div className="flex justify-between items-center pt-1.5 gap-2">
                    <span className="text-[10px] text-slate-400 truncate">Uploaded by: {h.created_by}</span>
                    
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleDownloadHistoryLog(h)}
                        className="bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 rounded px-2 py-0.5 text-[10px] font-bold cursor-pointer transition flex items-center gap-1"
                        title="Download detailed Excel report of this bulk update"
                      >
                        <Download className="w-2.5 h-2.5" />
                        <span>Excel</span>
                      </button>

                      {h.can_undo ? (
                        <button
                          onClick={() => handleUndoAction(h.id)}
                          className="bg-red-50 hover:bg-red-650 hover:text-white text-red-600 border border-red-150 rounded px-2 py-0.5 text-[10px] font-bold cursor-pointer transition active:scale-95"
                        >
                          Undo overwrite
                        </button>
                      ) : (
                        <span className="text-slate-400 italic text-[10px]">Restored / Locked</span>
                      )}
                    </div>
                  </div>

                </div>
              ))}
              {bulkHistory.length === 0 && (
                <div className="text-center py-8 text-slate-400 font-normal">
                  No bulk updates recorded in this schema session.
                </div>
              )}
            </div>
          </div>

          {/* Pricing changes stream */}
          {updateType === 'MRP' && mrpHistory.length > 0 && (
            <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm space-y-4">
              <h3 className="font-bold text-slate-800 text-xs uppercase tracking-wide flex items-center gap-1 text-slate-500">
                <History className="w-4 h-4 text-slate-400" />
                Latest Pricing Stream (MRP logs)
              </h3>

              <div className="divide-y divide-slate-100 max-h-[35vh] overflow-y-auto pr-1 space-y-2.5">
                {mrpHistory.slice(0, 10).map((mrp) => (
                  <div key={mrp.id} className="pt-2 text-xs">
                    <div className="flex justify-between items-baseline leading-none">
                      <span className="font-mono font-bold text-slate-900">{mrp.part_no}</span>
                      <span className="text-[10px] text-slate-400 font-normal">{new Date(mrp.changed_at).toLocaleDateString()}</span>
                    </div>
                    <div className="flex justify-between pt-1 font-semibold text-slate-750">
                      <span>MRP Altered:</span>
                      <span>
                        <span className="text-slate-400 line-through">₹{mrp.old_mrp}</span>
                        <span className="text-emerald-600 ml-1.5 font-bold">&rarr; ₹{mrp.new_mrp}</span>
                      </span>
                    </div>
                    <p className="text-[10px] text-slate-400 text-right leading-none mt-1">Changes by: {mrp.changed_by}</p>
                  </div>
                ))}
              </div>
            </div>
          )}

        </div>

      </div>

      {/* Full Modal Progress Bar Dialog (0% to 100%) */}
      {isApplying && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl p-6 sm:p-8 max-w-md w-full space-y-6 animate-in fade-in zoom-in-95 duration-200">
            
            {/* Header with status icon and percentage */}
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3.5">
                <div className={`w-12 h-12 rounded-2xl flex items-center justify-center transition-colors ${
                  updateProgress === 100 
                    ? 'bg-emerald-100 text-emerald-600 ring-4 ring-emerald-50' 
                    : updateType === 'MRP' 
                      ? 'bg-emerald-50 text-emerald-600 ring-4 ring-emerald-50/50' 
                      : 'bg-indigo-50 text-indigo-600 ring-4 ring-indigo-50/50'
                }`}>
                  {updateProgress === 100 ? (
                    <CheckCircle className="w-6 h-6 text-emerald-600 animate-in zoom-in" />
                  ) : (
                    <RefreshCw className="w-6 h-6 animate-spin" />
                  )}
                </div>
                <div>
                  <h3 className="font-extrabold text-slate-900 text-base">
                    {updateProgress === 100 ? 'Update Finalized!' : `Applying Bulk ${updateType} Update`}
                  </h3>
                  <p className="text-xs text-slate-500 font-medium truncate max-w-[180px] sm:max-w-[220px]">
                    {fileName || 'Processing spreadsheet records'}
                  </p>
                </div>
              </div>

              <div className="text-right">
                <span className={`text-3xl font-black font-mono tracking-tight transition-colors ${
                  updateProgress === 100 ? 'text-emerald-600' : 'text-indigo-600'
                }`}>
                  {Math.round(updateProgress)}%
                </span>
              </div>
            </div>

            {/* 0 to 100% Progress Bar */}
            <div className="space-y-2">
              <div className="w-full bg-slate-100 rounded-full h-4 overflow-hidden p-0.5 border border-slate-200 shadow-inner">
                <div 
                  className={`h-full rounded-full transition-all duration-300 ease-out ${
                    updateProgress === 100 
                      ? 'bg-emerald-500' 
                      : updateType === 'MRP' 
                        ? 'bg-gradient-to-r from-emerald-500 to-teal-500' 
                        : 'bg-gradient-to-r from-indigo-500 to-blue-600'
                  }`}
                  style={{ width: `${Math.min(100, Math.max(0, updateProgress))}%` }}
                />
              </div>
              <div className="flex justify-between text-[11px] text-slate-400 font-bold uppercase tracking-wider">
                <span>0% Start</span>
                <span>{updateProgress >= 25 && updateProgress < 90 ? 'Writing Batches' : 'Verifying'}</span>
                <span>100% Complete</span>
              </div>
            </div>

            {/* Dynamic Status Description Box */}
            <div className="bg-slate-50 border border-slate-200/80 rounded-2xl p-4 flex items-center gap-3">
              {updateProgress < 100 ? (
                <span className="relative flex h-3 w-3 shrink-0">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-indigo-400 opacity-75"></span>
                  <span className="relative inline-flex rounded-full h-3 w-3 bg-indigo-500"></span>
                </span>
              ) : (
                <CheckCircle className="w-4 h-4 text-emerald-500 shrink-0" />
              )}
              <p className="text-xs font-semibold text-slate-700 truncate">
                {updateStatusMessage || 'Synchronizing with live database...'}
              </p>
            </div>

            {/* Safety Notice */}
            <p className="text-[11px] text-slate-400 text-center font-medium leading-relaxed">
              Please do not close or reload this browser tab while updates are in progress.
            </p>

          </div>
        </div>
      )}

      {/* Completed Update Modal - Immediate Export of Updated Data */}
      {completedUpdateModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl p-6 sm:p-7 max-w-xl w-full space-y-5 animate-in fade-in zoom-in-95 duration-200">
            <div className="flex items-start justify-between">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-600 flex items-center justify-center shrink-0">
                  <CheckCircle className="w-6 h-6" />
                </div>
                <div>
                  <h3 className="font-extrabold text-slate-900 text-base">
                    Bulk {completedUpdateModal.type} Update Successfully Applied!
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    {completedUpdateModal.items.length.toLocaleString()} parts updated from <span className="font-mono font-semibold text-slate-700">{completedUpdateModal.fileName}</span>
                  </p>
                </div>
              </div>
              <button 
                onClick={() => setCompletedUpdateModal(null)}
                className="text-slate-400 hover:text-slate-600 p-1.5 rounded-lg hover:bg-slate-100 transition cursor-pointer"
              >
                ✕
              </button>
            </div>

            {/* Quick Summary Box */}
            <div className="bg-emerald-50/70 border border-emerald-200/80 rounded-2xl p-3.5 flex items-center justify-between text-xs text-emerald-950">
              <div className="space-y-0.5">
                <span className="font-bold">Database Synchronized: </span>
                <span>All changes are live in {brand} inventory ledger.</span>
              </div>
              <span className="bg-emerald-600 text-white font-black text-xs px-2.5 py-1 rounded-lg shrink-0">
                {completedUpdateModal.items.length} parts
              </span>
            </div>

            {/* Preview of Updated Items (scrollable) */}
            <div className="border border-slate-200 rounded-xl overflow-hidden max-h-48 overflow-y-auto">
              <table className="w-full text-left text-xs divide-y divide-slate-100">
                <thead className="bg-slate-50 text-[10px] uppercase font-bold text-slate-500 sticky top-0">
                  <tr>
                    <th className="p-2.5">Part No.</th>
                    <th className="p-2.5">Part Name</th>
                    <th className="p-2.5 text-right">Previous</th>
                    <th className="p-2.5 text-right">Updated Value</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-medium">
                  {completedUpdateModal.items.slice(0, 20).map((it, idx) => (
                    <tr key={idx} className="hover:bg-slate-50/60">
                      <td className="p-2.5 font-mono font-bold text-slate-900">{it.part_no}</td>
                      <td className="p-2.5 text-slate-700 truncate max-w-[180px]">{it.part_name}</td>
                      <td className="p-2.5 text-right text-slate-400 line-through">{it.old_value}</td>
                      <td className="p-2.5 text-right font-bold text-emerald-700">{it.new_value}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {completedUpdateModal.items.length > 20 && (
              <p className="text-[11px] text-slate-400 text-center italic">
                Showing 20 of {completedUpdateModal.items.length} updated parts. Export file below contains the full dataset.
              </p>
            )}

            {/* Action buttons */}
            <div className="flex flex-col sm:flex-row items-center gap-2.5 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => exportItemsToExcel(completedUpdateModal.items, completedUpdateModal.type, 'xlsx')}
                className="w-full sm:flex-1 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold py-2.5 px-4 rounded-xl flex items-center justify-center gap-2 transition shadow-xs cursor-pointer active:scale-95"
              >
                <Download className="w-4 h-4" />
                <span>Export Updated Data (.xlsx)</span>
              </button>

              <button
                type="button"
                onClick={() => exportItemsToExcel(completedUpdateModal.items, completedUpdateModal.type, 'csv')}
                className="w-full sm:w-auto bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold py-2.5 px-3.5 rounded-xl flex items-center justify-center gap-1.5 transition cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export CSV</span>
              </button>

              <button
                type="button"
                onClick={() => setCompletedUpdateModal(null)}
                className="w-full sm:w-auto px-4 py-2.5 text-xs font-semibold text-slate-600 hover:bg-slate-100 rounded-xl transition cursor-pointer"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}
