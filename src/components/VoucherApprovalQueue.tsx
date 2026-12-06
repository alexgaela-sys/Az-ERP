import React, { useState } from 'react';
import { ShieldCheck, CheckCircle2, XCircle } from 'lucide-react';
import { erpDb } from '../services/db';
import { useDbVersion } from '../hooks/useDbVersion';
import { AuthService } from '../services/auth';
import { AuthorizationService } from '../services/authorization';
import { WorkflowService } from '../services/workflows';

/**
 * YZ-59 — فصل المهام على السندات: طابور السندات المعلّقة.
 *
 * A receipt/payment voucher created by someone who cannot approve it is stored
 * here instead of being posted. A different user holding the module's 'approve'
 * permission releases it; the approval replays the same creation path, so the
 * journal, balances and allocations are produced exactly once and by one code path.
 */
export const VoucherApprovalQueue: React.FC<{ module: 'customers' | 'suppliers' }> = ({ module }) => {
  const db = erpDb.getSnapshot();
  useDbVersion();
  const currentUser = AuthService.getCurrentSession()?.user;
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');

  const rows = (db.voucherApprovals || [])
    .filter(v => v.status === 'pending' && v.module === module)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));

  if (rows.length === 0) return null;
  const canApprove = AuthorizationService.enforce(module, 'approve').allowed;

  const approve = (id: string) => {
    const res = WorkflowService.approveVoucher({
      requestId: id,
      userId: currentUser?.id,
      userName: currentUser?.name || currentUser?.username,
    });
    if (!res.success) alert(res.error || 'تعذر اعتماد السند');
    else alert(`تم اعتماد السند وترحيله${res.paymentNumber ? ` — رقم ${res.paymentNumber}` : ''}`);
  };

  const reject = (id: string) => {
    const res = WorkflowService.rejectVoucher({
      requestId: id,
      reason: rejectReason,
      userId: currentUser?.id,
      userName: currentUser?.name || currentUser?.username,
    });
    if (!res.success) {
      alert(res.error || 'تعذر رفض السند');
      return;
    }
    setRejectingId(null);
    setRejectReason('');
  };

  return (
    <div className="bg-white rounded-2xl border border-amber-300 shadow-xs overflow-hidden">
      <div className="p-4 bg-amber-50 border-b border-amber-200 flex items-center justify-between">
        <h3 className="font-bold text-xs text-amber-900 flex items-center gap-2">
          <ShieldCheck className="w-4 h-4" />
          سندات معلّقة للاعتماد (فصل المهام)
        </h3>
        <span className="text-xs font-bold text-amber-900">{rows.length}</span>
      </div>
      <table className="w-full text-right text-xs">
        <thead className="bg-slate-100 text-slate-700 font-bold">
          <tr>
            <th className="p-3">النوع</th>
            <th className="p-3">الطرف</th>
            <th className="p-3 text-center">المبلغ</th>
            <th className="p-3 text-center">التاريخ</th>
            <th className="p-3">عمله السند</th>
            <th className="p-3">المرجع</th>
            <th className="p-3 text-center">إجراء</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {rows.map(r => (
            <tr key={r.id} className="hover:bg-amber-50/40">
              <td className="p-3 font-bold text-slate-800">
                {r.voucherKind === 'customer_receipt' ? 'سند قبض' : 'سند صرف'}
              </td>
              <td className="p-3 text-slate-700">{r.summary.partyName}</td>
              <td className="p-3 text-center font-mono font-bold">
                {r.summary.amount.toLocaleString('ar-EG')} {r.summary.currency}
              </td>
              <td className="p-3 text-center font-mono text-slate-600">{r.summary.date}</td>
              <td className="p-3 text-slate-700">{r.createdByName || r.createdBy}</td>
              <td className="p-3 text-slate-600">{r.summary.reference}</td>
              <td className="p-3 text-center">
                {!canApprove ? (
                  <span className="text-[11px] text-slate-500">مستني اعتماد مدير</span>
                ) : rejectingId === r.id ? (
                  <div className="flex items-center gap-1 justify-center">
                    <input
                      value={rejectReason}
                      onChange={(e) => setRejectReason(e.target.value)}
                      placeholder="سبب الرفض"
                      className="p-1.5 rounded-lg border border-rose-300 text-[11px] w-36"
                    />
                    <button onClick={() => reject(r.id)} className="px-2 py-1.5 rounded-lg bg-rose-600 text-white font-bold text-[11px]">تأكيد</button>
                    <button onClick={() => { setRejectingId(null); setRejectReason(''); }} className="px-2 py-1.5 rounded-lg bg-slate-200 font-bold text-[11px]">إلغاء</button>
                  </div>
                ) : (
                  <div className="flex items-center gap-1 justify-center">
                    <button
                      onClick={() => approve(r.id)}
                      className="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-[11px] inline-flex items-center gap-1"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" /> اعتماد
                    </button>
                    <button
                      onClick={() => setRejectingId(r.id)}
                      className="px-2.5 py-1.5 rounded-lg bg-white border border-rose-300 text-rose-700 font-bold text-[11px] inline-flex items-center gap-1"
                    >
                      <XCircle className="w-3.5 h-3.5" /> رفض
                    </button>
                  </div>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};
