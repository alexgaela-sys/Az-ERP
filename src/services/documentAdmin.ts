// Super-Admin-only document administration: full cancellation (reversal) of posted
// sales / purchase invoices and returns, plus correction of opening stock.
// "Edit" = cancel + re-enter (cleanest accounting trail: nothing is overwritten,
// every correction is a visible reversing journal + audit log).
import { erpDb, generateErpId } from './db';
import { AccountingEngine } from './accounting';
import { AuthorizationService } from './authorization';
import { WorkflowService } from './workflows';
import { InventoryTransaction } from '../types/erp';

export type CancellableDoc = 'sales_invoice' | 'purchase_invoice' | 'sales_return' | 'purchase_return';
export interface AdminOptions { userId?: string; userName?: string; reason?: string; confirmPaymentWarning?: boolean; }
export interface AdminResult { success: boolean; error?: string; reversedJournals?: number; requiresConfirmation?: boolean; }

const r2 = (n: number) => Math.round(n * 100) / 100;

export class DocumentAdminService {
  private static fail(error: string): AdminResult { return { success: false, error }; }

  /** Journals that belong to a document (not yet reversed, not reversals). */
  private static journalsOf(ids: string[]) {
    const db = erpDb.getSnapshot();
    return db.journalEntries.filter(j =>
      !!j.sourceDocumentId && ids.includes(j.sourceDocumentId) && j.sourceDocumentType !== 'journal_reversal');
  }

  /** Inventory transactions of the document, ignoring earlier cancellation entries. */
  private static txsOf(docNumbers: string[]): InventoryTransaction[] {
    const db = erpDb.getSnapshot();
    return db.inventoryTransactions.filter(t =>
      docNumbers.includes(t.documentNumber) && t.documentType !== 'document_cancellation');
  }

  /** Pre-check: receipts can be removed only if their batch still holds the quantity. */
  private static checkInventory(txs: InventoryTransaction[]): string | undefined {
    const db = erpDb.getSnapshot();
    const need = new Map<string, number>();
    for (const t of txs) {
      if (t.quantityIn > 0) {
        const key = `${t.itemId}|${t.warehouseId}|${t.batchNumber}`;
        need.set(key, (need.get(key) || 0) + t.quantityIn);
      }
    }
    for (const [key, qty] of need) {
      const [itemId, warehouseId, batchNumber] = key.split('|');
      const b = db.batches.find(x => x.itemId === itemId && x.warehouseId === warehouseId && x.batchNumber === batchNumber);
      const have = b ? b.quantity : 0;
      if (have + 1e-9 < qty) {
        const item = db.items.find(i => i.id === itemId);
        return `لا يمكن الإلغاء: الكمية المستلمة من الصنف (${item?.nameAr || itemId}) تم صرف جزء منها (المتاح ${have} من ${qty}). ألغِ المستندات اللاحقة أولاً`;
      }
    }
    return undefined;
  }

  private static cancel(kind: CancellableDoc, docId: string, opts: AdminOptions): AdminResult {
    const guard = AuthorizationService.requireSuperAdmin(opts);
    if (!guard.allowed) return this.fail(guard.error || 'غير مصرح');
    const reason = (opts.reason || '').trim();
    if (!reason) return this.fail('سبب الإلغاء مطلوب');

    const db = erpDb.getSnapshot();
    type Doc = { id: string; status: string; journalEntryId?: string };
    let doc: (Doc & Record<string, any>) | undefined;
    let number = '';
    if (kind === 'sales_invoice') { doc = db.salesInvoices.find(d => d.id === docId) as any; number = doc?.invoiceNumber; }
    if (kind === 'purchase_invoice') { doc = db.purchaseInvoices.find(d => d.id === docId) as any; number = doc?.invoiceNumber; }
    if (kind === 'sales_return') { doc = db.salesReturns.find(d => d.id === docId) as any; number = doc?.returnNumber; }
    if (kind === 'purchase_return') { doc = db.purchaseReturns.find(d => d.id === docId) as any; number = doc?.returnNumber; }
    if (!doc) return this.fail('المستند غير موجود');
    if (doc.status === 'cancelled') return this.fail('المستند ملغي مسبقًا');

    // ---- unsupported side effects → refuse before touching anything ----
    if (kind === 'sales_return') {
      if ((doc.withholdingReversedAmountEGP || 0) > 0 ||
          db.withholdingAdjustments.some(w => w.salesReturnId === doc!.id)) {
        return this.fail('مرتجع المبيعات مرتبط بتسوية ضريبة خصم وإضافة — يلزم تسويتها يدويًا قبل الإلغاء');
      }
    }
    if (kind === 'sales_invoice') {
      if (db.salesReturns.some(r => r.invoiceId === doc!.id && r.status !== 'cancelled')) {
        return this.fail('على الفاتورة مرتجعات مبيعات — ألغِ المرتجعات أولاً');
      }
      if (db.exportShipments?.some(s => s.salesInvoiceId === doc!.id)) {
        return this.fail('الفاتورة مرتبطة بشحنة تصدير — فك الارتباط أولاً');
      }
    }
    if (kind === 'purchase_invoice') {
      if (db.purchaseReturns.some(r => r.purchaseInvoiceId === doc!.id && r.status !== 'cancelled')) {
        return this.fail('على الفاتورة مرتجعات مشتريات — ألغِ المرتجعات أولاً');
      }
    }

    // YZ-46 (بند 11): cancelling a document that sits in a CLOSED accounting period
    // used to go through: the reversal landed in today's period, the closed month
    // kept showing the document as live, and the two stopped agreeing. A closed
    // period is only touched after it is reopened on purpose.
    const docDate = String((doc as any).date || new Date().toISOString().slice(0, 10)).slice(0, 10);
    const periodCheck = AccountingEngine.isPeriodOpen(docDate);
    if (!periodCheck.isOpen) {
      return this.fail(`لا يمكن إلغاء ${number}: المستند بتاريخ ${docDate} — ${periodCheck.errorAr}`);
    }

    const journals = this.journalsOf([doc.id]).filter(j => !j.isReversed);
    const txs = this.txsOf([number]);
    const invErr = this.checkInventory(txs);
    if (invErr) return this.fail(invErr);

    // YZ-21 fix: cancelling a sales invoice that already has customer
    // receipts allocated against it used to go straight through with no
    // warning at all. Those payments are their OWN documents (their own
    // journal, never reversed by this cancellation) — only the invoice's
    // receivable is removed (two lines below, `currentBalance -= totalAmount`),
    // so the net effect is a CREDIT balance left on the customer's account
    // for the amount they already paid. That is the correct accounting
    // outcome, not a bug — but the person cancelling needs to see it coming
    // and confirm it, not discover it afterward. Decided and worded with the
    // user in an earlier session.
    if (kind === 'sales_invoice' && !opts.confirmPaymentWarning) {
      const receiptsTotal = r2(
        db.paymentAllocations
          .filter(a => a.invoiceType === 'sales' && a.invoiceId === doc!.id)
          .reduce((s, a) => s + a.allocatedAmount, 0)
      );
      if (receiptsTotal > 0.009) {
        return {
          success: false,
          requiresConfirmation: true,
          error: `تأكيد قبل التنفيذ: هذه الفاتورة عليها مقبوضات بقيمة ${receiptsTotal} جنيه. إلغاؤها هيسيب رصيد دائن للعميل بنفس القيمة. هل تكمل الإلغاء؟ [إلغاء/رجوع]`,
        };
      }
    }

    // ---- 1) GL: reverse every journal of the document ----
    let reversed = 0;
    for (const j of journals) {
      const res = AccountingEngine.reverseJournal(j.id, `إلغاء ${number}: ${reason}`, guard.userId, guard.userName, { allowDocumentOwned: true });
      if (!res.success) {
        return { success: false, reversedJournals: reversed, error: `فشل عكس القيد ${j.entryNumber}: ${res.error}` };
      }
      reversed++;
    }

    // ---- 2) stock + balances + status in one atomic mutation ----
    const today = new Date().toISOString().slice(0, 10);
    erpDb.mutate(draft => {
      for (const t of txs) {
        if (t.quantityOut > 0) {
          // restore consumed stock into its batch at the issued cost (value-preserving)
          let b = draft.batches.find(x => x.itemId === t.itemId && x.warehouseId === t.warehouseId && x.batchNumber === t.batchNumber);
          if (b) {
            const q = b.quantity + t.quantityOut;
            b.unitCost = q > 0 ? (b.quantity * b.unitCost + t.quantityOut * t.unitCost) / q : t.unitCost;
            b.quantity = q;
          } else {
            draft.batches.push({
              id: generateErpId('bat'), batchNumber: t.batchNumber || `CXL-${number}`,
              itemId: t.itemId, warehouseId: t.warehouseId, productionDate: t.date, expiryDate: '',
              quantity: t.quantityOut, unitCost: t.unitCost,
            });
          }
        } else if (t.quantityIn > 0) {
          const b = draft.batches.find(x => x.itemId === t.itemId && x.warehouseId === t.warehouseId && x.batchNumber === t.batchNumber);
          if (b) b.quantity = Math.max(0, b.quantity - t.quantityIn);
        }
        const balanceAfter = draft.batches
          .filter(x => x.itemId === t.itemId && x.warehouseId === t.warehouseId)
          .reduce((s, x) => s + x.quantity, 0);
        draft.inventoryTransactions.push({
          id: generateErpId('itx'), date: today, documentType: 'document_cancellation',
          documentNumber: number, movementType: 'inventory_adjustment', itemId: t.itemId,
          warehouseId: t.warehouseId, batchNumber: t.batchNumber,
          quantityIn: t.quantityOut, quantityOut: t.quantityIn, balanceAfter,
          unitCost: t.unitCost, totalCost: t.totalCost, notes: `عكس حركة ${number} - إلغاء مستند`,
        });
      }

      // party balances (the same single movement the document made)
      // YZ-33: a cheque-method invoice carries the party balance exactly like a
      // credit one (the GL line is the receivable/payable until the cheque is
      // registered), so its cancellation must release it the same way.
      if (kind === 'sales_invoice' && (doc!.paymentMethod === 'credit' || doc!.paymentMethod === 'cheque')) {
        const c = draft.customers.find(x => x.id === doc!.customerId);
        if (c) c.currentBalance = r2((c.currentBalance || 0) - doc!.totalAmount);
      }
      if (kind === 'purchase_invoice' && (doc!.paymentMethod === 'credit' || doc!.paymentMethod === 'cheque')) {
        const s = draft.suppliers.find(x => x.id === doc!.supplierId);
        if (s) s.currentBalance = r2((s.currentBalance || 0) - doc!.totalAmountEGP);
      }
      if (kind === 'sales_return') {
        const c = draft.customers.find(x => x.id === doc!.customerId);
        if (c) c.currentBalance = r2((c.currentBalance || 0) + doc!.totalAmount);
      }
      if (kind === 'purchase_return') {
        const s = draft.suppliers.find(x => x.id === doc!.supplierId);
        if (s) s.currentBalance = r2((s.currentBalance || 0) + doc!.totalAmount + (doc!.totalVat || 0));
      }

      // YZ-47 (بند 13): the receipts allocated to this invoice were left pointing at
      // a cancelled document — the customer's money showed as "paid against invoice
      // X" while X no longer existed, and the credit it left behind was invisible.
      // The allocation is released here so the receipt stands as unallocated credit
      // on the customer's account (the balance movement above already produced it).
      let releasedAllocations = 0;
      if (kind === 'sales_invoice' || kind === 'purchase_invoice') {
        const invType = kind === 'sales_invoice' ? 'sales' : 'purchase';
        const keep: typeof draft.paymentAllocations = [];
        for (const a of draft.paymentAllocations) {
          if (a.invoiceId === docId && a.invoiceType === invType) { releasedAllocations += Number(a.allocatedAmount) || 0; continue; }
          keep.push(a);
        }
        draft.paymentAllocations = keep;
      }

      // cash documents: drop the linked treasury receipt, rep-custody sale lines
      const jIds = new Set(journals.map(j => j.id));
      draft.treasuryTransactions = draft.treasuryTransactions.filter(t => !(t.journalEntryId && jIds.has(t.journalEntryId)));
      if (kind === 'sales_invoice') {
        draft.custodyMovements = draft.custodyMovements.filter(m => m.referenceDoc !== number);
      }

      const target: any =
        kind === 'sales_invoice' ? draft.salesInvoices.find(d => d.id === docId) :
        kind === 'purchase_invoice' ? draft.purchaseInvoices.find(d => d.id === docId) :
        kind === 'sales_return' ? draft.salesReturns.find(d => d.id === docId) :
        draft.purchaseReturns.find(d => d.id === docId);
      if (target) {
        target.status = 'cancelled';
        target.cancelledAt = new Date().toISOString();
        target.cancelledBy = guard.userName;
        target.cancelReason = reason;
      }

      draft.auditLogs.push({
        id: generateErpId('aud'), timestamp: new Date().toISOString(),
        userId: guard.userId, userName: guard.userName || 'Super Admin',
        module: 'إدارة المستندات', action: 'cancel', recordId: docId,
        description: `إلغاء ${number} (${kind}) — السبب: ${reason}`
          + (releasedAllocations > 0 ? ` — تم تحرير تخصيصات بقيمة ${releasedAllocations.toLocaleString('ar-EG')} ج.م لتصبح رصيدًا دائنًا غير مخصص` : ''),
      });
    });
    return { success: true, reversedJournals: reversed };
  }

  /**
   * YZ-49 (بند 10): a real "edit" for a posted invoice, for the Super Admin.
   *
   * The accounting trail is never overwritten: the original document is fully
   * reversed (journals + stock + party balance, exactly as `cancel` does) and a
   * replacement document is posted with the corrected values. The original keeps
   * its number and points at its replacement (`revisedIntoInvoiceId`), the
   * replacement points back (`replacesInvoiceId`), and both legs are in the audit
   * log — so "who changed what" stays answerable, which cancel + re-enter could
   * not answer.
   *
   * Refused when the document already has effects that hang off it (returns,
   * export shipment, receipts allocated to it, rep-custody stock): those have to
   * be dealt with first, otherwise the correction would silently leave them
   * pointing at a document that no longer exists.
   */
  private static editGuard(kind: CancellableDoc, doc: any, opts: AdminOptions) {
    const guard = AuthorizationService.requireSuperAdmin(opts);
    if (!guard.allowed) return { error: guard.error || 'غير مصرح', guard };
    if (!doc) return { error: 'المستند غير موجود', guard };
    if (doc.status === 'cancelled') return { error: 'المستند ملغي — لا يمكن تعديله', guard };
    const db = erpDb.getSnapshot();
    if (kind === 'sales_invoice') {
      if (db.salesReturns.some((r: any) => r.invoiceId === doc.id && r.status !== 'cancelled')) {
        return { error: 'على الفاتورة مرتجعات مبيعات — ألغِ المرتجعات أولاً ثم عدّل', guard };
      }
      if (db.exportShipments?.some((s: any) => s.salesInvoiceId === doc.id)) {
        return { error: 'الفاتورة مرتبطة بشحنة تصدير — فك الارتباط أولاً', guard };
      }
      if (doc.stockSource === 'rep_custody') {
        return { error: 'فاتورة مبيعات من عهدة مندوب — سوِّ العهدة أولاً ثم عدّل', guard };
      }
      if (db.paymentAllocations.some((a: any) => a.invoiceId === doc.id && a.invoiceType === 'sales')) {
        return { error: 'على الفاتورة سندات تحصيل مخصصة — حرِّر التحصيل أولاً ثم عدّل (أو ألغِ الفاتورة)' , guard };
      }
    }
    if (kind === 'purchase_invoice') {
      if (db.purchaseReturns.some((r: any) => r.purchaseInvoiceId === doc.id && r.status !== 'cancelled')) {
        return { error: 'على الفاتورة مرتجعات مشتريات — ألغِ المرتجعات أولاً ثم عدّل', guard };
      }
      if (db.paymentAllocations.some((a: any) => a.invoiceId === doc.id && a.invoiceType === 'purchase')) {
        return { error: 'على الفاتورة سدادات مخصصة — حرِّر السداد أولاً ثم عدّل', guard };
      }
    }
    const docDate = String(doc.date || '').slice(0, 10);
    const periodCheck = AccountingEngine.isPeriodOpen(docDate);
    if (!periodCheck.isOpen) {
      return { error: `لا يمكن تعديل المستند: تاريخه ${docDate} — ${periodCheck.errorAr}`, guard };
    }
    return { error: undefined as string | undefined, guard };
  }

  private static markRevision(oldId: string, newId: string, guard: { userId?: string; userName?: string }, reason: string, kindLabel: string) {
    erpDb.mutate((draft: any) => {
      const oldDoc = kindLabel === 'sales'
        ? draft.salesInvoices.find((d: any) => d.id === oldId)
        : draft.purchaseInvoices.find((d: any) => d.id === oldId);
      const newDoc = kindLabel === 'sales'
        ? draft.salesInvoices.find((d: any) => d.id === newId)
        : draft.purchaseInvoices.find((d: any) => d.id === newId);
      if (oldDoc) oldDoc.revisedIntoInvoiceId = newId;
      if (newDoc) newDoc.replacesInvoiceId = oldId;
      draft.auditLogs.push({
        id: generateErpId('aud'), timestamp: new Date().toISOString(),
        userId: guard.userId, userName: guard.userName || 'Super Admin',
        module: 'إدارة المستندات', action: 'edit', recordId: newId,
        description: `تعديل ${oldDoc?.invoiceNumber || oldId} — استُبدلت بـ ${newDoc?.invoiceNumber || newId}. السبب: ${reason}`,
      });
    });
  }

  public static editSalesInvoice(
    invoiceId: string,
    data: Omit<Parameters<typeof WorkflowService.createSalesInvoice>[0], 'userId' | 'userName' | 'isTest'>,
    opts: AdminOptions,
  ): AdminResult & { newInvoiceId?: string; newInvoiceNumber?: string } {
    const db = erpDb.getSnapshot();
    const inv: any = db.salesInvoices.find(d => d.id === invoiceId);
    const check = this.editGuard('sales_invoice', inv, opts);
    if (check.error) return this.fail(check.error);
    const guard = check.guard;
    const reason = (opts.reason || '').trim() || 'تعديل فاتورة من الإدارة';

    // Snapshot of the original, so a failed replacement can be rolled back.
    const origLines = db.salesInvoiceLines.filter((l: any) => l.invoiceId === invoiceId);
    const original = {
      customerId: inv.customerId, channel: inv.channel, warehouseId: inv.warehouseId,
      repId: inv.repId, stockSource: inv.stockSource, custodyId: inv.custodyId,
      paymentMethod: inv.paymentMethod, currency: inv.currency, exchangeRate: inv.exchangeRate,
      date: inv.date, notes: inv.notes, taxTreatment: inv.taxTreatment,
      applyWithholding: inv.withholdingEnabled,
      lines: origLines.map((l: any) => ({
        itemId: l.itemId, quantity: l.quantity, freeQuantity: l.freeQuantity || 0,
        unitPrice: l.unitPrice, vatRate: l.vatRate,
      })),
    } as Parameters<typeof WorkflowService.createSalesInvoice>[0];

    const cancelled = this.cancel('sales_invoice', invoiceId, { ...opts, userId: guard.userId, userName: guard.userName, reason: `تعديل فاتورة — ${reason}` });
    if (!cancelled.success) return cancelled;

    const created = WorkflowService.createSalesInvoice({
      ...(data as any), userId: guard.userId, userName: guard.userName, isTest: inv.isTest,
    });
    if (!created.success || !created.invoice) {
      // Roll back: re-post the original values so the user is never left without
      // the invoice they started with.
      const restored = WorkflowService.createSalesInvoice({
        ...original, userId: guard.userId, userName: guard.userName, isTest: inv.isTest,
      });
      return this.fail(
        `فشل تعديل الفاتورة: ${created.error || 'خطأ غير معروف'}. `
        + (restored.success
          ? `تمت إعادة الفاتورة الأصلية بنفس بياناتها برقم جديد ${restored.invoice?.invoiceNumber} (الرقم القديم ${inv.invoiceNumber} اتلغى).`
          : 'وتعذّرت إعادة الأصل تلقائيًا — أعد إدخال الفاتورة يدويًا.'),
      );
    }
    this.markRevision(invoiceId, created.invoice.id, guard, reason, 'sales');
    return { success: true, newInvoiceId: created.invoice.id, newInvoiceNumber: created.invoice.invoiceNumber };
  }

  public static editPurchaseInvoice(
    invoiceId: string,
    data: Omit<Parameters<typeof WorkflowService.createPurchaseInvoice>[0], 'userId' | 'userName' | 'isTest'>,
    opts: AdminOptions,
  ): AdminResult & { newInvoiceId?: string; newInvoiceNumber?: string } {
    const db = erpDb.getSnapshot();
    const inv: any = db.purchaseInvoices.find(d => d.id === invoiceId);
    const check = this.editGuard('purchase_invoice', inv, opts);
    if (check.error) return this.fail(check.error);
    const guard = check.guard;
    const reason = (opts.reason || '').trim() || 'تعديل فاتورة مشتريات من الإدارة';

    const origLines = db.purchaseInvoiceLines.filter((l: any) => l.purchaseInvoiceId === invoiceId);
    const original = {
      supplierId: inv.supplierId, warehouseId: inv.warehouseId, paymentMethod: inv.paymentMethod,
      currency: inv.currency, exchangeRate: inv.exchangeRate, reference: inv.reference,
      date: inv.date, notes: inv.notes,
      lines: origLines.map((l: any) => ({
        itemId: l.itemId, quantity: l.quantity, unitId: l.unitId, unitPrice: l.unitPrice,
        batchNumber: l.batchNumber, productionDate: l.productionDate, expiryDate: l.expiryDate, vatRate: l.vatRate,
      })),
    } as Parameters<typeof WorkflowService.createPurchaseInvoice>[0];

    const cancelled = this.cancel('purchase_invoice', invoiceId, { ...opts, userId: guard.userId, userName: guard.userName, reason: `تعديل فاتورة — ${reason}` });
    if (!cancelled.success) return cancelled;

    const created = WorkflowService.createPurchaseInvoice({
      ...(data as any), userId: guard.userId, userName: guard.userName, isTest: inv.isTest,
    });
    if (!created.success || !created.invoice) {
      const restored = WorkflowService.createPurchaseInvoice({
        ...original, userId: guard.userId, userName: guard.userName, isTest: inv.isTest,
      });
      return this.fail(
        `فشل تعديل الفاتورة: ${created.error || 'خطأ غير معروف'}. `
        + (restored.success
          ? `تمت إعادة الفاتورة الأصلية بنفس بياناتها برقم جديد ${restored.invoice?.invoiceNumber} (الرقم القديم ${inv.invoiceNumber} اتلغى).`
          : 'وتعذّرت إعادة الأصل تلقائيًا — أعد إدخال الفاتورة يدويًا.'),
      );
    }
    this.markRevision(invoiceId, created.invoice.id, guard, reason, 'purchase');
    return { success: true, newInvoiceId: created.invoice.id, newInvoiceNumber: created.invoice.invoiceNumber };
  }

  public static cancelSalesInvoice(id: string, o: AdminOptions) { return this.cancel('sales_invoice', id, o); }
  public static cancelPurchaseInvoice(id: string, o: AdminOptions) { return this.cancel('purchase_invoice', id, o); }
  public static cancelSalesReturn(id: string, o: AdminOptions) { return this.cancel('sales_return', id, o); }
  public static cancelPurchaseReturn(id: string, o: AdminOptions) { return this.cancel('purchase_return', id, o); }

  /**
   * Correct an opening-balance batch (quantity and/or unit cost). The value difference
   * is posted against opening equity (acc-3103) so GL == stock value stays true.
   */
  public static correctOpeningBatch(params: {
    batchId: string; newQuantity: number; newUnitCost: number;
    inventoryAccountId: string; reason: string; date?: string;
  } & AdminOptions): AdminResult {
    const guard = AuthorizationService.requireSuperAdmin(params);
    if (!guard.allowed) return this.fail(guard.error || 'غير مصرح');
    if (!params.reason?.trim()) return this.fail('سبب التعديل مطلوب');
    if (!(params.newQuantity >= 0) || !(params.newUnitCost >= 0)) return this.fail('كمية أو تكلفة غير صحيحة');
    const db = erpDb.getSnapshot();
    const b = db.batches.find(x => x.id === params.batchId);
    if (!b) return this.fail('التشغيلة غير موجودة');
    if (!db.accounts.some(a => a.id === params.inventoryAccountId)) return this.fail('حساب المخزون غير موجود');
    if (!db.accounts.some(a => a.id === 'acc-3103')) return this.fail('حساب أرصدة أول المدة (3103) غير موجود');
    const oldVal = r2(b.quantity * b.unitCost);
    const newVal = r2(params.newQuantity * params.newUnitCost);
    const delta = r2(newVal - oldVal);
    const date = params.date || new Date().toISOString().slice(0, 10);
    const ref = `OB-FIX-${b.batchNumber}`;

    if (delta !== 0) {
      const amt = Math.abs(delta);
      const inv = { accountId: params.inventoryAccountId };
      const eq = { accountId: 'acc-3103' };
      const mk = (a: { accountId: string }, d: number, c: number) => ({
        accountId: a.accountId, debit: d, credit: c, debitBase: d, creditBase: c,
        currency: 'EGP', exchangeRate: 1, description: `تصحيح رصيد أول المدة - ${ref}`,
      }) as any;
      const jv = AccountingEngine.postJournal({
        date, reference: ref, description: `تصحيح رصيد أول المدة (${params.reason})`,
        sourceDocumentType: 'opening_correction', sourceDocumentId: b.id,
        lines: delta > 0 ? [mk(inv, amt, 0), mk(eq, 0, amt)] : [mk(eq, amt, 0), mk(inv, 0, amt)],
      } as any, guard.userId, guard.userName);
      if (!jv.success) return this.fail(jv.error || 'فشل ترحيل قيد التصحيح');
    }
    erpDb.mutate(draft => {
      const t = draft.batches.find(x => x.id === params.batchId)!;
      const dq = params.newQuantity - t.quantity;
      t.quantity = params.newQuantity;
      t.unitCost = params.newUnitCost;
      const balanceAfter = draft.batches.filter(x => x.itemId === t.itemId && x.warehouseId === t.warehouseId)
        .reduce((s, x) => s + x.quantity, 0);
      draft.inventoryTransactions.push({
        id: generateErpId('itx'), date, documentType: 'document_cancellation', documentNumber: ref,
        movementType: 'inventory_adjustment', itemId: t.itemId, warehouseId: t.warehouseId,
        batchNumber: t.batchNumber, quantityIn: dq > 0 ? dq : 0, quantityOut: dq < 0 ? -dq : 0,
        balanceAfter, unitCost: params.newUnitCost, totalCost: delta,
        notes: `تصحيح رصيد أول المدة: ${params.reason}`,
      });
      draft.auditLogs.push({
        id: generateErpId('aud'), timestamp: new Date().toISOString(), userId: guard.userId,
        userName: guard.userName || 'Super Admin', module: 'إدارة المستندات', action: 'update',
        recordId: params.batchId, description: `تصحيح تشغيلة ${t.batchNumber}: ${oldVal} → ${newVal} (${params.reason})`,
      });
    });
    return { success: true };
  }
}
