import React, { useState, useMemo } from 'react';
import { useModuleWriteAccess } from '../../hooks/usePermissions';
import { 
  Wallet, Plus, ArrowDownLeft, ArrowUpRight, 
  DollarSign, Calendar, FileText, Printer, Download,
  CheckCircle2, AlertTriangle, Filter
} from 'lucide-react';
import { erpDb } from '../../services/db';
import { WorkflowService } from '../../services/workflows';
import { TreasuryLedgerService } from '../../services/ledger';
import { FxRevaluationService } from '../../services/fxRevaluation';
import { CurrencyTransferService } from '../../services/currencyTransfer';
import { FxRateCheckService } from '../../services/fxRateCheck';
import { printDocument } from '../printUtils';

export const TreasuryView: React.FC = () => {
  const db = erpDb.getSnapshot();
  const [showAddModal, setShowAddModal] = useState(false);
  // QA-25: UI permission affordance (service authorization stays the real wall).
  const writeAccess = useModuleWriteAccess('treasury', 'الخزينة');

  // Filters
  const [fromDate, setFromDate] = useState(() => {
    const d = new Date();
    d.setDate(1);
    return d.toISOString().split('T')[0];
  });
  const [toDate, setToDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [typeFilter, setTypeFilter] = useState<string>('all');
  // YZ-62 — الخزينة حسب العملة: دفتر للجنيه (1101) ودفتر للدولار (1117).
  const [treasuryCurrency, setTreasuryCurrency] = useState<'EGP' | 'USD'>('EGP');
  const [revalRate, setRevalRate] = useState<string>('');
  const [revalDate, setRevalDate] = useState<string>(new Date().toISOString().split('T')[0]);
  const [voucherRate, setVoucherRate] = useState<string>('');
  // YZ-64 — تحويل عملة بين خزينة/بنك وخزينة/بنك تانية.
  const [showFxModal, setShowFxModal] = useState(false);
  const [fxFrom, setFxFrom] = useState('acc-1117');
  const [fxTo, setFxTo] = useState('acc-1101');
  const [fxAmount, setFxAmount] = useState('100');
  const [fxRate, setFxRate] = useState('');
  const [fxDate, setFxDate] = useState(new Date().toISOString().split('T')[0]);
  const [fxDescription, setFxDescription] = useState('');
  const [fxError, setFxError] = useState<string | null>(null);
  const [fxResult, setFxResult] = useState<string | null>(null);

  // Form State
  const [type, setType] = useState<'cash_receipt' | 'cash_payment' | 'advance_custody'>('cash_receipt');
  const [amount, setAmount] = useState(1000);
  const [partyName, setPartyName] = useState('');
  const [description, setDescription] = useState('');
  const [targetAccId, setTargetAccId] = useState('acc-6101'); // default expenses or other
  const [txDate, setTxDate] = useState(new Date().toISOString().split('T')[0]);

  const fxAccounts = useMemo(() => CurrencyTransferService.accounts(), [db]);
  const fxFromAcc = fxAccounts.find(a => a.accountId === fxFrom);
  const fxToAcc = fxAccounts.find(a => a.accountId === fxTo);
  const fxSameCurrency = !!fxFromAcc && !!fxToAcc && fxFromAcc.currency === fxToAcc.currency;
  const fxOfficialRate = useMemo(() => FxRateCheckService.getOfficialRate(fxDate), [fxDate]);
  const fxEffectiveRate = fxSameCurrency ? 1 : (Number(fxRate) || fxOfficialRate || 0);
  const fxReceived = fxFromAcc && fxToAcc && Number(fxAmount) > 0 && fxEffectiveRate > 0
    ? (fxToAcc.currency === 'EGP'
      ? Math.round(Number(fxAmount) * fxEffectiveRate * 100) / 100
      : Math.round((Number(fxAmount) / fxEffectiveRate) * 100) / 100)
    : 0;

  const handleFxTransfer = () => {
    setFxError(null);
    setFxResult(null);
    const res = CurrencyTransferService.transfer({
      fromAccountId: fxFrom,
      toAccountId: fxTo,
      amount: Number(fxAmount),
      rate: fxEffectiveRate,
      date: fxDate,
      description: fxDescription.trim() || undefined,
    });
    if (!res.success) {
      setFxError(res.error || 'تعذر تنفيذ التحويل');
      return;
    }
    setFxResult(res.message || 'تم التحويل');
    setFxDescription('');
  };

  // GL Treasury account — the cash box of the currency being viewed.
  const treasuryAccId = treasuryCurrency === 'USD' ? 'acc-1117' : 'acc-1101';
  const treasuryAcc = db.accounts.find(a => a.id === treasuryAccId);
  const glCashBalance = treasuryAcc?.currentBalance || 0;
  const usdPosition = useMemo(() => FxRevaluationService.usdCashPosition(toDate), [db, toDate]);

  // Requirement 7: Treasury Ledger with Running Balance
  // F29: derived from the POSTED GL cash account (1101) — one coherent source of
  // truth. Every cash-affecting workflow (cash sales, customer/supplier cash,
  // custody settlement, cash expense, transfers) appears exactly once and can
  // never be double counted.
  const treasuryLedgerData = useMemo(() => {
    const gl = TreasuryLedgerService.build({ fromDate, toDate, typeFilter: typeFilter as any, currency: treasuryCurrency });
    return {
      openingBalance: gl.openingBalance,
      entries: gl.rows,
      totalDebit: gl.totalDebit,
      totalCredit: gl.totalCredit,
      closingBalance: gl.closingBalance,
      // YZ-62 fix: the chart has no cash box in this currency — say so instead
      // of showing another box's movements and a false difference.
      accountMissing: gl.accountMissing === true,
      error: gl.error,
    };
  }, [fromDate, toDate, typeFilter, db, treasuryCurrency]);

  // Requirement 13: Reconciliation Check with GL acc-1101
  const reconciliation = useMemo(() => {
    // Current total calculated balance of treasury ledger
    const ledgerBalance = treasuryLedgerData.closingBalance;
    const diff = Math.abs(ledgerBalance - glCashBalance);
    const isMatched = diff < 0.05;

    return {
      ledgerBalance,
      glCashBalance,
      diff,
      isMatched,
    };
  }, [treasuryLedgerData, glCashBalance]);

  const handleSaveTransaction = () => {
    if (amount <= 0) {
      alert('المبلغ يجب أن يكون أكبر من صفر');
      return;
    }
    if (!description.trim()) {
      alert('يرجى إدخال بيان الحركة');
      return;
    }
    if (!targetAccId) {
      alert('يرجى اختيار الحساب المحاسبي المقابل');
      return;
    }

    const todayStr = txDate || new Date().toISOString().split('T')[0];

    // YZ-62 — السند بيتسجل في خزينة العملة المختارة، وسند الدولار لازم سعر صرف.
    if (treasuryCurrency === 'USD' && !(Number(voucherRate) > 0)) {
      alert('سند بعملة الدولار يتطلب سعر الصرف المعلن على السند');
      return;
    }

    const res = WorkflowService.recordTreasuryTransaction({
      type,
      amount: Number(amount),
      date: todayStr,
      description: description.trim(),
      glAccountId: targetAccId,
      partyName: partyName.trim() || undefined,
      currency: treasuryCurrency,
      exchangeRate: treasuryCurrency === 'USD' ? Number(voucherRate) : 1,
    });

    if (!res.success) {
      alert(res.error || 'خطأ في تسجيل حركة الخزينة');
      return;
    }
    if (res.overdraftWarning) {
      alert(res.overdraftWarning);
    }

    setShowAddModal(false);
    setDescription('');
    setPartyName('');
    setAmount(1000);
    setVoucherRate('');
  };

  const handleExportCSV = () => {
    const headers = ['التاريخ', 'رقم السند', 'نوع الحركة', 'الطرف', 'البيان', 'مدين (مقبوضات)', 'دائن (مدفوعات)', 'الرصيد'];
    const rows = treasuryLedgerData.entries.map(e => [
      e.date,
      e.documentNumber,
      e.transactionTypeLabelAr,
      `"${e.partyName.replace(/"/g, '""')}"`,
      `"${e.description.replace(/"/g, '""')}"`,
      e.debit.toFixed(2),
      e.credit.toFixed(2),
      e.runningBalance.toFixed(2),
    ]);

    const csvContent = '\uFEFF' + [
      `"دفتر أستاذ الخزينة الرئيسية النقدية (حـ/ 1101)"`,
      `"الفترة من: ${fromDate} إلى: ${toDate}"`,
      `"الرصيد الافتتاحي: ${treasuryLedgerData.openingBalance.toFixed(2)} ج.م"`,
      headers.join(','),
      ...rows.map(r => r.join(',')),
      `"الإجمالي","","","إجمالي الحركات",${treasuryLedgerData.totalDebit.toFixed(2)},${treasuryLedgerData.totalCredit.toFixed(2)},${treasuryLedgerData.closingBalance.toFixed(2)}`,
      `"الرصيد الختامي للخزينة: ${treasuryLedgerData.closingBalance.toFixed(2)} ج.م"`,
    ].join('\r\n');

    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `كشف_حساب_الخزينة_${new Date().toISOString().split('T')[0]}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6 text-right">
      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-xl font-black text-slate-900">دفتر أستاذ الخزينة النقدية (Treasury Ledger)</h2>
            <span className="text-xs px-2.5 py-0.5 rounded-full bg-slate-900 text-white font-bold">
              {treasuryCurrency === 'USD' ? 'خزينة الدولار (GL: 1117)' : 'خزينة الجنيه (GL: 1101)'}
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-1">
            سجل المقبوضات والمدفوعات النقدية بالرصيد التراكمي المستمر، والربط الفوري بالقيود المزدوجة والمطابقة المحاسبية
          </p>
        </div>

        <div className="flex items-center gap-2">
          {/* YZ-62 — التنقل بين خزينة الجنيه وخزينة الدولار */}
          <div className="flex items-center rounded-xl border border-slate-300 overflow-hidden">
            <button
              onClick={() => setTreasuryCurrency('EGP')}
              className={`px-3 py-2 text-xs font-bold transition cursor-pointer ${treasuryCurrency === 'EGP' ? 'bg-slate-900 text-white' : 'bg-white text-slate-700 hover:bg-slate-100'}`}
            >
              خزينة الجنيه
            </button>
            <button
              onClick={() => setTreasuryCurrency('USD')}
              className={`px-3 py-2 text-xs font-bold transition cursor-pointer ${treasuryCurrency === 'USD' ? 'bg-emerald-700 text-white' : 'bg-white text-slate-700 hover:bg-slate-100'}`}
            >
              خزينة الدولار
            </button>
          </div>
          <button
            onClick={printDocument}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-xs border border-slate-300 transition cursor-pointer"
            title="طباعة دفتر الخزينة"
          >
            <Printer className="w-4 h-4" />
            <span className="hidden sm:inline">طباعة</span>
          </button>
          <button
            onClick={handleExportCSV}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-800 font-bold text-xs border border-emerald-300 transition cursor-pointer"
            title="تصدير إكسل / CSV"
          >
            <Download className="w-4 h-4" />
            <span className="hidden sm:inline">تصدير Excel</span>
          </button>
          <button
            onClick={() => { setShowFxModal(true); setFxError(null); setFxResult(null); }}
            disabled={!writeAccess.canCreate}
            title={writeAccess.canCreate ? 'تحويل مبلغ بين خزينة/بنك بعملة وخزينة/بنك بعملة تانية بسعر الصرف' : writeAccess.createDeniedTitle}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-indigo-50 hover:bg-indigo-100 text-indigo-800 font-bold text-xs border border-indigo-300 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <ArrowUpRight className="w-4 h-4" />
            <span>تحويل عملة</span>
          </button>
          <button
            onClick={() => setShowAddModal(true)}
            disabled={!writeAccess.canCreate}
            title={writeAccess.canCreate ? '' : writeAccess.createDeniedTitle}
            className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <Plus className="w-4 h-4" />
            <span>حركة قبض / صرف خزينة</span>
          </button>
        </div>
      </div>

      {/* Reconciliation Alert Banner (Requirement 13) */}
      <div className="flex items-center justify-between p-3.5 rounded-2xl bg-white border border-slate-200 shadow-xs">
        <div className="flex items-center gap-2 text-xs">
          <span className="font-bold text-slate-700">مطابقة رصيد الخزينة الدفتري:</span>
          {treasuryLedgerData.accountMissing ? (
            <span className="px-2.5 py-1 rounded-lg bg-amber-50 text-amber-900 border border-amber-300 font-bold flex items-center gap-1">
              <AlertTriangle className="w-4 h-4 text-amber-600" />
              <span>{treasuryLedgerData.error || `مفيش خزينة ${treasuryCurrency === 'USD' ? 'دولار' : 'جنيه'} في دليل الحسابات`}</span>
            </span>
          ) : reconciliation.isMatched ? (
            <span className="px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-800 border border-emerald-200 font-bold flex items-center gap-1">
              <CheckCircle2 className="w-4 h-4 text-emerald-600" />
              <span>مطابق تماماً لحساب الأستاذ العام (GL {treasuryCurrency === 'USD' ? '1117' : '1101'})</span>
            </span>
          ) : (
            <span className="px-2.5 py-1 rounded-lg bg-rose-50 text-rose-800 border border-rose-300 font-bold flex items-center gap-1 animate-pulse">
              <AlertTriangle className="w-4 h-4 text-rose-600" />
              <span>يوجد فرق يحتاج إلى مراجعة ({reconciliation.diff.toFixed(2)} ج.م)</span>
            </span>
          )}
        </div>

        <div className="text-xs font-mono font-bold text-slate-600">
          رصيد الحساب العام ({treasuryCurrency === 'USD' ? '1117' : '1101'}): <span className="text-slate-900 font-black">{glCashBalance.toLocaleString('ar-EG', { maximumFractionDigits: 2 })} ج.م</span>
        </div>
      </div>

      {/* YZ-62 — خزينة الدولار: الرصيد الدولاري + إعادة تقييم نهاية الفترة */}
      {treasuryCurrency === 'USD' && (
        <div className="bg-white p-4 rounded-2xl border border-emerald-200 shadow-xs space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <span className="text-xs font-bold text-slate-700">نقد الدولار في الخزينة</span>
              <div className="text-lg font-black text-emerald-800 font-mono mt-0.5">
                {usdPosition.usdUnits.toLocaleString('ar-EG', { maximumFractionDigits: 2 })}
                <span className="text-xs font-normal text-slate-500 mr-1">USD</span>
              </div>
              <div className="text-[10px] text-slate-500 mt-0.5">
                القيمة الدفترية بالجنيه: {usdPosition.bookValueEGP.toLocaleString('ar-EG', { maximumFractionDigits: 2 })} ج.م
              </div>
            </div>
            <div className="flex flex-wrap items-end gap-2">
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">تاريخ الإقفال</label>
                <input
                  type="date"
                  value={revalDate}
                  onChange={(e) => setRevalDate(e.target.value)}
                  className="p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">
                  سعر الدولار{usdPosition.officialRate ? ` (الرسمي ${usdPosition.officialRate})` : ''}
                </label>
                <input
                  type="number"
                  step="0.01"
                  value={revalRate}
                  onChange={(e) => setRevalRate(e.target.value)}
                  className="w-32 p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono font-bold"
                />
              </div>
              <button
                onClick={() => {
                  const res = FxRevaluationService.revalueUsdCash({
                    date: revalDate,
                    rate: Number(revalRate) || undefined,
                  });
                  alert(res.success ? (res.message || 'تمت إعادة التقييم') : (res.error || 'تعذرت إعادة التقييم'));
                  if (res.success) setRevalRate('');
                }}
                className="px-4 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-xs shadow-md cursor-pointer whitespace-nowrap shrink-0"
              >
                إعادة تقييم خزينة الدولار
              </button>
            </div>
          </div>
          <p className="text-[10px] text-slate-500">
            الفرق بين القيمة الدفترية وقيمة الدولارات بسعر الإقفال يترحّل ربح/خسارة فروق عملة على 4105 / 7101 — قيد واحد لكل تاريخ إقفال.
          </p>
        </div>
      )}

      {/* Filter Bar */}
      <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs grid grid-cols-1 sm:grid-cols-3 gap-3.5">
        <div>
          <label className="block text-xs font-bold text-slate-700 mb-1">من تاريخ</label>
          <input
            type="date"
            value={fromDate}
            onChange={(e) => setFromDate(e.target.value)}
            className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono focus:bg-white focus:outline-none"
          />
        </div>
        <div>
          <label className="block text-xs font-bold text-slate-700 mb-1">إلى تاريخ</label>
          <input
            type="date"
            value={toDate}
            onChange={(e) => setToDate(e.target.value)}
            className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono focus:bg-white focus:outline-none"
          />
        </div>
        <div>
          <label className="block text-xs font-bold text-slate-700 mb-1">نوع الحركة</label>
          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value)}
            className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs focus:bg-white focus:outline-none"
          >
            <option value="all">كافة الحركات النقدية</option>
            <option value="cash_receipt">سندات القبض الواردة (+ مدين)</option>
            <option value="cash_payment">سندات الصرف الصادرة (- دائن)</option>
            <option value="advance_custody">السلف والعهد المؤقتة</option>
          </select>
        </div>
      </div>

      {/* KPI Cards: Opening, Receipts, Payments, Closing (Requirement 7) */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3.5">
        <div className="p-4 rounded-2xl bg-white border border-slate-200 shadow-xs">
          <span className="text-[11px] text-slate-500 font-medium">الرصيد الافتتاحي (Opening)</span>
          <div className="text-lg font-black text-slate-900 font-mono mt-1">
            {treasuryLedgerData.openingBalance.toLocaleString('ar-EG', { maximumFractionDigits: 2 })}
            <span className="text-xs font-normal text-slate-500 mr-1">ج.م</span>
          </div>
          <div className="text-[10px] text-slate-400 mt-0.5">قبل {fromDate}</div>
        </div>

        <div className="p-4 rounded-2xl bg-white border border-slate-200 shadow-xs">
          <span className="text-[11px] text-slate-500 font-medium">إجمالي المقبوضات (مدين +)</span>
          <div className="text-lg font-black text-emerald-700 font-mono mt-1">
            {treasuryLedgerData.totalDebit.toLocaleString('ar-EG', { maximumFractionDigits: 2 })}
            <span className="text-xs font-normal text-slate-500 mr-1">ج.م</span>
          </div>
          <div className="text-[10px] text-emerald-600 mt-0.5">واردات الخزينة بالفترة</div>
        </div>

        <div className="p-4 rounded-2xl bg-white border border-slate-200 shadow-xs">
          <span className="text-[11px] text-slate-500 font-medium">إجمالي المدفوعات (دائن -)</span>
          <div className="text-lg font-black text-rose-700 font-mono mt-1">
            {treasuryLedgerData.totalCredit.toLocaleString('ar-EG', { maximumFractionDigits: 2 })}
            <span className="text-xs font-normal text-slate-500 mr-1">ج.م</span>
          </div>
          <div className="text-[10px] text-rose-600 mt-0.5">منصرفات الخزينة بالفترة</div>
        </div>

        <div className="p-4 rounded-2xl bg-slate-900 text-white shadow-md">
          <span className="text-[11px] text-slate-300 font-medium">الرصيد الحالي (Current Balance)</span>
          <div className="text-lg font-black text-amber-400 font-mono mt-1">
            {treasuryLedgerData.closingBalance.toLocaleString('ar-EG', { maximumFractionDigits: 2 })}
            <span className="text-xs font-normal text-slate-300 mr-1">ج.م</span>
          </div>
          <div className="text-[10px] text-slate-400 mt-0.5">الرصيد الدفتري حتى {toDate}</div>
        </div>
      </div>

      {/* Treasury Ledger Table */}
      <div className="print-area bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
        <div className="p-4 bg-slate-50 border-b border-slate-200 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2">
          <div>
            <h3 className="font-bold text-xs text-slate-900">سجل حركات الخزينة النقدية (Running Balance)</h3>
            <span className="text-[11px] text-slate-500">
              الرصيد التراكمي = الرصيد الافتتاحي + إجمالي المقبوضات (مدين) - إجمالي المدفوعات (دائن)
            </span>
          </div>
          <div className="text-xs font-mono font-bold text-slate-700 bg-white px-3 py-1 rounded-xl border border-slate-200">
            الفترة: {fromDate} إلى {toDate}
          </div>
        </div>

        <table className="w-full text-right text-xs">
          <thead className="bg-slate-100 border-b border-slate-200 text-slate-700 font-bold">
            <tr>
              <th className="p-3">التاريخ</th>
              <th className="p-3">رقم المستند</th>
              <th className="p-3">نوع الحركة</th>
              <th className="p-3">المستلم / المودع</th>
              <th className="p-3">البيان والشرح</th>
              <th className="p-3 text-center">مدين (+)</th>
              <th className="p-3 text-center">دائن (-)</th>
              <th className="p-3 text-center bg-slate-200/50">الرصيد التراكمي</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {/* Opening Balance Row */}
            <tr className="bg-amber-50/40 font-bold text-slate-800">
              <td className="p-3 font-mono text-slate-500">{fromDate}</td>
              <td className="p-3 font-mono">-</td>
              <td className="p-3">
                <span className="px-2 py-0.5 rounded-full bg-slate-200 text-slate-800 text-[10px] font-bold">
                  رصيد أول المدة
                </span>
              </td>
              <td className="p-3">-</td>
              <td className="p-3">رصيد الخزينة المنقول قبل تاريخ {fromDate}</td>
              <td className="p-3 text-center font-mono">-</td>
              <td className="p-3 text-center font-mono">-</td>
              <td className="p-3 text-center font-mono font-black text-slate-900 bg-amber-50/80">
                {treasuryLedgerData.openingBalance.toLocaleString('ar-EG', { maximumFractionDigits: 2 })}
              </td>
            </tr>

            {/* Entries */}
            {treasuryLedgerData.entries.length === 0 ? (
              <tr>
                <td colSpan={8} className="py-10 text-center text-slate-400">
                  لا توجد حركات نقدية بالخزينة خلال هذه الفترة المحددة
                </td>
              </tr>
            ) : (
              treasuryLedgerData.entries.map((entry) => (
                <tr key={entry.id} className="hover:bg-slate-50 transition">
                  <td className="p-3 font-mono text-slate-600">{entry.date}</td>
                  <td className="p-3 font-mono font-bold text-slate-900">{entry.documentNumber}</td>
                  <td className="p-3 font-semibold">
                    <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${
                      entry.isDebit ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'
                    }`}>
                      {entry.transactionTypeLabelAr}
                    </span>
                  </td>
                  <td className="p-3 font-bold text-slate-800">{entry.partyName}</td>
                  <td className="p-3 text-slate-600">{entry.description}</td>
                  <td className="p-3 text-center font-mono font-bold text-emerald-700">
                    {entry.debit > 0 ? entry.debit.toLocaleString('ar-EG', { maximumFractionDigits: 2 }) : '-'}
                  </td>
                  <td className="p-3 text-center font-mono font-bold text-rose-700">
                    {entry.credit > 0 ? entry.credit.toLocaleString('ar-EG', { maximumFractionDigits: 2 }) : '-'}
                  </td>
                  <td className="p-3 text-center font-mono font-black text-slate-900 bg-slate-50">
                    {entry.runningBalance.toLocaleString('ar-EG', { maximumFractionDigits: 2 })}
                  </td>
                </tr>
              ))
            )}

            {/* Summary Totals Row */}
            <tr className="bg-slate-100 border-t-2 border-slate-300 font-bold text-slate-900">
              <td colSpan={5} className="p-3 text-right">
                إجمالي المقبوضات والمدفوعات والرصيد الحالي:
              </td>
              <td className="p-3 text-center font-mono font-black text-emerald-800">
                {treasuryLedgerData.totalDebit.toLocaleString('ar-EG', { maximumFractionDigits: 2 })}
              </td>
              <td className="p-3 text-center font-mono font-black text-rose-800">
                {treasuryLedgerData.totalCredit.toLocaleString('ar-EG', { maximumFractionDigits: 2 })}
              </td>
              <td className="p-3 text-center font-mono font-black text-slate-900 bg-slate-200">
                {treasuryLedgerData.closingBalance.toLocaleString('ar-EG', { maximumFractionDigits: 2 })} ج.م
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      {/* YZ-64 — حوار تحويل العملة */}
      {showFxModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-lg p-6 text-right space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">تحويل عملة بين خزينة / بنك</h3>
              <button onClick={() => setShowFxModal(false)} className="text-slate-400 hover:text-slate-600">✕</button>
            </div>

            <div className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">من حساب</label>
                  <select
                    value={fxFrom}
                    onChange={(e) => setFxFrom(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-bold"
                  >
                    {fxAccounts.map(a => (
                      <option key={a.accountId} value={a.accountId}>{a.label} — {a.currency}</option>
                    ))}
                  </select>
                  <div className="text-[10px] text-slate-500 mt-1">
                    الرصيد: {fxFromAcc ? fxFromAcc.balanceEGP.toLocaleString('ar-EG', { maximumFractionDigits: 2 }) : 0} ج.م
                    {fxFromAcc?.currency === 'USD' && fxFromAcc.usdUnits !== undefined
                      ? ` (${fxFromAcc.usdUnits.toLocaleString('ar-EG')} USD بسعر دفترى ${(fxFromAcc.bookRate || 0).toFixed(2)})`
                      : ''}
                  </div>
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">إلى حساب</label>
                  <select
                    value={fxTo}
                    onChange={(e) => setFxTo(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-bold"
                  >
                    {fxAccounts.map(a => (
                      <option key={a.accountId} value={a.accountId}>{a.label} — {a.currency}</option>
                    ))}
                  </select>
                  <div className="text-[10px] text-slate-500 mt-1">
                    الرصيد: {fxToAcc ? fxToAcc.balanceEGP.toLocaleString('ar-EG', { maximumFractionDigits: 2 }) : 0} ج.م
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">المبلغ ({fxFromAcc?.currency || 'EGP'})</label>
                  <input
                    type="number"
                    step="0.01"
                    value={fxAmount}
                    onChange={(e) => setFxAmount(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono font-bold"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    سعر التحويل (ج.م لكل دولار){fxOfficialRate && !fxSameCurrency ? ` — الرسمي ${fxOfficialRate}` : ''}
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    value={fxRate}
                    disabled={fxSameCurrency}
                    placeholder={fxOfficialRate ? String(fxOfficialRate) : ''}
                    onChange={(e) => setFxRate(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono font-bold disabled:opacity-50"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">تاريخ التحويل</label>
                <input
                  type="date"
                  value={fxDate}
                  onChange={(e) => setFxDate(e.target.value)}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                />
              </div>

              <div className="rounded-xl bg-indigo-50 border border-indigo-200 px-3 py-2 text-xs font-bold text-indigo-900">
                المبلغ المستلم: {fxReceived.toLocaleString('ar-EG', { maximumFractionDigits: 2 })} {fxToAcc?.currency || 'EGP'}
                {fxSameCurrency ? ' (نفس العملة — تحويل عادي بدون فرق)' : fxEffectiveRate > 0 ? ` بسعر ${fxEffectiveRate}` : ''}
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">البيان (اختياري)</label>
                <input
                  type="text"
                  value={fxDescription}
                  onChange={(e) => setFxDescription(e.target.value)}
                  placeholder="مثال: تحويل أرباح تصدير للخزينة"
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                />
              </div>

              {fxError && (
                <div className="rounded-xl bg-rose-50 border border-rose-300 px-3 py-2 text-xs font-bold text-rose-800">{fxError}</div>
              )}
              {fxResult && (
                <div className="rounded-xl bg-emerald-50 border border-emerald-300 px-3 py-2 text-xs font-bold text-emerald-800">{fxResult}</div>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button
                onClick={() => setShowFxModal(false)}
                className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs"
              >
                إغلاق
              </button>
              <button
                onClick={handleFxTransfer}
                className="px-5 py-2 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white font-bold text-xs shadow-md"
              >
                تنفيذ التحويل
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add Modal */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md p-6 text-right space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">تسجيل حركة نقدية بالخزينة</h3>
              <button onClick={() => setShowAddModal(false)} className="text-slate-400 hover:text-slate-600">✕</button>
            </div>

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">نوع العملية</label>
                <select
                  value={type}
                  onChange={(e) => setType(e.target.value as any)}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-bold"
                >
                  <option value="cash_receipt">سند قبض نقدي (مدين الخزينة +)</option>
                  <option value="cash_payment">سند صرف نقدي (دائن الخزينة -)</option>
                  <option value="advance_custody">عهدة مؤقتة / سلفة موظف (-)</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">تاريخ الحركة</label>
                <input
                  type="date"
                  value={txDate}
                  onChange={(e) => setTxDate(e.target.value)}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                />
              </div>

              <div className="flex items-center justify-between rounded-xl bg-slate-50 border border-slate-200 px-3 py-2">
                <span className="text-xs font-bold text-slate-700">عملة السند</span>
                <span className={`text-xs font-black px-2 py-0.5 rounded-lg ${treasuryCurrency === 'USD' ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-900 text-white'}`}>
                  {treasuryCurrency === 'USD' ? 'دولار أمريكي — خزينة 1117' : 'جنيه مصري — خزينة 1101'}
                </span>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">المبلغ ({treasuryCurrency === 'USD' ? 'دولار' : 'ج.م'})</label>
                <input
                  type="number"
                  min="1"
                  value={amount}
                  onChange={(e) => setAmount(Number(e.target.value))}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono font-bold"
                />
              </div>

              {treasuryCurrency === 'USD' && (
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">سعر الصرف المعلن على السند (ج.م لكل دولار)</label>
                  <input
                    type="number"
                    step="0.01"
                    value={voucherRate}
                    onChange={(e) => setVoucherRate(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono font-bold"
                  />
                </div>
              )}

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">الطرف المستلم / المودع</label>
                <input
                  type="text"
                  placeholder="اسم الشخص أو الموظف أو الجهة"
                  value={partyName}
                  onChange={(e) => setPartyName(e.target.value)}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">الحساب المقابل بدليل الحسابات</label>
                <select
                  value={targetAccId}
                  onChange={(e) => setTargetAccId(e.target.value)}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                >
                  {db.accounts.filter(a => !a.isHeader && a.id !== 'acc-1101' && a.id !== 'acc-1117').map(a => (
                    <option key={a.id} value={a.id}>{a.code} - {a.nameAr}</option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">البيان والشرح</label>
                <input
                  type="text"
                  placeholder="بيان سبب الصرف أو التوريد"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                />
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
                onClick={handleSaveTransaction}
                className="px-5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md"
              >
                حفظ وترحيل القيد المحاسبي
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
