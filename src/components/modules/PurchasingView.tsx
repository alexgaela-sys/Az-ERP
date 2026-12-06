import React, { useState } from 'react';
import { CancelDocButton, isSuperAdminSession } from '../CancelDocButton';
import { DocumentAdminService } from '../../services/documentAdmin';
import { useModuleWriteAccess } from '../../hooks/usePermissions';
import { 
  Plus, Search, ShoppingBag, Truck, Calendar, 
  ArrowRight, TrendingDown, TrendingUp, AlertCircle
} from 'lucide-react';
import { erpDb } from '../../services/db';
import { WorkflowService } from '../../services/workflows';
import { PaymentMethod } from '../../types/erp';
import { code39Svg } from '../barcode/code39';
import type { Drilldown } from '../../services/drilldown';

/** Opens a print-ready window with one Code 39 label per unit received
 *  (capped per line to keep the print job manageable), so warehouse staff
 *  can label incoming stock right after a purchase is posted. */
function printPurchaseBarcodeLabels(
  lines: Array<{ itemId: string; quantity: number }>,
  items: Array<{ id: string; code: string; nameAr: string; barcode?: string }>
) {
  const MAX_LABELS_PER_LINE = 100;
  const labels: Array<{ code: string; nameAr: string }> = [];
  for (const l of lines) {
    const item = items.find(i => i.id === l.itemId);
    if (!item) continue;
    const codeToPrint = item.barcode || item.code;
    const copies = Math.max(1, Math.min(Math.round(l.quantity) || 1, MAX_LABELS_PER_LINE));
    for (let i = 0; i < copies; i++) labels.push({ code: codeToPrint, nameAr: item.nameAr });
  }
  if (labels.length === 0) return;

  const win = window.open('', '_blank', 'width=800,height=600');
  if (!win) return;
  const labelsHtml = labels
    .map(
      l => `<div class="label">
        <div class="name">${l.nameAr}</div>
        ${code39Svg(l.code, { narrow: 2, height: 40 })}
      </div>`
    )
    .join('');
  // Label size, not A4: a standard small thermal/sticker label (50mm x 30mm),
  // one per printed page, so this prints on a label printer/roll correctly
  // instead of wasting a full sheet of paper per label.
  win.document.write(`<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"/>
    <title>ملصقات الباركود</title>
    <style>
      @page { size: 50mm 30mm; margin: 0; }
      body { font-family: 'Tahoma', sans-serif; margin: 0; padding: 0; }
      .sheet { display: flex; flex-wrap: wrap; }
      .label {
        width: 50mm; height: 30mm; box-sizing: border-box; padding: 2mm;
        display: flex; flex-direction: column; align-items: center; justify-content: center;
        page-break-after: always; border: 1px dashed #999; text-align: center;
      }
      .label svg { width: 90%; height: auto; }
      .name { font-size: 9px; font-weight: bold; margin-bottom: 1mm; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; }
      @media print { .label { border: none; } }
    </style></head>
    <body><div class="sheet">${labelsHtml}</div>
    <script>window.onload = () => { window.print(); };</script>
    </body></html>`);
  win.document.close();
}

interface DrilldownProps {
  drilldown?: Drilldown | null;
  onClearDrilldown?: () => void;
}

export const PurchasingView: React.FC<DrilldownProps> = ({ drilldown, onClearDrilldown }) => {
  const db = erpDb.getSnapshot();
  const [showCreateModal, setShowCreateModal] = useState(false);
  // YZ-49 (بند 10): when set, the form edits this posted purchase invoice.
  const [editingInvoiceId, setEditingInvoiceId] = useState<string | null>(null);
  const [viewInvId, setViewInvId] = useState<string | null>(null);
  // QA-25: UI permission affordance (service authorization stays the real wall).
  const writeAccess = useModuleWriteAccess('purchasing', 'المشتريات');
  const [searchQuery, setSearchQuery] = useState('');
  const [activeTab, setActiveTab] = useState<'invoices' | 'purchase_returns' | 'price_comparison'>('invoices');

  // ---------- ITEM 4 — purchase return from a posted invoice ----------
  const [retInvoiceId, setRetInvoiceId] = useState('');
  const [retDate, setRetDate] = useState(new Date().toISOString().split('T')[0]);
  const [retReason, setRetReason] = useState('');
  const [retQtys, setRetQtys] = useState<Record<string, number>>({});
  const [retError, setRetError] = useState<string | null>(null);
  const [retNotice, setRetNotice] = useState<string | null>(null);

  // Return WITHOUT an invoice (opening-balance stock): supplier + warehouse + item + quantity.
  const NO_INVOICE = '__none__';
  const [nvSupplier, setNvSupplier] = useState('');
  const [nvWarehouse, setNvWarehouse] = useState('wh-raw');
  const [nvItem, setNvItem] = useState('');
  const [nvQty, setNvQty] = useState(0);
  const [nvVatPct, setNvVatPct] = useState(14);
  const [nvInclVat, setNvInclVat] = useState(true);
  const noInvoiceMode = retInvoiceId === NO_INVOICE;
  const nvStock = (itemId: string) => db.batches
    .filter(b => b.itemId === itemId && b.warehouseId === nvWarehouse)
    .reduce((t, b) => t + (Number(b.quantity) || 0), 0);

  const postedInvoices = db.purchaseInvoices.filter(i => i.status === 'posted');
  const retInvoice = postedInvoices.find(i => i.id === retInvoiceId) || null;
  const retInvoiceLines = retInvoice
    ? db.purchaseInvoiceLines.filter(l => l.purchaseInvoiceId === retInvoice.id)
    : [];
  const previouslyReturned = (itemId: string): number => {
    if (!retInvoice) return 0;
    return db.purchaseReturns
      .filter(r => r.purchaseInvoiceId === retInvoice.id && r.status === 'posted')
      .reduce((s, r) => s + (r.lines || [])
        .filter(x => x.itemId === itemId)
        .reduce((s2, x) => s2 + (Number(x.quantity) || 0), 0), 0);
  };

  const handlePostPurchaseReturn = () => {
    setRetError(null);
    setRetNotice(null);
    if (!retReason.trim()) { setRetError('سبب المرتجع مطلوب'); return; }
    if (noInvoiceMode) {
      if (!nvSupplier) { setRetError('اختر المورد'); return; }
      if (!nvItem) { setRetError('اختر الصنف'); return; }
      if (!(nvQty > 0)) { setRetError('أدخل كمية المرتجع'); return; }
      const r = WorkflowService.postPurchaseReturn({
        supplierId: nvSupplier, warehouseId: nvWarehouse, date: retDate, reason: retReason.trim(),
        lines: [{ itemId: nvItem, quantity: nvQty }],
        noInvoiceVat: { rate: nvVatPct / 100, costIncludesVat: nvInclVat },
      });
      if (!r.success) { setRetError(r.error || 'تعذر ترحيل مرتجع المشتريات'); return; }
      setRetNotice(`تم ترحيل المرتجع ${r.purchaseReturn?.returnNumber} بدون فاتورة: خُصمت الكمية من المخزن بتكلفتها الفعلية وخُفّض رصيد المورد بنفس القيمة.`);
      setNvQty(0); setRetReason('');
      return;
    }
    if (!retInvoice) { setRetError('اختر فاتورة شراء مرحّلة أولاً'); return; }
    const lines = retInvoiceLines
      .map(l => ({ itemId: l.itemId, quantity: Number(retQtys[l.itemId]) || 0, batchNumber: l.batchNumber }))
      .filter(l => l.quantity > 0);
    if (lines.length === 0) { setRetError('أدخل كمية مرتجع لصنف واحد على الأقل'); return; }
    const res = WorkflowService.postPurchaseReturn({
      supplierId: retInvoice.supplierId,
      purchaseInvoiceId: retInvoice.id,
      warehouseId: retInvoice.warehouseId || 'wh-raw',
      date: retDate,
      reason: retReason.trim(),
      lines,
    });
    if (!res.success) { setRetError(res.error || 'تعذر ترحيل مرتجع المشتريات'); return; }
    setRetNotice(`تم ترحيل المرتجع ${res.purchaseReturn?.returnNumber} وإخراج الكميات من المخزن بتكلفة FIFO وعكس ضريبة المدخلات.`);
    setRetQtys({});
    setRetReason('');
  };

  // Form State
  const [supplierId, setSupplierId] = useState('');
  const [warehouseId, setWarehouseId] = useState('wh-raw');
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('credit');
  const [currency, setCurrency] = useState<'EGP' | 'USD'>('EGP');
  const [exchangeRate, setExchangeRate] = useState(1);
  const [reference, setReference] = useState('');
  const [date, setDate] = useState(new Date().toISOString().split('T')[0]);
  const [notes, setNotes] = useState('');

  // Line items
  const [lines, setLines] = useState<Array<{
    itemId: string;
    quantity: number;
    unitId: string;
    unitPrice: number;
    batchNumber: string;
    productionDate: string;
    expiryDate: string;
    vatRate: number;
  }>>([]);

  const [formError, setFormError] = useState<string | null>(null);

  const suppliers = db.suppliers.filter(s => s.active);
  const rawAndPackagingItems = db.items.filter(i => 
    i.itemType === 'raw_material' || i.itemType === 'packaging_material'
  );
  const warehouses = db.warehouses.filter(w => w.type === 'raw_materials');

  const addLine = (baseLines?: Array<{
    itemId: string; quantity: number; unitId: string; unitPrice: number;
    batchNumber: string; productionDate: string; expiryDate: string; vatRate: number;
  }>) => {
    const first = rawAndPackagingItems[0];
    if (!first) return;
    const today = new Date().toISOString().split('T')[0];
    // Expiry strictly from the item's configured period (never a hardcoded 180 days)
    const expDate = first.trackExpiry && first.expiryPeriodDays && first.expiryPeriodDays > 0
      ? new Date(Date.now() + first.expiryPeriodDays * 24 * 60 * 60 * 1000).toISOString().split('T')[0]
      : '';

    setLines([
      ...(baseLines || lines),
      {
        itemId: first.id,
        quantity: 100,
        unitId: first.baseUnitId,
        // Never invent a price: a zero standard cost stays zero and the operator
        // enters the real supplier price.
        unitPrice: first.standardCost || 0,
        batchNumber: '', // intentionally empty: user enters the supplier's real batch number
        productionDate: today,
        expiryDate: expDate,
        vatRate: first.vatRate,
      }
    ]);
  };

  const removeLine = (index: number) => {
    setLines(lines.filter((_, i) => i !== index));
  };

  const updateLine = (index: number, field: string, val: any) => {
    const updated = [...lines];
    const current = { ...updated[index], [field]: val };
    if (field === 'itemId') {
      const itm = rawAndPackagingItems.find(i => i.id === val);
      if (itm) {
        current.unitId = itm.baseUnitId;
        current.unitPrice = itm.standardCost || 0;
        current.vatRate = itm.vatRate;
      }
    }
    updated[index] = current;
    setLines(updated);
  };

  const handleOpenCreate = () => {
    if (!writeAccess.canCreate) { alert(writeAccess.createDeniedTitle); return; }
    if (suppliers.length > 0) setSupplierId(suppliers[0].id);
    setWarehouseId('wh-raw');
    setPaymentMethod('credit');
    setCurrency('EGP');
    setReference('');
    // QA-15: the line list must start EMPTY. The previous code reset with
    // setLines([]) and then called addLine() from a setTimeout that closed over
    // the STALE `lines` value, so open -> cancel -> open accumulated rows
    // (1 -> 2 -> 3). Passing the explicit empty base makes the reset deterministic.
    setLines([]);
    setCurrency('EGP');
    setExchangeRate(1);
    setFormError(null);
    setShowCreateModal(true);
    setTimeout(() => addLine([]), 0);
  };

  // YZ-49 (بند 10): load a posted purchase invoice into the form for correction.
  const handleOpenEdit = (inv: any) => {
    const invLines = db.purchaseInvoiceLines.filter((l: any) => l.purchaseInvoiceId === inv.id);
    setEditingInvoiceId(inv.id);
    setSupplierId(inv.supplierId);
    setWarehouseId(inv.warehouseId);
    setPaymentMethod(inv.paymentMethod);
    setCurrency(inv.currency);
    setExchangeRate(inv.exchangeRate);
    setReference(inv.reference || '');
    setDate(inv.date);
    setNotes(inv.notes || '');
    setLines(invLines.map((l: any) => ({
      itemId: l.itemId,
      quantity: l.quantity,
      unitId: l.unitId,
      unitPrice: l.unitPrice,
      batchNumber: l.batchNumber || '',
      productionDate: l.productionDate || '',
      expiryDate: l.expiryDate || '',
      vatRate: l.vatRate,
    })));
    setFormError(null);
    setShowCreateModal(true);
  };

  const handleSaveInvoice = () => {
    setFormError(null);
    if (!supplierId) {
      setFormError('يرجى اختيار المورد');
      return;
    }
    if (lines.length === 0) {
      setFormError('يجب إضافة أصناف ومواد خام للفاتورة');
      return;
    }

    // Batch numbers are mandatory for batch-tracked items (traceability requirement)
    for (const l of lines) {
      const itm = db.items.find(i => i.id === l.itemId);
      if (itm?.trackBatch && !l.batchNumber.trim()) {
        setFormError(`يرجى إدخال رقم تشغيلة للصنف (${itm.nameAr}) لأنه صنف متتبع بالتشغيلات`);
        return;
      }
    }

    const payload = {
      supplierId,
      warehouseId,
      paymentMethod,
      currency,
      exchangeRate,
      reference,
      date,
      notes,
      lines: lines.map(l => ({
        itemId: l.itemId,
        quantity: Number(l.quantity),
        unitId: l.unitId,
        unitPrice: Number(l.unitPrice),
        batchNumber: l.batchNumber,
        productionDate: l.productionDate,
        expiryDate: l.expiryDate,
        vatRate: Number(l.vatRate),
      })),
    };

    // YZ-49 (بند 10): correction of a posted purchase invoice.
    if (editingInvoiceId) {
      const edit = DocumentAdminService.editPurchaseInvoice(editingInvoiceId, payload as any, {
        userId: 'usr-admin', userName: 'المشرف العام', reason: 'تعديل فاتورة مشتريات من شاشة المشتريات',
      });
      if (!edit.success) {
        setFormError(edit.error || 'فشل تعديل الفاتورة');
        return;
      }
      alert(`تم التعديل. الفاتورة المصححة رقم ${edit.newInvoiceNumber} — الأصل بقى ملغي ومربوط بيها في سجل العمليات.`);
      setEditingInvoiceId(null);
      setShowCreateModal(false);
      return;
    }

    const res = WorkflowService.createPurchaseInvoice({
      ...payload,
      userId: 'usr-admin',
      userName: 'مدير المشتريات',
    });

    if (!res.success) {
      setFormError(res.error || 'حدث خطأ أثناء حفظ فاتورة المشتريات');
      return;
    }
    if (res.overdraftWarning) {
      alert(res.overdraftWarning);
    }

    setShowCreateModal(false);
  };

  // Price comparison calculation
  // Supplier, Item, Last price, Current price, Previous price, Price difference, Difference %
  const priceHistoryList = rawAndPackagingItems.map(item => {
    const relatedLines = db.purchaseInvoiceLines
      .filter(l => l.itemId === item.id)
      .map(l => {
        const inv = db.purchaseInvoices.find(p => p.id === l.purchaseInvoiceId);
        return {
          line: l,
          date: inv?.date || '',
          supplierId: inv?.supplierId || '',
          price: l.unitPrice,
        };
      })
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

    const latest = relatedLines[0];
    const previous = relatedLines[1];

    const currentPrice = latest ? latest.price : item.standardCost;
    const prevPrice = previous ? previous.price : currentPrice;
    const diff = currentPrice - prevPrice;
    const diffPercent = prevPrice > 0 ? (diff / prevPrice) * 100 : 0;

    const supplier = db.suppliers.find(s => s.id === latest?.supplierId);

    return {
      item,
      supplierName: supplier?.name || 'مورد عام',
      currentPrice,
      prevPrice,
      diff,
      diffPercent,
    };
  });

  // Smart-Analyst drilldown: only the invoices the note was about.
  const drillIds = drilldown && drilldown.tab === 'purchasing' && drilldown.kind === 'purchase_invoice'
    ? new Set(drilldown.ids)
    : new Set<string>();
  const drillActive = drillIds.size > 0;

  const filteredInvoices = db.purchaseInvoices.filter(inv => {
    if (drillIds.size > 0 && !drillIds.has(inv.id)) return false;
    const sup = db.suppliers.find(s => s.id === inv.supplierId);
    const text = `${inv.invoiceNumber} ${sup?.name || ''} ${inv.reference || ''}`.toLowerCase();
    return text.includes(searchQuery.toLowerCase());
  });
  // YZ-48 (بند 12): cancelled invoices stay in the table with their badge but are
  // not counted as live purchase invoices.
  const cancelledInvoiceCount = filteredInvoices.filter(i => i.status !== 'posted').length;

  return (
    <div className="space-y-6">
      {drillActive && (
        <div className="flex items-start justify-between gap-3 rounded-xl bg-amber-50 border border-amber-300 px-4 py-3 text-xs text-amber-950">
          <div>
            <div className="font-black">مفلتر على مستندات ملاحظة المحلل الذكي ({drillIds.size})</div>
            <div className="mt-0.5 leading-relaxed">{drilldown?.label}</div>
          </div>
          <button onClick={onClearDrilldown} className="shrink-0 px-3 py-1.5 rounded-lg bg-white border border-amber-300 font-bold hover:bg-amber-100">
            إلغاء الفلتر
          </button>
        </div>
      )}

      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-black text-slate-900">إدارة المشتريات واستلام الخامات</h2>
          <p className="text-xs text-slate-500 mt-1">
            فاتورة استلام مواد خام ومواد تعبئة، متابعة أسعار الموردين، وإثبات قيود المشتريات وحسابات الموردين
          </p>
        </div>

        <button
          onClick={handleOpenCreate}
          disabled={!writeAccess.canCreate}
          title={writeAccess.canCreate ? '' : writeAccess.createDeniedTitle}
          className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md transition disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <Plus className="w-4 h-4" />
          <span>فاتورة استلام خامات جديدة</span>
        </button>
      </div>

      {/* Tabs Switcher */}
      <div className="flex gap-2 border-b border-slate-200 pb-2">
        <button
          onClick={() => setActiveTab('invoices')}
          className={`px-4 py-2 rounded-xl text-xs font-bold transition ${
            activeTab === 'invoices' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          سجل فواتير استلام الخامات
        </button>
        <button
          onClick={() => setActiveTab('purchase_returns')}
          className={`px-4 py-2 rounded-xl text-xs font-bold transition ${
            activeTab === 'purchase_returns' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          مرتجع المشتريات
        </button>
        <button
          onClick={() => setActiveTab('price_comparison')}
          className={`px-4 py-2 rounded-xl text-xs font-bold transition ${
            activeTab === 'price_comparison' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          مقارنة وتاريخ أسعار الموردين
        </button>
      </div>

      {activeTab === 'invoices' && (
        <>
          {/* Search */}
          <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs flex items-center justify-between">
            <div className="relative flex-1 max-w-md">
              <Search className="w-4 h-4 text-slate-400 absolute right-3 top-3" />
              <input
                type="text"
                placeholder="بحث برقم الفاتورة أو اسم المورد..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full pr-9 pl-4 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs focus:outline-none focus:border-amber-500 text-right"
              />
            </div>
            <span className="text-xs text-slate-500 font-semibold">
              إجمالي الفواتير: <span className="font-bold text-slate-900">{filteredInvoices.length - cancelledInvoiceCount}</span>
              {cancelledInvoiceCount > 0 && (
                <span className="mr-2 font-bold text-rose-600">(ملغاة: {cancelledInvoiceCount})</span>
              )}
            </span>
          </div>

          {/* Table */}
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
            <table className="w-full text-right text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-bold">
                <tr>
                  <th className="p-3.5">رقم الفاتورة</th>
                  <th className="p-3.5">التاريخ</th>
                  <th className="p-3.5">المورد</th>
                  <th className="p-3.5">طريقة السداد</th>
                  <th className="p-3.5">المرجع / إذن الاستلام</th>
                  <th className="p-3.5">الإجمالي</th>
                  <th className="p-3.5">رقم القيد اليومي</th>
                  <th className="p-3.5 text-center">إجراء</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredInvoices.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-12 text-center text-slate-400">
                      لا توجد فواتير مشتريات مسجلة حتى الآن
                    </td>
                  </tr>
                ) : (
                  filteredInvoices.map((inv) => {
                    const sup = db.suppliers.find(s => s.id === inv.supplierId);
                    const jv = db.journalEntries.find(j => j.id === inv.journalEntryId);
                    return (
                      <tr key={inv.id} className="hover:bg-slate-50/80 transition">
                        <td className="p-3.5 font-bold font-mono text-slate-900">{inv.invoiceNumber}</td>
                        <td className="p-3.5 text-slate-600">{inv.date}</td>
                        <td className="p-3.5 font-semibold text-slate-800">{sup?.name || 'غير معروف'}</td>
                        <td className="p-3.5 text-slate-600">
                          {inv.paymentMethod === 'cash' ? 'نقدًا' : inv.paymentMethod === 'bank_transfer' ? 'تحويل بنكي' : 'آجل'}
                        </td>
                        <td className="p-3.5 text-slate-600 font-mono">{inv.reference || '-'}</td>
                        <td className="p-3.5 font-black text-slate-900 font-mono">
                          {inv.totalAmount.toLocaleString('ar-EG', { maximumFractionDigits: 2 })} {inv.currency}
                        </td>
                        <td className="p-3.5">
                          <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200">
                            {inv.status === 'cancelled' ? 'ملغاة' : jv ? jv.entryNumber : 'مرحل'}
                          </span>
                        </td>
                        <td className="p-3.5 text-center">
                          <button type="button" onClick={() => setViewInvId(inv.id)} className="px-2 py-1 mx-1 text-xs font-bold rounded border border-slate-300 hover:bg-slate-100">عرض</button>
                          {isSuperAdminSession() && inv.status === 'posted' && (
                            <button
                              type="button"
                              onClick={() => handleOpenEdit(inv)}
                              className="px-2 py-1 mx-1 text-xs font-bold rounded border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-800"
                              title="عكس الفاتورة وإصدار نسخة مصححة مرتبطة بها"
                            >
                              تعديل
                            </button>
                          )}
                          <CancelDocButton kind="purchase_invoice" id={inv.id} number={inv.invoiceNumber} status={inv.status} />
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </>
      )}

      {/* ITEM 4 — purchase return screen */}
      {activeTab === 'purchase_returns' && (
        <div className="space-y-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-4 space-y-3">
            <div>
              <h3 className="font-bold text-xs text-slate-800">إنشاء مرتجع شراء من فاتورة أصلية مرحّلة</h3>
              <p className="text-[11px] text-slate-500 mt-1">
                تعرض الكميات المستلمة والمرتجعة سابقًا والمتبقي القابل للإرجاع لكل صنف. يُمنع تجاوز الكمية أو المبلغ القابل للإرجاع،
                وتُصرف الكميات من المخزن وفق التشغيلات (FIFO) بالتكلفة الفعلية، ويُعكس التزام المورد وضريبة المدخلات حسب المستند الأصلي،
                ويُوجَّه فرق السعر إلى حساب فروق أسعار الشراء (5103) دون تعديل قيمة المخزون اعتباطيًا.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 items-end">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">فاتورة الشراء الأصلية (مرحّلة)</label>
                <select
                  value={retInvoiceId}
                  onChange={(e) => { setRetInvoiceId(e.target.value); setRetQtys({}); setRetError(null); setRetNotice(null); }}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                >
                  <option value="">— اختر الفاتورة —</option>
                  <option value={NO_INVOICE}>بدون فاتورة (صنف من رصيد أول المدة)</option>
                  {postedInvoices.map(inv => (
                    <option key={inv.id} value={inv.id}>
                      {inv.invoiceNumber} — {db.suppliers.find(s => s.id === inv.supplierId)?.name} — {inv.date}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">تاريخ المرتجع</label>
                <input
                  type="date"
                  value={retDate}
                  onChange={(e) => setRetDate(e.target.value)}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-xs font-bold text-slate-700 mb-1">سبب المرتجع (إلزامي)</label>
                <input
                  type="text"
                  value={retReason}
                  onChange={(e) => setRetReason(e.target.value)}
                  placeholder="مثال: تالف عند الاستلام / عدم مطابقة المواصفة"
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                />
              </div>
            </div>

            {noInvoiceMode && (
              <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 items-end p-3 rounded-xl bg-amber-50 border border-amber-200">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">المورد</label>
                  <select value={nvSupplier} onChange={e => setNvSupplier(e.target.value)} className="w-full p-2 rounded-xl bg-white border border-slate-300 text-xs">
                    <option value="">— اختر المورد —</option>
                    {db.suppliers.map(sp => <option key={sp.id} value={sp.id}>{sp.name}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">المخزن</label>
                  <select value={nvWarehouse} onChange={e => { setNvWarehouse(e.target.value); setNvItem(''); }} className="w-full p-2 rounded-xl bg-white border border-slate-300 text-xs">
                    {db.warehouses.filter(w => w.active !== false).map(w => <option key={w.id} value={w.id}>{w.nameAr}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">الصنف (المتاح بالمخزن)</label>
                  <select value={nvItem} onChange={e => setNvItem(e.target.value)} className="w-full p-2 rounded-xl bg-white border border-slate-300 text-xs">
                    <option value="">— اختر الصنف —</option>
                    {db.items.filter(i => nvStock(i.id) > 0).map(i => <option key={i.id} value={i.id}>{i.nameAr} — متاح {nvStock(i.id)}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">كمية الإرجاع</label>
                  <input type="number" min="0" step="0.001" value={nvQty} onChange={e => setNvQty(Math.max(0, Number(e.target.value)))} className="w-full p-2 rounded-xl bg-white border border-slate-300 text-xs font-mono" />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">نسبة الضريبة %</label>
                  <input type="number" min="0" max="100" step="0.01" value={nvVatPct} onChange={e => setNvVatPct(Math.max(0, Number(e.target.value)))} className="w-full p-2 rounded-xl bg-white border border-slate-300 text-xs font-mono" />
                </div>
                <label className="sm:col-span-3 flex items-center gap-2 text-xs font-bold text-slate-700">
                  <input type="checkbox" checked={nvInclVat} onChange={e => setNvInclVat(e.target.checked)} />
                  تكلفة الصنف في المخزن شاملة الضريبة (مثل رصيد أول المدة)
                </label>
                <p className="sm:col-span-4 text-[11px] text-amber-800">الإرجاع بدون فاتورة يتم بتكلفة الصنف الفعلية في المخزن، ويُفصل منه الأصل والضريبة. تُعكس الضريبة من حساب ضريبة المدخلات، ويُخفَّض رصيد المورد بالإجمالي.</p>
              </div>
            )}

            {retInvoice && (
              <div className="border border-slate-200 rounded-xl overflow-x-auto">
                <table className="w-full text-right text-xs">
                  <thead className="bg-slate-100 text-slate-700 font-bold">
                    <tr>
                      <th className="p-2.5">الصنف</th>
                      <th className="p-2.5 text-center">المستلم</th>
                      <th className="p-2.5 text-center">مرتجع سابق</th>
                      <th className="p-2.5 text-center">المتبقي القابل للإرجاع</th>
                      <th className="p-2.5 text-center">سعر الفاتورة</th>
                      <th className="p-2.5 text-center">كمية الإرجاع</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {retInvoiceLines.map(l => {
                      const item = db.items.find(i => i.id === l.itemId);
                      const returned = previouslyReturned(l.itemId);
                      const returnable = Math.max(0, (Number(l.quantity) || 0) - returned);
                      return (
                        <tr key={l.id} className="hover:bg-slate-50">
                          <td className="p-2.5 font-bold text-slate-800">{item?.nameAr || l.itemId}</td>
                          <td className="p-2.5 text-center font-mono">{l.quantity} {db.units.find(u => u.id === l.unitId)?.nameAr || ''}</td>
                          <td className="p-2.5 text-center font-mono text-rose-600">{returned}</td>
                          <td className="p-2.5 text-center font-mono font-black text-slate-900">{returnable}</td>
                          <td className="p-2.5 text-center font-mono">{l.unitPrice.toFixed(2)}</td>
                          <td className="p-2.5 text-center">
                            <input
                              type="number"
                              min="0"
                              max={returnable}
                              step="0.001"
                              value={retQtys[l.itemId] ?? 0}
                              onChange={(e) => setRetQtys(prev => ({
                                ...prev,
                                [l.itemId]: Math.max(0, Number(e.target.value)),
                              }))}
                              className="w-28 p-1.5 rounded-lg bg-slate-50 border border-slate-300 text-xs font-mono text-center"
                            />
                          </td>
                        </tr>
                      );
                    })}
                    {retInvoiceLines.length === 0 && (
                      <tr><td colSpan={6} className="py-5 text-center text-slate-400">لا توجد بنود على هذه الفاتورة</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
            )}

            {retError && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold">{retError}</div>
            )}
            {retNotice && (
              <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-semibold">{retNotice}</div>
            )}

            <div className="flex justify-end">
              <button
                onClick={handlePostPurchaseReturn}
                disabled={(!retInvoice && !noInvoiceMode) || !retReason.trim()}
                className="px-5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md disabled:opacity-40"
              >
                ترحيل المرتجع وإخراج المخزون
              </button>
            </div>
          </div>

          {/* Registered returns */}
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
            <div className="p-4 bg-slate-50 border-b border-slate-200">
              <h3 className="font-bold text-xs text-slate-800">سجل مرتجعات المشتريات</h3>
            </div>
            {db.purchaseReturns.length === 0 ? (
              <div className="py-10 text-center text-slate-400 text-xs">لا توجد مرتجعات مشتريات مسجّلة</div>
            ) : (
              <div className="divide-y divide-slate-100">
                {db.purchaseReturns.map(r => (
                  <div key={r.id} className="p-4 space-y-2 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-bold text-slate-900">
                        <span className="font-mono ml-2">{r.returnNumber}</span>
                        {db.suppliers.find(s => s.id === r.supplierId)?.name}
                        <span className="mx-2 font-mono text-indigo-700">{r.totalAmount.toLocaleString('ar-EG')} ج.م</span>
                        {r.totalVat > 0 && <span className="text-slate-500 font-mono">+ ضريبة {r.totalVat.toFixed(2)}</span>}
                        <span className={`mr-2 px-2 py-0.5 rounded-full text-[10px] ${r.status === 'posted' ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'}`}>
                          {r.status === 'posted' ? 'مرحّل' : 'ملغى'}
                        </span>
                        <span className="mr-2"><CancelDocButton kind="purchase_return" id={r.id} number={r.returnNumber} status={r.status} /></span>
                      </div>
                      <div className="text-[11px] text-slate-500">
                        {r.date} — السبب: {r.reason}
                        {r.purchaseInvoiceId && ` — فاتورة أصلية: ${db.purchaseInvoices.find(i => i.id === r.purchaseInvoiceId)?.invoiceNumber || ''}`}
                      </div>
                    </div>
                    {(r.lines || []).length > 0 && (
                      <table className="w-full text-right text-[11px]">
                        <thead className="bg-slate-50 text-slate-600 font-bold">
                          <tr>
                            <th className="p-2">الصنف</th>
                            <th className="p-2 text-center">الكمية</th>
                            <th className="p-2 text-center">سعر الفاتورة</th>
                            <th className="p-2 text-center">قيمة المرتجع</th>
                            <th className="p-2 text-center">تكلفة FIFO المصروفة</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-50 font-mono">
                          {(r.lines || []).map(l => (
                            <tr key={l.id}>
                              <td className="p-2 font-bold font-sans">{db.items.find(i => i.id === l.itemId)?.nameAr}</td>
                              <td className="p-2 text-center">{l.quantity}</td>
                              <td className="p-2 text-center">{l.unitPrice.toFixed(2)}</td>
                              <td className="p-2 text-center">{l.netTotal.toFixed(2)}</td>
                              <td className="p-2 text-center text-slate-500">{(l.issuedCostTotal || 0).toFixed(2)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {activeTab === 'price_comparison' && (
        <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
          <div className="p-4 bg-slate-50 border-b border-slate-200">
            <h3 className="font-bold text-xs text-slate-800">سجل مقارنة أسعار توريد الخامات ومواد التعبئة</h3>
            <p className="text-[11px] text-slate-500">متابعة تقلبات أسعار شراء المواد الخام والعبوات ونسب الفروق</p>
          </div>
          <table className="w-full text-right text-xs">
            <thead className="bg-slate-100 text-slate-700 font-bold">
              <tr>
                <th className="p-3">المادة / الصنف</th>
                <th className="p-3">آخر مورد</th>
                <th className="p-3 text-center">السعر الحالي</th>
                <th className="p-3 text-center">السعر السابق</th>
                <th className="p-3 text-center">فارق السعر</th>
                <th className="p-3 text-center">نسبة التغير %</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {priceHistoryList.map(({ item, supplierName, currentPrice, prevPrice, diff, diffPercent }) => (
                <tr key={item.id} className="hover:bg-slate-50">
                  <td className="p-3 font-bold text-slate-900">{item.nameAr}</td>
                  <td className="p-3 text-slate-600">{supplierName}</td>
                  <td className="p-3 text-center font-mono font-bold">{currentPrice.toFixed(2)} ج.م</td>
                  <td className="p-3 text-center font-mono text-slate-500">{prevPrice.toFixed(2)} ج.م</td>
                  <td className="p-3 text-center font-mono font-bold">
                    <span className={diff > 0 ? 'text-rose-600' : diff < 0 ? 'text-emerald-600' : 'text-slate-600'}>
                      {diff > 0 ? `+${diff.toFixed(2)}` : diff.toFixed(2)} ج.م
                    </span>
                  </td>
                  <td className="p-3 text-center font-mono font-bold">
                    <span className={`inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full text-[10px] ${
                      diff > 0 ? 'bg-rose-50 text-rose-700' : diff < 0 ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-700'
                    }`}>
                      {diff > 0 ? <TrendingUp className="w-3 h-3" /> : diff < 0 ? <TrendingDown className="w-3 h-3" /> : null}
                      {diffPercent.toFixed(1)}%
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Create Purchase Invoice Modal */}
      {showCreateModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-4xl max-h-[92vh] flex flex-col text-right overflow-hidden">
            <div className="p-4 bg-slate-900 text-white flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShoppingBag className="w-5 h-5 text-amber-400" />
                <h3 className="font-bold text-sm">{editingInvoiceId ? 'تعديل فاتورة مشتريات مرحّلة (المشرف العام)' : 'فاتورة استلام خامات ومواد تعبئة (Material Receipt)'}</h3>
              </div>
              <button onClick={() => setShowCreateModal(false)} className="text-slate-400 hover:text-white">✕</button>
            </div>

            <div className="p-6 overflow-y-auto space-y-4">
              {formError && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold">
                  {formError}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">المورد</label>
                  <select
                    value={supplierId}
                    onChange={(e) => setSupplierId(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                  >
                    {suppliers.map(s => (
                      <option key={s.id} value={s.id}>{s.name} ({s.paymentTerms})</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">مستودع الاستلام</label>
                  <select
                    value={warehouseId}
                    onChange={(e) => setWarehouseId(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                  >
                    {warehouses.map(w => (
                      <option key={w.id} value={w.id}>{w.nameAr}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">طريقة السداد</label>
                  <select
                    value={paymentMethod}
                    onChange={(e) => setPaymentMethod(e.target.value as PaymentMethod)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                  >
                    <option value="credit">آجل على الحساب</option>
                    <option value="cash">نقدًا من الخزينة</option>
                    <option value="bank_transfer">تحويل بنكي</option>
                    <option value="cheque">شيك مصرفي</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">إذن الاستلام / المرجع</label>
                  <input
                    type="text"
                    placeholder="مثال: إذن فحص مخزني 401"
                    value={reference}
                    onChange={(e) => setReference(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">تاريخ الاستلام</label>
                  <input
                    type="date"
                    value={date}
                    onChange={(e) => setDate(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                  />
                </div>

                {/* QA-23: document currency and exchange rate are part of the
                    purchase architecture and must be visible. The document is
                    kept in the foreign amount while the GL posts the EGP
                    equivalent (amount x rate); the base currency stays EGP. */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">عملة الفاتورة</label>
                  <select
                    value={currency}
                    onChange={(e) => {
                      const v = e.target.value as 'EGP' | 'USD';
                      setCurrency(v);
                      setExchangeRate(v === 'USD' ? db.company.currentUsdExchangeRate : 1);
                    }}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                  >
                    <option value="EGP">جنيه مصري (EGP)</option>
                    <option value="USD">دولار أمريكي (USD)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">سعر الصرف (ج.م / العملة)</label>
                  <input
                    type="number"
                    step="0.0001"
                    min="0"
                    value={exchangeRate}
                    disabled={currency === 'EGP'}
                    onChange={(e) => setExchangeRate(Number(e.target.value))}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs disabled:opacity-60 font-mono"
                  />
                </div>
              </div>

              {/* Line items */}
              <div className="border border-slate-200 rounded-xl overflow-hidden mt-4">
                <div className="p-3 bg-slate-100 flex items-center justify-between">
                  <span className="font-bold text-xs text-slate-800">الأصناف والخامات المستلمة والتشغيلات</span>
                  <button
                    onClick={() => addLine()}
                    className="px-2.5 py-1 bg-slate-900 text-white rounded-lg text-xs font-bold"
                  >
                    + إضافة مادة خام / تعبئة
                  </button>
                </div>

                <table className="w-full text-right text-xs">
                  <thead className="bg-slate-50 text-slate-600">
                    <tr>
                      <th className="p-2">المادة</th>
                      <th className="p-2 w-24">الكمية</th>
                      <th className="p-2 w-24">السعر</th>
                      <th className="p-2 w-32">رقم التشغيلة</th>
                      <th className="p-2 w-28">تاريخ الصلاحية</th>
                      <th className="p-2 w-20" title="نسبة الضريبة قابلة للتعديل لكل سطر (الافتراضي من بيانات الصنف)">ض.ق.م %</th>
                      <th className="p-2 w-24">الإجمالي</th>
                      <th className="p-2 w-10"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {lines.map((line, idx) => {
                      const total = line.quantity * line.unitPrice * (1 + line.vatRate);
                      return (
                        <tr key={idx}>
                          <td className="p-2">
                            <select
                              value={line.itemId}
                              onChange={(e) => updateLine(idx, 'itemId', e.target.value)}
                              className="w-full p-1.5 rounded-lg border border-slate-300 text-xs bg-white"
                            >
                              {rawAndPackagingItems.map(itm => (
                                <option key={itm.id} value={itm.id}>
                                  {itm.nameAr} [{itm.itemType === 'raw_material' ? 'خام' : 'تعبئة'}]
                                </option>
                              ))}
                            </select>
                          </td>
                          <td className="p-2">
                            <input
                              type="number"
                              min="1"
                              value={line.quantity}
                              onChange={(e) => updateLine(idx, 'quantity', Number(e.target.value))}
                              className="w-full p-1.5 rounded-lg border border-slate-300 text-xs text-center font-mono"
                            />
                          </td>
                          <td className="p-2">
                            <input
                              type="number"
                              step="0.01"
                              value={line.unitPrice}
                              onChange={(e) => updateLine(idx, 'unitPrice', Number(e.target.value))}
                              className="w-full p-1.5 rounded-lg border border-slate-300 text-xs text-center font-mono"
                            />
                          </td>
                          <td className="p-2">
                            <input
                              type="text"
                              value={line.batchNumber}
                              onChange={(e) => updateLine(idx, 'batchNumber', e.target.value)}
                              className="w-full p-1.5 rounded-lg border border-slate-300 text-xs font-mono"
                            />
                          </td>
                          <td className="p-2">
                            <input
                              type="date"
                              value={line.expiryDate}
                              onChange={(e) => updateLine(idx, 'expiryDate', e.target.value)}
                              className="w-full p-1.5 rounded-lg border border-slate-300 text-xs"
                            />
                          </td>
                          <td className="p-2">
                            <input
                              type="number"
                              step="0.01"
                              min="0"
                              max="1"
                              value={line.vatRate}
                              onChange={(e) => updateLine(idx, 'vatRate', Number(e.target.value))}
                              title="نسبة ضريبة القيمة المضافة لهذا السطر — تُستخدم كقيمة افتراضية من بيانات الصنف ويمكن تعديلها حسب المورد (مورد خاضع / غير خاضع للضريبة)"
                              className="w-full p-1.5 rounded-lg border border-slate-300 text-xs text-center font-mono"
                            />
                          </td>
                          <td className="p-2 font-mono font-bold">
                            {total.toFixed(2)} ج.م
                          </td>
                          <td className="p-2 text-center">
                            <button
                              onClick={() => removeLine(idx)}
                              className="text-rose-500 font-bold"
                            >
                              ✕
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Total */}<div className="p-4 bg-slate-50 rounded-xl border border-slate-200 flex justify-between items-center text-xs">
                  <span className="text-slate-500">
                    ملاحظة: تضاف الكميات فورًا لمستودع المواد الخام مع إثبات قيد محاسبي دائن للمورد ومدين للمخزون.
                    ضريبة القيمة المضافة تُؤخذ افتراضياً من بيانات الصنف ويمكن تعديلها لكل سطر حسب المورد (مدخلات إلى حساب 1113).
                    {currency === 'USD' && ` قيمة الفاتورة بالدولار تُرحَّل بالجنيه المصري بسعر الصرف المحدد.`}
                  </span>
                  <div className="text-sm font-black text-slate-900 font-mono">
                    الإجمالي: {(lines.reduce((s, l) => s + (l.quantity * l.unitPrice * (1 + l.vatRate)), 0)).toFixed(2)} {currency}
                    {currency === 'USD' && (
                      <div className="text-[11px] text-slate-600 font-bold">
                        ≡ {(lines.reduce((s, l) => s + (l.quantity * l.unitPrice * (1 + l.vatRate)), 0) * exchangeRate).toFixed(2)} ج.م
                      </div>
                    )}
                  </div>
                </div>
            </div>

            <div className="p-4 bg-slate-100 border-t border-slate-200 flex items-center justify-end gap-2">
              <button
                onClick={() => setShowCreateModal(false)}
                className="px-4 py-2 rounded-xl bg-slate-200 hover:bg-slate-300 text-slate-800 font-bold text-xs"
              >
                إلغاء
              </button>
              <button
                onClick={handleSaveInvoice}
                className="px-5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md"
              >
                {editingInvoiceId ? 'حفظ التعديل (عكس الأصل + إصدار مصححة)' : 'حفظ وترحيل الاستلام المخزني'}
              </button>
            </div>
          </div>
        </div>
      )}

      {viewInvId && (() => {
        const vi = db.purchaseInvoices.find(i => i.id === viewInvId);
        if (!vi) return null;
        const vs = db.suppliers.find(x => x.id === vi.supplierId);
        const vl = db.purchaseInvoiceLines.filter(l => l.purchaseInvoiceId === vi.id);
        return (
          <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={() => setViewInvId(null)}>
            <div className="bg-white rounded-xl max-w-3xl w-full max-h-[85vh] overflow-auto p-5" dir="rtl" onClick={e => e.stopPropagation()}>
              <div className="flex justify-between items-center mb-3">
                <h3 className="font-black text-lg">فاتورة مشتريات {vi.invoiceNumber}</h3>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => printPurchaseBarcodeLabels(vl, db.items)}
                    className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-600 text-slate-950 font-bold text-xs"
                  >
                    طباعة ملصقات الباركود
                  </button>
                  <button type="button" onClick={() => setViewInvId(null)} className="text-slate-500 font-bold">إغلاق ✕</button>
                </div>
              </div>
              <div className="text-sm text-slate-600 mb-3">{vs?.name || 'غير معروف'} — {vi.date} — مرجع: {vi.reference || '-'}</div>
              <table className="w-full text-sm text-right">
                <thead><tr className="bg-slate-50 text-slate-600"><th className="p-2">الصنف</th><th className="p-2">الكمية</th><th className="p-2">السعر</th><th className="p-2">ض.ق.م</th><th className="p-2">الصافي</th></tr></thead>
                <tbody>
                  {vl.map(l => (
                    <tr key={l.id} className="border-t">
                      <td className="p-2">{db.items.find(x => x.id === l.itemId)?.name || l.itemId}</td>
                      <td className="p-2 font-mono">{l.quantity}</td>
                      <td className="p-2 font-mono">{Number(l.unitPrice).toLocaleString('en-US', { maximumFractionDigits: 4 })}</td>
                      <td className="p-2 font-mono">{Number(l.vatAmount).toLocaleString('en-US', { maximumFractionDigits: 2 })}</td>
                      <td className="p-2 font-mono">{Number(l.netTotal).toLocaleString('en-US', { maximumFractionDigits: 2 })}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="mt-3 text-sm font-bold flex gap-6">
                <span>الإجمالي قبل الضريبة: {vi.subtotal.toLocaleString('en-US', { maximumFractionDigits: 2 })}</span>
                <span>الضريبة: {vi.vatAmount.toLocaleString('en-US', { maximumFractionDigits: 2 })}</span>
                <span>الإجمالي: {vi.totalAmount.toLocaleString('en-US', { maximumFractionDigits: 2 })} {vi.currency}</span>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
};
