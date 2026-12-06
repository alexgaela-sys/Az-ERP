import React, { useMemo, useState } from 'react';
import { CancelDocButton, isSuperAdminSession } from '../CancelDocButton';
import { DocumentAdminService } from '../../services/documentAdmin';
import { 
  Plus, Search, ShoppingCart, AlertTriangle, 
  CheckCircle2, FileText, ArrowRight, Printer, Tag
} from 'lucide-react';
import { erpDb } from '../../services/db';
import { WorkflowService } from '../../services/workflows';
import { SalesChannel, PaymentMethod } from '../../types/erp';
import { priceFor, channelForCustomerType, currencyForChannel, warehouseForChannel } from '../../services/pricing';
import { PermissionService } from '../../services/permissions';
import { AuthService } from '../../services/auth';
import InvoicePrint from './InvoicePrint';
import { FxRateCheckService } from '../../services/fxRateCheck';
import { SalesInvoiceDetails } from '../salesInvoiceDetails';
import { WithholdingSummary } from '../withholdingSummary';
import { usePagination } from '../usePagination';
import { Pager } from '../ui';
import { useDbVersion } from '../../hooks/useDbVersion';
import type { Drilldown } from '../../services/drilldown';

interface DrilldownProps {
  drilldown?: Drilldown | null;
  onClearDrilldown?: () => void;
}

export const SalesView: React.FC<DrilldownProps> = ({ drilldown, onClearDrilldown }) => {
  const db = erpDb.getSnapshot();
  // erpDb mutates this same object in place, so memo dependencies on db arrays
  // never change on their own — the version is what makes them recompute.
  const dbVersion = useDbVersion();
  // F15: UI gating — the service (AuthorizationService) remains the real boundary.
  const sessionRole = AuthService.getCurrentSession()?.user.role || 'Viewer';
  const canCreateSales = PermissionService.canCreate(sessionRole, 'sales');
  const [showCreateModal, setShowCreateModal] = useState(false);
  // YZ-49 (بند 10): when set, the form edits this posted invoice instead of creating one.
  const [editingInvoiceId, setEditingInvoiceId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  // R-21 — channel & currency filters. The local and export channels settle in
  // different currencies (EGP vs USD) and post to different revenue/receivable
  // accounts, so the list totals are computed PER FILTERED GROUP and a USD
  // figure is never added into an EGP one.
  const [filterChannel, setFilterChannel] = useState<'all' | SalesChannel>('all');
  const [filterCurrency, setFilterCurrency] = useState<'all' | 'EGP' | 'USD'>('all');
  const [selectedInvoice, setSelectedInvoice] = useState<any | null>(null);

  // Form State
  const [customerId, setCustomerId] = useState('');
  const [channel, setChannel] = useState<SalesChannel>('wholesale');
  const [warehouseId, setWarehouseId] = useState('wh-local');
  // F20: stock source — warehouse OR representative custody
  const [stockSource, setStockSource] = useState<'warehouse' | 'rep_custody'>('warehouse');
  const [custodyId, setCustodyId] = useState('');
  const [repId, setRepId] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('credit');
  const [currency, setCurrency] = useState<'EGP' | 'USD'>('EGP');
  const [exchangeRate, setExchangeRate] = useState(db.company.currentUsdExchangeRate);
  // YZ-52: هل المستخدم عدّل خانة سعر الصرف بنفسه؟ لو أيوه نحترم رقمه.
  const [rateTouched, setRateTouched] = useState(false);
  const [date, setDate] = useState(new Date().toISOString().split('T')[0]);
  const [notes, setNotes] = useState('');
  // F5: invoice-level tax treatment (default = current behavior: line rates govern)
  const [taxTreatment, setTaxTreatment] = useState<'taxable' | 'exempt'>('taxable');
  // F-WH-MANUAL: opt-in toggle for the 1% withholding-at-source preview.
  // OFF by default — withholding is never inferred from local/credit alone.
  const [applyWithholding, setApplyWithholding] = useState(false);
  // F7: printable document state
  const [printInvoiceId, setPrintInvoiceId] = useState<string | null>(null);

  // Invoice Lines
  const [lines, setLines] = useState<Array<{
    itemId: string;
    quantity: number;
    freeQuantity: number;
    unitPrice: number;
    vatRate: number;
    /** F4: set when the user manually typed a price — re-pricing skips these lines. */
    priceOverridden?: boolean;
  }>>([]);

  const [formError, setFormError] = useState<string | null>(null);
  // YZ-55: البيع بأقل من التكلفة — لو الخدمة رفضت، بنعرض خانة سبب + تأكيد
  // (بصلاحية اعتماد على المبيعات) بدل ما نقفل الباب على تصفية مشروعة.
  const [belowCostOpen, setBelowCostOpen] = useState(false);
  const [belowCostReason, setBelowCostReason] = useState('');
  // YZ-57: نفس الفكرة للحد الائتماني — رفض افتراضي + تجاوز موثق.
  const [creditOverrideOpen, setCreditOverrideOpen] = useState(false);
  const [overCreditReason, setOverCreditReason] = useState('');
  const [creditAlert, setCreditAlert] = useState<string | null>(null);
  // YZ-58: تشغيلة إنتاج لسه محتاجة فحص جودة — رفض افتراضي + تجاوز موثق للمدير.
  const [uninspectedOpen, setUninspectedOpen] = useState(false);
  const [uninspectedReason, setUninspectedReason] = useState('');

  const customers = db.customers.filter(c => c.active);
  const finishedProducts = db.items.filter(i => (i.itemType === 'finished_product' || i.itemType === 'service') && i.active);
  const salesReps = db.salesReps.filter(r => r.active);
  const warehouses = db.warehouses.filter(w => w.type === 'local_finished' || w.type === 'export_finished');
  // F20: open custodies available as a stock source
  const openCustodies = db.representativeCustodies.filter(c => c.status === 'open');
  const selectedCustody = db.representativeCustodies.find(c => c.id === custodyId);

  const addLine = (e: React.MouseEvent<HTMLButtonElement>, channelOverride?: SalesChannel) => {
    e.preventDefault();
    const firstItem = finishedProducts[0];
    // A click that adds nothing must SAY why: with no finished product on file
    // the button used to do nothing at all, so the user could not tell whether
    // the click registered or the item was simply missing from the master data.
    if (!firstItem) {
      setScanError('مفيش منتجات تامة متاحة — اعمل أمر إنتاج أو راجع المخزون');
      return;
    }
    setScanError('');
    const effectiveChannel = channelOverride || channel;
    const price = priceFor(firstItem, effectiveChannel);

    setLines([
      ...lines,
      {
        itemId: firstItem.id,
        quantity: 10,
        freeQuantity: 0,
        unitPrice: price,
        vatRate: effectiveChannel === 'export' ? 0 : firstItem.vatRate,
        priceOverridden: false,
      }
    ]);
  };

  const removeLine = (index: number) => {
    setLines(lines.filter((_, i) => i !== index));
  };

  // Barcode scanner support: a USB/Bluetooth scanner types the barcode then
  // sends Enter, exactly like a keyboard. Scanning an existing line's item
  // just bumps its quantity by one; a new barcode adds a fresh line.
  const [scanInput, setScanInput] = useState('');
  const [scanError, setScanError] = useState('');

  const scanBarcode = (code: string) => {
    const trimmed = code.trim();
    if (!trimmed) return;
    const itm = finishedProducts.find(i => i.barcode === trimmed || i.code === trimmed);
    if (!itm) {
      setScanError(`لا يوجد صنف بالباركود "${trimmed}"`);
      return;
    }
    setScanError('');
    setLines(prev => {
      const existingIdx = prev.findIndex(l => l.itemId === itm.id);
      if (existingIdx >= 0) {
        const updated = [...prev];
        updated[existingIdx] = { ...updated[existingIdx], quantity: updated[existingIdx].quantity + 1 };
        return updated;
      }
      return [
        ...prev,
        {
          itemId: itm.id,
          quantity: 1,
          freeQuantity: 0,
          unitPrice: priceFor(itm, channel),
          vatRate: channel === 'export' ? 0 : itm.vatRate,
          priceOverridden: false,
        },
      ];
    });
  };

  const onScanKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      scanBarcode(scanInput);
      setScanInput('');
    }
  };

  /** F4: re-price existing lines for a new channel — skipping manually overridden prices. */
  const repriceLinesForChannel = (
    currentLines: typeof lines,
    effectiveChannel: SalesChannel,
    applyVat: boolean
  ): typeof lines =>
    currentLines.map(l => {
      const itm = finishedProducts.find(i => i.id === l.itemId);
      if (!itm) return l;
      return {
        ...l,
        unitPrice: l.priceOverridden ? l.unitPrice : priceFor(itm, effectiveChannel),
        vatRate: applyVat ? (effectiveChannel === 'export' ? 0 : itm.vatRate) : l.vatRate,
      };
    });

  const updateLine = (index: number, field: string, val: any) => {
    const updated = [...lines];
    const current = { ...updated[index], [field]: val };

    // Auto update price when item changes (adopts the channel price, clearing any override)
    if (field === 'itemId') {
      const itm = finishedProducts.find(i => i.id === val);
      if (itm) {
        current.unitPrice = priceFor(itm, channel);
        current.vatRate = channel === 'export' ? 0 : itm.vatRate;
        current.priceOverridden = false;
      }
    }

    // Manual price edit marks the line as overridden (F4)
    if (field === 'unitPrice') {
      current.priceOverridden = true;
    }

    // Auto promotion helper: e.g. Buy 10 get 1 free
    if (field === 'applyPromo') {
      current.freeQuantity = Math.floor(current.quantity / 10);
    }

    updated[index] = current;
    setLines(updated);
  };

  /** F3: selecting a customer automatically applies their type:
   *  channel + currency + warehouse + (re)pricing of non-overridden lines. */
  const applyCustomer = (custId: string) => {
    setCustomerId(custId);
    const cust = db.customers.find(c => c.id === custId);
    if (!cust) return;
    const derivedChannel = channelForCustomerType(cust.customerType);
    const derivedCurrency = currencyForChannel(derivedChannel);
    const derivedWarehouse = warehouseForChannel(derivedChannel);
    setChannel(derivedChannel);
    setCurrency(derivedCurrency);
    setWarehouseId(derivedWarehouse);
    if (derivedChannel !== 'export') setExchangeRate(db.company.currentUsdExchangeRate);
    else { setExchangeRate(FxRateCheckService.defaultUsdRateForDate(date, db.company.currentUsdExchangeRate).rate); setRateTouched(false); }
    setLines(prev => repriceLinesForChannel(prev, derivedChannel, taxTreatment === 'taxable'));
  };

  /** Manual channel switch keeps currency/warehouse consistent and re-prices (F3/F4). */
  const applyChannel = (ch: SalesChannel) => {
    setChannel(ch);
    setCurrency(currencyForChannel(ch));
    setWarehouseId(warehouseForChannel(ch));
    setLines(prev => repriceLinesForChannel(prev, ch, taxTreatment === 'taxable'));
  };

  /** F5: switching tax treatment re-applies per-line rates; exempt forces 0%. */
  const applyTaxTreatment = (treatment: 'taxable' | 'exempt') => {
    setTaxTreatment(treatment);
    setLines(prev => prev.map(l => {
      if (treatment === 'exempt') return { ...l, vatRate: 0 };
      const itm = finishedProducts.find(i => i.id === l.itemId);
      return { ...l, vatRate: channel === 'export' ? 0 : (itm ? itm.vatRate : l.vatRate) };
    }));
  };

  const handleOpenCreate = () => {
    setEditingInvoiceId(null);
    let defaultChannel: SalesChannel = 'wholesale';
    if (customers.length > 0) {
      setCustomerId(customers[0].id);
      defaultChannel = channelForCustomerType(customers[0].customerType);
    }
    setChannel(defaultChannel);
    setWarehouseId(warehouseForChannel(defaultChannel));
    setCurrency(currencyForChannel(defaultChannel));
    setTaxTreatment('taxable');
    setExchangeRate(db.company.currentUsdExchangeRate);
    setRateTouched(false);
    // Seed EXACTLY one line synchronously (STALE-01 fix): the old pattern
    // setLines([]) + setTimeout(addLine, 50) let addLine run against the
    // STALE `lines` closure of this render, resurrecting the previous
    // invoice's lines — the form grew by one row on every open.
    const seedItem = finishedProducts[0];
    setLines(seedItem
      ? [{
          itemId: seedItem.id,
          quantity: 10,
          freeQuantity: 0,
          unitPrice: priceFor(seedItem, defaultChannel),
          vatRate: defaultChannel === 'export' ? 0 : seedItem.vatRate,
          priceOverridden: false,
        }]
      : []);
    setFormError(null);
    setCreditAlert(null);
    setShowCreateModal(true);
  };

  // YZ-49 (بند 10): load a posted invoice into the form for correction.
  const handleOpenEdit = (inv: any) => {
    const invLines = db.salesInvoiceLines.filter((l: any) => l.invoiceId === inv.id);
    setEditingInvoiceId(inv.id);
    setCustomerId(inv.customerId);
    setChannel(inv.channel);
    setWarehouseId(inv.warehouseId);
    setStockSource(inv.stockSource === 'rep_custody' ? 'rep_custody' : 'warehouse');
    setCustodyId(inv.custodyId || '');
    setRepId(inv.repId || '');
    setPaymentMethod(inv.paymentMethod);
    setCurrency(inv.currency);
    setExchangeRate(inv.exchangeRate);
    setDate(inv.date);
    setNotes(inv.notes || '');
    setTaxTreatment(inv.taxTreatment === 'exempt' ? 'exempt' : 'taxable');
    setApplyWithholding(!!inv.withholdingEnabled);
    setLines(invLines.map((l: any) => ({
      itemId: l.itemId,
      quantity: l.quantity,
      freeQuantity: l.freeQuantity || 0,
      unitPrice: l.unitPrice,
      vatRate: l.vatRate,
      priceOverridden: true,
    })));
    setFormError(null);
    setCreditAlert(null);
    setShowCreateModal(true);
  };

  const handleSaveInvoice = (override?: {
    allowBelowCost?: boolean; belowCostReason?: string;
    allowOverCreditLimit?: boolean; overCreditReason?: string;
    allowUninspectedBatch?: boolean; uninspectedBatchReason?: string;
  }) => {
    setFormError(null);
    setCreditAlert(null);

    if (!customerId) {
      setFormError('يرجى اختيار العميل');
      return;
    }
    if (lines.length === 0) {
      setFormError('يجب إضافة صنف واحد على الأقل');
      return;
    }

    // YZ-51: نفس حد الخدمة — نرفض قبل الإرسال برسالة جوه الشاشة، ونقول الحد
    // المسموح لكل سطر.
    const freePct = Number(db.company.maxFreeQtyPercent ?? 10);
    for (const l of lines) {
      const free = Number(l.freeQuantity) || 0;
      if (free <= 0) continue;
      const soldQty = Number(l.quantity) || 0;
      const maxFree = Math.floor((soldQty * freePct) / 100 + 1e-9);
      if (free > maxFree) {
        const itm = db.items.find(i => i.id === l.itemId);
        setFormError(
          `الكمية المجانية (البونص) في سطر (${itm?.nameAr || l.itemId}) أكبر من الحد المسموح: ${free} مقابل ${soldQty} مبيعة، والحد ${freePct}% من الكمية المبيعة = ${maxFree} فقط. قلّل البونص أو زوّد الكمية المبيعة.`,
        );
        return;
      }
    }

    // YZ-52: لو الخانة ما اتلمستش، الفاتورة تاخد السعر الافتراضي المحسوب
    // (إعداد الشركة، وإلا الرسمي بتاريخ الفاتورة) — والحفظ ما يقعش بصمت.
    const effectiveExchangeRate = currency === 'USD'
      ? (rateTouched ? Number(exchangeRate) : usdDefault.rate)
      : Number(exchangeRate);
    if (currency === 'USD' && !(effectiveExchangeRate > 0)) {
      setFormError('سعر الصرف مطلوب للفاتورة الدولارية: اكتب سعر الصرف (جنيه لكل دولار) أو اضبط سعر الشركة من الإعدادات.');
      return;
    }

    const payload = {
      customerId,
      channel,
      warehouseId,
      repId: repId || undefined,
      stockSource,
      custodyId: stockSource === 'rep_custody' ? (custodyId || undefined) : undefined,
      paymentMethod,
      currency,
      exchangeRate: effectiveExchangeRate,
      date,
      notes,
      taxTreatment,
      applyWithholding,
      lines: lines.map(l => ({
        itemId: l.itemId,
        quantity: Number(l.quantity),
        freeQuantity: Number(l.freeQuantity) || 0,
        unitPrice: Number(l.unitPrice),
        vatRate: Number(l.vatRate),
      })),
    };

    // YZ-49 (بند 10): correction of a posted invoice — the original is reversed and a
    // replacement is posted, both linked in the audit trail.
    if (editingInvoiceId) {
      const edit = DocumentAdminService.editSalesInvoice(editingInvoiceId, payload as any, {
        userId: 'usr-admin', userName: 'المشرف العام', reason: 'تعديل فاتورة من شاشة المبيعات',
      });
      if (!edit.success) {
        setFormError(edit.error || 'فشل تعديل الفاتورة');
        return;
      }
      alert(`تم التعديل. الفاتورة المصححة رقم ${edit.newInvoiceNumber} — الأصل بقى ملغي ومربوط بيها في سجل العمليات.`);
      setEditingInvoiceId(null);
      setApplyWithholding(false);
      setShowCreateModal(false);
      return;
    }

    const res = WorkflowService.createSalesInvoice({
      ...payload,
      allowBelowCost: override?.allowBelowCost,
      belowCostReason: override?.belowCostReason,
      allowOverCreditLimit: override?.allowOverCreditLimit,
      overCreditReason: override?.overCreditReason,
      allowUninspectedBatch: override?.allowUninspectedBatch,
      uninspectedBatchReason: override?.uninspectedBatchReason,
      userId: 'usr-admin',
      userName: 'مدير المبيعات',
    });

    if (!res.success) {
      setFormError(res.error || 'حدث خطأ أثناء حفظ الفاتورة');
      if ((res.error || '').includes('البيع بأقل من التكلفة مرفوض')) setBelowCostOpen(true);
      if ((res.error || '').includes('مرفوض ائتمانيًا')) setCreditOverrideOpen(true);
      if ((res.error || '').includes('بوابة الجودة')) setUninspectedOpen(true);
      return;
    }
    setBelowCostOpen(false);
    setBelowCostReason('');
    setCreditOverrideOpen(false);
    setOverCreditReason('');
    setUninspectedOpen(false);
    setUninspectedReason('');

    if (res.creditWarning) {
      alert(res.creditWarning);
    }

    if (res.duplicateWarning) {
      alert(res.duplicateWarning);
    }

    setApplyWithholding(false);
    setShowCreateModal(false);
  };

  // F-WH-MANUAL: the toggle must fit the invoice it is asked for; otherwise the
  // service refuses the save with the same reason (never a silent assumption).
  const withholdingBlockedReason = !applyWithholding ? '' : [
    paymentMethod !== 'credit' ? 'الخصم مخصص لفاتورة البيع الآجلة' : '',
    currency !== 'EGP' ? 'يُطبَّق بالجنيه المصري فقط' : '',
    channel === 'export' ? 'خارج نطاق فواتير التصدير' : '',
    taxTreatment === 'exempt' ? 'الفاتورة المعفاة ليس عليها وعاء خصم' : '',
  ].filter(Boolean).join('؛ ');

  // YZ-52: السعر الافتراضي للفاتورة الدولارية (إعداد الشركة، وإلا الرسمي بتاريخ الفاتورة).
  const usdDefault = FxRateCheckService.defaultUsdRateForDate(date, db.company.currentUsdExchangeRate);

  // Live form preview (read-only): subtotal → VAT → total → optional 1% → net due.
  const formSubtotal = lines.reduce((s, l) => s + (Number(l.quantity) || 0) * (Number(l.unitPrice) || 0), 0);
  const formVat = taxTreatment === 'exempt'
    ? 0
    : lines.reduce((s, l) => s + (Number(l.quantity) || 0) * (Number(l.unitPrice) || 0) * (Number(l.vatRate) || 0), 0);
  const formTotalBeforeDeduction = formSubtotal + formVat;
  const formWithholding = applyWithholding && !withholdingBlockedReason
    ? Math.round(formSubtotal * 0.01 * 100) / 100
    : 0;
  const formNetDue = formTotalBeforeDeduction - formWithholding;

  // Fix 1 (speed-fix list): filtering + all derived totals memoized together,
  // keyed on exactly the inputs that can change their result. Previously
  // this filtered db.salesInvoices and then re-filtered the result 5 more
  // times on every single render, even when nothing relevant changed.
  // Smart-Analyst drilldown: when a note sends us here, show exactly the
  // invoices it was about (owner request, 2026-12-06).
  const drillIds = drilldown && drilldown.tab === 'sales' && drilldown.kind === 'sales_invoice'
    ? new Set(drilldown.ids)
    : new Set<string>();
  const drillActive = drillIds.size > 0;

  const { filteredInvoices, invoiceTotalsByCurrency, cancelledCount, localFiltered, exportFiltered } = useMemo(() => {
    const filtered = db.salesInvoices.filter(inv => {
      if (drillIds.size > 0 && !drillIds.has(inv.id)) return false;
      const cust = db.customers.find(c => c.id === inv.customerId);
      const text = `${inv.invoiceNumber} ${cust?.name || ''}`.toLowerCase();
      if (!text.includes(searchQuery.toLowerCase())) return false;
      if (filterChannel !== 'all' && inv.channel !== filterChannel) return false;
      if (filterCurrency !== 'all' && inv.currency !== filterCurrency) return false;
      return true;
    });

    // R-21 — per-currency totals of the current filter (local EGP sales vs export
    // USD sales stay apart; each is labelled with its own currency).
    // YZ-48 (بند 12): a cancelled invoice stays visible in the table (with its
    // "ملغاة" badge) but is never counted in the totals — it kept inflating the
    // per-currency totals and the invoice count after cancellation.
    const counted = filtered.filter(i => i.status === 'posted');
    const totalsByCurrency = (['EGP', 'USD'] as const)
      .map(cur => ({
        currency: cur,
        count: counted.filter(i => i.currency === cur).length,
        total: counted.filter(i => i.currency === cur).reduce((s, i) => s + (i.totalAmountEGP || 0), 0),
        original: counted.filter(i => i.currency === cur).reduce((s, i) => s + (i.totalAmount || 0), 0),
      }))
      .filter(g => g.count > 0);
    const cancelledCount = filtered.length - counted.length;

    return {
      filteredInvoices: filtered,
      cancelledCount,
      invoiceTotalsByCurrency: totalsByCurrency,
      localFiltered: filtered.filter(i => i.channel !== 'export'),
      exportFiltered: filtered.filter(i => i.channel === 'export'),
    };
  }, [db.salesInvoices, db.customers, searchQuery, filterChannel, filterCurrency, dbVersion, drilldown]);

  // Totals above (invoiceTotalsByCurrency, localFiltered, exportFiltered) are
  // computed from the FULL filtered set — only the table below is paged.
  const { pageItems: pagedInvoices, page: invoicesPage, setPage: setInvoicesPage, pageCount: invoicesPageCount } = usePagination(filteredInvoices, 50);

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

      {/* Top Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-black text-slate-900">إدارة المبيعات والفواتير</h2>
          <p className="text-xs text-slate-500 mt-1">
            إصدار فواتير بيع محلية وتصدير، العروض الترويجية (البونص)، والربط الآلي بالمخزون ودفاتر الأستاذ
          </p>
        </div>

        <button
          onClick={handleOpenCreate}
          className={`flex items-center gap-2 px-4 py-2.5 rounded-xl font-bold text-xs shadow-md transition ${
            canCreateSales
              ? 'bg-amber-500 hover:bg-amber-600 text-slate-950 cursor-pointer'
              : 'bg-slate-200 text-slate-400 cursor-not-allowed'
          }`}
          disabled={!canCreateSales}
          title={canCreateSales ? '' : 'لا تملك صلاحية إنشاء فواتير مبيعات'}
        >
          <Plus className="w-4 h-4" />
          <span>فاتورة بيع جديدة</span>
        </button>
      </div>

      {/* Search & Filters */}
      <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs flex items-center justify-between">
        <div className="relative flex-1 max-w-md">
          <Search className="w-4 h-4 text-slate-400 absolute right-3 top-3" />
          <input
            type="text"
            placeholder="بحث برقم الفاتورة أو اسم العميل..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full pr-9 pl-4 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs focus:outline-none focus:border-amber-500 text-right"
          />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <label className="text-xs font-bold text-slate-600">القناة:</label>
          <select
            value={filterChannel}
            onChange={(e) => setFilterChannel(e.target.value as 'all' | SalesChannel)}
            className="p-1.5 rounded-xl bg-slate-50 border border-slate-300 text-xs font-semibold"
          >
            <option value="all">كل القنوات</option>
            <option value="retail">تجزئة (محلي)</option>
            <option value="wholesale">جملة (محلي)</option>
            <option value="export">تصدير</option>
          </select>
          <label className="text-xs font-bold text-slate-600">العملة:</label>
          <select
            value={filterCurrency}
            onChange={(e) => setFilterCurrency(e.target.value as 'all' | 'EGP' | 'USD')}
            className="p-1.5 rounded-xl bg-slate-50 border border-slate-300 text-xs font-semibold"
          >
            <option value="all">كل العملات</option>
            <option value="EGP">جنيه مصري</option>
            <option value="USD">دولار أمريكي</option>
          </select>
        </div>
        <div className="text-xs font-semibold text-slate-500">
          إجمالي الفواتير: <span className="font-bold text-slate-900">{filteredInvoices.length - cancelledCount}</span>
          {cancelledCount > 0 && (
            <span className="mr-2 font-bold text-rose-600">(ملغاة: {cancelledCount} — غير محسوبة في الإجماليات)</span>
          )}
          {invoiceTotalsByCurrency.length > 0 && (
            <span className="mr-3">
              ({invoiceTotalsByCurrency.map(g => `${g.count} ${g.currency === 'USD' ? '$' : 'ج.م'} ${g.total.toLocaleString('ar-EG', { maximumFractionDigits: 2 })}`).join(' · ')})
            </span>
          )}
          {localFiltered.length > 0 && exportFiltered.length > 0 && (
            <span className="mr-3 text-slate-400">
              محلي {localFiltered.length} · تصدير {exportFiltered.length}
            </span>
          )}
        </div>
      </div>

      {/* Invoices Table */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-right text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-bold">
              <tr>
                <th className="p-3.5">رقم الفاتورة</th>
                <th className="p-3.5">التاريخ</th>
                <th className="p-3.5">العميل</th>
                <th className="p-3.5">القناة البيعية</th>
                <th className="p-3.5">طريقة الدفع</th>
                <th className="p-3.5">الإجمالي</th>
                <th className="p-3.5">القيد اليومي</th>
                <th className="p-3.5 text-center">إجراءات</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredInvoices.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-12 text-center text-slate-400">
                    لا توجد فواتير مبيعات مسجلة حتى الآن
                  </td>
                </tr>
              ) : (
                pagedInvoices.map((inv) => {
                  const cust = db.customers.find(c => c.id === inv.customerId);
                  const jv = db.journalEntries.find(j => j.id === inv.journalEntryId);
                  return (
                    <tr key={inv.id} className="hover:bg-slate-50/80 transition">
                      <td className="p-3.5 font-bold font-mono text-slate-900">{inv.invoiceNumber}</td>
                      <td className="p-3.5 text-slate-600">{inv.date}</td>
                      <td className="p-3.5 font-semibold text-slate-800">{cust?.name || 'غير معروف'}</td>
                      <td className="p-3.5">
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                          inv.channel === 'retail' 
                            ? 'bg-blue-50 text-blue-700' 
                            : inv.channel === 'wholesale' 
                            ? 'bg-purple-50 text-purple-700' 
                            : 'bg-emerald-50 text-emerald-700'
                        }`}>
                          {inv.channel === 'retail' ? 'تجزئة' : inv.channel === 'wholesale' ? 'جملة' : 'تصدير'}
                        </span>
                      </td>
                      <td className="p-3.5 text-slate-600">
                        {inv.paymentMethod === 'cash' ? 'نقدًا' : inv.paymentMethod === 'bank_transfer' ? 'تحويل بنكي' : 'آجل'}
                      </td>
                      <td className="p-3.5 font-black text-slate-900 font-mono">
                        {inv.totalAmount.toLocaleString('ar-EG', { maximumFractionDigits: 2 })} {inv.currency}
                      </td>
                      <td className="p-3.5">
                        <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200">
                          {inv.status === 'cancelled' ? 'ملغاة' : jv ? jv.entryNumber : 'مرحل'}
                        </span>
                      </td>
                      <td className="p-3.5 text-center">
                        <button
                          onClick={() => setSelectedInvoice(inv)}
                          className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold"
                        >
                          عرض
                        </button>
                        {isSuperAdminSession() && inv.status === 'posted' && (
                          <button
                            onClick={() => handleOpenEdit(inv)}
                            className="px-2.5 py-1 mr-1 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-800 text-xs font-semibold border border-amber-200"
                            title="عكس الفاتورة وإصدار نسخة مصححة مرتبطة بها"
                          >
                            تعديل
                          </button>
                        )}
                        <span className="mr-1"><CancelDocButton kind="sales_invoice" id={inv.id} number={inv.invoiceNumber} status={inv.status} /></span>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        <Pager page={invoicesPage} pageCount={invoicesPageCount} totalCount={filteredInvoices.length} onPageChange={setInvoicesPage} itemLabel="فاتورة" />
      </div>

      {/* Create Sales Invoice Modal */}
      {showCreateModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-4xl max-h-[92vh] flex flex-col text-right overflow-hidden">
            {/* Header */}
            <div className="p-4 bg-slate-900 text-white flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShoppingCart className="w-5 h-5 text-amber-400" />
                <h3 className="font-bold text-sm">{editingInvoiceId ? 'تعديل فاتورة مبيعات مرحّلة (المشرف العام)' : 'إصدار فاتورة مبيعات جديدة'}</h3>
              </div>
              <button onClick={() => setShowCreateModal(false)} className="text-slate-400 hover:text-white">✕</button>
            </div>

            {/* Body */}
            <div className="p-6 overflow-y-auto space-y-4">
              {formError && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>{formError}</span>
                </div>
              )}

              {/* YZ-55: تجاوز موثق للبيع بأقل من التكلفة */}
              {belowCostOpen && (
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 space-y-2">
                  <p className="text-[11px] font-bold text-amber-900">
                    البيع بأقل من التكلفة يحتاج سببًا مكتوبًا + صلاحية اعتماد على المبيعات. السبب هيتسجل في سجل التدقيق.
                  </p>
                  <div className="flex items-end gap-2">
                    <div className="flex-1">
                      <label className="block text-[11px] font-bold text-amber-900 mb-1">سبب البيع بأقل من التكلفة</label>
                      <input
                        value={belowCostReason}
                        onChange={(e) => setBelowCostReason(e.target.value)}
                        placeholder="مثال: تصفية مخزون راكد بموافقة المدير"
                        className="w-full p-2 rounded-xl bg-white border border-amber-300 text-xs"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => handleSaveInvoice({ allowBelowCost: true, belowCostReason })}
                      className="px-3 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs"
                    >
                      تأكيد البيع بأقل من التكلفة
                    </button>
                  </div>
                </div>
              )}

              {/* YZ-57: تجاوز موثق للحد الائتماني */}
              {creditOverrideOpen && (
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 space-y-2">
                  <p className="text-[11px] font-bold text-amber-900">
                    تجاوز الحد الائتماني يحتاج سببًا مكتوبًا + صلاحية اعتماد على المبيعات. السبب هيتسجل في سجل التدقيق.
                  </p>
                  <div className="flex items-end gap-2">
                    <div className="flex-1">
                      <label className="block text-[11px] font-bold text-amber-900 mb-1">سبب تجاوز الحد الائتماني</label>
                      <input
                        value={overCreditReason}
                        onChange={(e) => setOverCreditReason(e.target.value)}
                        placeholder="مثال: عميل استراتيجي — موافقة المدير على تجاوز الحد"
                        className="w-full p-2 rounded-xl bg-white border border-amber-300 text-xs"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => handleSaveInvoice({ allowOverCreditLimit: true, overCreditReason })}
                      className="px-3 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs"
                    >
                      تأكيد تجاوز الحد
                    </button>
                  </div>
                </div>
              )}

              {/* YZ-58: تجاوز موثق لبوابة الجودة */}
              {uninspectedOpen && (
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 space-y-2">
                  <p className="text-[11px] font-bold text-amber-900">
                    التشغيلة دي لسه مستنية اعتماد فحص جودة. الخروج قبل الفحص يحتاج سببًا مكتوبًا + صلاحية اعتماد على الجودة. السبب هيتسجل في سجل التدقيق.
                  </p>
                  <div className="flex items-end gap-2">
                    <div className="flex-1">
                      <label className="block text-[11px] font-bold text-amber-900 mb-1">سبب الخروج قبل اعتماد الفحص</label>
                      <input
                        value={uninspectedReason}
                        onChange={(e) => setUninspectedReason(e.target.value)}
                        placeholder="مثال: عميل استراتيجي — موافقة مدير الجودة على الشحن قبل المحضر"
                        className="w-full p-2 rounded-xl bg-white border border-amber-300 text-xs"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => handleSaveInvoice({ allowUninspectedBatch: true, uninspectedBatchReason: uninspectedReason })}
                      className="px-3 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs"
                    >
                      تأكيد الخروج قبل الفحص
                    </button>
                  </div>
                </div>
              )}

              {/* Form Controls */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">العميل</label>
                  <select
                    value={customerId}
                    onChange={(e) => applyCustomer(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                  >
                    {customers.map(c => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c.customerType}) - حد ائتمان: {c.creditLimit.toLocaleString('ar-EG')} ج.م
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">القناة البيعية</label>
                  <select
                    value={channel}
                    onChange={(e) => applyChannel(e.target.value as SalesChannel)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                  >
                    <option value="wholesale">جملة (Wholesale)</option>
                    <option value="retail">تجزئة (Retail)</option>
                    <option value="export">تصدير (Export - USD)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">المعالجة الضريبية (VAT)</label>
                  <select
                    value={taxTreatment}
                    onChange={(e) => applyTaxTreatment(e.target.value as 'taxable' | 'exempt')}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                  >
                    <option value="taxable">خاضع للضريبة (Taxable - حسب الصنف)</option>
                    <option value="exempt">معفى / صفر ضريبة (Exempt - 0%)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">مصدر الصرف (Stock Source)</label>
                  <select
                    value={stockSource}
                    onChange={(e) => {
                      const v = e.target.value as 'warehouse' | 'rep_custody';
                      setStockSource(v);
                      if (v === 'rep_custody' && !custodyId && openCustodies[0]) setCustodyId(openCustodies[0].id);
                    }}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                  >
                    <option value="warehouse">مستودع (Warehouse)</option>
                    <option value="rep_custody">عهدة مندوب (Representative Custody)</option>
                  </select>
                </div>

                {stockSource === 'warehouse' ? (
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">مستودع الصرف</label>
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
                ) : (
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">عهدة المندوب</label>
                    <select
                      value={custodyId}
                      onChange={(e) => {
                        setCustodyId(e.target.value);
                        const c = openCustodies.find(x => x.id === e.target.value);
                        if (c) setRepId(c.repId);
                      }}
                      className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                    >
                      <option value="">— اختر العهدة المفتوحة —</option>
                      {openCustodies.map(c => (
                        <option key={c.id} value={c.id}>
                          {c.custodyNumber} — {db.salesReps.find(r => r.id === c.repId)?.name || c.repId}
                        </option>
                      ))}
                    </select>
                    {selectedCustody && (
                      <p className="mt-1 text-[10px] text-amber-700 font-semibold">
                        الصرف من العهدة: لن يُخصم رصيد المستودع مرة أخرى — البضاعة خرجت للمندوب عند التحميل.
                      </p>
                    )}
                  </div>
                )}

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">طريقة الدفع</label>
                  <select
                    value={paymentMethod}
                    onChange={(e) => setPaymentMethod(e.target.value as PaymentMethod)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                  >
                    <option value="credit">آجل على الحساب</option>
                    <option value="cash">نقدًا بالخزينة</option>
                    <option value="bank_transfer">تحويل بنكي</option>
                    <option value="cheque">شيك مصرفي</option>
                  </select>
                </div>

                {/* YZ-52: سعر الصرف ظاهر وقابل للتعديل في الفاتورة الدولارية.
                    الافتراضي من إعدادات الشركة، ولو كان بعيد جدًا عن الرسمي
                    نستخدم الرسمي بدل ما الحفظ يقع بصمت. */}
                {currency === 'USD' && (
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">سعر الصرف (ج.م لكل دولار)</label>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      value={exchangeRate}
                      onChange={(e) => { setRateTouched(true); setExchangeRate(Number(e.target.value)); }}
                      className="w-full p-2 rounded-xl bg-amber-50 border border-amber-300 text-xs font-mono font-bold"
                    />
                    <p className="text-[10px] text-slate-500 mt-1">
                      إعداد الشركة: {db.company.currentUsdExchangeRate} · السعر الرسمي بتاريخ الفاتورة: {usdDefault.officialRate ?? '—'}
                      {usdDefault.usedOfficial && (
                        <span className="block text-amber-700 font-bold">
                          سعر الشركة بعيد عن الرسمي — القيد هيترحّل بسعر {usdDefault.rate} إلا لو عدّلت الخانة.
                        </span>
                      )}
                    </p>
                  </div>
                )}

                {/* F-WH-MANUAL: explicit per-invoice choice, OFF by default. */}
                <div className="sm:col-span-2">
                  <label className="flex items-start gap-2 p-2.5 rounded-xl border border-amber-300 bg-amber-50 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={applyWithholding}
                      onChange={(e) => setApplyWithholding(e.target.checked)}
                      className="mt-0.5 w-4 h-4 accent-amber-600 cursor-pointer"
                    />
                    <span className="text-xs font-black text-amber-900">
                      تطبيق خصم تحت حساب ضريبة الدخل 1%
                      <span className="block text-[10px] font-semibold text-amber-700 mt-0.5">
                        يُحسب على المبيعات قبل ض.ق.م فقط، ولا يغيّر قيمة المبيعات أو الضريبة. غير محدد افتراضيًا — يُفعَّل أو يُوقَف لكل فاتورة.
                      </span>
                    </span>
                  </label>
                  {withholdingBlockedReason && (
                    <p className="mt-1 text-[10px] font-bold text-rose-600">
                      ⚠️ لا يمكن تطبيق الخصم هنا: {withholdingBlockedReason} — سيُمنع حفظ الفاتورة بهذا الاختيار.
                    </p>
                  )}
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">مندوب المبيعات</label>
                  <select
                    value={repId}
                    onChange={(e) => setRepId(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                  >
                    <option value="">بدون مندوب (مبيعات إدارة مباشرة)</option>
                    {salesReps.map(r => (
                      <option key={r.id} value={r.id}>{r.name}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">تاريخ الفاتورة</label>
                  <input
                    type="date"
                    value={date}
                    onChange={(e) => setDate(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                  />
                </div>
              </div>

              {/* Line Items Table */}
              <div className="border border-slate-200 rounded-xl overflow-hidden mt-4">
                <div className="p-3 bg-slate-100 flex items-center justify-between gap-2 flex-wrap">
                  <span className="font-bold text-xs text-slate-800">بنود الفاتورة والمنتجات</span>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={scanInput}
                      onChange={(e) => setScanInput(e.target.value)}
                      onKeyDown={onScanKeyDown}
                      placeholder="امسح الباركود هنا…"
                      dir="ltr"
                      className="w-40 p-1.5 rounded-lg border border-slate-300 text-xs bg-white"
                    />
                    <button
                      onClick={addLine}
                      className="px-2.5 py-1 bg-amber-500 hover:bg-amber-600 text-slate-950 font-bold rounded-lg text-xs"
                    >
                      + إضافة صنف
                    </button>
                  </div>
                </div>
                {scanError && <p className="px-3 pb-2 text-[11px] text-red-700 font-bold">{scanError}</p>}

                <table className="w-full text-right text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="p-2.5">المنتج (سناكس)</th>
                      <th className="p-2.5 w-24">الكمية</th>
                      <th className="p-2.5 w-28">بونص مجاني (عرض)</th>
                      <th className="p-2.5 w-28">السعر قبل الضريبة</th>
                      <th className="p-2.5 w-20">ضريبة %</th>
                      <th className="p-2.5 w-28">الإجمالي</th>
                      <th className="p-2.5 w-12"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {lines.map((line, idx) => {
                      const lineTotal = line.quantity * line.unitPrice * (1 + line.vatRate);
                      return (
                        <tr key={idx}>
                          <td className="p-2">
                            <select
                              value={line.itemId}
                              onChange={(e) => updateLine(idx, 'itemId', e.target.value)}
                              className="w-full p-1.5 rounded-lg border border-slate-300 text-xs bg-white"
                            >
                              {finishedProducts.map(fp => (
                                <option key={fp.id} value={fp.id}>
                                  {fp.nameAr} [{fp.productFamily}]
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
                              className="w-full p-1.5 rounded-lg border border-slate-300 text-xs text-center"
                            />
                          </td>
                          <td className="p-2">
                            <div className="flex items-center gap-1">
                              <input
                                type="number"
                                min="0"
                                value={line.freeQuantity}
                                onChange={(e) => updateLine(idx, 'freeQuantity', Number(e.target.value))}
                                className="w-16 p-1.5 rounded-lg border border-emerald-300 bg-emerald-50/50 text-xs text-center font-bold"
                                title={`الحد الأقصى ${Math.floor(((Number(line.quantity) || 0) * Number(db.company.maxFreeQtyPercent ?? 10)) / 100 + 1e-9)} (${Number(db.company.maxFreeQtyPercent ?? 10)}% من الكمية المبيعة)`}
                              />
                              <button
                                type="button"
                                onClick={() => updateLine(idx, 'applyPromo', true)}
                                title={`تطبيق بونص 1 مجاني لكل 10 كراتين (النسبة القصوى ${Number(db.company.maxFreeQtyPercent ?? 10)}%)`}
                                className="p-1 rounded bg-amber-100 text-amber-800 hover:bg-amber-200 text-[10px]"
                              >
                                عرض 10+1
                              </button>
                            </div>
                            <span className="block text-[9px] text-slate-500 mt-0.5">
                              الحد: {Math.floor(((Number(line.quantity) || 0) * Number(db.company.maxFreeQtyPercent ?? 10)) / 100 + 1e-9)}
                            </span>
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
                              type="number"
                              min="0"
                              step="1"
                              value={Math.round(line.vatRate * 100)}
                              onChange={(e) => updateLine(idx, 'vatRate', Math.max(0, Number(e.target.value)) / 100)}
                              title="نسبة ضريبة القيمة المضافة للبند (قابلة للتعديل - 0% أو 14%)"
                              className="w-full p-1.5 rounded-lg border border-slate-300 text-xs text-center font-mono"
                            />
                          </td>
                          <td className="p-2 font-mono font-bold">
                            {lineTotal.toFixed(2)} {currency}
                          </td>
                          <td className="p-2 text-center">
                            <button
                              onClick={() => removeLine(idx)}
                              className="text-rose-500 hover:text-rose-700 font-bold"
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

              {/* Total Summary — F-WH-MANUAL: sales pre-VAT, VAT, total before the
                  deduction, the optional 1% and the net due after it. */}
              <div className="p-4 bg-slate-50 rounded-xl border border-slate-200 text-xs space-y-3">
                <div className="text-slate-500">
                  ملاحظة: البونص المجاني يظهر بسعر 0 على الفاتورة ويخصم من المخزون ويحمل على تكلفة المبيعات COGS
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-start">
                  <div className="font-mono space-y-1">
                    <div className="flex justify-between gap-4">
                      <span className="text-slate-600">المبيعات قبل الضريبة:</span>
                      <b>{formSubtotal.toFixed(2)} {currency}</b>
                    </div>
                    <div className="flex justify-between gap-4">
                      <span className="text-slate-600">ضريبة القيمة المضافة:</span>
                      <b>{formVat.toFixed(2)} {currency}</b>
                    </div>
                    <div className="flex justify-between gap-4">
                      <span className="text-slate-600">إجمالي الفاتورة قبل الخصم:</span>
                      <b>{formTotalBeforeDeduction.toFixed(2)} {currency}</b>
                    </div>
                    {formWithholding > 0 && (
                      <>
                        <div className="flex justify-between gap-4 text-amber-800">
                          <span>خصم 1% (من الوعاء قبل الضريبة):</span>
                          <b>{formWithholding.toFixed(2)} {currency}</b>
                        </div>
                        <div className="flex justify-between gap-4 text-sm font-black text-slate-900">
                          <span>صافي المستحق بعد الخصم:</span>
                          <b>{formNetDue.toFixed(2)} {currency}</b>
                        </div>
                      </>
                    )}
                  </div>
                  {formWithholding > 0 && (
                    <WithholdingSummary
                      rate={0.01}
                      amount={formWithholding}
                      base={formSubtotal}
                      currency={currency}
                    />
                  )}
                </div>
              </div>
            </div>

            {/* Footer */}
            <div className="p-4 bg-slate-100 border-t border-slate-200 flex items-center justify-end gap-2">
              <button
                onClick={() => setShowCreateModal(false)}
                className="px-4 py-2 rounded-xl bg-slate-200 hover:bg-slate-300 text-slate-800 font-bold text-xs"
              >
                إلغاء
              </button>
              <button
                onClick={() => handleSaveInvoice()}
                className="px-5 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 text-slate-950 font-black text-xs shadow-md"
              >
                {editingInvoiceId ? 'حفظ التعديل (عكس الأصل + إصدار مصححة)' : 'حفظ وترحيل الفاتورة بالدفاتر'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* View Selected Invoice Modal */}
      {selectedInvoice && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-3xl p-6 text-right space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">
                فاتورة مبيعات: {selectedInvoice.invoiceNumber}
              </h3>
              <button onClick={() => setSelectedInvoice(null)} className="text-slate-400 hover:text-slate-600">✕</button>
            </div>

            {/* Saved invoice (read back from the store) — includes the withholding
                rate, pre-VAT base and amount plus the unchanged VAT/total. */}
            <SalesInvoiceDetails invoiceId={selectedInvoice.id} />

            <div className="flex justify-end pt-2 gap-2">
              <button
                onClick={() => setPrintInvoiceId(selectedInvoice.id)}
                className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-xs border border-slate-300"
              >
                <Printer className="w-4 h-4" />
                طباعة الفاتورة
              </button>
              <button
                onClick={() => setSelectedInvoice(null)}
                className="px-4 py-2 rounded-xl bg-slate-800 text-white font-bold text-xs"
              >
                إغلاق
              </button>
            </div>
          </div>
        </div>
      )}

      {/* F7: printable invoice document (browser print / PDF) */}
      {printInvoiceId && (
        <InvoicePrint invoiceId={printInvoiceId} onClose={() => setPrintInvoiceId(null)} />
      )}
    </div>
  );
};
