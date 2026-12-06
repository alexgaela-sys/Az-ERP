// "إلغاء بعكس موثق" button for money documents that previously had no cancel
// path: receipt vouchers, payment vouchers, cheques and export collections.
//
// Same in-app dialog pattern as CancelDocButton (never window.prompt/confirm):
// the document is named, the reason is required, the service's own refusal is
// shown inside the dialog, and success is a notice instead of an alert.
import React, { useState } from 'react';
import { AuthService } from '../services/auth';
import { PermissionService, ModuleKey } from '../services/permissions';
import { ReversalService } from '../services/reversal';
import { PromptDialog } from './PromptDialog';

export type ReversalKind = 'customer_receipt' | 'supplier_payment' | 'cheque' | 'export_collection';

/** UI affordance only — the service layer is the real permission wall. */
export function canReverse(kind: ReversalKind): boolean {
  const user = AuthService.getCurrentSession()?.user;
  if (!user) return false;
  // The DOCUMENT's own module decides (owner decision 2026-12-06: Super Admin
  // only today). No treasury fallback — the cashier never sees this button.
  const module: ModuleKey = kind === 'customer_receipt' ? 'customers'
    : kind === 'supplier_payment' ? 'suppliers'
      : kind === 'cheque' ? 'cheques'
        : 'export';
  return PermissionService.getActionsForUser(user as never, module).includes('cancel');
}

const KIND_LABEL: Record<ReversalKind, string> = {
  customer_receipt: 'سند التحصيل',
  supplier_payment: 'سند الصرف',
  cheque: 'الشيك',
  export_collection: 'التحصيل',
};

export const ReversalButton: React.FC<{
  kind: ReversalKind;
  /** Payment id / cheque id / (unused for export collection). */
  id: string;
  /** The document number as printed on the voucher/cheque/shipment. */
  number: string;
  /** Export collection only: the shipment and the collection's own journal. */
  shipmentId?: string;
  journalEntryId?: string;
  label?: string;
  onDone?: () => void;
}> = ({ kind, id, number, shipmentId, journalEntryId, label, onDone }) => {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  if (!canReverse(kind)) return null;

  const submit = (reason: string) => {
    setBusy(true);
    setError(null);
    const res = kind === 'customer_receipt' ? ReversalService.cancelCustomerReceipt({ paymentId: id, reason })
      : kind === 'supplier_payment' ? ReversalService.cancelSupplierPayment({ paymentId: id, reason })
        : kind === 'cheque' ? ReversalService.cancelCheque({ chequeId: id, reason })
          : ReversalService.cancelExportCollection({ shipmentId: shipmentId || '', journalEntryId: journalEntryId || '', reason });
    setBusy(false);
    if (!res.success) {
      setError(res.error || 'فشل الإلغاء');
      return;
    }
    setOpen(false);
    setNotice(res.message || `تم إلغاء ${KIND_LABEL[kind]} ${number} بعكس محاسبي موثق.`);
    onDone?.();
  };

  return (
    <>
      <button
        type="button"
        onClick={() => { setOpen(true); setError(null); setNotice(null); }}
        className="px-2 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 text-[11px] font-bold border border-rose-200"
        title={`إلغاء ${KIND_LABEL[kind]} بعكس محاسبي موثق بسبب مكتوب`}
      >
        {label || 'إلغاء'}
      </button>

      <PromptDialog
        open={open}
        title={`إلغاء ${KIND_LABEL[kind]} ${number}`}
        description={
          <>
            <div>
              هيتم عمل قيد عكسي موثق يرجّع الحسابات والأرصدة وكروت الأطراف المرتبطة بالمستند،
              والمستند نفسه يفضل في السجل بحالة «ملغي» — مفيش حذف ومفيش تعديل للقيد الأصلي.
            </div>
            <div className="text-slate-500">لو محتاج تصحّح، اعمل مستندًا جديدًا بالقيم الصحيحة.</div>
          </>
        }
        label="سبب الإلغاء"
        required
        multiline
        placeholder="مثال: السند مسجّل بمبلغ/عميل غلط — تصحيح"
        confirmLabel="تأكيد الإلغاء"
        error={error}
        busy={busy}
        onSubmit={submit}
        onCancel={() => { setOpen(false); setError(null); }}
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
