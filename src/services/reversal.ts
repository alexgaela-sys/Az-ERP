// Document reversal (عكس/إلغاء) for the money documents that had no cancel path
// at all: receipt vouchers (سند تحصيل), payment vouchers (سند صرف), cheques
// (وارد/صادر) and export collections (تحصيل شحنة تصدير).
//
// Same rule the invoice / scrap-sale cancellations already follow: nothing is
// deleted and no journal is edited. The document gets a DOCUMENTED reversal
// (قيد عكسي) with a mandatory reason, every card the document moved (customer,
// supplier, bank, export shipment) moves back by exactly what it moved, a linked
// cheque is closed with the same reason, and the whole thing lands in the audit
// log. Cancelling twice is refused because the original journal is already
// flagged isReversed.
//
// YZ-54 (تقرير الاختبار 2026-12-06): before this, a wrong receipt or payment
// voucher could only be "fixed" by a manual journal from the ledger — which
// left the customer/supplier card, the bank card and the cheque untouched and
// silently out of step with the GL.
import { erpDb, generateErpId } from './db';
import { AccountingEngine } from './accounting';
import { AuthorizationService, GuardOptions } from './authorization';
import { ModuleKey } from './permissions';
import { PermissionAction } from '../types/erp';

export interface ReversalOptions extends GuardOptions {
  reason?: string;
}

export interface ReversalResult {
  success: boolean;
  error?: string;
  /** Ids of the reversal journals that were posted, oldest first. */
  reversalIds?: string[];
  message?: string;
}

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const today = () => new Date().toISOString().slice(0, 10);

/**
 * A reversal is a financial posting and is judged on the DOCUMENT's own module
 * only (receipts → customers, payments → suppliers, cheques → cheques, export
 * collections → export). Owner decision 2026-12-06: only the Super Admin holds
 * 'cancel' there today — and because the rule is the permission matrix, widening
 * it later is a matrix change, not a code change. No treasury fallback: the
 * cashier (Treasury Accountant) must never reverse a voucher.
 */
function guardCancel(module: ModuleKey, opts: GuardOptions) {
  const res = AuthorizationService.enforce(module, 'cancel', opts);
  if (res.allowed) return { allowed: true as const, userId: res.userId, userName: res.userName };
  return {
    allowed: false as const,
    userId: res.userId,
    userName: res.userName,
    error: `إلغاء هذا المستند مقصور على المشرف العام (Super Admin) — ${res.error || 'ليس لديك صلاحية إلغاء على هذا الموديول'}`,
  };
}

function reverseEntry(entryId: string, reason: string, userId: string, userName: string) {
  const res = AccountingEngine.reverseJournal(entryId, reason, userId, userName, { allowDocumentOwned: true });
  if (!res.success) return { ok: false as const, error: res.error };
  return { ok: true as const, reversalId: res.reversalEntry?.id || '' };
}

/** Entry numbers of the reversal journals just posted (for the audit line). */
function reversalNumbers(draft: { journalEntries: Array<{ id: string; entryNumber: string }> }, ids: string[]): string {
  return ids.map(id => draft.journalEntries.find(j => j.id === id)?.entryNumber).filter(Boolean).join('، ') || 'لا يوجد';
}

/** The journals a document posted, ignoring earlier reversals. */
function liveJournalsOf(sourceId: string) {
  const db = erpDb.getSnapshot();
  return db.journalEntries.filter(j =>
    j.sourceDocumentId === sourceId && !j.isReversed && j.sourceDocumentType !== 'journal_reversal');
}

export interface ExportCollectionRow {
  journalEntryId: string;
  date: string;
  amountUsd: number;
  amountEgp: number;
  exchangeRate: number;
  bookedEgp: number;
  bankName: string;
  isReversed: boolean;
}

export class ReversalService {
  /** Collections of one export shipment, oldest first (each one IS its journal). */
  public static listExportCollections(shipmentId: string): ExportCollectionRow[] {
    const db = erpDb.getSnapshot();
    const recvAcc = AccountingEngine.getMappedAccountId('customer_receivable_export', 'acc-1106');
    return db.journalEntries
      .filter(j => j.sourceDocumentType === 'export_collection' && j.sourceDocumentId === shipmentId)
      .sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.entryNumber).localeCompare(String(b.entryNumber), 'en', { numeric: true }))
      .map(j => {
        const debitLine = j.lines.find(l => (l.debit || 0) > 0);
        const recvLine = j.lines.find(l => l.accountId === recvAcc && (l.credit || 0) > 0);
        const egp = Number(debitLine?.debit) || 0;
        const rate = Number(debitLine?.exchangeRate) || 0;
        const bank = debitLine ? db.bankAccounts.find(b => b.glAccountId === debitLine.accountId) : undefined;
        return {
          journalEntryId: j.id,
          date: String(j.date),
          amountUsd: rate > 0 ? r2(egp / rate) : 0,
          amountEgp: r2(egp),
          exchangeRate: rate,
          bookedEgp: r2(Number(recvLine?.credit) || 0),
          bankName: bank ? `${bank.bankName} — ${bank.accountNumber}` : (debitLine?.accountNameAr || ''),
          isReversed: !!j.isReversed,
        };
      });
  }

  /**
   * Cancel a customer receipt voucher (سند تحصيل).
   * Restores: the customer card, the bank card (bank method), the receipt's
   * allocations, and the linked cheque (closed with the same reason — its own
   * later journals, e.g. a collection into the bank, are reversed too).
   */
  public static cancelCustomerReceipt(params: { paymentId: string } & ReversalOptions): ReversalResult {
    const guard = guardCancel('customers', params);
    if (!guard.allowed) return { success: false, error: guard.error };
    const reason = (params.reason || '').trim();
    if (!reason) return { success: false, error: 'إلغاء السند يتطلب سببًا مكتوبًا يتسجل في سجل التدقيق' };

    const db = erpDb.getSnapshot();
    const payment = db.payments.find(p => p.id === params.paymentId);
    if (!payment) return { success: false, error: 'السند غير موجود' };
    if (payment.paymentType !== 'customer_receipt') return { success: false, error: 'هذا السند ليس سند تحصيل من عميل' };
    if (payment.status === 'cancelled') return { success: false, error: `السند ${payment.paymentNumber} ملغي بالفعل` };

    const journal = payment.journalEntryId ? db.journalEntries.find(j => j.id === payment.journalEntryId) : undefined;
    if (!journal) return { success: false, error: `قيد السند ${payment.paymentNumber} غير موجود — لا يمكن عمل عكس بلا قيد أصلي` };
    if (journal.isReversed) return { success: false, error: `قيد السند ${payment.paymentNumber} معكوس مسبقًا` };

    const cheque = payment.chequeId ? db.cheques.find(c => c.id === payment.chequeId) : undefined;
    if (cheque && cheque.status === 'endorsed') {
      return {
        success: false,
        error: `الشيك ${cheque.chequeNumber} مظهَّر لمورد — ارجع التظهير من سند الصرف المرتبط بيه الأول، وبعدها ألغِ سند التحصيل`,
      };
    }

    // 1) the receipt's own journal
    const rev = reverseEntry(journal.id, `إلغاء سند تحصيل ${payment.paymentNumber}: ${reason}`, guard.userId, guard.userName);
    if (!rev.ok) return { success: false, error: rev.error };
    const reversalIds = [rev.reversalId];

    // 2) anything the linked cheque posted AFTER the receipt (e.g. its collection
    //    into the bank) — reversing the receipt alone would leave 1104 carrying a
    //    credit balance that nobody can explain.
    const chequeJournals = cheque
      ? liveJournalsOf(cheque.id).filter(j => j.id !== payment.journalEntryId)
      : [];
    for (const j of chequeJournals) {
      const r = reverseEntry(
        j.id,
        `إلغاء سند تحصيل ${payment.paymentNumber} — عكس حركة الشيك ${cheque!.chequeNumber}: ${reason}`,
        guard.userId, guard.userName,
      );
      if (!r.ok) {
        return {
          success: false,
          error: `تم عكس قيد السند لكن تعذّر عكس قيد الشيك ${j.entryNumber}: ${r.error}. راجع سجل الشيكات قبل أي إجراء تاني`,
        };
      }
      reversalIds.push(r.reversalId);
    }

    // 3) withholding adjustments a return already took off this receipt
    const withholdingAdjustments = db.withholdingAdjustments.filter(a => a.paymentId === payment.id);
    for (const a of withholdingAdjustments) {
      if (!a.journalEntryId) continue;
      const r = reverseEntry(a.journalEntryId, `إلغاء سند تحصيل ${payment.paymentNumber} — عكس تسوية الخصم الموثق ${a.adjustmentNumber}: ${reason}`, guard.userId, guard.userName);
      if (r.ok) reversalIds.push(r.reversalId);
    }

    const settlement = payment.currency === 'USD'
      ? r2(payment.amount)
      : r2((payment.amountEGP || 0) + (payment.withholdingAmountEGP || 0) - (payment.withholdingReversedAmountEGP || 0));

    erpDb.mutate(draft => {
      const target = draft.payments.find(p => p.id === payment.id);
      if (target) {
        target.status = 'cancelled';
        target.cancelledAt = new Date().toISOString();
        target.cancelledBy = guard.userName;
        target.cancelReason = reason;
        target.reversalJournalEntryIds = reversalIds;
      }

      const cust = draft.customers.find(c => c.id === payment.partyId);
      if (cust) cust.currentBalance = r2((cust.currentBalance || 0) + settlement);

      if (payment.paymentMethod === 'bank' && payment.bankAccountId) {
        const bank = draft.bankAccounts.find(b => b.id === payment.bankAccountId);
        if (bank) bank.currentBalance = r2(bank.currentBalance - payment.amount);
      }

      if (cheque) {
        const chq = draft.cheques.find(c => c.id === cheque.id);
        if (chq) {
          chq.status = 'cancelled';
          chq.statusDate = today();
          chq.cancelReason = reason;
        }
      }

      // the allocations this receipt created are released with it
      draft.paymentAllocations = draft.paymentAllocations.filter(a => a.paymentId !== payment.id);

      // the treasury line the receipt created goes with its journal
      const reversedSources = new Set<string>([journal.id, ...chequeJournals.map(j => j.id)]);
      draft.treasuryTransactions = draft.treasuryTransactions.filter(
        t => !(t.journalEntryId && reversedSources.has(t.journalEntryId)));

      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName || 'مدير النظام',
        module: 'الخزينة والمقبوضات',
        action: 'cancel',
        recordId: payment.id,
        description: `إلغاء سند تحصيل ${payment.paymentNumber} بمبلغ ${payment.amount.toLocaleString('ar-EG')} ${payment.currency} من العميل `
          + `${db.customers.find(c => c.id === payment.partyId)?.name || payment.partyId} بعكس محاسبي موثق `
          + `(المستند الأصلي ${journal.entryNumber} بتاريخ ${journal.date}، القيود العكسية: ${reversalNumbers(draft, reversalIds)}) `
          + `وإرجاع رصيد العميل بـ ${settlement.toLocaleString('ar-EG')}`
          + (payment.paymentMethod === 'bank' ? ` وخصم ${payment.amount.toLocaleString('ar-EG')} ${payment.currency} من رصيد البنك` : '')
          + (cheque ? ` وإلغاء الشيك ${cheque.chequeNumber}` : '')
          + ` — السبب: ${reason}`,
      });
    });

    return {
      success: true,
      reversalIds,
      message: `تم إلغاء السند ${payment.paymentNumber} بعكس محاسبي موثق — رجع رصيد العميل والأرصدة المرتبطة بيه.`,
    };
  }

  /**
   * Cancel a supplier payment voucher (سند صرف).
   * Restores the supplier card and the bank card, releases the treasury line and
   * closes the linked cheque (an endorsed incoming cheque goes back to
   * "أودع للتحصيل" because the endorsement is what this voucher was).
   */
  public static cancelSupplierPayment(params: { paymentId: string } & ReversalOptions): ReversalResult {
    const guard = guardCancel('suppliers', params);
    if (!guard.allowed) return { success: false, error: guard.error };
    const reason = (params.reason || '').trim();
    if (!reason) return { success: false, error: 'إلغاء السند يتطلب سببًا مكتوبًا يتسجل في سجل التدقيق' };

    const db = erpDb.getSnapshot();
    const payment = db.payments.find(p => p.id === params.paymentId);
    if (!payment) return { success: false, error: 'السند غير موجود' };
    if (payment.paymentType !== 'supplier_payment') return { success: false, error: 'هذا السند ليس سند صرف لمورد' };
    if (payment.status === 'cancelled') return { success: false, error: `السند ${payment.paymentNumber} ملغي بالفعل` };

    const journal = payment.journalEntryId ? db.journalEntries.find(j => j.id === payment.journalEntryId) : undefined;
    if (!journal) return { success: false, error: `قيد السند ${payment.paymentNumber} غير موجود — لا يمكن عمل عكس بلا قيد أصلي` };
    if (journal.isReversed) return { success: false, error: `قيد السند ${payment.paymentNumber} معكوس مسبقًا` };

    const cheque = payment.chequeId ? db.cheques.find(c => c.id === payment.chequeId) : undefined;

    const rev = reverseEntry(journal.id, `إلغاء سند صرف ${payment.paymentNumber}: ${reason}`, guard.userId, guard.userName);
    if (!rev.ok) return { success: false, error: rev.error };
    const reversalIds = [rev.reversalId];

    const chequeJournals = cheque
      ? liveJournalsOf(cheque.id).filter(j => j.id !== payment.journalEntryId)
      : [];
    for (const j of chequeJournals) {
      const r = reverseEntry(
        j.id,
        `إلغاء سند صرف ${payment.paymentNumber} — عكس حركة الشيك ${cheque!.chequeNumber}: ${reason}`,
        guard.userId, guard.userName,
      );
      if (!r.ok) {
        return {
          success: false,
          error: `تم عكس قيد السند لكن تعذّر عكس قيد الشيك ${j.entryNumber}: ${r.error}. راجع سجل الشيكات قبل أي إجراء تاني`,
        };
      }
      reversalIds.push(r.reversalId);
    }

    const supplierName = db.suppliers.find(s => s.id === payment.partyId)?.name || payment.partyId;

    erpDb.mutate(draft => {
      const target = draft.payments.find(p => p.id === payment.id);
      if (target) {
        target.status = 'cancelled';
        target.cancelledAt = new Date().toISOString();
        target.cancelledBy = guard.userName;
        target.cancelReason = reason;
        target.reversalJournalEntryIds = reversalIds;
      }

      const sup = draft.suppliers.find(s => s.id === payment.partyId);
      if (sup) sup.currentBalance = r2((sup.currentBalance || 0) + (payment.amountEGP || 0));

      if (payment.paymentMethod === 'bank' && payment.bankAccountId) {
        const bank = draft.bankAccounts.find(b => b.id === payment.bankAccountId);
        if (bank) bank.currentBalance = r2(bank.currentBalance + payment.amount);
      }

      if (cheque) {
        const chq = draft.cheques.find(c => c.id === cheque.id);
        if (chq) {
          if (chq.type === 'incoming') {
            // this voucher WAS the endorsement: the cheque is still uncollected
            chq.status = 'under_collection';
            chq.endorsedToSupplierId = undefined;
          } else {
            chq.status = 'cancelled';
          }
          chq.statusDate = today();
          chq.cancelReason = reason;
        }
      }

      const reversedSources = new Set<string>([journal.id, ...chequeJournals.map(j => j.id)]);
      draft.treasuryTransactions = draft.treasuryTransactions.filter(
        t => !(t.journalEntryId && reversedSources.has(t.journalEntryId)));

      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName || 'مدير النظام',
        module: 'المدفوعات والموردين',
        action: 'cancel',
        recordId: payment.id,
        description: `إلغاء سند صرف ${payment.paymentNumber} بمبلغ ${payment.amount.toLocaleString('ar-EG')} ${payment.currency} للمورد ${supplierName} `
          + `بعكس محاسبي موثق (المستند الأصلي ${journal.entryNumber} بتاريخ ${journal.date}، القيود العكسية: ${reversalNumbers(draft, reversalIds)}) `
          + `وإرجاع رصيد المورد بـ ${(payment.amountEGP || 0).toLocaleString('ar-EG')} ج.م`
          + (payment.paymentMethod === 'bank' ? ` وإرجاع ${payment.amount.toLocaleString('ar-EG')} ${payment.currency} لرصيد البنك` : '')
          + (cheque ? ` وتحرير الشيك ${cheque.chequeNumber}` : '')
          + ` — السبب: ${reason}`,
      });
    });

    return {
      success: true,
      reversalIds,
      message: `تم إلغاء السند ${payment.paymentNumber} بعكس محاسبي موثق — رجع رصيد المورد والأرصدة المرتبطة بيه.`,
    };
  }

  /**
   * Cancel a cheque that is NOT owned by a voucher (registered directly on the
   * cheques screen). Reverses its recognition and every transition journal and
   * restores the party card by the amount those journals had moved it.
   * A cheque created by a receipt/payment is cancelled through that voucher.
   */
  public static cancelCheque(params: { chequeId: string } & ReversalOptions): ReversalResult {
    const guard = guardCancel('cheques', params);
    if (!guard.allowed) return { success: false, error: guard.error };
    const reason = (params.reason || '').trim();
    if (!reason) return { success: false, error: 'إلغاء الشيك يتطلب سببًا مكتوبًا يتسجل في سجل التدقيق' };

    const db = erpDb.getSnapshot();
    const cheque = db.cheques.find(c => c.id === params.chequeId);
    if (!cheque) return { success: false, error: 'الشيك غير موجود' };
    if (cheque.status === 'cancelled') return { success: false, error: `الشيك ${cheque.chequeNumber} ملغي بالفعل` };
    if (cheque.status === 'endorsed') {
      return { success: false, error: `الشيك ${cheque.chequeNumber} مظهَّر لمورد — ارجع سند الصرف اللي ظهّره الأول` };
    }
    if (cheque.relatedTransactionId) {
      const owner = db.payments.find(p => p.id === cheque.relatedTransactionId);
      if (owner && owner.status !== 'cancelled') {
        return {
          success: false,
          error: `الشيك ${cheque.chequeNumber} مسجّل من ${owner.paymentType === 'customer_receipt' ? 'سند تحصيل' : 'سند صرف'} ${owner.paymentNumber} — `
            + 'ألغِ السند نفسه وهيرجع الشيك والأرصدة مع بعض',
        };
      }
    }

    const journals = liveJournalsOf(cheque.id);
    const reversalIds: string[] = [];
    let cardDelta = 0;
    for (const j of journals) {
      const r = reverseEntry(j.id, `إلغاء الشيك ${cheque.chequeNumber}: ${reason}`, guard.userId, guard.userName);
      if (!r.ok) {
        return { success: false, error: `تعذّر عكس القيد ${j.entryNumber}: ${r.error}`, reversalIds };
      }
      reversalIds.push(r.reversalId);
      // recognition moved the party card by -amount, a bounce/return moved it back
      if (j.sourceDocumentType === 'cheque_registration' || j.sourceDocumentType === 'cheque_recognition') {
        cardDelta += cheque.amount;
      } else if (/^CHQ-(bounced|returned)-/.test(String(j.reference || ''))) {
        cardDelta -= cheque.amount;
      }
    }

    const partyName = cheque.partyType === 'customer'
      ? (db.customers.find(c => c.id === cheque.partyId)?.name || cheque.partyId)
      : (db.suppliers.find(s => s.id === cheque.partyId)?.name || cheque.partyId);

    erpDb.mutate(draft => {
      const chq = draft.cheques.find(c => c.id === cheque.id);
      if (chq) {
        chq.status = 'cancelled';
        chq.statusDate = today();
        chq.cancelReason = reason;
      }
      if (Math.abs(cardDelta) > 0.004) {
        if (cheque.partyType === 'customer') {
          const cust = draft.customers.find(c => c.id === cheque.partyId);
          if (cust) cust.currentBalance = r2((cust.currentBalance || 0) + cardDelta);
        } else {
          const sup = draft.suppliers.find(s => s.id === cheque.partyId);
          if (sup) sup.currentBalance = r2((sup.currentBalance || 0) + cardDelta);
        }
      }
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName || 'مدير النظام',
        module: 'إدارة الشيكات',
        action: 'cancel',
        recordId: cheque.id,
        description: `إلغاء شيك ${cheque.type === 'incoming' ? 'وارد' : 'صادر'} رقم ${cheque.chequeNumber} بمبلغ `
          + `${cheque.amount.toLocaleString('ar-EG')} ${cheque.currency} للطرف ${partyName} بعكس محاسبي موثق `
          + `(القيود العكسية: ${reversalNumbers(draft, reversalIds)})`
          + (Math.abs(cardDelta) > 0.004 ? ` وتعديل رصيد الطرف بـ ${cardDelta.toLocaleString('ar-EG')}` : '')
          + ` — السبب: ${reason}`,
      });
    });

    return {
      success: true,
      reversalIds,
      message: `تم إلغاء الشيك ${cheque.chequeNumber} بعكس محاسبي موثق.`,
    };
  }

  /**
   * Cancel ONE export collection (تحصيل شحنة تصدير) — the shipment stays, the
   * money goes back: shipment collectedUsd, the USD bank card, the export
   * customer card and the FX gain/loss all reverse with the same journal.
   */
  public static cancelExportCollection(params: { shipmentId: string; journalEntryId: string } & ReversalOptions): ReversalResult {
    const guard = guardCancel('export', params);
    if (!guard.allowed) return { success: false, error: guard.error };
    const reason = (params.reason || '').trim();
    if (!reason) return { success: false, error: 'إلغاء التحصيل يتطلب سببًا مكتوبًا يتسجل في سجل التدقيق' };

    const db = erpDb.getSnapshot();
    const shipment = db.exportShipments.find(s => s.id === params.shipmentId);
    if (!shipment) return { success: false, error: 'شحنة التصدير غير موجودة' };
    const journal = db.journalEntries.find(j => j.id === params.journalEntryId);
    if (!journal) return { success: false, error: 'قيد التحصيل غير موجود' };
    if (journal.sourceDocumentType !== 'export_collection' || journal.sourceDocumentId !== shipment.id) {
      return { success: false, error: 'هذا القيد ليس تحصيلًا لهذه الشحنة' };
    }
    if (journal.isReversed) return { success: false, error: 'هذا التحصيل معكوس مسبقًا' };

    const row = ReversalService.listExportCollections(shipment.id).find(x => x.journalEntryId === journal.id);
    const usd = row?.amountUsd || 0;
    const bookedEgp = row?.bookedEgp || 0;
    if (!(usd > 0)) return { success: false, error: 'تعذّر قراءة مبلغ التحصيل من القيد — راجع القيد يدويًا' };

    const rev = reverseEntry(journal.id, `إلغاء تحصيل شحنة ${shipment.shipmentNumber} (${usd}$): ${reason}`, guard.userId, guard.userName);
    if (!rev.ok) return { success: false, error: rev.error };
    const reversalIds = [rev.reversalId];

    const debitLine = journal.lines.find(l => (l.debit || 0) > 0);
    const bank = debitLine ? db.bankAccounts.find(b => b.glAccountId === debitLine.accountId) : undefined;
    const cust = db.customers.find(c => c.id === shipment.customerId);

    erpDb.mutate(draft => {
      const shp = draft.exportShipments.find(s => s.id === shipment.id);
      if (shp) {
        shp.collectedUsd = Math.max(0, r2((shp.collectedUsd || 0) - usd));
        shp.collectionStatus = shp.collectedUsd >= shp.usdRevenue - 0.0001
          ? 'collected'
          : (shp.collectedUsd > 0 ? 'partially_collected' : 'pending');
      }
      if (bank) {
        const b = draft.bankAccounts.find(x => x.id === bank.id);
        if (b) b.currentBalance = r2(b.currentBalance - usd);
      }
      const c = draft.customers.find(x => x.id === shipment.customerId);
      if (c) c.currentBalance = r2((c.currentBalance || 0) + (c.currency === 'USD' ? usd : bookedEgp));

      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName || 'مدير النظام',
        module: 'التصدير - التحصيلات',
        action: 'cancel',
        recordId: shipment.id,
        description: `إلغاء تحصيل ${usd.toLocaleString('en-US')}$ من شحنة ${shipment.shipmentNumber} `
          + `(المستند الأصلي ${journal.entryNumber} بتاريخ ${journal.date}، القيود العكسية: ${reversalNumbers(draft, reversalIds)}) بعكس محاسبي موثق — `
          + `المحصّل بقى ${(Math.max(0, r2((shipment.collectedUsd || 0) - usd))).toLocaleString('en-US')}$ `
          + `من ${shipment.usdRevenue.toLocaleString('en-US')}$`
          + (cust ? ` وإرجاع مديونية العميل ${cust.name}` : '')
          + ` — السبب: ${reason}`,
      });
    });

    return {
      success: true,
      reversalIds: [rev.reversalId],
      message: `تم إلغاء تحصيل ${usd.toLocaleString('en-US')}$ من الشحنة ${shipment.shipmentNumber} بعكس محاسبي موثق.`,
    };
  }
}
