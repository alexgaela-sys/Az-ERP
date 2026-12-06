import React, { useState, useMemo } from 'react';
import { CalendarClock, Plus, CheckCircle2, AlertTriangle, Layers } from 'lucide-react';
import { erpDb } from '../../services/db';
import { AccrualService } from '../../services/accruals';
import { useModuleWriteAccess } from '../../hooks/usePermissions';
import { useDbVersion } from '../../hooks/useDbVersion';
import { AccrualDocument } from '../../types/erp';

/**
 * YZ-63 — المصروفات المستحقة والمقدمة.
 * مستحق: المصروف اتحمّل والفلوس لسه ما اتدفعتش (2104).
 * مقدم: الفلوس اتدفعت والمصروف بيتحمّل شهريًا (إطفاء على 1118).
 */
export const AccrualsView: React.FC = () => {
  const dbVersion = useDbVersion();
  const db = erpDb.getSnapshot();
  const writeAccess = useModuleWriteAccess('expenses', 'المصروفات');

  const [tab, setTab] = useState<'accrued' | 'prepaid'>('accrued');
  const [showCreate, setShowCreate] = useState(false);
  const [settleFor, setSettleFor] = useState<AccrualDocument | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // create form
  const [amount, setAmount] = useState('1000');
  const [date, setDate] = useState(new Date().toISOString().split('T')[0]);
  const [expenseAccountId, setExpenseAccountId] = useState('acc-6101');
  const [months, setMonths] = useState('12');
  const [partyName, setPartyName] = useState('');
  const [description, setDescription] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<'cash' | 'bank'>('cash');
  const [bankAccountId, setBankAccountId] = useState('');

  // settle form
  const [settleAmount, setSettleAmount] = useState('');
  const [settleDate, setSettleDate] = useState(new Date().toISOString().split('T')[0]);
  const [settleMethod, setSettleMethod] = useState<'cash' | 'bank'>('cash');
  const [settleBankId, setSettleBankId] = useState('');
  const [amortizeDate, setAmortizeDate] = useState(new Date().toISOString().split('T')[0]);

  const docs = (db.accruals || []) as AccrualDocument[];
  // dbVersion in the deps: getSnapshot() returns the same object and mutate()
  // edits it in place, so without it the list stayed empty after a save.
  const visible = useMemo(() => docs.filter(d => d.kind === tab), [docs, tab, dbVersion]);
  const expenseAccounts = db.accounts.filter(a => !a.isHeader && (a.category === 'Operating Expenses' || a.category === 'COGS'));
  const banks = db.bankAccounts.filter(b => b.active !== false);

  const openTotal = visible.filter(d => d.status !== 'cancelled').reduce((s, d) => s + (d.remainingAmount || 0), 0);

  const resetForm = () => {
    setAmount('1000');
    setPartyName('');
    setDescription('');
    setError(null);
  };

  const handleCreate = () => {
    setError(null);
    setMessage(null);
    const res = AccrualService.create({
      kind: tab,
      date,
      amount: Number(amount),
      expenseAccountId,
      months: tab === 'prepaid' ? Number(months) : undefined,
      partyName: partyName.trim() || undefined,
      description: description.trim(),
      paymentMethod: tab === 'prepaid' ? paymentMethod : undefined,
      bankAccountId: tab === 'prepaid' && paymentMethod === 'bank' ? bankAccountId || undefined : undefined,
    });
    if (!res.success) {
      setError(res.error || 'تعذر حفظ المستند');
      return;
    }
    setShowCreate(false);
    setMessage(`تم تسجيل ${res.accrual?.docNumber} — ${tab === 'prepaid' ? 'هيتطفأ شهريًا' : 'مستحق لحد السداد'}`);
    resetForm();
  };

  const handleSettle = () => {
    if (!settleFor) return;
    setError(null);
    setMessage(null);
    const res = AccrualService.settleAccrued({
      accrualId: settleFor.id,
      date: settleDate,
      amount: settleAmount ? Number(settleAmount) : undefined,
      paymentMethod: settleMethod,
      bankAccountId: settleMethod === 'bank' ? settleBankId || undefined : undefined,
    });
    if (!res.success) {
      setError(res.error || 'تعذر السداد');
      return;
    }
    setSettleFor(null);
    setSettleAmount('');
    setMessage(`تم سداد ${res.paid?.toLocaleString('ar-EG')} ج.م — المتبقي ${res.remaining?.toLocaleString('ar-EG')} ج.م`);
  };

  const handleAmortize = () => {
    setError(null);
    setMessage(null);
    const res = AccrualService.amortizeDue({ asOfDate: amortizeDate });
    if (!res.success) {
      setError(res.error || 'تعذر الإطفاء');
      return;
    }
    setMessage(res.postedCount
      ? `تم إطفاء ${res.postedCount} قسط بإجمالي ${res.postedAmount?.toLocaleString('ar-EG')} ج.م حتى ${amortizeDate}`
      : `مفيش أقساط مستحقة لسه — كل حاجة متطفأة حتى ${amortizeDate}`);
  };

  return (
    <div className="space-y-5 text-right">
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-black text-slate-900 flex items-center gap-2">
            <CalendarClock className="w-5 h-5 text-indigo-700" />
            <span>المصروفات المستحقة والمقدمة</span>
          </h2>
          <p className="text-xs text-slate-500 mt-1">
            المستحق: المصروف اتحمّل والدفع لسه (حساب 2104). المقدم: اتدفع الأول وبيتطفأ شهريًا (حساب 1118).
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex items-center rounded-xl border border-slate-300 overflow-hidden">
            <button
              onClick={() => { setTab('accrued'); setError(null); setMessage(null); }}
              className={`px-3 py-2 text-xs font-bold ${tab === 'accrued' ? 'bg-slate-900 text-white' : 'bg-white text-slate-700 hover:bg-slate-100'}`}
            >
              مستحقة
            </button>
            <button
              onClick={() => { setTab('prepaid'); setError(null); setMessage(null); }}
              className={`px-3 py-2 text-xs font-bold ${tab === 'prepaid' ? 'bg-indigo-700 text-white' : 'bg-white text-slate-700 hover:bg-slate-100'}`}
            >
              مقدمة (إطفاء)
            </button>
          </div>
          {tab === 'prepaid' && (
            <>
              <input
                type="date"
                value={amortizeDate}
                onChange={(e) => setAmortizeDate(e.target.value)}
                className="p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
              />
              <button
                onClick={handleAmortize}
                disabled={!writeAccess.canPost && !writeAccess.canCreate}
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-xs disabled:opacity-40"
              >
                <CheckCircle2 className="w-4 h-4" />
                <span>إطفاء المستحق حتى التاريخ</span>
              </button>
            </>
          )}
          <button
            onClick={() => { setShowCreate(true); resetForm(); }}
            disabled={!writeAccess.canCreate}
            title={writeAccess.canCreate ? '' : writeAccess.createDeniedTitle}
            className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md disabled:opacity-40"
          >
            <Plus className="w-4 h-4" />
            <span>{tab === 'accrued' ? 'مصروف مستحق جديد' : 'مصروف مقدم جديد'}</span>
          </button>
        </div>
      </div>

      {message && (
        <div className="rounded-xl bg-emerald-50 border border-emerald-300 px-3 py-2 text-xs font-bold text-emerald-800">{message}</div>
      )}
      {error && (
        <div className="rounded-xl bg-rose-50 border border-rose-300 px-3 py-2 text-xs font-bold text-rose-800">{error}</div>
      )}

      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
        <div className="p-4 rounded-2xl bg-white border border-slate-200">
          <span className="text-[11px] text-slate-500 font-medium">عدد المستندات المفتوحة</span>
          <div className="text-lg font-black text-slate-900 font-mono mt-1">
            {visible.filter(d => d.status === 'open').length}
          </div>
        </div>
        <div className="p-4 rounded-2xl bg-white border border-slate-200">
          <span className="text-[11px] text-slate-500 font-medium">المتبقي (مش محمَّل / مش مدفوع)</span>
          <div className="text-lg font-black text-rose-700 font-mono mt-1">
            {openTotal.toLocaleString('ar-EG', { maximumFractionDigits: 2 })}
            <span className="text-xs font-normal text-slate-500 mr-1">ج.م</span>
          </div>
        </div>
        <div className="p-4 rounded-2xl bg-white border border-slate-200">
          <span className="text-[11px] text-slate-500 font-medium">الحساب المقابل</span>
          <div className="text-sm font-black text-slate-800 mt-1">
            {tab === 'accrued' ? '2104 — مصروفات مستحقة' : '1118 — مصروفات مقدمة'}
          </div>
        </div>
      </div>

      <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
        <table className="w-full text-xs">
          <thead className="bg-slate-50 text-slate-600">
            <tr>
              <th className="p-3 text-right font-bold">المستند</th>
              <th className="p-3 text-right font-bold">التاريخ</th>
              <th className="p-3 text-right font-bold">البيان</th>
              <th className="p-3 text-right font-bold">الجهة</th>
              <th className="p-3 text-center font-bold">المبلغ</th>
              <th className="p-3 text-center font-bold">{tab === 'prepaid' ? 'المُطفأ' : 'المسدَّد'}</th>
              <th className="p-3 text-center font-bold">المتبقي</th>
              <th className="p-3 text-center font-bold">الحالة</th>
              <th className="p-3 text-center font-bold">إجراء</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {visible.length === 0 && (
              <tr>
                <td colSpan={9} className="p-6 text-center text-slate-500">
                  <Layers className="w-5 h-5 mx-auto mb-2 text-slate-300" />
                  مفيش مستندات {tab === 'accrued' ? 'مستحقة' : 'مقدمة'} مسجلة لحد الآن
                </td>
              </tr>
            )}
            {visible.map(doc => (
              <tr key={doc.id} className="hover:bg-slate-50">
                <td className="p-3 font-mono font-bold text-slate-900">{doc.docNumber}</td>
                <td className="p-3 text-slate-600 font-mono">{doc.date}</td>
                <td className="p-3 text-slate-700">{doc.description}</td>
                <td className="p-3 text-slate-600">{doc.partyName || '-'}</td>
                <td className="p-3 text-center font-mono font-bold">{doc.amount.toLocaleString('ar-EG')}</td>
                <td className="p-3 text-center font-mono text-emerald-700">{doc.settledAmount.toLocaleString('ar-EG')}</td>
                <td className="p-3 text-center font-mono font-black text-rose-700">{doc.remainingAmount.toLocaleString('ar-EG')}</td>
                <td className="p-3 text-center">
                  <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${
                    doc.status === 'settled' ? 'bg-emerald-50 text-emerald-700'
                      : doc.status === 'cancelled' ? 'bg-slate-100 text-slate-500'
                        : 'bg-amber-50 text-amber-800'
                  }`}>
                    {doc.status === 'settled' ? 'مكتمل' : doc.status === 'cancelled' ? 'ملغي' : 'مفتوح'}
                  </span>
                  {doc.kind === 'prepaid' && doc.months ? (
                    <div className="text-[10px] text-slate-500 mt-1">{doc.months} شهر × {doc.monthlyAmount?.toLocaleString('ar-EG')}</div>
                  ) : null}
                </td>
                <td className="p-3 text-center">
                  {doc.kind === 'accrued' && doc.status === 'open' ? (
                    <button
                      onClick={() => { setSettleFor(doc); setSettleAmount(String(doc.remainingAmount)); setError(null); }}
                      disabled={!writeAccess.canCreate}
                      className="px-2.5 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-800 font-bold text-[11px] border border-emerald-300 disabled:opacity-40"
                    >
                      سداد
                    </button>
                  ) : (
                    <span className="text-slate-300">—</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Create dialog */}
      {showCreate && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md p-6 space-y-3 text-right">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">
                {tab === 'accrued' ? 'مصروف مستحق جديد' : 'مصروف مقدم جديد'}
              </h3>
              <button onClick={() => setShowCreate(false)} className="text-slate-400 hover:text-slate-600">✕</button>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">المبلغ (ج.م)</label>
              <input type="number" value={amount} onChange={(e) => setAmount(e.target.value)}
                className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono font-bold" />
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">التاريخ</label>
              <input type="date" value={date} onChange={(e) => setDate(e.target.value)}
                className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono" />
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">حساب المصروف</label>
              <select value={expenseAccountId} onChange={(e) => setExpenseAccountId(e.target.value)}
                className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs">
                {expenseAccounts.map(a => <option key={a.id} value={a.id}>{a.code} - {a.nameAr}</option>)}
              </select>
            </div>
            {tab === 'prepaid' && (
              <>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">عدد شهور الإطفاء</label>
                  <input type="number" min="1" max="60" value={months} onChange={(e) => setMonths(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono font-bold" />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">طريقة الدفع</label>
                    <select value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value as 'cash' | 'bank')}
                      className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs">
                      <option value="cash">خزينة</option>
                      <option value="bank">بنك</option>
                    </select>
                  </div>
                  {paymentMethod === 'bank' && (
                    <div>
                      <label className="block text-xs font-bold text-slate-700 mb-1">الحساب البنكي</label>
                      <select value={bankAccountId} onChange={(e) => setBankAccountId(e.target.value)}
                        className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs">
                        <option value="">— اختر —</option>
                        {banks.map(b => <option key={b.id} value={b.id}>{b.bankName} ({b.accountNumber})</option>)}
                      </select>
                    </div>
                  )}
                </div>
              </>
            )}
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">الجهة (اختياري)</label>
              <input type="text" value={partyName} onChange={(e) => setPartyName(e.target.value)}
                className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs" />
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">البيان</label>
              <input type="text" value={description} onChange={(e) => setDescription(e.target.value)}
                placeholder={tab === 'prepaid' ? 'مثال: تأمين سنوي على المعدات' : 'مثال: كهرباء شهر نوفمبر لسه ما اتدفعتش'}
                className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs" />
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button onClick={() => setShowCreate(false)} className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs">إلغاء</button>
              <button onClick={handleCreate} className="px-5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md">
                حفظ وترحيل القيد
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Settle dialog */}
      {settleFor && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md p-6 space-y-3 text-right">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">سداد المصروف المستحق {settleFor.docNumber}</h3>
              <button onClick={() => setSettleFor(null)} className="text-slate-400 hover:text-slate-600">✕</button>
            </div>
            <div className="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2 text-xs text-slate-700">
              {settleFor.description} — المتبقي {settleFor.remainingAmount.toLocaleString('ar-EG')} ج.م
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">المبلغ المسدَّد (ج.م)</label>
              <input type="number" value={settleAmount} onChange={(e) => setSettleAmount(e.target.value)}
                className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono font-bold" />
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">تاريخ السداد</label>
              <input type="date" value={settleDate} onChange={(e) => setSettleDate(e.target.value)}
                className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono" />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">من</label>
                <select value={settleMethod} onChange={(e) => setSettleMethod(e.target.value as 'cash' | 'bank')}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs">
                  <option value="cash">الخزينة</option>
                  <option value="bank">بنك</option>
                </select>
              </div>
              {settleMethod === 'bank' && (
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">الحساب البنكي</label>
                  <select value={settleBankId} onChange={(e) => setSettleBankId(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs">
                    <option value="">— اختر —</option>
                    {banks.map(b => <option key={b.id} value={b.id}>{b.bankName} ({b.accountNumber})</option>)}
                  </select>
                </div>
              )}
            </div>
            {error && <div className="rounded-xl bg-rose-50 border border-rose-300 px-3 py-2 text-xs font-bold text-rose-800">{error}</div>}
            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button onClick={() => setSettleFor(null)} className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs">إلغاء</button>
              <button onClick={handleSettle} className="px-5 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-xs shadow-md">
                تنفيذ السداد
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
