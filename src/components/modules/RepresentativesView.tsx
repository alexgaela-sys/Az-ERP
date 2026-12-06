import React, { useState } from 'react';
import { 
  UserCheck, Plus, PackageCheck, RotateCcw, 
  DollarSign, TrendingUp, AlertTriangle, Layers, Calendar
} from 'lucide-react';
import { erpDb } from '../../services/db';
import { WorkflowService } from '../../services/workflows';
import { AuthService } from '../../services/auth';
import { PermissionService } from '../../services/permissions';
import { SalesRepresentative, RepresentativeCustody } from '../../types/erp';

/** Resolve the configured base-unit (display) name for an item, e.g. كرتونة / كجم. */
function displayUnitName(db: ReturnType<typeof erpDb.getSnapshot>, itemId: string): string {
  const item = db.items.find((i) => i.id === itemId);
  if (item?.baseUnitId) {
    const u = db.units.find((u) => u.id === item.baseUnitId);
    if (u?.nameAr) return u.nameAr;
  }
  return 'قطعة';
}

/**
 * Display unit for the aggregate quantities of ONE custody: the base unit(s) of
 * the items actually held in it. Never a global/first-product fallback — that
 * is what made a PCS-counted custody print "كرتونة".
 * Quantities are NEVER converted here; this is a label only.
 */
export function custodyUnitLabel(
  db: ReturnType<typeof erpDb.getSnapshot>,
  custodyId: string,
): string {
  const itemIds = [...new Set(
    db.custodyMovements.filter((m) => m.custodyId === custodyId).map((m) => m.itemId),
  )];
  const names = [...new Set(
    itemIds
      .map((id) => db.items.find((i) => i.id === id)?.baseUnitId)
      .filter((uid): uid is string => Boolean(uid))
      .map((uid) => db.units.find((u) => u.id === uid)?.nameAr)
      .filter((n): n is string => Boolean(n)),
  )];
  return names.length > 0 ? names.join(' / ') : 'قطعة';
}

export const RepresentativesView: React.FC = () => {
  const db = erpDb.getSnapshot();
  const [activeTab, setActiveTab] = useState<'custody' | 'profitability' | 'reps'>('custody');
  const [showOpenCustodyModal, setShowOpenCustodyModal] = useState(false);
  const [showLoadModal, setShowLoadModal] = useState<RepresentativeCustody | null>(null);
  const [showReturnModal, setShowReturnModal] = useState<RepresentativeCustody | null>(null);
  // YZ-61 — تسوية العهدة في حوار واحد واضح بدل prompt/confirm المتسلسلين.
  const [settleModal, setSettleModal] = useState<RepresentativeCustody | null>(null);
  const [settleCash, setSettleCash] = useState('0');
  const [settleRefund, setSettleRefund] = useState('0');
  const [settleAck, setSettleAck] = useState(false);
  const [settleError, setSettleError] = useState<string | null>(null);
  const [settleUnsold, setSettleUnsold] = useState<Array<{ itemId: string; remaining: number }>>([]);
  const [settleResult, setSettleResult] = useState<string | null>(null);

  // ---------- Representative master data (F2) ----------
  const sessionRole = AuthService.getCurrentSession()?.user.role;
  const canManageReps = sessionRole ? PermissionService.canCreate(sessionRole, 'representatives') : true;
  const [showRepModal, setShowRepModal] = useState(false);
  const [editingRep, setEditingRep] = useState<SalesRepresentative | null>(null);
  const [repForm, setRepForm] = useState({ code: '', name: '', phone: '', targetMonthlySales: 0 });
  const [repError, setRepError] = useState<string | null>(null);

  // Open Custody state
  const [selectedRepId, setSelectedRepId] = useState('');
  const [custodyNotes, setCustodyNotes] = useState('عهدة توزيع يومية');

  // Load modal state
  const [loadItemId, setLoadItemId] = useState('');
  const [loadQty, setLoadQty] = useState(20);
  const [loadWhId, setLoadWhId] = useState('wh-local');

  // Return modal state
  const [returnItemId, setReturnItemId] = useState('');
  const [returnQty, setReturnQty] = useState(5);
  const [returnWhId, setReturnWhId] = useState('wh-local');

  const reps = db.salesReps.filter(r => r.active);
  const finishedProducts = db.items.filter(i => i.itemType === 'finished_product' && i.active);

  const openRepCreate = () => {
    setEditingRep(null);
    setRepForm({ code: '', name: '', phone: '', targetMonthlySales: 0 });
    setRepError(null);
    setShowRepModal(true);
  };

  const openRepEdit = (rep: SalesRepresentative) => {
    setEditingRep(rep);
    setRepForm({
      code: rep.code,
      name: rep.name,
      phone: rep.phone || '',
      targetMonthlySales: Number(rep.targetMonthlySales) || 0,
    });
    setRepError(null);
    setShowRepModal(true);
  };

  const handleSaveRep = () => {
    setRepError(null);
    const res = editingRep
      ? WorkflowService.updateSalesRepresentative({
          repId: editingRep.id,
          name: repForm.name,
          phone: repForm.phone,
          targetMonthlySales: Number(repForm.targetMonthlySales) || 0,
          userId: 'usr-admin',
          userName: 'المشرف العام (Admin)',
        })
      : WorkflowService.createSalesRepresentative({
          code: repForm.code,
          name: repForm.name,
          phone: repForm.phone,
          targetMonthlySales: Number(repForm.targetMonthlySales) || 0,
          userId: 'usr-admin',
          userName: 'المشرف العام (Admin)',
        });
    if (!res.success) {
      setRepError(res.error || 'تعذر حفظ بيانات المندوب');
      return;
    }
    setShowRepModal(false);
  };

  const handleToggleRepActive = (rep: SalesRepresentative) => {
    const res = WorkflowService.updateSalesRepresentative({
      repId: rep.id,
      active: !rep.active,
      userId: 'usr-admin',
      userName: 'المشرف العام (Admin)',
    });
    if (!res.success) alert(res.error || 'تعذر تغيير حالة المندوب');
  };

  const handleOpenCustody = () => {
    if (!selectedRepId) return;
    const res = WorkflowService.openRepCustody(selectedRepId, custodyNotes);
    if (!res.success) {
      alert(res.error || 'خطأ في فتح العهدة');
      return;
    }
    setShowOpenCustodyModal(false);
  };

  const handleExecuteLoad = () => {
    if (!showLoadModal || !loadItemId) return;
    const item = finishedProducts.find(i => i.id === loadItemId);
    const res = WorkflowService.loadGoodsToRep({
      custodyId: showLoadModal.id,
      itemId: loadItemId,
      quantity: Number(loadQty),
      unitPrice: item?.sellingPriceRetail || 140,
      warehouseId: loadWhId,
      date: new Date().toISOString().split('T')[0],
    });

    if (!res.success) {
      alert(res.error || 'خطأ في تحميل البضاعة');
      return;
    }
    setShowLoadModal(null);
  };

  const handleExecuteReturn = () => {
    if (!showReturnModal || !returnItemId) return;
    const res = WorkflowService.returnGoodsFromRep({
      custodyId: showReturnModal.id,
      itemId: returnItemId,
      quantity: Number(returnQty),
      warehouseId: returnWhId,
      date: new Date().toISOString().split('T')[0],
    });

    if (!res.success) {
      alert(res.error || 'خطأ في إرجاع البضاعة');
      return;
    }
    setShowReturnModal(null);
  };

  /** Unsold quantities still sitting with the rep on this custody (display only). */
  const unsoldForCustody = (custodyId: string): Array<{ itemId: string; remaining: number }> => {
    const byItem = new Map<string, number>();
    db.custodyMovements.filter(m => m.custodyId === custodyId).forEach(m => {
      const delta = m.movementType === 'loaded' ? m.quantity : -m.quantity;
      byItem.set(m.itemId, (byItem.get(m.itemId) || 0) + delta);
    });
    return Array.from(byItem.entries())
      .filter(([, qty]) => Math.abs(qty) > 0.0001)
      .map(([itemId, remaining]) => ({ itemId, remaining }));
  };

  const openSettleModal = (custody: RepresentativeCustody) => {
    setSettleModal(custody);
    setSettleCash('0');
    setSettleRefund('0');
    setSettleAck(false);
    setSettleError(null);
    setSettleResult(null);
    setSettleUnsold(unsoldForCustody(custody.id));
  };

  const handleSettleCustody = () => {
    if (!settleModal) return;
    setSettleError(null);
    const cash = Number(settleCash) || 0;
    const refund = Number(settleRefund) || 0;
    if (cash < 0 || refund < 0) {
      setSettleError('المبالغ لا تكون سالبة');
      return;
    }
    if (refund > cash) {
      setSettleError('المبلغ المصروف للمندوب لا يمكن أن يتجاوز النقد المُسلَّم منه في نفس التسوية');
      return;
    }

    const res = WorkflowService.settleRepCustody({
      custodyId: settleModal.id,
      cashCollected: cash > 0 ? cash : undefined,
      cashRefunded: refund > 0 ? refund : undefined,
      date: new Date().toISOString().split('T')[0],
      acknowledgeRemainingGoods: settleAck,
    });

    if (!res.success) {
      // QA-20: the service refuses to close a custody that still holds unsold
      // goods. The dialog shows them and offers the explicit acknowledgement
      // (with the accounting effect spelled out) — never via a browser confirm
      // the user can dismiss by reflex.
      if (res.unsoldGoods && res.unsoldGoods.length > 0) setSettleUnsold(res.unsoldGoods);
      setSettleError(res.error || 'تعذر تنفيذ التسوية');
      return;
    }

    const remaining = (res.reconciliation || []).filter(r => Math.abs(r.remaining) > 0.0001);
    const collected = res.cashCollected || 0;
    const refunded = res.cashRefunded || 0;
    setSettleResult(
      `تمت تسوية العهدة${res.warning ? ' مع تنبيه' : ''}.\n`
      + `نقد سلّمه المندوب: ${collected.toFixed(2)} ج.م`
      + (collected > 0
        ? ' — مُسجَّل في الخزينة منذ لحظة البيع النقدي من العهدة، فلا يُعاد ترحيله (بلا قيد مكرر وبلا رصيد سالب في 1107).\n'
        : '\n')
      + `نقد صُرف للمندوب: ${refunded.toFixed(2)} ج.م — حركة الخزينة الناتجة عن التسوية: ${(res.treasuryDelta || 0).toFixed(2)} ج.م.\n`
      + (res.shortageWriteOff
        ? `إقرار بضاعة متبقية: تُرحّل قيمتها ${res.shortageWriteOff.amount.toFixed(2)} ج.م من 1107 إلى مصروف عجز العهدة (قيد CUST-SHORTAGE).\n`
        : '')
      + (res.warning ? `تنبيه: ${res.warning}\n` : '')
      + (remaining.length
        ? `تنبيه: توجد كميات غير مُسددة في ${remaining.length} صنف — راجع كشف التسوية.`
        : 'لا توجد كميات غير مُسددة — التسوية متوازنة.')
    );
    setSettleUnsold([]);
  };

  // Representative Profitability calculation
  const repProfitability = reps.map(rep => {
    const repInvoices = db.salesInvoices.filter(i => i.status === 'posted' && i.repId === rep.id);
    const totalSales = repInvoices.reduce((s, i) => s + i.totalAmountEGP, 0);
    const totalCogs = repInvoices.reduce((s, i) => s + (i.cogsTotal || 0), 0);
    const repExpenses = db.expenses
      .filter(e => e.salesRepId === rep.id)
      .reduce((s, e) => s + e.totalAmount, 0);

    const netProfit = totalSales - totalCogs - repExpenses;
    const margin = totalSales > 0 ? (netProfit / totalSales) * 100 : 0;

    return {
      rep,
      totalSales,
      totalCogs,
      repExpenses,
      netProfit,
      margin,
      invoicesCount: repInvoices.length,
    };
  });

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-black text-slate-900">إدارة مناديب المبيعات والعهد الميدانية</h2>
          <p className="text-xs text-slate-500 mt-1">
            تحميل البضاعة، تسوية العهد، مطابقة الفروق الفعلية، واحتساب ربحية المندوب بعد خصم المصروفات
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={openRepCreate}
            disabled={!canManageReps}
            className="flex items-center gap-2 px-3.5 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-xs transition disabled:opacity-40"
          >
            <UserCheck className="w-4 h-4" />
            <span>مندوب جديد</span>
          </button>
          <button
            onClick={() => {
              if (reps.length > 0) setSelectedRepId(reps[0].id);
              setShowOpenCustodyModal(true);
            }}
            disabled={reps.length === 0}
            title={reps.length === 0 ? 'سجّل مندوبي المبيعات أولاً من تبويب بيانات المندوبين' : ''}
            className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-600 text-slate-950 font-bold text-xs shadow-md transition disabled:opacity-40"
          >
            <Plus className="w-4 h-4" />
            <span>فتح عهدة مندوب جديدة</span>
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex flex-wrap gap-2 border-b border-slate-200 pb-2">
        <button
          onClick={() => setActiveTab('reps')}
          className={`px-4 py-2 rounded-xl text-xs font-bold transition ${
            activeTab === 'reps' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          بيانات المندوبين (Master Data)
        </button>
        <button
          onClick={() => setActiveTab('custody')}
          className={`px-4 py-2 rounded-xl text-xs font-bold transition ${
            activeTab === 'custody' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          العهد المفتوحة وحركات التحميل والمرتجع
        </button>
        <button
          onClick={() => setActiveTab('profitability')}
          className={`px-4 py-2 rounded-xl text-xs font-bold transition ${
            activeTab === 'profitability' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          ربحية المناديب (صافي المساهمة)
        </button>
      </div>

      {/* Representative master data (F2) */}
      {activeTab === 'reps' && (
        <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
          <div className="p-4 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="font-bold text-xs text-slate-800">بيانات مندوبي المبيعات (Sales Representatives)</h3>
              <p className="text-[11px] text-slate-500">
                المندوب المسجل هنا يظهر مباشرة في فواتير المبيعات، العهدة، التسوية، المصروفات، وتقرير الربحية
              </p>
            </div>
            <button
              onClick={openRepCreate}
              disabled={!canManageReps}
              className="flex items-center gap-2 px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs disabled:opacity-40"
            >
              <Plus className="w-4 h-4" />
              <span>تسجيل مندوب</span>
            </button>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-right text-xs">
              <thead className="bg-slate-100 text-slate-700 font-bold">
                <tr>
                  <th className="p-3.5">الكود</th>
                  <th className="p-3.5">الاسم</th>
                  <th className="p-3.5">الهاتف</th>
                  <th className="p-3.5 text-center">المستهدف الشهري (ج.م)</th>
                  <th className="p-3.5 text-center">المبيعات المحققة</th>
                  <th className="p-3.5 text-center">نسبة التحقق</th>
                  <th className="p-3.5 text-center">الحالة</th>
                  <th className="p-3.5 text-center">إجراءات</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {db.salesReps.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-12 text-center text-slate-400">
                      لا يوجد مندوبون مسجلون — اضغط «تسجيل مندوب» لإضافة أول مندوب
                    </td>
                  </tr>
                ) : (
                  db.salesReps.map(rep => {
                    const achieved = db.salesInvoices
                      .filter(i => i.status === 'posted' && i.repId === rep.id)
                      .reduce((s, i) => s + (i.totalAmountEGP || 0), 0);
                    const target = Number(rep.targetMonthlySales) || 0;
                    const attainment = target > 0 ? (achieved / target) * 100 : 0;
                    return (
                      <tr key={rep.id} className="hover:bg-slate-50/80">
                        <td className="p-3.5 font-mono font-bold text-slate-900">{rep.code}</td>
                        <td className="p-3.5 font-bold text-slate-800">{rep.name}</td>
                        <td className="p-3.5 font-mono text-slate-600">{rep.phone || '-'}</td>
                        <td className="p-3.5 text-center font-mono">{target.toLocaleString('ar-EG')}</td>
                        <td className="p-3.5 text-center font-mono font-bold text-slate-900">{achieved.toLocaleString('ar-EG')}</td>
                        <td className="p-3.5 text-center font-mono font-bold">
                          <span className={attainment >= 100 ? 'text-emerald-700' : 'text-amber-700'}>
                            {attainment.toFixed(1)}%
                          </span>
                        </td>
                        <td className="p-3.5 text-center">
                          <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${
                            rep.active ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'
                          }`}>
                            {rep.active ? 'نشط' : 'موقوف'}
                          </span>
                        </td>
                        <td className="p-3.5 text-center">
                          <div className="flex items-center justify-center gap-1.5">
                            <button
                              onClick={() => openRepEdit(rep)}
                              disabled={!canManageReps}
                              className="px-2 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-lg text-xs disabled:opacity-40"
                            >
                              تعديل
                            </button>
                            <button
                              onClick={() => handleToggleRepActive(rep)}
                              disabled={!canManageReps}
                              className={`px-2 py-1 font-bold rounded-lg text-xs border disabled:opacity-40 ${
                                rep.active
                                  ? 'bg-rose-50 text-rose-700 border-rose-200'
                                  : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              }`}
                            >
                              {rep.active ? 'إيقاف' : 'تنشيط'}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Representative create/edit modal */}
      {showRepModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md p-6 text-right space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">
                {editingRep ? `تعديل بيانات المندوب: ${editingRep.name}` : 'تسجيل مندوب مبيعات جديد'}
              </h3>
              <button onClick={() => setShowRepModal(false)} className="text-slate-400 hover:text-slate-700">✕</button>
            </div>

            {repError && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold">{repError}</div>
            )}

            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">كود المندوب</label>
                  <input
                    type="text"
                    value={repForm.code}
                    disabled={!!editingRep}
                    onChange={(e) => setRepForm({ ...repForm, code: e.target.value })}
                    placeholder="REP-01"
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono disabled:opacity-60"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">رقم الهاتف</label>
                  <input
                    type="text"
                    value={repForm.phone}
                    onChange={(e) => setRepForm({ ...repForm, phone: e.target.value })}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">اسم المندوب</label>
                <input
                  type="text"
                  value={repForm.name}
                  onChange={(e) => setRepForm({ ...repForm, name: e.target.value })}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">المستهدف الشهري (ج.م)</label>
                <input
                  type="number"
                  min="0"
                  value={repForm.targetMonthlySales}
                  onChange={(e) => setRepForm({ ...repForm, targetMonthlySales: Number(e.target.value) })}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button
                onClick={() => setShowRepModal(false)}
                className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs"
              >
                إلغاء
              </button>
              <button
                onClick={handleSaveRep}
                className="px-5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md"
              >
                {editingRep ? 'حفظ التعديلات' : 'تسجيل المندوب'}
              </button>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'custody' && (
        <div className="space-y-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
            <div className="p-4 bg-slate-50 border-b border-slate-200">
              <h3 className="font-bold text-xs text-slate-800">سجل عهد المناديب (Custody Reconciliation)</h3>
              <p className="text-[11px] text-slate-500">
                الرصيد المتوقع = الرصيد الافتتاحي + البضاعة المحملة - المبيعات - المرتجعات والمطابقة
              </p>
            </div>

            <table className="w-full text-right text-xs">
              <thead className="bg-slate-100 text-slate-700 font-bold">
                <tr>
                  <th className="p-3.5">رقم العهدة</th>
                  <th className="p-3.5">مندوب المبيعات</th>
                  <th className="p-3.5">تاريخ الفتح</th>
                  <th className="p-3.5 text-center">المحمل للعهدة</th>
                  <th className="p-3.5 text-center">المرتجع للمستودع</th>
                  <th className="p-3.5 text-center">المتبقي بالعهدة</th>
                  <th className="p-3.5 text-center">الحالة</th>
                  <th className="p-3.5 text-center">إجراءات العهدة</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {db.representativeCustodies.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-12 text-center text-slate-400">
                      لا توجد عهد مناديب مسجلة حالياً
                    </td>
                  </tr>
                ) : (
                  db.representativeCustodies.map(cust => {
                    const rep = db.salesReps.find(r => r.id === cust.repId);
                    const moves = db.custodyMovements.filter(m => m.custodyId === cust.id);
                    const loadedQty = moves.filter(m => m.movementType === 'loaded').reduce((s, m) => s + m.quantity, 0);
                    const returnedQty = moves.filter(m => m.movementType === 'returned').reduce((s, m) => s + m.quantity, 0);
                    const soldQty = moves.filter(m => m.movementType === 'sold').reduce((s, m) => s + m.quantity, 0);
                    const remainingQty = loadedQty - returnedQty - soldQty;
                    // Unit label for the custody quantities: the base unit of the
                    // items ACTUALLY held in this custody (never a global
                    // first-product fallback). Quantities are never converted.
                    const custodyUnit = custodyUnitLabel(db, cust.id);

                    return (
                      <tr key={cust.id} className="hover:bg-slate-50">
                        <td className="p-3.5 font-mono font-bold text-slate-900">{cust.custodyNumber}</td>
                        <td className="p-3.5 font-bold text-slate-800">{rep?.name}</td>
                        <td className="p-3.5 text-slate-600">{cust.openDate}</td>
                        <td className="p-3.5 text-center font-mono font-bold text-slate-900">{loadedQty} {custodyUnit}</td>
                        <td className="p-3.5 text-center font-mono text-emerald-700 font-bold">{returnedQty} {custodyUnit}</td>
                        <td className="p-3.5 text-center font-mono font-black text-amber-700">{remainingQty} {custodyUnit}</td>
                        <td className="p-3.5 text-center">
                          <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${
                            cust.status === 'open' ? 'bg-amber-100 text-amber-800' : 'bg-slate-100 text-slate-700'
                          }`}>
                            {cust.status === 'open' ? 'عهدة مفتوحة' : 'تمت التسوية'}
                          </span>
                        </td>
                        <td className="p-3.5 text-center">
                          {cust.status === 'open' ? (
                            <div className="flex items-center justify-center gap-1.5">
                              <button
                                onClick={() => {
                                  if (finishedProducts.length > 0) setLoadItemId(finishedProducts[0].id);
                                  setShowLoadModal(cust);
                                }}
                                className="px-2.5 py-1 bg-slate-900 hover:bg-slate-800 text-white font-bold rounded-lg text-xs"
                              >
                                تحميل بضاعة
                              </button>
                              <button
                                onClick={() => {
                                  if (finishedProducts.length > 0) setReturnItemId(finishedProducts[0].id);
                                  setShowReturnModal(cust);
                                }}
                                className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-lg text-xs"
                              >
                                إرجاع بضاعة
                              </button>
                              <button
                                onClick={() => openSettleModal(cust)}
                                className="px-2 py-1 bg-slate-200 hover:bg-slate-300 text-slate-800 font-semibold rounded-lg text-xs"
                              >
                                تسوية العهدة
                              </button>
                            </div>
                          ) : (
                            <span className="text-[11px] text-slate-400">مغلقة في {cust.settleDate}</span>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {activeTab === 'profitability' && (
        <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
          <div className="p-4 bg-slate-50 border-b border-slate-200">
            <h3 className="font-bold text-xs text-slate-800">تحليل ربحية ومساهمة مناديب المبيعات (Representative Profitability)</h3>
            <p className="text-[11px] text-slate-500">
              المبيعات - تكلفة البضاعة المباعة COGS - مصروفات وعمولات المندوب = صافي ربح ومساهمة المندوب
            </p>
          </div>

          <table className="w-full text-right text-xs">
            <thead className="bg-slate-100 text-slate-700 font-bold">
              <tr>
                <th className="p-3.5">مندوب المبيعات</th>
                <th className="p-3.5 text-center">إجمالي المبيعات</th>
                <th className="p-3.5 text-center">تكلفة البضاعة (COGS)</th>
                <th className="p-3.5 text-center">مصروفات وعمولات المندوب</th>
                <th className="p-3.5 text-center">صافي مساهمة المندوب</th>
                <th className="p-3.5 text-center">نسبة هامش الربح %</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {repProfitability.map(({ rep, totalSales, totalCogs, repExpenses, netProfit, margin }) => (
                <tr key={rep.id} className="hover:bg-slate-50">
                  <td className="p-3.5 font-bold text-slate-900">{rep.name}</td>
                  <td className="p-3.5 text-center font-mono font-bold">{totalSales.toLocaleString('ar-EG')} ج.م</td>
                  <td className="p-3.5 text-center font-mono text-slate-600">{totalCogs.toLocaleString('ar-EG')} ج.م</td>
                  <td className="p-3.5 text-center font-mono text-rose-600">{repExpenses.toLocaleString('ar-EG')} ج.م</td>
                  <td className="p-3.5 text-center font-mono font-black">
                    <span className={netProfit >= 0 ? 'text-emerald-700' : 'text-rose-700'}>
                      {netProfit.toLocaleString('ar-EG')} ج.م
                    </span>
                  </td>
                  <td className="p-3.5 text-center font-mono font-black text-indigo-700">
                    {margin.toFixed(1)}%
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Open Custody Modal */}
      {showOpenCustodyModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md p-6 text-right space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">فتح عهدة مندوب مبيعات جديدة</h3>
              <button onClick={() => setShowOpenCustodyModal(false)} className="text-slate-400 hover:text-white">✕</button>
            </div>

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">المندوب</label>
                <select
                  value={selectedRepId}
                  onChange={(e) => setSelectedRepId(e.target.value)}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                >
                  {reps.map(r => (
                    <option key={r.id} value={r.id}>{r.name} ({r.code})</option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">ملاحظات وخط السير</label>
                <input
                  type="text"
                  value={custodyNotes}
                  onChange={(e) => setCustodyNotes(e.target.value)}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button
                onClick={() => setShowOpenCustodyModal(false)}
                className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs"
              >
                إلغاء
              </button>
              <button
                onClick={handleOpenCustody}
                className="px-5 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 text-slate-950 font-bold text-xs shadow-md"
              >
                فتح العهدة
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Load Goods Modal */}
      {showLoadModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md p-6 text-right space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">
                تحميل بضاعة لعهدة {showLoadModal.custodyNumber}
              </h3>
              <button onClick={() => setShowLoadModal(null)} className="text-slate-400 hover:text-white">✕</button>
            </div>

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">المنتج المراد تحميله</label>
                <select
                  value={loadItemId}
                  onChange={(e) => setLoadItemId(e.target.value)}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                >
                  {finishedProducts.map(fp => (
                    <option key={fp.id} value={fp.id}>{fp.nameAr}</option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">الكمية المحملة ({displayUnitName(db, loadItemId)})</label>
                <input
                  type="number"
                  min="1"
                  value={loadQty}
                  onChange={(e) => setLoadQty(Number(e.target.value))}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">الصرف من مستودع</label>
                <select
                  value={loadWhId}
                  onChange={(e) => setLoadWhId(e.target.value)}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                >
                  <option value="wh-local">مستودع المنتج التام المحلي (WH-02)</option>
                </select>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button
                onClick={() => setShowLoadModal(null)}
                className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs"
              >
                إلغاء
              </button>
              <button
                onClick={handleExecuteLoad}
                className="px-5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md"
              >
                تأكيد التحميل وصرف المخزون
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Return Goods Modal */}
      {showReturnModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md p-6 text-right space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">
                إرجاع بضاعة متبقية من عهدة {showReturnModal.custodyNumber}
              </h3>
              <button onClick={() => setShowReturnModal(null)} className="text-slate-400 hover:text-white">✕</button>
            </div>

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">المنتج المرتجع</label>
                <select
                  value={returnItemId}
                  onChange={(e) => setReturnItemId(e.target.value)}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                >
                  {finishedProducts.map(fp => (
                    <option key={fp.id} value={fp.id}>{fp.nameAr}</option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">الكمية المرتجعة ({displayUnitName(db, returnItemId)})</label>
                <input
                  type="number"
                  min="1"
                  value={returnQty}
                  onChange={(e) => setReturnQty(Number(e.target.value))}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">إيداع في مستودع</label>
                <select
                  value={returnWhId}
                  onChange={(e) => setReturnWhId(e.target.value)}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                >
                  <option value="wh-local">مستودع المنتج التام المحلي (WH-02)</option>
                </select>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button
                onClick={() => setShowReturnModal(null)}
                className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs"
              >
                إلغاء
              </button>
              <button
                onClick={handleExecuteReturn}
                className="px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs shadow-md"
              >
                تأكيد الإرجاع للمستودع
              </button>
            </div>
          </div>
        </div>
      )}

      {/* YZ-61 — تسوية عهدة المندوب: حوار واحد كامل بدل prompt/confirm */}
      {settleModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-xl max-h-[92vh] overflow-y-auto p-6 text-right space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">
                تسوية عهدة {settleModal.custodyNumber}
              </h3>
              <button onClick={() => setSettleModal(null)} className="text-slate-400 hover:text-slate-700">✕</button>
            </div>

            <div className="text-xs text-slate-600">
              المندوب:{' '}
              <span className="font-bold text-slate-900">
                {reps.find(r => r.id === settleModal.repId)?.name || settleModal.repId}
              </span>
              {' '}— تاريخ الفتح: <span className="font-mono">{settleModal.openDate}</span>
            </div>

            {settleResult ? (
              <div className="rounded-xl bg-emerald-50 border border-emerald-200 p-3 text-[12px] text-emerald-900 whitespace-pre-wrap leading-6">
                {settleResult}
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">نقد سلّمه المندوب من العهدة</label>
                    <input
                      type="number" min="0" step="0.01"
                      value={settleCash}
                      onChange={(e) => setSettleCash(e.target.value)}
                      className="w-full p-2.5 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                    />
                    <p className="text-[11px] text-slate-500 mt-1">
                      لا يمكن أن يتجاوز النقد الفعلي الذي جمعه من هذه العهدة. اتركه صفرًا لو مفيش نقد.
                    </p>
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">نقد يُصرف للمندوب (رد/استرداد)</label>
                    <input
                      type="number" min="0" step="0.01"
                      value={settleRefund}
                      onChange={(e) => setSettleRefund(e.target.value)}
                      className="w-full p-2.5 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                    />
                    <p className="text-[11px] text-slate-500 mt-1">
                      لا يمكن أن يتجاوز النقد المُسلَّم في نفس التسوية.
                    </p>
                  </div>
                </div>

                {settleUnsold.length > 0 && (
                  <div className="rounded-xl bg-amber-50 border border-amber-300 p-3 space-y-2">
                    <p className="text-xs font-bold text-amber-900">
                      بضاعة لسه مع المندوب في هذه العهدة:
                    </p>
                    <ul className="text-[12px] text-amber-900 space-y-1">
                      {settleUnsold.map(u => (
                        <li key={u.itemId} className="flex items-center justify-between">
                          <span>{db.items.find(i => i.id === u.itemId)?.nameAr || u.itemId}</span>
                          <span className="font-mono font-bold">{u.remaining}</span>
                        </li>
                      ))}
                    </ul>
                    <label className="flex items-start gap-2 text-[11px] text-amber-900 font-semibold cursor-pointer">
                      <input type="checkbox" checked={settleAck} onChange={(e) => setSettleAck(e.target.checked)} className="mt-0.5" />
                      <span>
                        أقرّ بإغلاق العهدة مع بقاء هذه البضاعة مع المندوب. محاسبيًا: تُرحّل قيمتها من حساب العهد (1107)
                        إلى مصروف/عجز العهدة، فلا يبقى رصيد محتجز بعد الإغلاق.
                        <span className="block font-medium mt-0.5">الأفضل: «إرجاع بضاعة» للمخزون الأول قبل التسوية.</span>
                      </span>
                    </label>
                  </div>
                )}

                {settleError && (
                  <div className="rounded-xl bg-rose-50 border border-rose-200 p-3 text-[12px] text-rose-800 font-semibold whitespace-pre-wrap">
                    {settleError}
                  </div>
                )}
              </>
            )}

            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button
                onClick={() => setSettleModal(null)}
                className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs"
              >
                {settleResult ? 'إغلاق' : 'إلغاء'}
              </button>
              {!settleResult && (
                <button
                  onClick={handleSettleCustody}
                  className="px-5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md"
                >
                  تنفيذ التسوية
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
