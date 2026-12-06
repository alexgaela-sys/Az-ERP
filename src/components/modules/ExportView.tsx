import React, { useState } from 'react';
import { 
  Globe, Plus, Ship, DollarSign, TrendingUp, 
  Search, Anchor, FileCheck, CheckCircle2, Link2, Banknote
} from 'lucide-react';
import { erpDb } from '../../services/db';
import { WorkflowService } from '../../services/workflows';
import { AuthService } from '../../services/auth';
import { PermissionService } from '../../services/permissions';
import { ExportShipment } from '../../types/erp';
import { FxRateCheckService } from '../../services/fxRateCheck';
import { ReversalService } from '../../services/reversal';
import { ReversalButton } from '../ReversalButton';
import { ExportAdvanceService } from '../../services/exportAdvances';
import { ExportQuotationService } from '../../services/exportQuotations';
import { ExportOpenPaymentsService } from '../../services/exportOpenPayments';
import { useDbVersion } from '../../hooks/useDbVersion';
import { ExportAdvance, ExportQuotation } from '../../types/erp';

export const ExportView: React.FC<{ onNavigateTab?: (tab: string) => void }> = ({ onNavigateTab }) => {
  const dbVersion = useDbVersion();
  const db = erpDb.getSnapshot();
  const [showAddModal, setShowAddModal] = useState(false);
  const [selectedShipment, setSelectedShipment] = useState<ExportShipment | null>(null);
  const sessionRole = AuthService.getCurrentSession()?.user.role;
  const canCollect = sessionRole ? PermissionService.canCreate(sessionRole, 'export') : true;

  // New Shipment form
  const [customerId, setCustomerId] = useState('');
  const [salesInvoiceId, setSalesInvoiceId] = useState('');
  const [portOfOrigin, setPortOfOrigin] = useState('ميناء الإسكندرية الدولي');
  const [destinationPort, setDestinationPort] = useState('ميناء جبل علي - دبي');
  const [containerNumber, setContainerNumber] = useState('');
  const [usdRevenue, setUsdRevenue] = useState(15000);
  const [exchangeRate, setExchangeRate] = useState(db.company.currentUsdExchangeRate);
  const [productCost, setProductCost] = useState(420000);
  const [shippingCost, setShippingCost] = useState(45000);
  const [portCosts, setPortCosts] = useState(15000);
  const [customsCost, setCustomsCost] = useState(10000);
  const [otherCosts, setOtherCosts] = useState(0);
  const [shipmentDate, setShipmentDate] = useState(new Date().toISOString().split('T')[0]);

  // Collection modal state
  const [showCollectModal, setShowCollectModal] = useState<ExportShipment | null>(null);
  const [collectUsd, setCollectUsd] = useState(0);
  const [collectRate, setCollectRate] = useState(db.company.currentUsdExchangeRate);
  const [collectBankId, setCollectBankId] = useState('');
  const [collectDate, setCollectDate] = useState(new Date().toISOString().split('T')[0]);
  // YZ-54: bumped after a collection reversal so the modal redraws the list
  const [collectTick, setCollectTick] = useState(0);

  const exportCustomers = db.customers.filter(c => c.customerType === 'export');

  // YZ-68 — دفعات مقدمة من عملاء التصدير (2106)
  const advances = (db.exportAdvances || []).slice().sort((a, b) => (a.date < b.date ? 1 : -1));
  const openAdvances = advances.filter(a => a.remainingUsd > 0.0001);
  const [showAdvanceModal, setShowAdvanceModal] = useState(false);
  const [advCustomerId, setAdvCustomerId] = useState('');
  const [advDate, setAdvDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [advUsd, setAdvUsd] = useState('');
  const [advRate, setAdvRate] = useState(String(db.company.currentUsdExchangeRate));
  const [advMethod, setAdvMethod] = useState<'bank' | 'cash'>('bank');
  const [advBankId, setAdvBankId] = useState('');
  const [advDesc, setAdvDesc] = useState('');
  const [advMsg, setAdvMsg] = useState<string | null>(null);
  const [advErr, setAdvErr] = useState<string | null>(null);
  const [applyAdvance, setApplyAdvance] = useState<ExportAdvance | null>(null);
  const [applyInvoiceId, setApplyInvoiceId] = useState('');
  const [applyUsd, setApplyUsd] = useState('');
  const [applyDate, setApplyDate] = useState(() => new Date().toISOString().split('T')[0]);

  // YZ-68 (بند 14/د) — عروض أسعار التصدير وتحويلها لأوامر إنتاج
  const quotations = (db.exportQuotations || []).slice().sort((a, b) => (a.date < b.date ? 1 : -1));
  const [showQuoteModal, setShowQuoteModal] = useState(false);
  const [quoteCustomerId, setQuoteCustomerId] = useState('');
  const [quoteDate, setQuoteDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [quoteValidUntil, setQuoteValidUntil] = useState(() => new Date(Date.now() + 30 * 86400000).toISOString().split('T')[0]);
  const [quoteRate, setQuoteRate] = useState(String(db.company.currentUsdExchangeRate));
  const [quoteNotes, setQuoteNotes] = useState('');
  const [quoteLines, setQuoteLines] = useState<Array<{ itemId: string; quantity: string; unitPriceUsd: string }>>([{ itemId: '', quantity: '1', unitPriceUsd: '' }]);
  const [quoteErr, setQuoteErr] = useState<string | null>(null);
  const [quoteMsg, setQuoteMsg] = useState<string | null>(null);
  const [convertQuote, setConvertQuote] = useState<ExportQuotation | null>(null);
  const [convertDate, setConvertDate] = useState(() => new Date(Date.now() + 14 * 86400000).toISOString().split('T')[0]);
  const [advQuotationId, setAdvQuotationId] = useState('');
  const advCustomerQuotes = advCustomerId ? ExportQuotationService.openFor(advCustomerId) : [];

  const sessionUser = () => ({ userId: AuthService.getCurrentSession()?.user?.id, userName: AuthService.getCurrentSession()?.user?.name });

  const handleSaveQuote = () => {
    setQuoteErr(null); setQuoteMsg(null);
    const res = ExportQuotationService.create({
      customerId: quoteCustomerId, date: quoteDate, validUntil: quoteValidUntil,
      exchangeRate: Number(quoteRate) || 0,
      lines: quoteLines.map(l => ({ itemId: l.itemId, quantity: Number(l.quantity) || 0, unitPriceUsd: Number(l.unitPriceUsd) || 0 })),
      notes: quoteNotes, ...sessionUser(),
    });
    if (!res.success) { setQuoteErr(res.error || 'تعذر حفظ العرض'); return; }
    setShowQuoteModal(false);
    setQuoteLines([{ itemId: '', quantity: '1', unitPriceUsd: '' }]);
    setQuoteNotes('');
    setQuoteMsg(res.message || 'تم حفظ عرض السعر');
  };

  const handleQuoteStatus = (q: ExportQuotation, status: 'sent' | 'accepted' | 'rejected') => {
    setQuoteErr(null); setQuoteMsg(null);
    const res = ExportQuotationService.setStatus({ quotationId: q.id, status, ...sessionUser() });
    if (!res.success) { setQuoteErr(res.error || 'تعذر تغيير الحالة'); return; }
    setQuoteMsg(res.message || '');
  };

  const handleConvertQuote = () => {
    if (!convertQuote) return;
    setQuoteErr(null); setQuoteMsg(null);
    const res = ExportQuotationService.convertToProductionOrders({ quotationId: convertQuote.id, expectedCompletionDate: convertDate, ...sessionUser() });
    if (!res.success) { setQuoteErr(res.error || 'تعذر التحويل'); return; }
    setConvertQuote(null);
    setQuoteMsg(res.message || 'تم التحويل لأوامر إنتاج');
  };

  const handleRecordAdvance = () => {
    setAdvMsg(null); setAdvErr(null);
    const res = ExportAdvanceService.record({
      customerId: advCustomerId, date: advDate, amountUsd: Number(advUsd) || 0,
      exchangeRate: Number(advRate) || 0, method: advMethod,
      bankAccountId: advMethod === 'bank' ? advBankId || undefined : undefined,
      description: advDesc,
      quotationId: advQuotationId || undefined,
      userId: AuthService.getCurrentSession()?.user?.id, userName: AuthService.getCurrentSession()?.user?.name,
    });
    if (!res.success) { setAdvErr(res.error || 'تعذر تسجيل الدفعة'); return; }
    setShowAdvanceModal(false); setAdvUsd(''); setAdvDesc(''); setAdvQuotationId('');
    setAdvMsg(res.message || 'تم تسجيل الدفعة المقدمة');
  };

  const handleApplyAdvance = () => {
    if (!applyAdvance) return;
    setAdvMsg(null); setAdvErr(null);
    const res = ExportAdvanceService.apply({
      advanceId: applyAdvance.id, invoiceId: applyInvoiceId, date: applyDate,
      amountUsd: Number(applyUsd) || undefined,
      userId: AuthService.getCurrentSession()?.user?.id, userName: AuthService.getCurrentSession()?.user?.name,
    });
    if (!res.success) { setAdvErr(res.error || 'تعذر تطبيق الدفعة'); return; }
    setApplyAdvance(null); setApplyInvoiceId(''); setApplyUsd('');
    setAdvMsg(res.message || 'تم التطبيق');
  };

  // F12: only posted, unlinked USD export invoices are linkable.
  const linkableInvoices = db.salesInvoices.filter(i =>
    i.channel === 'export' && i.currency === 'USD' && i.status === 'posted' && !i.exportShipmentId
  );
  const selectedInvoice = db.salesInvoices.find(i => i.id === salesInvoiceId);

  const usdBanks = db.bankAccounts.filter(b => b.currency === 'USD');

  const handleSelectInvoice = (invoiceId: string) => {
    setSalesInvoiceId(invoiceId);
    const inv = db.salesInvoices.find(i => i.id === invoiceId);
    if (!inv) return;
    // F12: revenue / FX / product cost are DERIVED from the posted invoice.
    setCustomerId(inv.customerId);
    setUsdRevenue(inv.totalAmount);
    setExchangeRate(inv.exchangeRate);
    setProductCost(inv.cogsTotal);
  };

  const handleSaveShipment = () => {
    if (!customerId) {
      alert('يرجى اختيار عميل التصدير');
      return;
    }

    const res = WorkflowService.createExportShipment({
      customerId,
      shipmentDate,
      portOfOrigin,
      destinationPort,
      containerNumber: containerNumber.trim() || undefined,
      usdRevenue: Number(usdRevenue),
      exchangeRate: Number(exchangeRate),
      productCost: Number(productCost),
      shippingCost: Number(shippingCost),
      portCosts: Number(portCosts),
      customsCost: Number(customsCost),
      otherExportCosts: Number(otherCosts),
      salesInvoiceId: salesInvoiceId || undefined,
    });

    if (!res.success) {
      alert(res.error || 'خطأ في تسجيل شحنة التصدير');
      return;
    }

    setShowAddModal(false);
    setSalesInvoiceId('');
  };

  const handleSaveCollection = () => {
    if (!showCollectModal) return;
    const res = WorkflowService.recordExportCollection({
      shipmentId: showCollectModal.id,
      amountUsd: Number(collectUsd),
      actualExchangeRate: Number(collectRate),
      bankAccountId: collectBankId || undefined,
      date: collectDate,
      userId: 'usr-admin',
      userName: 'المشرف العام (Admin)',
    });
    if (!res.success) {
      alert(res.error || 'خطأ في تسجيل تحصيل التصدير');
      return;
    }
    setShowCollectModal(null);
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-black text-slate-900">إدارة التصدير والشحنات الخارجية (Export)</h2>
          <p className="text-xs text-slate-500 mt-1">
            متابعة شحنات التصدير بالدولار USD، فروق الصرف بالجنيه EGP، تكاليف الموانئ والجمارك، وربحية الشحنات
          </p>
        </div>

        <button
          onClick={() => {
            if (exportCustomers.length > 0) setCustomerId(exportCustomers[0].id);
            setExchangeRate(FxRateCheckService.defaultUsdRateForDate(shipmentDate, db.company.currentUsdExchangeRate).rate);
            setShowAddModal(true);
          }}
          className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md transition"
        >
          <Plus className="w-4 h-4" />
          <span>تسجيل شحنة تصدير جديدة</span>
        </button>
      </div>

      {/* Summary KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-xs flex items-center justify-between">
          <div>
            <span className="text-xs font-semibold text-slate-500">إجمالي إيراد التصدير (USD)</span>
            <div className="text-xl font-black text-slate-900 font-mono mt-1">
              ${db.exportShipments.reduce((s, sh) => s + sh.usdRevenue, 0).toLocaleString('en-US')}
            </div>
            <div className="text-[11px] text-emerald-600 font-semibold mt-1">
              ما يعادل {db.exportShipments.reduce((s, sh) => s + sh.egpValue, 0).toLocaleString('ar-EG')} ج.م
            </div>
          </div>
          <div className="w-12 h-12 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center">
            <DollarSign className="w-6 h-6" />
          </div>
        </div>

        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-xs flex items-center justify-between">
          <div>
            <span className="text-xs font-semibold text-slate-500">تكاليف الشحن والموانئ والتخليص</span>
            <div className="text-xl font-black text-slate-900 font-mono mt-1">
              {db.exportShipments.reduce((s, sh) => s + (sh.shippingCost + sh.portCosts + sh.customsCost), 0).toLocaleString('ar-EG')} ج.م
            </div>
            <div className="text-[11px] text-slate-400 mt-1">نولون ومصاريف موانئ</div>
          </div>
          <div className="w-12 h-12 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center">
            <Anchor className="w-6 h-6" />
          </div>
        </div>

        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-xs flex items-center justify-between">
          <div>
            <span className="text-xs font-semibold text-slate-500">صافي ربحية شحنات التصدير</span>
            <div className="text-xl font-black text-emerald-700 font-mono mt-1">
              {db.exportShipments.reduce((s, sh) => s + sh.netProfitEGP, 0).toLocaleString('ar-EG')} ج.م
            </div>
            <div className="text-[11px] text-indigo-600 font-semibold mt-1">
              بعد خصم تكلفة المنتج ومصاريف الشحن
            </div>
          </div>
          <div className="w-12 h-12 rounded-xl bg-teal-50 text-teal-600 flex items-center justify-center">
            <TrendingUp className="w-6 h-6" />
          </div>
        </div>
      </div>

      {/* Shipments Table */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
        <div className="p-4 bg-slate-50 border-b border-slate-200">
          <h3 className="font-bold text-xs text-slate-800">جدول شحنات التصدير وتحليل ربحية كل شحنة</h3>
        </div>

        <table className="w-full text-right text-xs">
          <thead className="bg-slate-100 text-slate-700 font-bold">
            <tr>
              <th className="p-3.5">رقم الشحنة</th>
              <th className="p-3.5">العميل المستورد</th>
              <th className="p-3.5">ميناء الوصول</th>
              <th className="p-3.5 text-center">فاتورة التصدير</th>
              <th className="p-3.5 text-center">الإيراد ($)</th>
              <th className="p-3.5 text-center">سعر الصرف</th>
              <th className="p-3.5 text-center">القيمة بالمصري</th>
              <th className="p-3.5 text-center">صافي الربح (ج.م)</th>
              <th className="p-3.5 text-center">هامش الربح %</th>
              <th className="p-3.5 text-center">المحصّل ($)</th>
              <th className="p-3.5 text-center">الحالة</th>
              <th className="p-3.5 text-center">تحصيل</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 font-mono">
            {db.exportShipments.length === 0 ? (                <tr>
                  <td colSpan={11} className="py-12 text-center text-slate-400 font-sans">
                    لا توجد شحنات تصدير مسجلة حالياً
                  </td>
                </tr>
            ) : (
              db.exportShipments.map(shp => {
                const cust = db.customers.find(c => c.id === shp.customerId);
                return (
                  <tr key={shp.id} className="hover:bg-slate-50">
                    <td className="p-3.5 font-bold text-slate-900">{shp.shipmentNumber}</td>
                    <td className="p-3.5 font-sans font-bold text-slate-800">{cust?.name}</td>
                    <td className="p-3.5 font-sans text-slate-600">{shp.destinationPort}</td>
                    <td className="p-3.5 text-center font-black text-emerald-700">
                      ${shp.usdRevenue.toLocaleString('en-US')}
                    </td>
                    <td className="p-3.5 text-center text-slate-600">{shp.exchangeRate.toFixed(2)}</td>
                    <td className="p-3.5 text-center font-bold text-slate-900">
                      {shp.egpValue.toLocaleString('ar-EG')}
                    </td>
                    <td className="p-3.5 text-center font-black text-emerald-700">
                      {shp.netProfitEGP.toLocaleString('ar-EG')}
                    </td>
                    <td className="p-3.5 text-center font-bold text-indigo-700">
                      {shp.profitMarginPercent.toFixed(1)}%
                    </td>
                    <td className="p-3.5 text-center font-sans font-mono text-[10px] text-slate-500">
                      {shp.salesInvoiceId
                        ? db.salesInvoices.find(i => i.id === shp.salesInvoiceId)?.invoiceNumber || '-'
                        : 'يدوية'}
                    </td>
                    <td className="p-3.5 text-center font-mono font-bold text-slate-700">
                      ${(shp.collectedUsd || 0).toLocaleString('en-US')}
                      <span className="text-slate-400"> / {shp.usdRevenue.toLocaleString('en-US')}</span>
                    </td>
                    <td className="p-3.5 text-center font-sans">
                      <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${
                        shp.collectionStatus === 'collected'
                          ? 'bg-emerald-100 text-emerald-800'
                          : shp.collectionStatus === 'partially_collected'
                            ? 'bg-amber-100 text-amber-800'
                            : 'bg-slate-200 text-slate-700'
                      }`}>
                        {shp.collectionStatus === 'collected' ? 'محصّلة بالكامل' : shp.collectionStatus === 'partially_collected' ? 'تحصيل جزئي' : 'لم تُحصّل'}
                      </span>
                    </td>
                    <td className="p-3.5 text-center font-sans">
                      <div className="flex items-center justify-center gap-1.5">
                        <button
                          onClick={() => {
                            setShowCollectModal(shp);
                            setCollectUsd(Number((shp.usdRevenue - (shp.collectedUsd || 0)).toFixed(2)));
                            setCollectRate(db.company.currentUsdExchangeRate);
                            setCollectBankId(usdBanks[0]?.id || '');
                            setCollectDate(new Date().toISOString().split('T')[0]);
                          }}
                          disabled={!canCollect || shp.collectionStatus === 'collected'}
                          title={shp.collectionStatus === 'collected' ? 'تم تحصيل كامل قيمة الشحنة' : 'تسجيل تحصيل دولار من العميل'}
                          className="px-2 py-1 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 font-bold rounded-lg text-xs border border-emerald-200 disabled:opacity-40"
                        >
                          <Banknote className="w-3 h-3 inline" /> تحصيل
                        </button>
                        {shp.salesInvoiceId && (
                          <span
                            className="text-[10px] px-2 py-0.5 rounded-full font-bold bg-indigo-50 text-indigo-700"
                            title={`مرتبطة بفاتورة التصدير ${db.salesInvoices.find(i => i.id === shp.salesInvoiceId)?.invoiceNumber || ''}`}
                          >
                            <Link2 className="w-3 h-3 inline" /> مرتبطة بفاتورة
                          </span>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Add Shipment Modal */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-xl p-6 text-right space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">تسجيل شحنة تصدير وتكاليف لوجستية</h3>
              <button onClick={() => setShowAddModal(false)} className="text-slate-400 hover:text-white">✕</button>
            </div>

            <div className="space-y-3">
              {/* F12: link the shipment to the originating posted export sales invoice */}
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  فاتورة البيع بالتصدير المرتبطة (تُحسب الإيراد والتكلفة وسعر الصرف تلقائياً منها)
                </label>
                <select
                  value={salesInvoiceId}
                  onChange={(e) => handleSelectInvoice(e.target.value)}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                >
                  <option value="">— بدون ربط (إدخال يدوي) —</option>
                  {linkableInvoices.map(inv => (
                    <option key={inv.id} value={inv.id}>
                      {inv.invoiceNumber} — {db.customers.find(c => c.id === inv.customerId)?.name || ''} — ${inv.totalAmount.toLocaleString('en-US')} @ {inv.exchangeRate}
                    </option>
                  ))}
                </select>
                {selectedInvoice ? (
                  <div className="mt-2 p-2.5 rounded-xl bg-indigo-50 border border-indigo-200 text-[11px] text-indigo-900 space-y-1">
                    <div>إيراد الفاتورة: <span className="font-mono font-bold">${selectedInvoice.totalAmount.toLocaleString('en-US')}</span> — بقيمة <span className="font-mono font-bold">{selectedInvoice.totalAmountEGP.toLocaleString('ar-EG')} ج.م</span></div>
                    <div>سعر الصرف بالفاتورة: <span className="font-mono font-bold">{selectedInvoice.exchangeRate}</span> — تكلفة البضاعة المسجلة بالمحاسبة (5102): <span className="font-mono font-bold">{selectedInvoice.cogsTotal.toLocaleString('ar-EG')} ج.م</span></div>
                    <div>قيود الإيراد (4103) والمديونية (1106) وتكلفة البضاعة (5102) وحركة مستودع التصدير WH-03 مرحّلة بالفعل بالفاتورة — لا تُرحّل مرة ثانية.</div>
                  </div>
                ) : (
                  <p className="mt-1 text-[11px] text-slate-500">
                    إن لم تربط بفاتورة، لن تُرحّل قيود الإيراد والتكلفة — استخدم فاتورة بيع قناة التصدير أولاً.
                  </p>
                )}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">عميل التصدير</label>
                  <select
                    value={customerId}
                    onChange={(e) => setCustomerId(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                  >
                    {exportCustomers.map(c => (
                      <option key={c.id} value={c.id}>{c.name}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">رقم الحاوية (Container)</label>
                  <input
                    type="text"
                    placeholder="مثال: MSCU-19283-0"
                    value={containerNumber}
                    onChange={(e) => setContainerNumber(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">ميناء الشحن (مصر)</label>
                  <input
                    type="text"
                    value={portOfOrigin}
                    onChange={(e) => setPortOfOrigin(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">ميناء الوصول الخارجي</label>
                  <input
                    type="text"
                    value={destinationPort}
                    onChange={(e) => setDestinationPort(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">قيمة المبيعات بالدولار ($)</label>
                  <input
                    type="number"
                    value={usdRevenue}
                    onChange={(e) => setUsdRevenue(Number(e.target.value))}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono font-bold"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">سعر الصرف اليدوي (ج.م / $)</label>
                  <input
                    type="number"
                    step="0.01"
                    value={exchangeRate}
                    onChange={(e) => setExchangeRate(Number(e.target.value))}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono font-bold"
                  />
                  <p className="text-[10px] text-slate-500 mt-1">
                    إعداد الشركة: {db.company.currentUsdExchangeRate} · الرسمي بتاريخ الشحنة: {FxRateCheckService.defaultUsdRateForDate(shipmentDate, db.company.currentUsdExchangeRate).officialRate ?? '—'}
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2 border-t border-slate-100">
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 mb-1">تكلفة المنتج التام</label>
                  <input
                    type="number"
                    value={productCost}
                    disabled={Boolean(selectedInvoice)}
                    onChange={(e) => setProductCost(Number(e.target.value))}
                    title={selectedInvoice ? 'مشتقة تلقائيًا من فاتورة التصدير (تكلفة المبيعات الفعلية)' : 'أدخل التكلفة يدويًا عند عدم ربط فاتورة'}
                    className={`w-full p-1.5 rounded-lg border text-xs font-mono ${selectedInvoice ? 'border-emerald-300 bg-emerald-50 text-emerald-800' : 'border-slate-300'}`}
                  />
                  {selectedInvoice && (
                    <p className="mt-0.5 text-[10px] text-emerald-700 font-bold">
                      مشتقة تلقائيًا من الفاتورة المرتبطة (لا تُعاد إدخالها)
                    </p>
                  )}
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 mb-1">نولون الشحن البحري</label>
                  <input
                    type="number"
                    value={shippingCost}
                    onChange={(e) => setShippingCost(Number(e.target.value))}
                    className="w-full p-1.5 rounded-lg border border-slate-300 text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 mb-1">رسوم موانئ وأرضيات</label>
                  <input
                    type="number"
                    value={portCosts}
                    onChange={(e) => setPortCosts(Number(e.target.value))}
                    className="w-full p-1.5 rounded-lg border border-slate-300 text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 mb-1">تخليص جمركي</label>
                  <input
                    type="number"
                    value={customsCost}
                    onChange={(e) => setCustomsCost(Number(e.target.value))}
                    className="w-full p-1.5 rounded-lg border border-slate-300 text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 mb-1">تكاليف أخرى</label>
                  <input
                    type="number"
                    value={otherCosts}
                    onChange={(e) => setOtherCosts(Number(e.target.value))}
                    className="w-full p-1.5 rounded-lg border border-slate-300 text-xs font-mono"
                  />
                </div>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button
                onClick={() => setShowAddModal(false)}
                className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs"
              >
                إلغاء
              </button>
              <button
                onClick={handleSaveShipment}
                className="px-5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md"
              >
                حفظ الشحنة واحتساب الربحية
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Export collection modal (F12) */}
      {/* YZ-68 (بند 14/د) — عروض أسعار التصدير وتحويلها لأوامر إنتاج */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
        <div className="p-4 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="font-bold text-xs text-slate-800">عروض أسعار التصدير</h3>
            <p className="text-[11px] text-slate-500">الاتفاق بالدولار قبل الشحن، ولما العميل يوافق بيتحول لأمر إنتاج لكل بند على المخزن التام التصديري.</p>
          </div>
          <button onClick={() => { setShowQuoteModal(true); setQuoteErr(null); }} className="flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold bg-slate-900 text-white hover:bg-slate-800">
            <Plus className="w-3.5 h-3.5" />
            عرض سعر جديد
          </button>
        </div>

        {quoteMsg && <div className="m-3 rounded-xl bg-emerald-50 border border-emerald-300 px-3 py-2 text-[11px] font-bold text-emerald-800">{quoteMsg}</div>}
        {quoteErr && <div className="m-3 rounded-xl bg-rose-50 border border-rose-300 px-3 py-2 text-[11px] font-bold text-rose-800">{quoteErr}</div>}

        <table className="w-full text-right text-[11px]">
          <thead className="bg-slate-100 text-slate-700 font-bold">
            <tr>
              <th className="p-2.5">العرض</th>
              <th className="p-2.5 text-center">التاريخ</th>
              <th className="p-2.5">العميل</th>
              <th className="p-2.5 text-center">صالح حتى</th>
              <th className="p-2.5 text-center">البنود</th>
              <th className="p-2.5 text-center">الإجمالي ($)</th>
              <th className="p-2.5 text-center">سعر الصرف</th>
              <th className="p-2.5 text-center">الحالة</th>
              <th className="p-2.5 text-center">أوامر الإنتاج</th>
              <th className="p-2.5 text-center">إجراء</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {quotations.length === 0 && (
              <tr><td colSpan={10} className="p-6 text-center text-slate-500">مفيش عروض أسعار تصدير مسجلة</td></tr>
            )}
            {quotations.map(q => (
              <tr key={q.id} className="hover:bg-slate-50">
                <td className="p-2.5 font-mono font-bold text-slate-900">{q.quotationNumber}</td>
                <td className="p-2.5 text-center font-mono text-slate-600">{q.date}</td>
                <td className="p-2.5 text-slate-800">{q.customerName}</td>
                <td className="p-2.5 text-center font-mono text-slate-600">{q.validUntil}</td>
                <td className="p-2.5 text-center font-mono">{q.lines.length}</td>
                <td className="p-2.5 text-center font-mono font-bold">{q.totalUsd.toLocaleString('ar-EG')}</td>
                <td className="p-2.5 text-center font-mono">{q.exchangeRate}</td>
                <td className="p-2.5 text-center">
                  <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${
                    q.status === 'converted' ? 'bg-emerald-50 text-emerald-700'
                    : q.status === 'accepted' ? 'bg-blue-50 text-blue-700'
                    : q.status === 'rejected' ? 'bg-rose-50 text-rose-700'
                    : 'bg-amber-50 text-amber-800'}`}>
                    {ExportQuotationService.statusLabel(q.status)}
                  </span>
                </td>
                <td className="p-2.5 text-center font-mono text-[10px] text-slate-600">
                  {(q.productionOrders || []).map(o => o.orderNumber).join(' / ') || '—'}
                </td>
                <td className="p-2.5 text-center">
                  <div className="flex items-center justify-center gap-1">
                    {q.status === 'draft' && (
                      <button onClick={() => handleQuoteStatus(q, 'sent')} className="px-2 py-1 rounded-lg bg-slate-100 text-slate-700 border border-slate-300 font-bold text-[10px]">إرسال للعميل</button>
                    )}
                    {(q.status === 'draft' || q.status === 'sent') && (
                      <button onClick={() => handleQuoteStatus(q, 'accepted')} className="px-2 py-1 rounded-lg bg-blue-50 text-blue-800 border border-blue-300 font-bold text-[10px]">قبول العميل</button>
                    )}
                    {(q.status === 'draft' || q.status === 'sent') && (
                      <button onClick={() => handleQuoteStatus(q, 'rejected')} className="px-2 py-1 rounded-lg bg-rose-50 text-rose-700 border border-rose-300 font-bold text-[10px]">رفض</button>
                    )}
                    {q.status !== 'converted' && q.status !== 'rejected' && (
                      <button onClick={() => { setConvertQuote(q); setConvertDate(new Date(Date.now() + 14 * 86400000).toISOString().split('T')[0]); setQuoteErr(null); }}
                        className="px-2 py-1 rounded-lg bg-emerald-50 text-emerald-800 border border-emerald-300 font-bold text-[10px]">تحويل لأمر إنتاج</button>
                    )}
                    {q.status === 'converted' && <span className="text-slate-300">—</span>}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        {quotations.some(q => (q.lines || []).length > 0) && (
          <div className="border-t border-slate-200 p-3 space-y-1">
            <span className="text-[11px] font-bold text-slate-700">بنود العروض</span>
            {quotations.slice(0, 5).map(q => (
              <div key={q.id} className="flex flex-wrap items-center gap-2 rounded-lg bg-slate-50 border border-slate-200 px-2.5 py-1.5 text-[11px] text-slate-700">
                <span className="font-mono font-bold text-slate-600">{q.quotationNumber}</span>
                {q.lines.map(l => (
                  <span key={l.id} className="font-mono">{l.itemName} × {l.quantity} @ {l.unitPriceUsd}$</span>
                ))}
                <span className="font-bold">{q.totalUsd.toLocaleString('ar-EG')}$</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Quotation create dialog */}
      {showQuoteModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-2xl p-6 space-y-3 text-right max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">عرض سعر تصدير جديد</h3>
              <button onClick={() => setShowQuoteModal(false)} className="text-slate-400 hover:text-slate-600">✕</button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">عميل التصدير</label>
                <select value={quoteCustomerId} onChange={e => setQuoteCustomerId(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs">
                  <option value="">— اختر —</option>
                  {exportCustomers.map(c => <option key={c.id} value={c.id}>{c.code} — {c.name}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">سعر الصرف (ج.م/دولار)</label>
                <input type="number" step="0.01" value={quoteRate} onChange={e => setQuoteRate(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono font-bold" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">تاريخ العرض</label>
                <input type="date" value={quoteDate} onChange={e => setQuoteDate(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono" />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">صالح حتى</label>
                <input type="date" value={quoteValidUntil} onChange={e => setQuoteValidUntil(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono" />
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-slate-700">بنود العرض (بالدولار)</span>
                <button onClick={() => setQuoteLines([...quoteLines, { itemId: '', quantity: '1', unitPriceUsd: '' }])} className="text-[11px] font-bold text-blue-700">+ بند</button>
              </div>
              {quoteLines.map((l, idx) => {
                const item = db.items.find(i => i.id === l.itemId);
                return (
                  <div key={idx} className="grid grid-cols-12 gap-1.5 items-center">
                    <select value={l.itemId} onChange={e => {
                      const itemId = e.target.value;
                      const it = db.items.find(i => i.id === itemId);
                      setQuoteLines(quoteLines.map((x, i) => i === idx ? { ...x, itemId, unitPriceUsd: it && Number(it.sellingPriceExportUSD) > 0 ? String(it.sellingPriceExportUSD) : x.unitPriceUsd } : x));
                    }} className="col-span-6 p-1.5 rounded-lg border border-slate-300 text-[11px]">
                      <option value="">— المنتج —</option>
                      {db.items.map(i => <option key={i.id} value={i.id}>{i.code} — {i.nameAr}</option>)}
                    </select>
                    <input type="number" value={l.quantity} placeholder="الكمية" onChange={e => setQuoteLines(quoteLines.map((x, i) => i === idx ? { ...x, quantity: e.target.value } : x))} className="col-span-2 p-1.5 rounded-lg border border-slate-300 text-[11px] font-mono text-center" />
                    <input type="number" step="0.01" value={l.unitPriceUsd} placeholder="سعر $" onChange={e => setQuoteLines(quoteLines.map((x, i) => i === idx ? { ...x, unitPriceUsd: e.target.value } : x))} className="col-span-2 p-1.5 rounded-lg border border-slate-300 text-[11px] font-mono text-center" />
                    <span className="col-span-1 text-[10px] font-mono text-slate-600 text-center">{((Number(l.quantity) || 0) * (Number(l.unitPriceUsd) || 0)).toLocaleString('ar-EG')}$</span>
                    <button onClick={() => setQuoteLines(quoteLines.length > 1 ? quoteLines.filter((_, i) => i !== idx) : quoteLines)} className="col-span-1 text-rose-600 text-xs font-bold">✕</button>
                  </div>
                );
              })}
              <div className="text-[11px] font-bold text-slate-800 text-left">
                الإجمالي: {quoteLines.reduce((s2, l) => s2 + (Number(l.quantity) || 0) * (Number(l.unitPriceUsd) || 0), 0).toLocaleString('ar-EG')}$
                {' '}= {(quoteLines.reduce((s2, l) => s2 + (Number(l.quantity) || 0) * (Number(l.unitPriceUsd) || 0), 0) * (Number(quoteRate) || 0)).toLocaleString('ar-EG')} ج.م
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">ملاحظات</label>
              <input type="text" value={quoteNotes} onChange={e => setQuoteNotes(e.target.value)} placeholder="شروط الشحن أو الدفع" className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs" />
            </div>
            {quoteErr && <div className="rounded-xl bg-rose-50 border border-rose-300 px-3 py-2 text-xs font-bold text-rose-800">{quoteErr}</div>}
            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button onClick={() => setShowQuoteModal(false)} className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs">إلغاء</button>
              <button onClick={handleSaveQuote} className="px-5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md">حفظ العرض</button>
            </div>
          </div>
        </div>
      )}

      {/* Quotation → production order dialog */}
      {convertQuote && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md p-6 space-y-3 text-right">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">تحويل {convertQuote.quotationNumber} لأوامر إنتاج</h3>
              <button onClick={() => setConvertQuote(null)} className="text-slate-400 hover:text-slate-600">✕</button>
            </div>
            <p className="text-[11px] text-slate-600">{convertQuote.customerName} — {convertQuote.lines.length} بند، إجمالي {convertQuote.totalUsd.toLocaleString('ar-EG')}$. هيتفتح أمر إنتاج لكل بند على المخزن التام التصديري.</p>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">تاريخ التسليم المتوقع</label>
              <input type="date" value={convertDate} onChange={e => setConvertDate(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono" />
            </div>
            {quoteErr && <div className="rounded-xl bg-rose-50 border border-rose-300 px-3 py-2 text-xs font-bold text-rose-800">{quoteErr}</div>}
            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button onClick={() => setConvertQuote(null)} className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs">إلغاء</button>
              <button onClick={handleConvertQuote} className="px-5 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-xs shadow-md">فتح أوامر الإنتاج</button>
            </div>
          </div>
        </div>
      )}

      {/* YZ-68 — دفعات مقدمة من عملاء التصدير (2106) */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
        <div className="p-4 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="font-bold text-xs text-slate-800">دفعات مقدمة من عملاء التصدير (2106)</h3>
            <p className="text-[11px] text-slate-500">دولارات وصلت قبل الفاتورة بتتحجز في 2106، وبتتطبق على فاتورة التصدير وقت ما تترحّل — وفرق سعر الصرف بيرحّل ربح/خسارة عملة.</p>
          </div>
          <button onClick={() => { setShowAdvanceModal(true); setAdvErr(null); }} className="flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold bg-slate-900 text-white hover:bg-slate-800">
            <Plus className="w-3.5 h-3.5" />
            دفعة مقدمة
          </button>
        </div>

        {advMsg && <div className="m-3 rounded-xl bg-emerald-50 border border-emerald-300 px-3 py-2 text-[11px] font-bold text-emerald-800">{advMsg}</div>}
        {advErr && <div className="m-3 rounded-xl bg-rose-50 border border-rose-300 px-3 py-2 text-[11px] font-bold text-rose-800">{advErr}</div>}

        <table className="w-full text-right text-[11px]">
          <thead className="bg-slate-100 text-slate-700 font-bold">
            <tr>
              <th className="p-2.5">الدفعة</th>
              <th className="p-2.5 text-center">التاريخ</th>
              <th className="p-2.5">العميل</th>
              <th className="p-2.5 text-center">المبلغ ($)</th>
              <th className="p-2.5 text-center">سعر الصرف</th>
              <th className="p-2.5 text-center">القيمة (ج.م)</th>
              <th className="p-2.5 text-center">مطبَّق ($)</th>
              <th className="p-2.5 text-center">متبقي ($)</th>
              <th className="p-2.5 text-center">الحالة</th>
              <th className="p-2.5 text-center">إجراء</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {advances.length === 0 && (
              <tr><td colSpan={10} className="p-6 text-center text-slate-500">مفيش دفعات مقدمة مسجلة</td></tr>
            )}
            {advances.map(a => (
              <tr key={a.id} className="hover:bg-slate-50">
                <td className="p-2.5 font-mono font-bold text-slate-900">{a.advanceNumber}</td>
                <td className="p-2.5 text-center font-mono text-slate-600">{a.date}</td>
                <td className="p-2.5 text-slate-800">{a.customerName}</td>
                <td className="p-2.5 text-center font-mono">{a.amountUsd.toLocaleString('ar-EG')}</td>
                <td className="p-2.5 text-center font-mono">{a.exchangeRate}</td>
                <td className="p-2.5 text-center font-mono">{a.amountEgp.toLocaleString('ar-EG')}</td>
                <td className="p-2.5 text-center font-mono">{a.appliedUsd.toLocaleString('ar-EG')}</td>
                <td className="p-2.5 text-center font-mono font-black text-amber-700">{a.remainingUsd.toLocaleString('ar-EG')}</td>
                <td className="p-2.5 text-center">
                  <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${a.status === 'applied' ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-800'}`}>
                    {a.status === 'applied' ? 'مطبقة بالكامل' : 'مفتوحة'}
                  </span>
                </td>
                <td className="p-2.5 text-center">
                  {a.remainingUsd > 0.0001 ? (
                    <button onClick={() => { setApplyAdvance(a); setApplyUsd(String(a.remainingUsd)); setApplyDate(new Date().toISOString().split('T')[0]); setApplyInvoiceId(''); setAdvErr(null); }}
                      className="px-2 py-1 rounded-lg bg-emerald-50 text-emerald-800 border border-emerald-300 font-bold text-[10px]">تطبيق على فاتورة</button>
                  ) : <span className="text-slate-300">—</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        {advances.some(a => (a.applications || []).length > 0) && (
          <div className="border-t border-slate-200 p-3 space-y-1">
            <span className="text-[11px] font-bold text-slate-700">تطبيقات الدفعات</span>
            {advances.flatMap(a => (a.applications || []).map(ap => ({ a, ap }))).slice(0, 10).map(({ a, ap }) => (
              <div key={ap.id} className="flex flex-wrap items-center gap-2 rounded-lg bg-slate-50 border border-slate-200 px-2.5 py-1.5 text-[11px] text-slate-700">
                <span className="font-mono text-slate-500">{ap.date}</span>
                <span className="font-bold">{a.advanceNumber}</span>
                <span>←</span>
                <span className="font-mono">{ap.invoiceNumber}</span>
                <span className="font-mono font-bold">{ap.amountUsd.toLocaleString('ar-EG')}$</span>
                <span className={ap.fxDifference >= 0 ? 'text-emerald-800' : 'text-rose-700'}>فرق صرف {ap.fxDifference.toLocaleString('ar-EG')} ج.م</span>
                <span className="font-mono text-slate-400">{ap.journalEntryNumber}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* YZ-68 (بند 14/هـ) — تقرير الدفعات المفتوحة للتصدير */}
      {(() => {
        const report = ExportOpenPaymentsService.build();
        if (report.customers.length === 0 && report.advances.length === 0) return null;
        return (
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
            <div className="p-4 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="font-bold text-xs text-slate-800">الدفعات المفتوحة للتصدير</h3>
                <p className="text-[11px] text-slate-500">المتبقي على فواتير التصدير المرحّلة والدفعات المقدمة المفتوحة لكل عميل، وأعمار المديونية — من المستندات المرحّلة بس، مطابق لـ 1106 و2106.</p>
              </div>
              <span className="text-[11px] font-mono text-slate-500">حتى {report.asOf}</span>
            </div>
            <table className="w-full text-right text-[11px]">
              <thead className="bg-slate-100 text-slate-700 font-bold">
                <tr>
                  <th className="p-2.5">العميل</th>
                  <th className="p-2.5 text-center">فواتير مفتوحة ($)</th>
                  <th className="p-2.5 text-center">دفعات مقدمة ($)</th>
                  <th className="p-2.5 text-center">صافي المديونية ($)</th>
                  <th className="p-2.5 text-center">صافي (ج.م)</th>
                  <th className="p-2.5 text-center">0-30</th>
                  <th className="p-2.5 text-center">31-60</th>
                  <th className="p-2.5 text-center">61-90</th>
                  <th className="p-2.5 text-center">أكثر من 90</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {report.customers.map(c => (
                  <tr key={c.customerId} className="hover:bg-slate-50">
                    <td className="p-2.5 text-slate-800 font-bold">{c.customerName}</td>
                    <td className="p-2.5 text-center font-mono">{c.invoicesUsd.toLocaleString('ar-EG')}</td>
                    <td className="p-2.5 text-center font-mono text-blue-700">{c.advancesUsd.toLocaleString('ar-EG')}</td>
                    <td className={`p-2.5 text-center font-mono font-black ${c.netUsd > 0 ? 'text-amber-700' : 'text-emerald-700'}`}>{c.netUsd.toLocaleString('ar-EG')}</td>
                    <td className="p-2.5 text-center font-mono">{c.netEgp.toLocaleString('ar-EG')}</td>
                    <td className="p-2.5 text-center font-mono text-slate-600">{c.age0to30 ? c.age0to30.toLocaleString('ar-EG') : '—'}</td>
                    <td className="p-2.5 text-center font-mono text-slate-600">{c.age31to60 ? c.age31to60.toLocaleString('ar-EG') : '—'}</td>
                    <td className="p-2.5 text-center font-mono text-slate-600">{c.age61to90 ? c.age61to90.toLocaleString('ar-EG') : '—'}</td>
                    <td className={`p-2.5 text-center font-mono ${c.ageOver90 ? 'text-rose-700 font-bold' : 'text-slate-600'}`}>{c.ageOver90 ? c.ageOver90.toLocaleString('ar-EG') : '—'}</td>
                  </tr>
                ))}
                <tr className="bg-slate-50 font-bold">
                  <td className="p-2.5 text-slate-900">الإجمالي</td>
                  <td className="p-2.5 text-center font-mono">{report.totals.invoicesUsd.toLocaleString('ar-EG')}</td>
                  <td className="p-2.5 text-center font-mono text-blue-700">{report.totals.advancesUsd.toLocaleString('ar-EG')}</td>
                  <td className="p-2.5 text-center font-mono text-amber-800">{report.totals.netUsd.toLocaleString('ar-EG')}</td>
                  <td className="p-2.5 text-center font-mono">{report.totals.netEgp.toLocaleString('ar-EG')}</td>
                  <td className="p-2.5 text-center font-mono">{report.totals.age0to30.toLocaleString('ar-EG')}</td>
                  <td className="p-2.5 text-center font-mono">{report.totals.age31to60.toLocaleString('ar-EG')}</td>
                  <td className="p-2.5 text-center font-mono">{report.totals.age61to90.toLocaleString('ar-EG')}</td>
                  <td className="p-2.5 text-center font-mono text-rose-700">{report.totals.ageOver90.toLocaleString('ar-EG')}</td>
                </tr>
              </tbody>
            </table>

            {report.invoices.length > 0 && (
              <div className="border-t border-slate-200 p-3 space-y-1">
                <span className="text-[11px] font-bold text-slate-700">الفواتير المفتوحة</span>
                <table className="w-full text-right text-[11px]">
                  <thead className="text-slate-500 font-bold">
                    <tr>
                      <th className="p-1.5">الفاتورة</th>
                      <th className="p-1.5 text-center">التاريخ</th>
                      <th className="p-1.5 text-center">أيام</th>
                      <th className="p-1.5 text-center">الإجمالي ($)</th>
                      <th className="p-1.5 text-center">محصّل ($)</th>
                      <th className="p-1.5 text-center">دفعات مقدمة ($)</th>
                      <th className="p-1.5 text-center">المتبقي ($)</th>
                      <th className="p-1.5 text-center">المتبقي (ج.م)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {report.invoices.map(i => (
                      <tr key={i.invoiceId}>
                        <td className="p-1.5 font-mono font-bold text-slate-800">{i.invoiceNumber}</td>
                        <td className="p-1.5 text-center font-mono text-slate-600">{i.date}</td>
                        <td className={`p-1.5 text-center font-mono ${i.daysOpen > 90 ? 'text-rose-700 font-bold' : 'text-slate-600'}`}>{i.daysOpen}</td>
                        <td className="p-1.5 text-center font-mono">{i.totalUsd.toLocaleString('ar-EG')}</td>
                        <td className="p-1.5 text-center font-mono">{i.collectedUsd.toLocaleString('ar-EG')}</td>
                        <td className="p-1.5 text-center font-mono">{i.advancesUsd.toLocaleString('ar-EG')}</td>
                        <td className="p-1.5 text-center font-mono font-bold text-amber-700">{i.remainingUsd.toLocaleString('ar-EG')}</td>
                        <td className="p-1.5 text-center font-mono">{i.remainingEgp.toLocaleString('ar-EG')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        );
      })()}

      {/* Advance record dialog */}
      {showAdvanceModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md p-6 space-y-3 text-right">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">تسجيل دفعة مقدمة من عميل تصدير</h3>
              <button onClick={() => setShowAdvanceModal(false)} className="text-slate-400 hover:text-slate-600">✕</button>
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">عميل التصدير</label>
              <select value={advCustomerId} onChange={e => setAdvCustomerId(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs">
                <option value="">— اختر —</option>
                {exportCustomers.map(c => <option key={c.id} value={c.id}>{c.code} — {c.name}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                عرض السعر/الأوردر {advCustomerQuotes.length > 0 && <span className="text-rose-700">(إلزامي — العميل عنده عرض مفتوح)</span>}
              </label>
              <select value={advQuotationId} onChange={e => setAdvQuotationId(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs">
                <option value="">{advCustomerQuotes.length > 0 ? '— اختر العرض —' : '— على العميل مباشرة (مفيش عرض مفتوح) —'}</option>
                {advCustomerQuotes.map(q => <option key={q.id} value={q.id}>{q.quotationNumber} — {q.totalUsd.toLocaleString('ar-EG')}$ ({ExportQuotationService.statusLabel(q.status)})</option>)}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">التاريخ</label>
                <input type="date" value={advDate} onChange={e => setAdvDate(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono" />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">المبلغ (دولار)</label>
                <input type="number" value={advUsd} onChange={e => setAdvUsd(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono font-bold" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">سعر الصرف (ج.م/دولار)</label>
                <input type="number" step="0.01" value={advRate} onChange={e => setAdvRate(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono font-bold" />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">التحصيل في</label>
                <select value={advMethod} onChange={e => setAdvMethod(e.target.value as 'bank' | 'cash')} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs">
                  <option value="bank">بنك دولاري</option>
                  <option value="cash">خزينة الدولار (1117)</option>
                </select>
              </div>
            </div>
            {advMethod === 'bank' && (
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">الحساب البنكي</label>
                <select value={advBankId} onChange={e => setAdvBankId(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs">
                  <option value="">— الافتراضي (أول حساب دولاري) —</option>
                  {usdBanks.map(b => <option key={b.id} value={b.id}>{b.bankName} ({b.accountNumber})</option>)}
                </select>
              </div>
            )}
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">البيان</label>
              <input type="text" value={advDesc} onChange={e => setAdvDesc(e.target.value)} placeholder="مثال: دفعة مقدمة قبل الشحن" className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs" />
            </div>
            {advErr && <div className="rounded-xl bg-rose-50 border border-rose-300 px-3 py-2 text-xs font-bold text-rose-800">{advErr}</div>}
            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button onClick={() => setShowAdvanceModal(false)} className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs">إلغاء</button>
              <button onClick={handleRecordAdvance} className="px-5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md">حفظ وترحيل القيد</button>
            </div>
          </div>
        </div>
      )}

      {/* Advance apply dialog */}
      {applyAdvance && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md p-6 space-y-3 text-right">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">تطبيق الدفعة {applyAdvance.advanceNumber}</h3>
              <button onClick={() => setApplyAdvance(null)} className="text-slate-400 hover:text-slate-600">✕</button>
            </div>
            <div className="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2 text-[11px] text-slate-700">
              {applyAdvance.customerName} — المتبقي {applyAdvance.remainingUsd.toLocaleString('ar-EG')}$ بسعر {applyAdvance.exchangeRate}
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">فاتورة التصدير</label>
              <select value={applyInvoiceId} onChange={e => setApplyInvoiceId(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs">
                <option value="">— اختر —</option>
                {db.salesInvoices.filter(i => i.channel === 'export' && i.status === 'posted' && i.customerId === applyAdvance.customerId).map(i => (
                  <option key={i.id} value={i.id}>{i.invoiceNumber} — {i.totalAmount.toLocaleString('en-US')} $ (سعر {i.exchangeRate})</option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">المبلغ المطبَّق (دولار)</label>
                <input type="number" value={applyUsd} onChange={e => setApplyUsd(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono font-bold" />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">تاريخ التطبيق</label>
                <input type="date" value={applyDate} onChange={e => setApplyDate(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono" />
              </div>
            </div>
            {advErr && <div className="rounded-xl bg-rose-50 border border-rose-300 px-3 py-2 text-xs font-bold text-rose-800">{advErr}</div>}
            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button onClick={() => setApplyAdvance(null)} className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs">إلغاء</button>
              <button onClick={handleApplyAdvance} disabled={!applyInvoiceId} className="px-5 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-xs shadow-md disabled:opacity-40">تطبيق وترحيل القيد</button>
            </div>
          </div>
        </div>
      )}

      {showCollectModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md p-6 text-right space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">
                تحصيل شحنة التصدير {showCollectModal.shipmentNumber}
              </h3>
              <button onClick={() => setShowCollectModal(null)} className="text-slate-400 hover:text-slate-700">✕</button>
            </div>

            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-[11px] text-slate-700 space-y-1">
              <div>إيراد الشحنة: <span className="font-mono font-bold">${showCollectModal.usdRevenue.toLocaleString('en-US')}</span></div>
              <div>سبق تحصيله: <span className="font-mono font-bold">${(showCollectModal.collectedUsd || 0).toLocaleString('en-US')}</span></div>
              <div>المتبقي: <span className="font-mono font-bold text-emerald-700">${(showCollectModal.usdRevenue - (showCollectModal.collectedUsd || 0)).toLocaleString('en-US')}</span></div>
              <div>سعر صرف الشحنة التاريخي: <span className="font-mono font-bold">{showCollectModal.exchangeRate}</span> — الفرق بين السعر الفعلي والتاريخي يُرحّل كفروق صرف (ربح/خسارة).</div>
            </div>

            {/* YZ-54: every collection already recorded on this shipment, with a
                documented reversal per collection (the shipment itself stays). */}
            {(() => {
              const cols = ReversalService.listExportCollections(showCollectModal.id);
              if (cols.length === 0) return null;
              return (
                <div key={collectTick} className="rounded-xl border border-slate-200 overflow-hidden">
                  <div className="px-3 py-2 bg-slate-50 text-[11px] font-bold text-slate-700 border-b border-slate-200">
                    التحصيلات المسجلة على الشحنة ({cols.filter(c => !c.isReversed).length} سارية)
                  </div>
                  <table className="w-full text-[11px] text-right">
                    <thead className="bg-white text-slate-500 font-bold">
                      <tr>
                        <th className="p-2">التاريخ</th>
                        <th className="p-2">المبلغ ($)</th>
                        <th className="p-2">السعر</th>
                        <th className="p-2">البنك</th>
                        <th className="p-2">الحالة</th>
                        <th className="p-2"></th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {cols.map(c => (
                        <tr key={c.journalEntryId}>
                          <td className="p-2 font-mono">{c.date}</td>
                          <td className="p-2 font-mono font-bold">${c.amountUsd.toLocaleString('en-US')}</td>
                          <td className="p-2 font-mono">{c.exchangeRate}</td>
                          <td className="p-2">{c.bankName}</td>
                          <td className="p-2">{c.isReversed ? 'ملغي (معكوس)' : 'مرحّل'}</td>
                          <td className="p-2 text-center">
                            {!c.isReversed && (
                              <ReversalButton
                                kind="export_collection"
                                id={showCollectModal.id}
                                shipmentId={showCollectModal.id}
                                journalEntryId={c.journalEntryId}
                                number={`${showCollectModal.shipmentNumber} — ${c.amountUsd.toLocaleString('en-US')}$`}
                                onDone={() => setCollectTick(t => t + 1)}
                              />
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              );
            })()}

            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">المبلغ المحصّل ($)</label>
                  <input
                    type="number" step="0.01" min="0"
                    value={collectUsd}
                    onChange={(e) => setCollectUsd(Number(e.target.value))}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono font-bold"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">سعر الصرف الفعلي (ج.م / $)</label>
                  <input
                    type="number" step="0.01" min="0"
                    value={collectRate}
                    onChange={(e) => setCollectRate(Number(e.target.value))}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono font-bold"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">البنك / حساب USD</label>
                {usdBanks.length === 0 ? (
                  <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 space-y-2">
                    <p className="text-[11px] font-bold text-amber-900">
                      مفيش حساب بنكي بالدولار مسجّل، والتحصيل لازم يتسجل على حساب دولار (USD) — الجنيه مش هيقبل التحصيل ده.
                    </p>
                    <button
                      type="button"
                      onClick={() => { setShowCollectModal(null); onNavigateTab?.('banks'); }}
                      className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-bold text-[11px]"
                    >
                      افتح شاشة البنوك وأنشئ حساب دولار
                    </button>
                  </div>
                ) : (
                  <select
                    value={collectBankId}
                    onChange={(e) => setCollectBankId(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                  >
                    {usdBanks.map(b => (
                      <option key={b.id} value={b.id}>{b.bankName} — {b.accountNumber}</option>
                    ))}
                  </select>
                )}
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">تاريخ التحصيل</label>
                <input
                  type="date"
                  value={collectDate}
                  onChange={(e) => setCollectDate(e.target.value)}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button
                onClick={() => setShowCollectModal(null)}
                className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs"
              >
                إلغاء
              </button>
              <button
                onClick={handleSaveCollection}
                disabled={usdBanks.length === 0}
                title={usdBanks.length === 0 ? 'أنشئ حساب بنكي بالدولار الأول' : undefined}
                className="px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs shadow-md disabled:opacity-40 disabled:cursor-not-allowed"
              >
                تسجيل التحصيل وترحيل القيد
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
