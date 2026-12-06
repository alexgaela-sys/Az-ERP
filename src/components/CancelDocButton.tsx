// Super-Admin-only "cancel document" button (full reversal: GL + stock + balances).
//
// The reason used to come from window.prompt with a follow-up window.confirm
// and window.alert (bug 7 / recommendation 6 of the 2026-12-06 test report:
// native dialogs close themselves in some environments and carry no context).
// It is an in-app dialog now: required reason, the document it applies to, the
// service's own warnings inline, and a success notice instead of an alert.
import React, { useState } from 'react';
import { AuthService } from '../services/auth';
import { DocumentAdminService } from '../services/documentAdmin';
import { PromptDialog } from './PromptDialog';

type Kind = 'sales_invoice' | 'purchase_invoice' | 'sales_return' | 'purchase_return';

export function isSuperAdminSession(): boolean {
  return AuthService.getCurrentSession()?.user.role === 'Super Admin';
}

export const CancelDocButton: React.FC<{ kind: Kind; id: string; number: string; status: string }> = ({ kind, id, number, status }) => {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsAck, setNeedsAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  if (!isSuperAdminSession() || status === 'cancelled') return null;

  const callCancel = (reason: string, confirmPaymentWarning?: boolean) => {
    const o = { reason, confirmPaymentWarning };
    return kind === 'sales_invoice' ? DocumentAdminService.cancelSalesInvoice(id, o) :
      kind === 'purchase_invoice' ? DocumentAdminService.cancelPurchaseInvoice(id, o) :
      kind === 'sales_return' ? DocumentAdminService.cancelSalesReturn(id, o) :
      DocumentAdminService.cancelPurchaseReturn(id, o);
  };

  const submit = (reason: string) => {
    setBusy(true);
    setError(null);
    const res = callCancel(reason, needsAck);
    setBusy(false);
    // YZ-21: this invoice already has customer receipts allocated to it — show
    // the exact warning and ask again before actually cancelling.
    if (!res.success && res.requiresConfirmation && !needsAck) {
      setNeedsAck(true);
      setError(`${res.error || 'هذا المستند مرتبط بحركات أخرى.'}\n\nاضغط «تأكيد» مرة أخرى للمتابعة رغم التحذير.`);
      return;
    }
    if (!res.success) {
      setError(res.error || 'فشل الإلغاء');
      return;
    }
    setOpen(false);
    setNeedsAck(false);
    setNotice(`تم إلغاء ${number} بنجاح — تم عكس القيود والمخزون والأرصدة.`);
  };

  return (
    <>
      <button
        onClick={() => { setOpen(true); setError(null); setNeedsAck(false); setNotice(null); }}
        className="px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-semibold border border-rose-200"
      >
        إلغاء
      </button>

      <PromptDialog
        open={open}
        title={`إلغاء المستند ${number}`}
        description={
          <>
            <div>سيتم عكس القيود المحاسبية والمخزون وأرصدة الأطراف المرتبطة بهذا المستند، ولا يمكن التراجع عن الإلغاء.</div>
            <div className="text-slate-500">لإعادة إدخاله بعد التصحيح، أنشئ مستندًا جديدًا.</div>
          </>
        }
        label="سبب الإلغاء"
        required
        multiline
        placeholder="مثال: فاتورة مُرحَّلة بالخطأ — تصحيح الكمية/السعر"
        confirmLabel={needsAck ? 'تأكيد رغم التحذير' : 'تأكيد الإلغاء'}
        error={error}
        busy={busy}
        onSubmit={submit}
        onCancel={() => { setOpen(false); setNeedsAck(false); setError(null); }}
      />

      {notice && (
        <div className="fixed bottom-6 left-6 z-50 max-w-md rounded-xl bg-emerald-600 text-white px-4 py-3 text-xs font-bold shadow-xl flex items-start gap-3">
          <span>{notice}</span>
          <button onClick={() => setNotice(null)} className="text-white/80 hover:text-white">✕</button>
        </div>
      )}
    </>
  );
};
