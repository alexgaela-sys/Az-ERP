// End-to-End Operational Workflows for Purchasing, Sales, Custody, Payments, Cheques, Export, Quality & Physical Counts
// Every workflow is atomic: all validation happens BEFORE any mutation, and each posted
// document produces balanced accounting via AccountingEngine (AccountMapping-driven).
import { erpDb, generateErpId, nextDocNumber, getUnitConversion } from './db';
import { 
  PurchaseInvoice, PurchaseInvoiceLine, SalesInvoice, SalesInvoiceLine, 
  Payment, Cheque, ChequeStatus, QualityInspection, InventoryCount, InventoryCountLine, 
  ExportShipment, Expense, Customer, Supplier, SalesRepresentative, 
  RepresentativeCustody, CustodyMovement, SalesReturn, SalesReturnLine,
  PurchaseReturn, PurchaseReturnLine, ScrapSaleDocument, TreasuryTransaction, BankTransaction,
  VoucherApprovalRequest, isDebitNatureCategory
} from '../types/erp';
import { PermissionService } from './permissions';
import { InventoryEngine } from './inventory';
import { AccountingEngine } from './accounting';
import { AuthorizationService } from './authorization';
import { AuthService } from './auth';
import { isChannelCustomerMismatch } from './pricing';
import { isWithholdingReversalAllowed } from './reversal-withholding';
import { FxRateCheckService } from './fxRateCheck';

interface JLine {
  id: string;
  journalEntryId: string;
  accountId: string;
  accountCode: string;
  accountNameAr: string;
  debit: number;
  credit: number;
  currency: 'EGP' | 'USD';
  originalAmount: number;
  exchangeRate: number;
  costCenterId?: string;
  description?: string;
}

/** Build a journal line pulling code/name from the chart of accounts (no hardcoded labels). */
function jl(
  accountId: string,
  debit: number,
  credit: number,
  originalAmount: number,
  exchangeRate: number,
  currency: 'EGP' | 'USD',
  description: string,
  costCenterId?: string
): JLine {
  const db = erpDb.getSnapshot();
  const acc = db.accounts.find(a => a.id === accountId);
  return {
    id: '',
    journalEntryId: '',
    accountId,
    accountCode: acc?.code || '',
    accountNameAr: acc?.nameAr || '',
    debit,
    credit,
    currency,
    originalAmount,
    exchangeRate,
    costCenterId,
    description,
  };
}

/** Map a quality destination to the warehouse + inventory account that receives the goods. */
function qualityDestinationRouting(destination: string): { warehouseId: string; inventoryMappingKey: string; fallbackAccId: string; label: string } {
  switch (destination) {
    case 'raw_materials':
    case 'recycling':
      return { warehouseId: 'wh-raw', inventoryMappingKey: 'purchase_raw_inventory', fallbackAccId: 'acc-1108', label: 'مستودع الخامات (إعادة تدوير)' };
    case 'damaged':
      return { warehouseId: 'wh-damaged', inventoryMappingKey: 'inventory_damaged', fallbackAccId: 'acc-1111', label: 'مستودع التوالف والمعيب' };
    case 'scrap':
      return { warehouseId: 'wh-scrap', inventoryMappingKey: 'inventory_scrap', fallbackAccId: 'acc-1112', label: 'مستودع الهالك والسكراب' };
    default:
      return { warehouseId: 'wh-local', inventoryMappingKey: 'inventory_finished_local', fallbackAccId: 'acc-1109', label: 'مستودع المنتج التام المحلي' };
  }
}

/** YZ-37: the inventory account a stock movement must touch follows the
 * WAREHOUSE the goods actually sit in. Purchases (and purchase returns) used to
 * always hit raw materials (1108) whatever the receiving warehouse was, so
 * buying finished goods — or anything into damaged/scrap — debited 1108 while
 * the batch landed in another warehouse's ledger and GL 1108/1109/1110 drifted
 * away from the batch valuation by the value of those documents. */
function inventoryAccountForWarehouse(warehouseType: string | undefined): { key: string; fallback: string } {
  switch (warehouseType) {
    case 'local_finished': return { key: 'inventory_finished_local', fallback: 'acc-1109' };
    case 'export_finished': return { key: 'inventory_finished_export', fallback: 'acc-1110' };
    case 'damaged': return { key: 'inventory_damaged', fallback: 'acc-1111' };
    case 'scrap': return { key: 'inventory_scrap', fallback: 'acc-1112' };
    default: return { key: 'purchase_raw_inventory', fallback: 'acc-1108' };
  }
}

export class WorkflowService {
  /**
   * F-WH helper: effective withholding-income-tax receivable account id for a
   * domestic customer receipt. The mapping points to the local trade receivable
   * account in the current chart of accounts — see the implementation note in
   * src/services/db.ts. Do NOT create a new account id blindly.
   */
  private static withholdingReceivableAccId(db: ReturnType<typeof erpDb.getSnapshot>): string {
    // F-WH fix: dedicated asset account (1114), never trade receivables (1105).
    return AccountingEngine.getMappedAccountId('withholding_tax_receivable', 'acc-1114');
  }

  /**
   * 1. Create and Post Purchase Invoice (Material Receipt)
   */
  public static createPurchaseInvoice(params: {
    supplierId: string;
    warehouseId: string;
    paymentMethod: 'cash' | 'credit' | 'bank_transfer' | 'cheque';
    currency: 'EGP' | 'USD';
    exchangeRate: number;
    reference: string;
    date: string;
    notes?: string;
    lines: Array<{
      itemId: string;
      quantity: number;
      unitId: string;
      unitPrice: number;
      batchNumber: string;
      productionDate: string;
      expiryDate: string;
      vatRate: number;
    }>;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; invoice?: PurchaseInvoice; overdraftWarning?: string; error?: string } {
    // RBAC: creating purchase invoices requires 'create' on purchasing
    const guard = AuthorizationService.enforce('purchasing', 'create', { userId: params.userId, userName: params.userName, isTest: params.isTest });
    if (!guard.allowed) return { success: false, error: guard.error };
    params = { ...params, userId: guard.userId, userName: guard.userName };

    const db = erpDb.getSnapshot();
    const supplier = db.suppliers.find(s => s.id === params.supplierId);
    if (!supplier) return { success: false, error: 'المورد غير مسجل بالنظام' };

    const warehouse = db.warehouses.find(w => w.id === params.warehouseId);
    if (!warehouse) return { success: false, error: 'المستودع غير صالح' };

    // YZ-open-items #5: the same USD rate guard the sales invoice has. A USD
    // purchase invoice at rate 1 used to post silently, so the received stock
    // (and every cost derived from it) was valued at a fraction of its real EGP
    // cost with no warning anywhere.
    if (params.currency === 'USD') {
      const rateError = WorkflowService.usdRateError(params.exchangeRate, params.date);
      if (rateError) return { success: false, error: rateError };
    }

    // YZ-14 fix: a purchase invoice with the SAME supplier reference number
    // as one already recorded for that supplier used to be accepted with no
    // check at all — unlike a sales invoice number (which the system
    // generates itself), a supplier's own invoice/reference number should
    // never legitimately repeat, so this is a hard rejection, not a warning.
    if (params.reference?.trim()) {
      const dup = db.purchaseInvoices.find(
        i => i.supplierId === params.supplierId && i.reference?.trim() === params.reference.trim() && i.status !== 'cancelled'
      );
      if (dup) {
        return { success: false, error: `يوجد بالفعل فاتورة مشتريات (${dup.invoiceNumber}) لنفس المورد بنفس المرجع (${params.reference}) — تأكد أن هذه ليست نفس الفاتورة مُدخلة مرتين` };
      }
    }

    if (!params.lines || params.lines.length === 0) {
      return { success: false, error: 'يجب إدخال أصناف بالفاتورة' };
    }

    // YZ-20 fix: two sanity checks that used to be completely missing on a
    // purchase invoice line: an expiry date before the production date
    // (nonsensical — stock that is already expired when it's received), and
    // a warehouse that doesn't match the item's type (e.g. a raw material
    // landing in the finished-goods warehouse). The item-type/warehouse-type
    // pairing mirrors the one already established for quality-check routing
    // (qualityDestinationRouting, above): raw/packaging -> raw_materials,
    // finished product -> local_finished or export_finished, damaged ->
    // damaged, scrap/recyclable -> scrap. Non-stock 'service' items carry no
    // batch/warehouse concept at all, so they are skipped.
    for (const l of params.lines) {
      const lineItem = db.items.find(it => it.id === l.itemId);
      if (!lineItem) {
        return { success: false, error: `الصنف غير مسجل بالنظام (${l.itemId})` };
      }
      if (l.productionDate && l.expiryDate && l.expiryDate < l.productionDate) {
        return { success: false, error: `تاريخ الصلاحية (${l.expiryDate}) للصنف (${lineItem.nameAr}) قبل تاريخ الإنتاج (${l.productionDate}) — مرفوض` };
      }
      if (lineItem.itemType !== 'service') {
        const expectedTypes: Record<string, string[]> = {
          raw_material: ['raw_materials'],
          packaging_material: ['raw_materials'],
          finished_product: ['local_finished', 'export_finished'],
          damaged: ['damaged'],
          scrap: ['scrap'],
          recyclable: ['raw_materials', 'scrap'],
        };
        const allowed = expectedTypes[lineItem.itemType];
        if (allowed && !allowed.includes(warehouse.type)) {
          return { success: false, error: `المستودع (${warehouse.nameAr}) غير مناسب لنوع الصنف (${lineItem.nameAr}) — المتوقع مستودع من نوع: ${allowed.join(' أو ')}` };
        }
      }
    }

    const subtotal = params.lines.reduce((s, l) => s + (l.quantity * l.unitPrice), 0);
    const vatAmount = params.lines.reduce((s, l) => s + (l.quantity * l.unitPrice * (l.vatRate || 0)), 0);
    const totalAmount = subtotal + vatAmount;
    const totalAmountEGP = totalAmount * (params.currency === 'USD' ? params.exchangeRate : 1);

    const invoiceNumber = nextDocNumber(db as unknown as Record<string, unknown>, 'purchaseInvoices', 'PINV', 5, 'invoiceNumber');
    const invoiceId = generateErpId('pinv');

    // 1. Prepare and Post Balanced Double-Entry Accounting Journal
    // Debit: Raw/Packaging Inventory
    // Debit: VAT Input
    // Credit: Trade Payables (Credit) or Cash/Bank
    // YZ-37: the debit follows the receiving warehouse, not always raw materials.
    const purchaseDestWh = db.warehouses.find(w => w.id === params.warehouseId);
    const purchaseInvAccMap = inventoryAccountForWarehouse(purchaseDestWh?.type);
    const rawInvAcc = AccountingEngine.getMappedAccountId(purchaseInvAccMap.key, purchaseInvAccMap.fallback);
    const vatInputAcc = AccountingEngine.getMappedAccountId('purchase_vat_input', 'acc-1113');
    
    let creditAcc = AccountingEngine.getMappedAccountId('supplier_payable', 'acc-2101');
    if (params.paymentMethod === 'cash') creditAcc = AccountingEngine.getMappedAccountId('cash_treasury', 'acc-1101');
    if (params.paymentMethod === 'bank_transfer') creditAcc = AccountingEngine.getMappedAccountId('bank_egp', 'acc-1102');

    // YZ-11 fix: a cash purchase had no check at all against the cash drawer
    // actually having that much in it — non-blocking warning, same
    // established pattern as the sales credit-limit check.
    let overdraftWarning: string | undefined;
    if (params.paymentMethod === 'cash') {
      const cashAccObj = db.accounts.find(a => a.id === creditAcc);
      if (cashAccObj) {
        const resultingBalance = (cashAccObj.currentBalance || 0) - totalAmountEGP;
        if (resultingBalance < 0) {
          overdraftWarning = `تنبيه: رصيد الخزينة سيصبح سالباً (${resultingBalance.toLocaleString('ar-EG')} ج.م) بعد سداد هذه الفاتورة نقداً. تم التنفيذ وفق سياسة النظام.`;
        }
      }
    }

    const subtotalEGP = subtotal * (params.currency === 'USD' ? params.exchangeRate : 1);
    const vatEGP = vatAmount * (params.currency === 'USD' ? params.exchangeRate : 1);

    const journalLines = [
      {
        id: '',
        journalEntryId: '',
        accountId: rawInvAcc,
        accountCode: '1108',
        accountNameAr: 'مخزون المواد الخام ومواد التعبئة',
        debit: subtotalEGP,
        credit: 0,
        currency: params.currency,
        originalAmount: subtotal,
        exchangeRate: params.exchangeRate,
        costCenterId: 'cc-prod',
        description: `توريد خامات فاتورة مشتريات ${invoiceNumber}`,
      },
      ...(vatEGP > 0 ? [{
        id: '',
        journalEntryId: '',
        accountId: vatInputAcc,
        accountCode: '1113',
        accountNameAr: 'ضريبة القيمة المضافة - مدخلات ومشتريات',
        debit: vatEGP,
        credit: 0,
        currency: params.currency,
        originalAmount: vatAmount,
        exchangeRate: params.exchangeRate,
        description: `ضريبة مدخلات فاتورة ${invoiceNumber}`,
      }] : []),
      {
        id: '',
        journalEntryId: '',
        accountId: creditAcc,
        accountCode: creditAcc === 'acc-1101' ? '1101' : creditAcc === 'acc-1102' ? '1102' : '2101',
        accountNameAr: creditAcc === 'acc-1101' ? 'الخزينة الرئيسية' : creditAcc === 'acc-1102' ? 'البنك' : `المورد: ${supplier.name}`,
        debit: 0,
        credit: totalAmountEGP,
        currency: params.currency,
        originalAmount: totalAmount,
        exchangeRate: params.exchangeRate,
        description: `استحقاق فاتورة مشتريات ${invoiceNumber} - مورد: ${supplier.name}`,
      }
    ];

    const jvResult = AccountingEngine.postJournal({
      date: params.date,
      reference: params.reference || invoiceNumber,
      description: `فاتورة مشتريات خامات ومواد تعبئة ${invoiceNumber} من المورد ${supplier.name}`,
      sourceDocumentType: 'purchase_invoice',
      sourceDocumentId: invoiceId,
      lines: journalLines,
    }, params.userId, params.userName, params.isTest);

    if (!jvResult.success) {
      return { success: false, error: jvResult.error };
    }

    // 2. Perpetual Inventory Movements
    for (const line of params.lines) {
      InventoryEngine.recordMovement({
        itemId: line.itemId,
        warehouseId: params.warehouseId,
        movementType: 'purchase_receipt',
        date: params.date,
        quantityIn: line.quantity,
        quantityOut: 0,
        unitCost: line.unitPrice * (params.currency === 'USD' ? params.exchangeRate : 1),
        documentType: 'فاتورة مشتريات',
        documentNumber: invoiceNumber,
        batchNumber: line.batchNumber,
        productionDate: line.productionDate,
        expiryDate: line.expiryDate,
        notes: `مشتريات من ${supplier.name}`,
        isTest: params.isTest,
      });
    }

    let createdInvoice: PurchaseInvoice | undefined;

    erpDb.mutate(draft => {
      // Update supplier balance if credit.
      // QA-24: the supplier ledger is maintained in the BASE currency (EGP),
      // because GL 2101 is posted with totalAmountEGP. Mixing the foreign
      // document amount with the EGP ledger breaks the supplier/GL reconciliation.
      // YZ-33: same rule as sales — a CHEQUE purchase is settled only when the
      // cheque is registered (registerCheque moves 2101 to 2102 and reduces this
      // balance). The invoice's GL line is the payable, so the supplier card
      // must carry it too.
      if (params.paymentMethod === 'credit' || params.paymentMethod === 'cheque') {
        const sup = draft.suppliers.find(s => s.id === params.supplierId);
        if (sup) sup.currentBalance = (sup.currentBalance || 0) + totalAmountEGP;
      }

      // QA-13: a cash purchase moves real money, so it must produce a treasury
      // document exactly like every other cash movement — otherwise the
      // Treasury document list and GL 1101 diverge by the purchase amount.
      if (params.paymentMethod === 'cash' && totalAmountEGP > 0) {
        const cashAccId = AccountingEngine.getMappedAccountId('cash_treasury', 'acc-1101');
        const supplierName = supplier.name;
        draft.treasuryTransactions.push({
          id: generateErpId('ctx'),
          receiptNumber: `TRE-${invoiceNumber}`,
          type: 'cash_payment',
          amount: totalAmountEGP,
          partyName: supplierName,
          date: params.date,
          description: `سداد نقدي لفاتورة مشتريات ${invoiceNumber} - المورد: ${supplierName}`,
          glAccountId: cashAccId,
          documentType: 'purchase_invoice',
          journalEntryId: jvResult.entry?.id,
          isTest: params.isTest,
        } as TreasuryTransaction);
      }

      createdInvoice = {
        id: invoiceId,
        invoiceNumber,
        date: params.date,
        supplierId: params.supplierId,
        warehouseId: params.warehouseId,
        paymentTerms: supplier.paymentTerms || 'آجل',
        paymentMethod: params.paymentMethod,
        currency: params.currency,
        exchangeRate: params.exchangeRate,
        reference: params.reference,
        subtotal,
        vatAmount,
        totalAmount,
        totalAmountEGP,
        status: 'posted',
        journalEntryId: jvResult.entry?.id,
        notes: params.notes,
        isTest: params.isTest,
      };

      draft.purchaseInvoices.push(createdInvoice);

      // Lines
      params.lines.forEach((l, idx) => {
        draft.purchaseInvoiceLines.push({
          id: `pinvl-${invoiceId}-${idx + 1}`,
          purchaseInvoiceId: invoiceId,
          itemId: l.itemId,
          quantity: l.quantity,
          unitId: l.unitId,
          unitPrice: l.unitPrice,
          batchNumber: l.batchNumber,
          productionDate: l.productionDate,
          expiryDate: l.expiryDate,
          vatRate: l.vatRate,
          vatAmount: l.quantity * l.unitPrice * l.vatRate,
          netTotal: l.quantity * l.unitPrice * (1 + l.vatRate),
        });
      });

      // Audit Log
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: params.userId || 'usr-admin',
        userName: params.userName || 'مدير المشتريات',
        module: 'المشتريات',
        action: 'create',
        recordId: invoiceId,
        description: `إنشاء وترحيل فاتورة مشتريات رقم ${invoiceNumber} بمبلغ ${totalAmount.toLocaleString('ar-EG')} ${params.currency} من المورد ${supplier.name}`,
      });
    });

    return { success: true, invoice: createdInvoice, overdraftWarning };
  }

  /**
   * 2. Create and Post Sales Invoice (Local / Export, Retail / Wholesale)
   * Supports Promotions: Buy 10 get 1 free (free quantity with price = 0, reduces stock, included in COGS)
   * Credit Limit Warning Only: does NOT block sale
   */
  /**
   * Shared USD exchange-rate reasonableness guard (YZ-open-items #5): a rate more
   * than 50% away from the official CBE rate for the document date — or outside a
   * data-agnostic 5–500 band when no official rate is cached for that date — is a
   * typo, not a price. Returns the Arabic error, or null when the rate is fine.
   *
   * Sales invoices had this guard; purchase invoices skipped it entirely, so a USD
   * purchase invoice with a rate of 1 (or 5000) posted silently and distorted the
   * EGP cost of everything it received.
   */
  private static usdRateError(exchangeRate: number, date: string): string | null {
    if (!Number.isFinite(exchangeRate) || exchangeRate <= 0) return 'سعر الصرف غير صالح';
    const official = FxRateCheckService.getOfficialRateForDate(date);
    if (official) {
      const diffPercent = Math.abs((exchangeRate - official.rate) / official.rate) * 100;
      if (diffPercent > 50) {
        return `سعر الصرف (${exchangeRate}) بعيد جدًا عن السعر الرسمي (${official.rate.toFixed(2)} بتاريخ ${official.asOfDate}) — تأكد من الرقم قبل الحفظ`;
      }
    } else if (exchangeRate < 5 || exchangeRate > 500) {
      return `سعر الصرف (${exchangeRate}) غير منطقي، ومفيش سعر رسمي مسجّل بتاريخ ${date} — اضبط سعر الصرف من إعدادات الشركة أو اكتبه في خانة سعر الصرف بالفاتورة قبل الحفظ`;
    }
    return null;
  }

  public static createSalesInvoice(params: {
    /**
     * YZ-55 (تقرير الاختبار 2026-12-06): البيع بأقل من التكلفة الفعلية مرفوض
     * افتراضيًا. التجاوز يحتاج صلاحية «اعتماد» على المبيعات + سببًا مكتوبًا
     * يتسجل في سجل التدقيق (نفس نمط السحب على المكشوف).
     */
    allowBelowCost?: boolean;
    belowCostReason?: string;
    /** YZ-57: تجاوز الحد الائتماني بقرار موثق (صلاحية اعتماد + سبب مكتوب). */
    allowOverCreditLimit?: boolean;
    overCreditReason?: string;
    /**
     * YZ-58: خروج تشغيلة إنتاج قبل اعتماد فحص الجودة مرفوض افتراضيًا.
     * التجاوز يحتاج صلاحية «اعتماد» على الجودة + سببًا مكتوبًا في سجل التدقيق.
     */
    allowUninspectedBatch?: boolean;
    uninspectedBatchReason?: string;
    customerId: string;
    channel: 'retail' | 'wholesale' | 'export';
    warehouseId: string;
    repId?: string;
    /** F20: where the goods are issued from. Absent = 'warehouse' (legacy behavior). */
    stockSource?: 'warehouse' | 'rep_custody';
    /** F20: required when stockSource === 'rep_custody'. */
    custodyId?: string;
    paymentMethod: 'cash' | 'credit' | 'bank_transfer' | 'cheque';
    currency: 'EGP' | 'USD';
    exchangeRate: number;
    date: string;
    notes?: string;
    exportShipmentId?: string;
    /** Invoice-level tax treatment. Absent = current behavior (per-line vatRate governs). */
    taxTreatment?: 'taxable' | 'exempt';
    /**
     * F-WH-MANUAL — the user's explicit, per-invoice choice to apply the 1%
     * withholding-at-source preview. Default (absent/false) = NO withholding.
     * Eligibility is never inferred from "local" or "credit" alone anymore.
     */
    applyWithholding?: boolean;
    lines: Array<{
      itemId: string;
      quantity: number;
      freeQuantity?: number; // Free promotional cartons
      unitPrice: number; // Before VAT
      discount?: number;
      vatRate: number;
      batchId?: string;
    }>;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; invoice?: SalesInvoice; creditWarning?: string; duplicateWarning?: string; error?: string } {
    // RBAC: creating sales invoices requires 'create' on sales
    const guard = AuthorizationService.enforce('sales', 'create', { userId: params.userId, userName: params.userName, isTest: params.isTest });
    if (!guard.allowed) return { success: false, error: guard.error };
    params = { ...params, userId: guard.userId, userName: guard.userName };

    const db = erpDb.getSnapshot();
    const customer = db.customers.find(c => c.id === params.customerId);
    if (!customer) return { success: false, error: 'العميل غير مسجل بالنظام' };

    // YZ-47 (تقرير الاختبار 2026-12-06): فاتورة محفوظة بطريقة دفع فاضية كانت
    // بترحّل القيد على حساب العملاء (1105/1106) من غير ما تلمس كارت العميل،
    // لأن تحديث الكارت مشروط بـ credit/cheque — فالكارت مايتحركش، والتحصيل
    // بعدها يقول «مفيش مديونية» على الرغم إن الفاتورة مرحّلة. نرفض الحفظ بدل
    // ترحيل فاتورة بطريقة دفع غير معروفة.
    if (!(['cash', 'credit', 'bank_transfer', 'cheque'] as string[]).includes(params.paymentMethod)) {
      return {
        success: false,
        error: 'طريقة الدفع غير محددة: اختر نقدًا أو آجل على الحساب أو تحويل بنكي أو شيك قبل حفظ الفاتورة.',
      };
    }

    // YZ-51 (تقرير الاختبار 2026-12-06): الكمية المجانية كانت مفتوحة بلا حد —
    // سطر 2 كرتونة + 20 بونص يمرّ عادي، فيخرج من المخزون 22 وتتحمّل تكلفة 22
    // مقابل إيراد 2. الحد نسبة من الكمية المبيعة في نفس السطر (إعداد الشركة،
    // افتراضي 10٪ — نفس نسبة عرض 10+1).
    const freePctRaw = Number(db.company?.maxFreeQtyPercent);
    const freePct = Number.isFinite(freePctRaw) && freePctRaw >= 0 ? freePctRaw : 10;
    for (const line of params.lines) {
      const freeQty = Number(line.freeQuantity) || 0;
      if (freeQty <= 0) continue;
      const soldQty = Number(line.quantity) || 0;
      const maxFree = Math.floor((soldQty * freePct) / 100 + 1e-9);
      if (freeQty > maxFree) {
        const item = db.items.find(i => i.id === line.itemId);
        return {
          success: false,
          error: `الكمية المجانية (البونص) في سطر الصنف (${item?.nameAr || line.itemId}) أكبر من الحد المسموح: ${freeQty} مقابل ${soldQty} مبيعة، والحد ${freePct}% من الكمية المبيعة = ${maxFree} فقط. قلّل البونص أو زوّد الكمية المبيعة، أو عدّل نسبة البونص القصوى من إعدادات الشركة.`,
        };
      }
    }

    // YZ-14 fix: nothing stopped the exact same order being submitted twice
    // (two separate auto-numbered invoices, same customer/date/items/prices —
    // the reported symptom was literally two such invoices back to back).
    // Non-blocking (a genuine same-day repeat order IS possible), matching
    // the established credit-limit-warning pattern: same customer, same
    // date, and an identical set of (item, quantity, price) lines already
    // posted today.
    let duplicateWarning: string | undefined;
    {
      const sameDayInvoices = db.salesInvoices.filter(
        i => i.customerId === params.customerId && i.date === params.date && i.status === 'posted'
      );
      const normalize = (ls: Array<{ itemId: string; quantity: number; unitPrice: number }>) =>
        ls.map(l => `${l.itemId}:${l.quantity}:${l.unitPrice}`).sort().join('|');
      const newKey = normalize(params.lines);
      const dupInvoice = sameDayInvoices.find(i => {
        const existingLines = db.salesInvoiceLines.filter(sl => sl.invoiceId === i.id);
        return normalize(existingLines) === newKey;
      });
      if (dupInvoice) {
        duplicateWarning = `تنبيه: يوجد بالفعل فاتورة (${dupInvoice.invoiceNumber}) لنفس العميل بنفس التاريخ وبنفس الأصناف والكميات والأسعار تماماً — تأكد أن هذا ليس نفس الطلب مُدخل مرتين.`;
      }
    }

    // F3 service-level validation: the export boundary (currency/warehouse/VAT/revenue
    // account) must never disagree with the customer master type. Retail↔wholesale
    // overrides remain allowed (pricing only — not dangerous).
    if (isChannelCustomerMismatch(customer.customerType, params.channel)) {
      return {
        success: false,
        error: params.channel === 'export'
          ? `قناة التصدير تتطلب عميل تصدير مسجل: العميل (${customer.name}) من نوع ${customer.customerType}`
          : `العميل (${customer.name}) مسجل كعميل تصدير ويجب اختيار قناة التصدير (USD / مستودع WH-03)`
      };
    }

    if (params.channel === 'export' && params.currency !== 'USD') {
      return { success: false, error: 'فاتورة التصدير يجب أن تكون بالدولار USD' };
    }

    // YZ-open-items #5: a reasonableness guard on exchangeRate for USD
    // invoices — catches a fat-fingered rate (typing "1" or "5000" instead
    // of the real ~EGP/USD rate) BEFORE posting, rather than leaving it to
    // the smart-analyst's review-only fx_deviation check after the fact.
    // This is a hard block, deliberately stricter than that check's 3%
    // flagging threshold: a >50% gap from the real official rate (or an
    // absolute, data-agnostic 5–500 sanity band when no official rate is
    // cached yet for this date) is not "worth reviewing", it's a typo.
    if (params.currency === 'USD') {
      const rateError = WorkflowService.usdRateError(params.exchangeRate, params.date);
      if (rateError) return { success: false, error: rateError };
    }

    const warehouse = db.warehouses.find(w => w.id === params.warehouseId);
    if (!warehouse) return { success: false, error: 'المستودع غير صالح' };

    if (!params.lines || params.lines.length === 0) {
      return { success: false, error: 'يجب إضافة أصناف لفاتورة المبيعات' };
    }

    // ---- F20: stock source — warehouse OR representative custody ----
    const stockSource = params.stockSource === 'rep_custody' ? 'rep_custody' : 'warehouse';
    let custody: RepresentativeCustody | undefined;
    let custodyRepId: string | undefined = params.repId;
    if (stockSource === 'rep_custody') {
      if (!params.custodyId) return { success: false, error: 'يجب اختيار عهدة المندوب كمصدر صرف' };
      custody = db.representativeCustodies.find(c => c.id === params.custodyId && c.status === 'open');
      if (!custody) return { success: false, error: 'عهدة المندوب غير موجودة أو تم تسويتها' };
      custodyRepId = custody.repId;
      // Custody may only serve its own representative.
      if (params.repId && params.repId !== custody.repId) {
        return { success: false, error: 'العهدة المختارة لا تخص المندوب المحدد' };
      }
    }

    /** F20/F21: available quantity in the selected source for an item. */
    const custodyAvailable = (itemId: string): number => {
      if (!custody) return 0;
      const ms = db.custodyMovements.filter(m => m.custodyId === custody!.id && m.itemId === itemId);
      const loaded = ms.filter(m => m.movementType === 'loaded').reduce((s, m) => s + m.quantity, 0);
      const sold = ms.filter(m => m.movementType === 'sold').reduce((s, m) => s + m.quantity, 0);
      const returned = ms.filter(m => m.movementType === 'returned').reduce((s, m) => s + m.quantity, 0);
      return loaded - sold - returned;
    };

    // Check stock for all lines (including free quantities) in the SELECTED source.
    // Service items (itemType === 'service') are non-stock/billable only — they
    // never carry inventory, cost, or a stock check.
    for (const line of params.lines) {
      const totalQtyToIssue = line.quantity + (line.freeQuantity || 0);
      if (!(totalQtyToIssue > 0)) continue;
      const item = db.items.find(i => i.id === line.itemId);
      if (item?.itemType === 'service') continue;
      if (stockSource === 'rep_custody') {
        const available = custodyAvailable(line.itemId);
        if (available < totalQtyToIssue) {
          return {
            success: false,
            error: `الكمية المتاحة بعهدة المندوب من الصنف (${item?.nameAr}) هي ${available} ولا تكفي لصرف ${totalQtyToIssue} (تشمل البونص المجاني)`
          };
        }
      } else {
        const stock = InventoryEngine.getItemBalance(line.itemId, params.warehouseId);
        if (stock < totalQtyToIssue) {
          return {
            success: false,
            error: `رصيد الصنف (${item?.nameAr}) في المستودع المختار هو ${stock} ولا يكفي لصرف كمية ${totalQtyToIssue} (تشمل البونص المجاني)`
          };
        }
      }
    }

    // Calculations
    let subtotal = 0;
    let vatAmount = 0;
    let cogsTotal = 0;

    const itemsMap = new Map(db.items.map(i => [i.id, i]));

    let bonusQuantity = 0;
    // QA-01: resolve each line's cost from the ACTUAL stock that leaves the
    // warehouse (FIFO), falling back only to a legitimately configured
    // standard cost. The previous hard-coded `standardCost || 50` is gone —
    // a cost is never invented. Resolve everything BEFORE posting so a missing
    // cost aborts the whole invoice with a clear business message.
    const lineCosts = new Map<number, { totalUnits: number; unitCost: number; source: 'fifo' | 'standard' }>();
    params.lines.forEach((l, idx) => {
      const totalUnits = (Number(l.quantity) || 0) + (Number(l.freeQuantity) || 0);
      if (totalUnits <= 0) return;
      // Service items have no stock/cost pool to resolve from — they stay out
      // of lineCosts entirely, so they contribute zero to COGS and are never
      // asked to prove an "actual cost" (they have none).
      if (itemsMap.get(l.itemId)?.itemType === 'service') return;
      // The stock source decides which cost pool is relieved.
      const costWarehouseId = stockSource === 'rep_custody' ? 'wh-local' : params.warehouseId;
      const resolved = InventoryEngine.resolveActualUnitCost(l.itemId, costWarehouseId, totalUnits);
      if (!resolved.ok) {
        lineCosts.set(idx, { totalUnits, unitCost: Number.NaN, source: 'fifo' });
        return;
      }
      lineCosts.set(idx, { totalUnits, unitCost: resolved.unitCost, source: resolved.source });
    });
    for (const [, c] of lineCosts) {
      if (!Number.isFinite(c.unitCost)) {
        const idx = [...lineCosts.entries()].find(([, v]) => v === c)?.[0] ?? 0;
        const item = itemsMap.get(params.lines[idx]?.itemId);
        return {
          success: false,
          error:
            `لا توجد تكلفة فعلية معرَّفة للصنف (${item?.nameAr || params.lines[idx]?.itemId}) في المستودع المحدد. ` +
            `يجب إدخال تكلفة الصنف في بطاقة الصنف أو استلامه من مورد بسعر فعلي قبل الترحيل المحاسبي.`,
        };
      }
    }

    // YZ-55 (تقرير الاختبار 2026-12-06): كان ممكن تبيع الصنف بأقل من تكلفته
    // الفعلية (أو بسعر صفر) من غير أي اعتراض — كل فاتورة كده بتسجل خسارة
    // مدفونة في تكلفة المبيعات من غير ما حد ياخد باله. بقى السلوك: رفض افتراضي
    // برسالة تقول سعر البيع والتكلفة، والتجاوز يحتاج صلاحية اعتماد + سبب مكتوب.
    const belowCostFx = params.currency === 'USD' ? (Number(params.exchangeRate) || 1) : 1;
    const belowCostLines: Array<{ itemName: string; priceEgp: number; costEgp: number }> = [];
    params.lines.forEach((l, idx) => {
      const c = lineCosts.get(idx);
      if (!c || !Number.isFinite(c.unitCost)) return;
      const grossPrice = Number(l.unitPrice) || 0;
      // A zero-priced line is the documented BONUS line (its quantity is capped by
      // maxFreeQtyPercent); it is not a below-cost sale and must not be blocked here.
      if (grossPrice <= 0) return;
      const netPriceEgp = grossPrice * (1 - ((l.discount || 0) / 100)) * belowCostFx;
      if (netPriceEgp + 0.01 < c.unitCost) {
        belowCostLines.push({
          itemName: itemsMap.get(l.itemId)?.nameAr || l.itemId,
          priceEgp: netPriceEgp,
          costEgp: c.unitCost,
        });
      }
    });
    let belowCostApprovedBy: string | undefined;
    if (belowCostLines.length > 0) {
      const first = belowCostLines[0];
      const more = belowCostLines.length > 1 ? ` (و${belowCostLines.length - 1} سطر تاني بنفس الحالة)` : '';
      if (!params.allowBelowCost) {
        return {
          success: false,
          error:
            `البيع بأقل من التكلفة مرفوض: ${first.itemName} صافي سعره ${first.priceEgp.toLocaleString('ar-EG', { maximumFractionDigits: 2 })} ج.م `
            + `وتكلفته الفعلية ${first.costEgp.toLocaleString('ar-EG', { maximumFractionDigits: 2 })} ج.م${more}. `
            + 'لو البيع ده مقصود (تصفية/عرض خاص) فعّل «بيع بأقل من التكلفة» بسبب مكتوب لو ليك صلاحية الاعتماد على المبيعات.',
        };
      }
      const overGuard = AuthorizationService.enforce('sales', 'approve', {
        userId: params.userId, userName: params.userName, isTest: params.isTest,
      });
      if (!overGuard.allowed) {
        return { success: false, error: `البيع بأقل من التكلفة يحتاج صلاحية «اعتماد» على المبيعات — ${overGuard.error || ''}`.trim() };
      }
      const reason = (params.belowCostReason || '').trim();
      if (!reason) {
        return { success: false, error: 'البيع بأقل من التكلفة يتطلب سببًا مكتوبًا يتسجل في سجل التدقيق' };
      }
      belowCostApprovedBy = overGuard.userName || params.userName || 'غير معروف';
    }

    // YZ-56: لا بيع لتشغيلة منتهية الصلاحية — بنفس خطة FIFO اللي المخزون هيتخصم
    // بيها، فالتشغيلات اللي بتتفحص هي نفسها اللي هتخرج فعلًا.
    for (const l of params.lines) {
      const units = (Number(l.quantity) || 0) + (Number(l.freeQuantity) || 0);
      if (units <= 0) continue;
      if (itemsMap.get(l.itemId)?.itemType === 'service') continue;
      const lineBatch = l.batchId ? db.batches.find(b => b.id === l.batchId)?.batchNumber : undefined;
      const expired = InventoryEngine.expiredBatchViolation(l.itemId, stockSource === 'rep_custody' ? 'wh-local' : params.warehouseId, units, lineBatch, params.date);
      if (expired) return { success: false, error: expired };
    }

    // YZ-58: بوابـة الجودة — أي تشغيلة منتج تام لسه مستنية فحص جودة معتمد ممنوعة
    // من الخروج بفاتورة بيع (محلي أو تصدير). التجاوز لمدير بصلاحية اعتماد الجودة
    // + سبب مكتوب في سجل التدقيق.
    let uninspectedApprovedBy: string | undefined;
    let uninspectedBatchList = '';
    for (const l of params.lines) {
      const units = (Number(l.quantity) || 0) + (Number(l.freeQuantity) || 0);
      if (units <= 0) continue;
      if (itemsMap.get(l.itemId)?.itemType === 'service') continue;
      const lineBatch = l.batchId ? db.batches.find(b => b.id === l.batchId)?.batchNumber : undefined;
      const pendingQc = InventoryEngine.pendingInspectionViolation(
        l.itemId, stockSource === 'rep_custody' ? 'wh-local' : params.warehouseId, units, lineBatch, params.date,
      );
      if (!pendingQc) continue;
      if (!params.allowUninspectedBatch) {
        return {
          success: false,
          error: `مرفوض من بوابة الجودة: ${pendingQc} `
            + 'لو البضاعة لازم تخرج قبل الفحص، اعتمد التجاوز بسبب مكتوب لو ليك صلاحية الاعتماد على الجودة.',
        };
      }
      const qcGuard = AuthorizationService.enforce('quality', 'approve', {
        userId: params.userId, userName: params.userName, isTest: params.isTest,
      });
      if (!qcGuard.allowed) {
        return { success: false, error: `خروج تشغيلة قبل اعتماد فحص الجودة يحتاج صلاحية «اعتماد» على الجودة — ${qcGuard.error || ''}`.trim() };
      }
      const qcReason = (params.uninspectedBatchReason || '').trim();
      if (!qcReason) {
        return { success: false, error: 'خروج تشغيلة قبل اعتماد فحص الجودة يتطلب سببًا مكتوبًا يتسجل في سجل التدقيق' };
      }
      uninspectedApprovedBy = qcGuard.userName || params.userName || 'غير معروف';
      uninspectedBatchList = uninspectedBatchList ? `${uninspectedBatchList} | ${pendingQc}` : pendingQc;
    }

    params.lines.forEach((l, idx) => {
      // F17: the BONUS quantity is never priced — it is a separate zero-value
      // quantity that still leaves inventory and still hits COGS.
      const lineSub = l.quantity * l.unitPrice * (1 - ((l.discount || 0) / 100));
      // F5: invoice-level 'exempt' forces zero-rated lines regardless of item rate;
      // absent/ taxable keeps the passed (item-derived or user-overridden) rates.
      const effectiveRate = params.taxTreatment === 'exempt' ? 0 : (l.vatRate || 0);
      const lineVat = lineSub * effectiveRate;
      subtotal += lineSub;
      vatAmount += lineVat;
      bonusQuantity += Number(l.freeQuantity) || 0;

      // Free quantity price = 0, but included in COGS at the real stock cost.
      const cost = lineCosts.get(idx);
      if (cost) cogsTotal += cost.totalUnits * cost.unitCost;
    });

    const totalAmount = subtotal + vatAmount;
    const totalAmountEGP = totalAmount * (params.currency === 'USD' ? params.exchangeRate : 1);
    // QA-01 / AI — FIFO batch costs are stored in the EGP BASE currency (purchases
    // are converted at their own historical rate when they are booked). Applying
    // the invoice exchange rate again multiplied export COGS by the rate a second
    // time (e.g. 10 x 40 EGP became 20,000). COGS is therefore taken at its real
    // EGP inventory value; the invoice exchange rate only converts REVENUE.
    const cogsTotalEGP = cogsTotal;

    // YZ-57 (تقرير الاختبار 2026-12-06): الحد الائتماني كان «تحذير» وبس، فأي
    // مندوب يقدر يبيع لعميل وصل حدّه — والتحذير بيتقفل في صندوق alert. بقى
    // السلوك: رفض افتراضي، والتجاوز يحتاج صلاحية اعتماد + سبب مكتوب في التدقيق.
    let creditWarning: string | undefined;
    let creditApprovedBy: string | undefined;
    if (params.paymentMethod === 'credit' && customer.creditLimit > 0) {
      const newExpectedBalance = (customer.currentBalance || 0) + totalAmount;
      if (newExpectedBalance > customer.creditLimit) {
        const over = `الحد الائتماني للعميل ${customer.name} هو ${customer.creditLimit.toLocaleString('ar-EG')} ج.م `
          + `ورصيده بعد الفاتورة هيبقى ${newExpectedBalance.toLocaleString('ar-EG')} ج.م (تجاوز ${(newExpectedBalance - customer.creditLimit).toLocaleString('ar-EG')} ج.م)`;
        if (!params.allowOverCreditLimit) {
          return {
            success: false,
            error: `مرفوض ائتمانيًا: ${over}. حصّل جزءًا من مديونيته أو ارفع الحد من بطاقة العميل، `
              + 'أو اعتمد تجاوز الحد بسبب مكتوب لو ليك صلاحية الاعتماد على المبيعات.',
          };
        }
        const creditGuard = AuthorizationService.enforce('sales', 'approve', {
          userId: params.userId, userName: params.userName, isTest: params.isTest,
        });
        if (!creditGuard.allowed) {
          return { success: false, error: `تجاوز الحد الائتماني يحتاج صلاحية «اعتماد» على المبيعات — ${creditGuard.error || ''}`.trim() };
        }
        const creditReason = (params.overCreditReason || '').trim();
        if (!creditReason) {
          return { success: false, error: 'تجاوز الحد الائتماني يتطلب سببًا مكتوبًا يتسجل في سجل التدقيق' };
        }
        creditApprovedBy = creditGuard.userName || params.userName || 'غير معروف';
        creditWarning = `تنبيه ائتماني: ${over} — تم الاعتماد من ${creditApprovedBy}، السبب: ${creditReason}`;
      }
    }

    const invoiceNumber = nextDocNumber(db as unknown as Record<string, unknown>, 'salesInvoices', 'SINV', 5, 'invoiceNumber');
    const invoiceId = generateErpId('sinv');

    // Double Entry Accounting:
    // 1. Revenue & Receivable
    // Debit: Customer Receivable (or Cash / Bank)
    // Credit: Sales Revenue (Retail / Wholesale / Export)
    // Credit: VAT Output Tax
    // 2. COGS & Finished Inventory
    // Debit: COGS
    // Credit: Finished Goods Inventory
    let revAcc = AccountingEngine.getMappedAccountId('sales_retail_revenue', 'acc-4101');
    if (params.channel === 'wholesale') revAcc = AccountingEngine.getMappedAccountId('sales_wholesale_revenue', 'acc-4102');
    if (params.channel === 'export') revAcc = AccountingEngine.getMappedAccountId('sales_export_revenue', 'acc-4103');

    let debitAcc = AccountingEngine.getMappedAccountId(params.channel === 'export' ? 'customer_receivable_export' : 'customer_receivable_local', 'acc-1105');
    if (params.paymentMethod === 'cash') debitAcc = AccountingEngine.getMappedAccountId('cash_treasury', 'acc-1101');
    if (params.paymentMethod === 'bank_transfer') debitAcc = AccountingEngine.getMappedAccountId('bank_egp', 'acc-1102');

    const vatOutputAcc = AccountingEngine.getMappedAccountId('sales_vat_output', 'acc-2103');
    const cogsAcc = AccountingEngine.getMappedAccountId(params.channel === 'export' ? 'cogs_export' : 'cogs_local', 'acc-5101');
    // F20: goods issued from a representative custody relieve the custody account
    // (1107) — the finished-goods warehouse stock was already relieved when the
    // goods were LOADED to the representative, so it must NOT be relieved twice.
    //
    // YZ-04 fix: which finished-goods INVENTORY account gets relieved must follow
    // the WAREHOUSE the stock actually physically left (warehouse.type), not the
    // invoice's sales channel. An export-channel invoice fulfilled from the local
    // warehouse (wh-local) must relieve 1109, not 1110 — crediting 1110 regardless
    // of channel silently drained the export warehouse's GL balance for goods that
    // never left it, while the local warehouse's GL balance stayed overstated.
    const isExportWarehouseStock = stockSource !== 'rep_custody' && warehouse?.type === 'export_finished';
    const finishedInvAcc = stockSource === 'rep_custody'
      ? AccountingEngine.getMappedAccountId('rep_custody', 'acc-1107')
      : AccountingEngine.getMappedAccountId(isExportWarehouseStock ? 'inventory_finished_export' : 'inventory_finished_local', isExportWarehouseStock ? 'acc-1110' : 'acc-1109');

    const subtotalEGP = subtotal * (params.currency === 'USD' ? params.exchangeRate : 1);
    const vatEGP = vatAmount * (params.currency === 'USD' ? params.exchangeRate : 1);

    const journalLines = [
      // 1. Revenue side
      {
        id: '',
        journalEntryId: '',
        accountId: debitAcc,
        accountCode: debitAcc === 'acc-1101' ? '1101' : debitAcc === 'acc-1102' ? '1102' : debitAcc === 'acc-1106' ? '1106' : '1105',
        accountNameAr: debitAcc === 'acc-1101' ? 'الخزينة' : debitAcc === 'acc-1102' ? 'البنك' : `حساب العميل: ${customer.name}`,
        debit: totalAmountEGP,
        credit: 0,
        currency: params.currency,
        originalAmount: totalAmount,
        exchangeRate: params.exchangeRate,
        costCenterId: params.channel === 'export' ? 'cc-export' : 'cc-sales',
        description: `مبيعات فاتورة ${invoiceNumber} - عميل: ${customer.name}`,
      },
      {
        id: '',
        journalEntryId: '',
        accountId: revAcc,
        accountCode: revAcc === 'acc-4101' ? '4101' : revAcc === 'acc-4102' ? '4102' : '4103',
        accountNameAr: revAcc === 'acc-4101' ? 'إيراد مبيعات تجزئة' : revAcc === 'acc-4102' ? 'إيراد مبيعات جملة' : 'إيراد مبيعات تصدير',
        debit: 0,
        credit: subtotalEGP,
        currency: params.currency,
        originalAmount: subtotal,
        exchangeRate: params.exchangeRate,
        costCenterId: params.channel === 'export' ? 'cc-export' : 'cc-sales',
        description: `إيراد فاتورة مبيعات ${invoiceNumber}`,
      },
      ...(vatEGP > 0 ? [{
        id: '',
        journalEntryId: '',
        accountId: vatOutputAcc,
        accountCode: '2103',
        accountNameAr: 'ضريبة القيمة المضافة - مخرجات ومبيعات',
        debit: 0,
        credit: vatEGP,
        currency: params.currency,
        originalAmount: vatAmount,
        exchangeRate: params.exchangeRate,
        description: `ضريبة مخرجات فاتورة ${invoiceNumber}`,
      }] : []),

      // 2. COGS side — omitted entirely when the invoice has no physical
      // stock to relieve (e.g. an all-services invoice), so no 0/0 GL noise.
      ...(cogsTotalEGP > 0 ? [{
        id: '',
        journalEntryId: '',
        accountId: cogsAcc,
        accountCode: (db.accounts.find(a => a.id === cogsAcc)?.code) || (params.channel === 'export' ? '5102' : '5101'),
        accountNameAr: params.channel === 'export' ? 'تكلفة البضاعة المباعة - تصدير' : 'تكلفة البضاعة المباعة - محلي',
        debit: cogsTotalEGP,
        credit: 0,
        currency: 'EGP' as const,
        originalAmount: cogsTotalEGP,
        exchangeRate: 1,
        costCenterId: params.channel === 'export' ? 'cc-export' : 'cc-sales',
        description: `تكلفة البضاعة المباعة لفاتورة ${invoiceNumber} (تشمل البونص الترويجي)`,
      }, {
        id: '',
        journalEntryId: '',
        accountId: finishedInvAcc,
        accountCode: stockSource === 'rep_custody' ? '1107' : (isExportWarehouseStock ? '1110' : '1109'),
        accountNameAr: stockSource === 'rep_custody' ? 'عهد مناديب المبيعات (بضائع ونقدية)' : (isExportWarehouseStock ? 'مخزون الإنتاج التام - تصدير' : 'مخزون الإنتاج التام - محلي'),
        debit: 0,
        credit: cogsTotalEGP,
        currency: 'EGP' as const,
        originalAmount: cogsTotalEGP,
        exchangeRate: 1,
        costCenterId: params.channel === 'export' ? 'cc-export' : 'cc-sales',
        description: stockSource === 'rep_custody'
          ? `صرف من عهدة المندوب لفاتورة ${invoiceNumber}`
          : `صرف مخزون إنتاج تام لفاتورة ${invoiceNumber}`,
      }] : [])
    ];

    const jvResult = AccountingEngine.postJournal({
      date: params.date,
      reference: invoiceNumber,
      description: `فاتورة مبيعات ${params.channel === 'export' ? 'تصدير' : 'محلية'} رقم ${invoiceNumber} للعميل ${customer.name}`,
      sourceDocumentType: 'sales_invoice',
      sourceDocumentId: invoiceId,
      lines: journalLines,
    }, params.userId, params.userName, params.isTest);

    if (!jvResult.success) {
      return { success: false, error: jvResult.error };
    }

    // Perpetual Stock Deduction — F20: only when the goods come from a warehouse.
    // Custody issues are tracked on custodyMovements (loaded - sold - returned).
    if (stockSource === 'warehouse') {
      params.lines.forEach(line => {
        const item = itemsMap.get(line.itemId);
        if (item?.itemType === 'service') return; // no inventory to move
        const totalQty = line.quantity + (line.freeQuantity || 0);
        InventoryEngine.recordMovement({
          itemId: line.itemId,
          warehouseId: params.warehouseId,
          movementType: 'sales',
          quantityIn: 0,
          quantityOut: totalQty,
          unitCost: item?.standardCost ?? 0,
          documentType: 'فاتورة مبيعات',
          documentNumber: invoiceNumber,
          notes: `مبيعات للعميل ${customer.name}${line.freeQuantity ? ` (منها ${line.freeQuantity} بونص مجاني)` : ''}`,
          date: params.date,
          isTest: params.isTest,
        });
      });
    }

    // F20: custody issue movements (invoice -> rep -> custody -> item -> qty -> cost)
    const custodyMovements: CustodyMovement[] = [];
    if (stockSource === 'rep_custody' && custody) {
      for (const line of params.lines) {
        if (itemsMap.get(line.itemId)?.itemType === 'service') continue; // no custody stock to move
        const totalQty = line.quantity + (line.freeQuantity || 0);
        custodyMovements.push({
          id: generateErpId('cstm'),
          custodyId: custody!.id,
          itemId: line.itemId,
          movementType: 'sold',
          quantity: totalQty,
          unitPrice: line.unitPrice,
          date: params.date,
          referenceDoc: invoiceNumber,
        });
      }
    }

    // F-WH-MANUAL: withholding is applied ONLY when the user explicitly ticks
    // "تطبيق خصم تحت حساب ضريبة الدخل 1%" on this invoice. The old automatic
    // eligibility (local + credit + retail → always applied) is removed.
    //
    // It is still an INFORMATIONAL preview stored with the invoice: it does NOT
    // touch subtotal, totalAmount, vatAmount, revenue, COGS or the receivable at
    // issuance, and it is an EGP, non-export, non-exempt concept only — asking
    // for it outside those bounds is refused loudly instead of silently assumed.
    let withholdingPreviewAmount = 0;
    let withholdingPreviewRate = 0;
    let withholdingPreviewReason = '';
    let withholdingEnabled = false;
    if (params.applyWithholding) {
      const blockedBy: string[] = [];
      if (params.paymentMethod !== 'credit') blockedBy.push('الخصم مخصص لفاتورة البيع الآجلة فقط');
      if (params.currency !== 'EGP') blockedBy.push('الخصم يُطبَّق بالجنيه المصري فقط');
      if (params.channel === 'export') blockedBy.push('فاتورة التصدير خارج نطاق الخصم المحلي');
      if (params.taxTreatment === 'exempt') blockedBy.push('الفاتورة المعفاة من ضريبة القيمة المضافة ليس عليها وعاء خصم');
      if (blockedBy.length > 0) {
        return {
          success: false,
          error: `تعذّر تطبيق خصم ضريبة الدخل من المنبع: ${blockedBy.join('؛ ')}. أوقف الاختيار أو عدّل شروط الفاتورة.`,
        };
      }
      // Policy: 1% of the invoice subtotal BEFORE VAT — never of the VAT, never
      // changing sales revenue or VAT. Requires the responsible accountant's
      // confirmation that the transaction is legally subject to withholding.
      const rate = 0.01;
      withholdingEnabled = true;
      withholdingPreviewRate = rate;
      withholdingPreviewAmount = Math.round(subtotal * rate * 100) / 100;
      withholdingPreviewReason = 'خصم تحت حساب ضريبة الدخل (خصم من المنبع)';
    }

    let createdInvoice: SalesInvoice | undefined;

    erpDb.mutate(draft => {
      // Update customer balance if credit.
      // YZ-33: a CHEQUE sale is not yet collected — the customer still owes the
      // full invoice until the cheque is registered, at which point
      // registerCheque moves the debt from 1105/1106 to 1104 and reduces this
      // very balance. The GL line for a cheque invoice was already the
      // receivable (1105), so leaving the card untouched here made the customer
      // subledger and the AR control account diverge by every cheque invoice.
      if (params.paymentMethod === 'credit' || params.paymentMethod === 'cheque') {
        const cust = draft.customers.find(c => c.id === params.customerId);
        if (cust) cust.currentBalance = (cust.currentBalance || 0) + totalAmount;
      }

      createdInvoice = {
        id: invoiceId,
        invoiceNumber,
        date: params.date,
        customerId: params.customerId,
        channel: params.channel,
        warehouseId: params.warehouseId,
        repId: custodyRepId,
        paymentMethod: params.paymentMethod,
        currency: params.currency,
        exchangeRate: params.exchangeRate,
        subtotal,
        discountAmount: 0,
        vatAmount,
        totalAmount,
        totalAmountEGP,
        cogsTotal: cogsTotalEGP,
        status: 'posted',
        journalEntryId: jvResult.entry?.id,
        notes: params.notes,
        exportShipmentId: params.exportShipmentId,
        taxTreatment: params.taxTreatment,
        stockSource,
        custodyId: custody?.id,
        bonusQuantity,
        cashAmount: params.paymentMethod === 'cash' ? totalAmountEGP : 0,
        // F-WH-MANUAL: informational-only withholding preview. Does NOT reduce
        // revenue / totalAmount / receivable. withholdingEnabled + withholdingBase
        // persist the user's choice and the pre-VAT base with the invoice itself.
        withholdingEnabled,
        withholdingAmount: withholdingPreviewAmount,
        withholdingRate: withholdingPreviewRate,
        withholdingBase: withholdingEnabled ? subtotal : undefined,
        withholdingReason: withholdingPreviewReason,
        isTest: params.isTest,
      };

      draft.salesInvoices.push(createdInvoice);

      // F25/F29: a cash sale MUST also exist in the treasury transaction ledger
      // (the GL cash line is posted above; this is its treasury document).
      if (params.paymentMethod === 'cash' && totalAmountEGP > 0) {
        draft.treasuryTransactions.push({
          id: generateErpId('ctx'),
          receiptNumber: nextDocNumber(draft as unknown as Record<string, unknown>, 'treasuryTransactions', 'CSH', 4, 'receiptNumber'),
          type: 'cash_receipt',
          amount: totalAmountEGP,
          partyName: customer.name,
          date: params.date,
          description: `مبيعات نقدية - فاتورة ${invoiceNumber}${bonusQuantity ? ` (تشمل ${bonusQuantity} بونص مجاني بقيمة صفر)` : ''}`,
          glAccountId: debitAcc,
          documentType: 'sales_invoice',
          journalEntryId: jvResult.entry?.id,
          isTest: params.isTest,
        });
      }

      // F20: custody movements for this invoice
      custodyMovements.forEach(m => draft.custodyMovements.push(m));

      // Lines
      params.lines.forEach((l, idx) => {
        const item = itemsMap.get(l.itemId);
        const lSub = l.quantity * l.unitPrice * (1 - ((l.discount || 0) / 100));
        const lVat = lSub * (params.taxTreatment === 'exempt' ? 0 : (l.vatRate || 0));

        draft.salesInvoiceLines.push({
          id: `sinvl-${invoiceId}-${idx + 1}`,
          invoiceId,
          itemId: l.itemId,
          batchId: l.batchId,
          quantity: l.quantity,
          freeQuantity: l.freeQuantity || 0,
          unitPrice: l.unitPrice,
          unitCost: lineCosts.get(idx)?.unitCost ?? 0,
          discount: l.discount || 0,
          vatRate: params.taxTreatment === 'exempt' ? 0 : l.vatRate,
          vatAmount: lVat,
          totalBeforeVat: lSub,
          netTotal: lSub + lVat,
          // F-WH: per-line withholding preview allocated pro-rata to line subtotal
          // so the UI can break it down by line without weakening the invoice-level
          // totals. It remains an informational preview only.
          withholdingAmount: withholdingPreviewAmount > 0
            ? Math.round((lSub / subtotal) * withholdingPreviewAmount * 100) / 100
            : undefined,
        });
      });

      // Audit Log
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: params.userId || 'usr-admin',
        userName: params.userName || 'مدير المبيعات',
        module: 'المبيعات',
        action: 'create',
        recordId: invoiceId,
        description: `إنشاء وترحيل فاتورة مبيعات ${invoiceNumber} بمبلغ ${totalAmount.toLocaleString('ar-EG')} ${params.currency} للعميل ${customer.name}`
          + (belowCostApprovedBy
            ? ` — بيع بأقل من التكلفة معتمد من ${belowCostApprovedBy}، السبب: ${(params.belowCostReason || '').trim()}`
              + ` (${belowCostLines.map(b => `${b.itemName}: سعر ${b.priceEgp.toFixed(2)} مقابل تكلفة ${b.costEgp.toFixed(2)}`).join(' | ')})`
            : '')
          + (creditApprovedBy
            ? ` — تجاوز الحد الائتماني معتمد من ${creditApprovedBy}، السبب: ${(params.overCreditReason || '').trim()}`
            : '')
          + (uninspectedApprovedBy
            ? ` — خروج تشغيلة قبل اعتماد فحص الجودة معتمد من ${uninspectedApprovedBy}، السبب: ${(params.uninspectedBatchReason || '').trim()} (${uninspectedBatchList})`
            : ''),
      });
    });

    return { success: true, invoice: createdInvoice, creditWarning, duplicateWarning };
  }

  /**
   * YZ-59 — فصل المهام على السندات (قرار صاحب النظام: «اللي يعمل السند مش هو اللي
   * يعتمده»).
   *
   * A user who holds the module's 'approve' permission posts their own voucher and
   * is recorded as its approver. A user who does NOT hold it cannot post money at
   * all: the voucher is stored as a pending approval request (no journal, no
   * balance change, no stock effect) and someone else with 'approve' releases it.
   * When nobody in the company can approve, the voucher is refused outright with a
   * message naming the missing permission — never silently posted.
   */
  private static voucherApprovalGate(params: {
    module: 'customers' | 'suppliers';
    voucherKind: 'customer_receipt' | 'supplier_payment';
    actorId?: string;
    actorName?: string;
    summary: VoucherApprovalRequest['summary'];
    payload: Record<string, unknown>;
    isTest?: boolean;
  }): { blocked?: string; request?: VoucherApprovalRequest } {
    const db = erpDb.getSnapshot();
    const canApprove = AuthorizationService.enforce(params.module, 'approve', {
      userId: params.actorId, userName: params.actorName, isTest: params.isTest,
    }).allowed;
    if (canApprove) return {};

    const otherApprovers = db.users.filter(u => u.active && u.id !== params.actorId
      && PermissionService.hasPermissionForUser(u, params.module, 'approve'));
    if (otherApprovers.length === 0) {
      return {
        blocked: `سند (${params.summary.reference || params.voucherKind}) محتاج اعتماد شخص تاني، `
          + 'ومفيش مستخدم تاني عنده صلاحية «اعتماد» على '
          + (params.module === 'customers' ? 'العملاء' : 'الموردين')
          + ' — ادّي الصلاحية لمستخدم مناسب من شاشة الصلاحيات، أو خلّي اللي بيعمل السند عنده صلاحية الاعتماد.',
      };
    }

    const request: VoucherApprovalRequest = {
      id: generateErpId('vap'),
      voucherKind: params.voucherKind,
      module: params.module,
      payload: params.payload,
      summary: params.summary,
      createdBy: params.actorId || '',
      createdByName: params.actorName || '',
      createdAt: new Date().toISOString(),
      status: 'pending',
      isTest: params.isTest,
    };
    erpDb.mutate(draft => {
      if (!Array.isArray(draft.voucherApprovals)) draft.voucherApprovals = [];
      draft.voucherApprovals.push(request);
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: params.actorId || 'usr-admin',
        userName: params.actorName || '',
        module: params.module === 'customers' ? 'العملاء - سندات قبض' : 'الموردون - سندات صرف',
        action: 'create',
        recordId: request.id,
        description: `سند معلّق للاعتماد (فصل المهام): ${params.voucherKind === 'customer_receipt' ? 'قبض' : 'صرف'} `
          + `${params.summary.amount.toLocaleString('ar-EG')} ${params.summary.currency} `
          + `لـ ${params.summary.partyName} بتاريخ ${params.summary.date} — عمله ${params.actorName || params.actorId} `
          + 'ولازم يعتمده مستخدم تاني قبل الترحيل.',
      });
    });
    return { request };
  }

  /** YZ-59 — approve a pending voucher: replays the SAME creation path as its approver. */
  public static approveVoucher(params: {
    requestId: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; error?: string; paymentId?: string; paymentNumber?: string } {
    const db = erpDb.getSnapshot();
    const request = (db.voucherApprovals || []).find(v => v.id === params.requestId);
    if (!request) return { success: false, error: 'طلب اعتماد السند غير موجود' };
    if (request.status !== 'pending') return { success: false, error: 'طلب الاعتماد ده اتعالج بالفعل' };

    const guard = AuthorizationService.enforce(request.module, 'approve', {
      userId: params.userId, userName: params.userName, isTest: params.isTest,
    });
    if (!guard.allowed) return { success: false, error: guard.error };
    if (guard.userId && guard.userId === request.createdBy) {
      return {
        success: false,
        error: 'فصل المهام: السند اللي انت عملته مش انت اللي تعتمده — لازم مستخدم تاني عنده صلاحية الاعتماد يعتمده.',
      };
    }

    const replayPayload = {
      ...(request.payload as Record<string, unknown>),
      userId: guard.userId,
      userName: guard.userName,
      isTest: request.isTest,
      createdBy: request.createdBy,
      createdByName: request.createdByName,
      approvedBy: guard.userId,
      approvedByName: guard.userName,
    };
    const replay = request.voucherKind === 'customer_receipt'
      ? WorkflowService.recordCustomerPayment(replayPayload as Parameters<typeof WorkflowService.recordCustomerPayment>[0])
      : WorkflowService.recordSupplierPayment(replayPayload as Parameters<typeof WorkflowService.recordSupplierPayment>[0]);
    if (!replay.success) return { success: false, error: replay.error };

    erpDb.mutate(draft => {
      const req = (draft.voucherApprovals || []).find(v => v.id === request.id);
      if (req) {
        req.status = 'approved';
        req.decidedBy = guard.userId;
        req.decidedByName = guard.userName;
        req.decidedAt = new Date().toISOString();
        req.paymentId = replay.payment?.id;
        req.paymentNumber = replay.payment?.paymentNumber;
      }
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId || 'usr-admin',
        userName: guard.userName || '',
        module: request.module === 'customers' ? 'العملاء - سندات قبض' : 'الموردون - سندات صرف',
        action: 'approve',
        recordId: request.id,
        description: `اعتماد سند ${request.voucherKind === 'customer_receipt' ? 'قبض' : 'صرف'} `
          + `${request.summary.amount.toLocaleString('ar-EG')} ${request.summary.currency} لـ ${request.summary.partyName} `
          + `— عمله ${request.createdByName || request.createdBy} واعتمده ${guard.userName || guard.userId}`
          + (replay.payment?.paymentNumber ? ` (سند رقم ${replay.payment.paymentNumber})` : ''),
      });
    });

    return { success: true, paymentId: replay.payment?.id, paymentNumber: replay.payment?.paymentNumber };
  }

  /** YZ-59 — reject a pending voucher with a written reason (nothing is posted). */
  public static rejectVoucher(params: {
    requestId: string;
    reason: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; error?: string } {
    const db = erpDb.getSnapshot();
    const request = (db.voucherApprovals || []).find(v => v.id === params.requestId);
    if (!request) return { success: false, error: 'طلب اعتماد السند غير موجود' };
    if (request.status !== 'pending') return { success: false, error: 'طلب الاعتماد ده اتعالج بالفعل' };
    const guard = AuthorizationService.enforce(request.module, 'approve', {
      userId: params.userId, userName: params.userName, isTest: params.isTest,
    });
    if (!guard.allowed) return { success: false, error: guard.error };
    const reason = String(params.reason || '').trim();
    if (!reason) return { success: false, error: 'رفض السند يتطلب سببًا مكتوبًا يتسجل في سجل التدقيق' };

    erpDb.mutate(draft => {
      const req = (draft.voucherApprovals || []).find(v => v.id === request.id);
      if (req) {
        req.status = 'rejected';
        req.decidedBy = guard.userId;
        req.decidedByName = guard.userName;
        req.decidedAt = new Date().toISOString();
        req.rejectReason = reason;
      }
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId || 'usr-admin',
        userName: guard.userName || '',
        module: request.module === 'customers' ? 'العملاء - سندات قبض' : 'الموردون - سندات صرف',
        action: 'cancel',
        recordId: request.id,
        description: `رفض سند ${request.voucherKind === 'customer_receipt' ? 'قبض' : 'صرف'} `
          + `${request.summary.amount.toLocaleString('ar-EG')} ${request.summary.currency} لـ ${request.summary.partyName} `
          + `— السبب: ${reason} (لم يُرحَّل أي قيد)`,
      });
    });
    return { success: true };
  }

  /**
   * 3. Customer Payments & Manual Invoice Allocations
   */
  public static recordCustomerPayment(params: {
    customerId: string;
    amount: number;
    currency: 'EGP' | 'USD';
    exchangeRate: number;
    paymentMethod: 'cash' | 'bank' | 'cheque';
    bankAccountId?: string;
    chequeNumber?: string;
    chequeDueDate?: string;
    chequeBank?: string;
    date: string;
    reference: string;
    notes?: string;
    allocatedInvoiceIds?: string[];
    /**
     * F-WH: when a customer receipt settles a domestic invoice that declared a
     * withholding-at-source preview, the ACTUAL withheld amount may be documented
     * here separately from cash received. When provided, the journal debits the
     * withholding tax receivable asset for it and the cash leg is only the cash
     * actually received.
     */
    withholdingAmountEGP?: number;
    withholdingCertificateNo?: string;
    withholdingDocumentDate?: string;
    /** F-WH fix: the sales invoice this documented withholding belongs to. */
    withholdingInvoiceId?: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
    /** YZ-59 — set by approveVoucher() when a second person releases the voucher. */
    createdBy?: string;
    createdByName?: string;
    approvedBy?: string;
    approvedByName?: string;
  }): {
    success: boolean;
    payment?: Payment;
    noOpenInvoiceWarning?: string;
    error?: string;
    /** YZ-59 — the voucher was stored for a second person's approval; nothing was posted. */
    pendingApproval?: boolean;
    approvalRequest?: VoucherApprovalRequest;
  } {
    // RBAC: recording customer receipts requires 'create' on customers (AR)
    const guard = AuthorizationService.enforce('customers', 'create', { userId: params.userId, userName: params.userName, isTest: params.isTest });
    if (!guard.allowed) return { success: false, error: guard.error };
    params = { ...params, userId: guard.userId, userName: guard.userName };

    // YZ-59 — فصل المهام: مين عمل السند مش هو اللي يعتمده.
    const approvalGate = WorkflowService.voucherApprovalGate({
      module: 'customers',
      voucherKind: 'customer_receipt',
      actorId: guard.userId,
      actorName: guard.userName,
      isTest: params.isTest,
      summary: {
        partyName: (erpDb.getSnapshot().customers.find(c => c.id === params.customerId) || {} as Customer).name || params.customerId,
        amount: params.amount,
        currency: params.currency,
        paymentMethod: params.paymentMethod,
        date: params.date,
        reference: params.reference,
      },
      payload: { ...params, userId: undefined, userName: undefined },
    });
    if (approvalGate.blocked) return { success: false, error: approvalGate.blocked };
    if (approvalGate.request) return { success: true, pendingApproval: true, approvalRequest: approvalGate.request };

    const db = erpDb.getSnapshot();
    const customer = db.customers.find(c => c.id === params.customerId);
    if (!customer) return { success: false, error: 'العميل غير مسجل' };

    // YZ-11 fix: no check existed for collecting money from a customer who
    // has NO outstanding debt at all (no open invoice to apply it to) —
    // non-blocking (a deliberate advance payment is legitimate), matching the
    // established credit-limit-warning pattern, but no longer silent.
    let noOpenInvoiceWarning: string | undefined;
    if ((customer.currentBalance || 0) <= 0.01) {
      noOpenInvoiceWarning = `تنبيه: لا يوجد رصيد مديونية مفتوح على العميل ${customer.name} حالياً — هذا التحصيل سيُسجَّل كدفعة مقدمة (رصيد دائن للعميل). تأكد أن هذا مقصود.`;
    }

    // F-WH: if a withholding amount is documented, the cash/bank receipt must be
    // AT LEAST the documented withholding; the receivable side still credits the
    // full settled amount (cash received + documented withholding).
    const documentedWithholding = (
      params.withholdingAmountEGP !== undefined && params.withholdingAmountEGP > 0
        ? Math.round(Number(params.withholdingAmountEGP) * 100) / 100
        : 0
    );
    const cashAmountEGP = params.amount * (params.currency === 'USD' ? params.exchangeRate : 1);
    const totalSettledEGP = cashAmountEGP + documentedWithholding;

    // F-WH fix — withholding-at-source is EGP-only and must be DOCUMENTED: an
    // undocumented amount can never be parked in an asset account.
    if (documentedWithholding > 0 && params.currency !== 'EGP') {
      return { success: false, error: 'الخصم الموثق تحت حساب ضريبة الدخل يُسجّل بالجنيه المصري فقط — لا يمكن إضافته لسند بعملة أجنبية' };
    }
    if (documentedWithholding > 0 && !String(params.withholdingCertificateNo || '').trim()) {
      return { success: false, error: 'الخصم الموثق يتطلب رقم شهادة/مرجع خصم صريحًا — لا يُسجّل خصم بدون مستند' };
    }

    // F-WH fix — duplicate settlement guard. A re-sent request must never post a
    // second journal/receivable/asset. Uniqueness is scoped to the CUSTOMER and
    // keyed on the document reference and the withholding certificate; amounts
    // are deliberately NOT used, so two legitimate different receipts with the
    // same value are still accepted.
    const normalizeKey = (value?: string) => String(value || '').trim().toLowerCase();
    const referenceKey = normalizeKey(params.reference);
    const certificateKey = normalizeKey(params.withholdingCertificateNo);
    // The receipt modal's default label is not a document number; treating it as
    // one would block every legitimate second receipt.
    const PLACEHOLDER_REFERENCES = new Set(['سند تحصيل عميل', 'سند تحصيل', '']);
    const existingReceipts = db.payments.filter(
      p => p.paymentType === 'customer_receipt' && p.partyId === params.customerId && p.status !== 'cancelled'
    );
    if (referenceKey && !PLACEHOLDER_REFERENCES.has(referenceKey)
      && existingReceipts.some(p => normalizeKey(p.reference) === referenceKey)) {
      return { success: false, error: `رقم مرجع السند (${params.reference}) مسجل بالفعل لهذا العميل — تم تجاهل الإرسال المكرر لمنع تكرار القيد والأرصدة` };
    }
    if (certificateKey && existingReceipts.some(p => normalizeKey(p.withholdingCertificateNo) === certificateKey)) {
      return { success: false, error: `شهادة/مرجع الخصم (${params.withholdingCertificateNo}) مسجلة بالفعل لهذا العميل — لا يمكن خصم نفس المستند مرتين` };
    }

    // F-WH fix — resolve the ORIGINAL invoice so a later return can reverse the
    // documented withholding. An explicit id wins; a single allocated invoice or
    // a single withholding-bearing invoice is linked automatically. Ambiguity is
    // left UNLINKED (no automatic reversal) instead of guessing.
    let withholdingInvoiceId = (params.withholdingInvoiceId || '').trim() || undefined;
    if (documentedWithholding > 0) {
      if (withholdingInvoiceId) {
        const invoice = db.salesInvoices.find(i => i.id === withholdingInvoiceId);
        if (!invoice) return { success: false, error: 'الفاتورة المرتبطة بالخصم غير موجودة' };
        if (invoice.customerId !== params.customerId) return { success: false, error: 'الفاتورة المرتبطة بالخصم لا تخص هذا العميل' };
        if (invoice.status !== 'posted') return { success: false, error: 'الفاتورة المرتبطة بالخصم غير مرحّلة' };
      } else {
        const withholdingInvoices = db.salesInvoices.filter(
          i => i.customerId === params.customerId && i.status === 'posted' && Number(i.withholdingAmount) > 0
        );
        const allocated = params.allocatedInvoiceIds && params.allocatedInvoiceIds.length === 1
          ? params.allocatedInvoiceIds[0]
          : undefined;
        if (allocated && withholdingInvoices.some(i => i.id === allocated)) {
          withholdingInvoiceId = allocated;
        } else if (withholdingInvoices.length === 1) {
          withholdingInvoiceId = withholdingInvoices[0].id;
        }
      }
    }

    // Prevent a document that is entirely withholding with no cash leg unless the
    // payment method is still meaningful to the user; the journal itself stays
    // balanced because the receivable is credited for totalSettledEGP.
    if (totalSettledEGP <= 0) {
      return { success: false, error: 'مبلغ التحصيل (في-cash + الخصم الموثق) يجب أن يكون أكبر من صفر' };
    }

    const paymentNumber = nextDocNumber(db as unknown as Record<string, unknown>, 'payments', 'RCPT', 5, 'paymentNumber');
    const paymentId = generateErpId('pmt');

    // Double Entry:
    // Debit: Cash / Bank / Cheques Under Collection        (cash/bank actually received)
    // Debit: Withholding Tax Receivable (asset)            (only when documented)
    // Credit: Customer Receivable / Export Receivable      (full settled amount)
    //
    // IMPORTANT (F-WH): the customer balance and receivable at invoice time were
    // never reduced by the withholding preview, so the receivable credit here is
    // the total settlement (cash + documented withholding). The withholding is a
    // SEPARATE asset leg, not a VAT account and not a sales discount.
    // YZ-02 fix: a bank receipt used to always debit a hardcoded GL account
    // (acc-1102) regardless of which bank account the user actually selected
    // (params.bankAccountId) — so every bank's cash landed in the same GL
    // account no matter which real bank it was deposited to, even though the
    // bank's own currentBalance (updated further below) was already credited
    // correctly to the selected bank. Fixed the same way recordExportCollection()
    // resolves a bank's GL account: look up the selected BankAccount record and
    // debit ITS OWN glAccountId, with acc-1102 only as a last-resort fallback
    // for callers that don't provide a bankAccountId.
    let debitCashAcc = 'acc-1101'; // cash
    let selectedBank: typeof db.bankAccounts[number] | undefined;
    if (params.paymentMethod === 'bank') {
      selectedBank = params.bankAccountId ? db.bankAccounts.find(b => b.id === params.bankAccountId) : undefined;
      if (params.bankAccountId && !selectedBank) {
        return { success: false, error: 'الحساب البنكي المحدد غير موجود' };
      }
      debitCashAcc = selectedBank?.glAccountId || 'acc-1102';
    }
    if (params.paymentMethod === 'cheque') debitCashAcc = 'acc-1104';

    // YZ-62 (تقرير الاختبار): النقد بيروح لخزينة العملة نفسها — سند تحصيل
    // بالدولار لا يتحصّل في خزينة الجنيه، ولو مفيش خزينة بالعملة دي النظام
    // يرفض ويقول أنشئها الأول، بدل ما يخلط عملتين في حساب واحد.
    if (params.paymentMethod === 'cash') {
      const cashRoute = AccountingEngine.cashAccountForCurrency(params.currency);
      if (cashRoute.error) return { success: false, error: cashRoute.error };
      debitCashAcc = cashRoute.accountId!;
    }

    const creditAcc = customer.currency === 'USD' ? 'acc-1106' : 'acc-1105';

    // YZ-01 fix: a USD cash/bank/cheque receipt used to always credit the
    // receivable at the RECEIPT's own exchange rate (same as the cash debit),
    // so debit == credit by construction and NO currency difference was ever
    // recognized — even when the receipt's rate differs from the rate the
    // original invoice was booked at. The customer's own USD-denominated
    // balance (updated below) was already correct either way, but the GL
    // account (acc-1106) silently drifted from reality forever. Fixed the
    // same way recordExportCollection() already handles this for export
    // shipments: when the receipt clearly settles ONE specific previously-
    // posted USD sales invoice, credit the receivable at THAT invoice's own
    // historical rate and post the difference as a recognized FX gain/loss
    // line. With no single invoice to anchor to (advance payment, several
    // invoices, unspecified), there is no historical rate to compare against,
    // so behavior is unchanged — no FX difference is invented.
    let fxDifference = 0;
    let receivableCreditEGP = totalSettledEGP;
    if (params.currency === 'USD') {
      const singleInvoiceId = params.allocatedInvoiceIds && params.allocatedInvoiceIds.length === 1
        ? params.allocatedInvoiceIds[0]
        : undefined;
      const anchorInvoice = singleInvoiceId
        ? db.salesInvoices.find(i => i.id === singleInvoiceId && i.customerId === params.customerId && i.currency === 'USD' && i.exchangeRate)
        : undefined;
      if (anchorInvoice) {
        const bookedEGP = params.amount * anchorInvoice.exchangeRate!;
        fxDifference = cashAmountEGP - bookedEGP; // positive = gain, negative = loss
        receivableCreditEGP = bookedEGP;
      }
    }

    const paymentJournalLines: JLine[] = [
      // Cash / bank / cheque leg (only what is actually received)
      {
        id: '',
        journalEntryId: '',
        accountId: debitCashAcc,
        accountCode: db.accounts.find(a => a.id === debitCashAcc)?.code
          || (debitCashAcc === 'acc-1101' ? '1101' : debitCashAcc === 'acc-1104' ? '1104' : '1102'),
        accountNameAr: params.paymentMethod === 'bank'
          ? (selectedBank ? `البنك: ${selectedBank.bankName} (${selectedBank.accountNumber})` : 'البنك')
          : (db.accounts.find(a => a.id === debitCashAcc)?.nameAr || 'الخزينة'),
        debit: cashAmountEGP,
        credit: 0,
        currency: params.currency,
        originalAmount: params.amount,
        exchangeRate: params.exchangeRate,
        description: `سند تحصيل ${paymentNumber} (الخصم النقدي/البنكي) من العميل ${customer.name}`,
      },
      // Withholding asset leg (only when documented)
      ...(documentedWithholding > 0 ? [{
        id: '',
        journalEntryId: '',
        accountId: WorkflowService.withholdingReceivableAccId(db),
        accountCode: db.accounts.find(a => a.id === WorkflowService.withholdingReceivableAccId(db))?.code || '1105',
        accountNameAr: `خصم تحت حساب ضريبة الدخل (خصم من المنبع) - العميل ${customer.name}`,
        debit: documentedWithholding,
        credit: 0,
        currency: 'EGP' as const,
        originalAmount: documentedWithholding,
        exchangeRate: 1,
        description: `خصم تحت حساب ضريبة الدخل (خصم من المنبع) المُوثَّق في سند ${paymentNumber}${params.withholdingCertificateNo ? ` (شهادة/مرجع ${params.withholdingCertificateNo})` : ''}${params.withholdingDocumentDate ? ` بتاريخ ${params.withholdingDocumentDate}` : ''}`,
      }] : []),
      // Receivable credit: full settled amount (at the anchor invoice's
      // historical rate when one was identified — see YZ-01 fix above)
      {
        id: '',
        journalEntryId: '',
        accountId: creditAcc,
        accountCode: customer.currency === 'USD' ? '1106' : '1105',
        accountNameAr: `العميل: ${customer.name}`,
        debit: 0,
        credit: fxDifference !== 0 ? receivableCreditEGP + documentedWithholding : totalSettledEGP,
        currency: params.currency,
        originalAmount: params.amount,
        exchangeRate: params.exchangeRate,
        description: `سدادجزئي/كلي لحساب العميل ${customer.name}${documentedWithholding > 0 ? ' (بالإضافة إلى الخصم الموثق)' : ''}`,
      },
      // YZ-01 fix: recognized currency difference leg (only when a single
      // USD invoice was identified as the settlement anchor and its
      // historical rate differs from today's receipt rate)
      ...(fxDifference !== 0 ? [{
        id: '',
        journalEntryId: '',
        accountId: AccountingEngine.getMappedAccountId(fxDifference > 0 ? 'fx_gain' : 'fx_loss', fxDifference > 0 ? 'acc-4105' : 'acc-7101'),
        accountCode: fxDifference > 0 ? '4105' : '7101',
        accountNameAr: fxDifference > 0 ? 'أرباح فروق عملة' : 'خسائر فروق عملة',
        debit: fxDifference > 0 ? 0 : Math.abs(fxDifference),
        credit: fxDifference > 0 ? fxDifference : 0,
        currency: 'EGP' as const,
        originalAmount: Math.abs(fxDifference),
        exchangeRate: 1,
        description: `${fxDifference > 0 ? 'أرباح' : 'خسائر'} فروق صرف على سند تحصيل ${paymentNumber} من العميل ${customer.name}`,
      }] : []),
    ];

    const jvResult = AccountingEngine.postJournal({
      date: params.date,
      reference: params.reference || paymentNumber,
      description: `سند تحصيل ${paymentNumber} من العميل ${customer.name}${documentedWithholding > 0 ? ' (يتضمن خصم ضريبة دخل موثق)' : ''}`,
      sourceDocumentType: 'customer_payment',
      sourceDocumentId: paymentId,
      lines: paymentJournalLines,
    }, params.userId, params.userName, params.isTest);

    if (!jvResult.success) return { success: false, error: jvResult.error };

    let createdPayment: Payment | undefined;

    erpDb.mutate(draft => {
      // Update customer balance
      const cust = draft.customers.find(c => c.id === params.customerId);
      if (cust) {
        // F-WH fix — the customer is settled by the CASH actually received PLUS
        // the documented withholding (which is a real settlement leg). Previously
        // only the cash leg reduced the card while the journal credited the full
        // settlement, so the subledger overstated the balance by every documented
        // withholding. The EGP settlement is already computed; USD receipts have
        // no documented withholding (rejected above).
        const settlementInCustomerCurrency = params.currency === 'USD' ? params.amount : totalSettledEGP;
        cust.currentBalance = (cust.currentBalance || 0) - settlementInCustomerCurrency;
      }

      // If bank payment, update bank account
      if (params.paymentMethod === 'bank' && params.bankAccountId) {
        const bank = draft.bankAccounts.find(b => b.id === params.bankAccountId);
        if (bank) bank.currentBalance += params.amount;
      }

      // If cheque payment, create Cheque record
      let chqId: string | undefined;
      if (params.paymentMethod === 'cheque' && params.chequeNumber) {
        chqId = generateErpId('chq');
        draft.cheques.push({
          id: chqId,
          chequeNumber: params.chequeNumber,
          type: 'incoming',
          partyType: 'customer',
          partyId: params.customerId,
          bankName: params.chequeBank || 'بنك العميل',
          amount: params.amount,
          currency: params.currency,
          // The payment journal recognized this cheque's trade balance at the
          // payment's documented rate — stamp it so every later transition
          // (collection / bounce) reverses at the SAME rate (never rate 1).
          exchangeRate: params.exchangeRate,
          issueDate: params.date,
          dueDate: params.chequeDueDate || params.date,
          status: 'received',
          statusDate: params.date,
          relatedTransactionId: paymentId,
          // F8: the payment journal IS the recognition of this cheque (Dr 1104 | Cr receivable
          // + customer balance already updated above) — never post it again downstream.
          receiptJournalId: jvResult.entry?.id,
        });
      }

      createdPayment = {
        id: paymentId,
        paymentNumber,
        paymentType: 'customer_receipt',
        partyId: params.customerId,
        date: params.date,
        paymentMethod: params.paymentMethod,
        bankAccountId: params.bankAccountId,
        chequeId: chqId,
        amount: params.amount,
        currency: params.currency,
        exchangeRate: params.exchangeRate,
        amountEGP: cashAmountEGP,
        reference: params.reference,
        notes: params.notes,
        journalEntryId: jvResult.entry?.id,
        // F-WH: persist the ACTUAL documented withholding on the payment record too
        // so the receipt view/print can show the full settlement breakdown.
        withholdingAmountEGP: documentedWithholding || undefined,
        withholdingCertificateNo: params.withholdingCertificateNo || undefined,
        withholdingDocumentDate: params.withholdingDocumentDate || undefined,
        withholdingInvoiceId,
        withholdingReversedAmountEGP: documentedWithholding > 0 ? 0 : undefined,
        isTest: params.isTest,
        createdBy: params.createdBy || guard.userId,
        createdByName: params.createdByName || guard.userName,
        approvedBy: params.approvedBy || guard.userId,
        approvedByName: params.approvedByName || guard.userName,
      };

      draft.payments.push(createdPayment);

      // F29: the cash leg of a customer receipt belongs in the treasury ledger too
      // (the journal above already moved GL 1101/1102). Withholding is a receivable
      // asset, not a treasury cash movement, so the treasury doc reflects only cash.
      if (params.paymentMethod === 'cash' && cashAmountEGP > 0) {
        // YZ-62: the treasury document belongs to the cash box of the document's
        // own currency — the same account the journal above just moved.
        const cashAccId = debitCashAcc;
        draft.treasuryTransactions.push({
          id: generateErpId('ctx'),
          receiptNumber: nextDocNumber(draft as unknown as Record<string, unknown>, 'treasuryTransactions', 'CSH', 4, 'receiptNumber'),
          type: 'cash_receipt',
          amount: cashAmountEGP,
          currency: params.currency,
          exchangeRate: params.exchangeRate,
          partyName: customer.name,
          date: params.date,
          description: `تحصيل نقدي من العميل - سند ${paymentNumber}${documentedWithholding > 0 ? ` (بعد خصم ${documentedWithholding.toFixed(2)} ج.م ضريبة دخل موثقة)` : ''}`,
          glAccountId: cashAccId,
          documentType: 'customer_payment',
          journalEntryId: jvResult.entry?.id,
          isTest: params.isTest,
        });
      }
      if (params.allocatedInvoiceIds) {
        params.allocatedInvoiceIds.forEach(invId => {
          draft.paymentAllocations.push({
            id: `${generateErpId('pa')}-${invId}`,
            paymentId,
            invoiceId: invId,
            invoiceType: 'sales',
            allocatedAmount: params.amount / params.allocatedInvoiceIds!.length,
          });
        });
      }

      // Audit Log
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: params.userId || 'usr-admin',
        userName: params.userName || 'محاسب الخزينة',
        module: 'الخزينة والمقبوضات',
        action: 'create',
        recordId: paymentId,
        description: `تسجيل سند تحصيل ${paymentNumber} بقيمة ${params.amount.toLocaleString('ar-EG')} ${params.currency} من ${customer.name}`
          + (documentedWithholding > 0
            ? ` — إجمالي التسوية ${totalSettledEGP.toLocaleString('ar-EG')} ج.م (نقد ${cashAmountEGP.toLocaleString('ar-EG')} + خصم موثق ${documentedWithholding.toLocaleString('ar-EG')}${withholdingInvoiceId ? ` مرتبط بالفاتورة ${db.salesInvoices.find(i => i.id === withholdingInvoiceId)?.invoiceNumber || withholdingInvoiceId}` : ' بدون ربط بفاتورة'})`
            : ''),
      });
    });

    return { success: true, payment: createdPayment, noOpenInvoiceWarning };
  }

  /**
   * 4. Supplier Payments
   */
  public static recordSupplierPayment(params: {
    supplierId: string;
    amount: number;
    currency: 'EGP' | 'USD';
    exchangeRate: number;
    paymentMethod: 'cash' | 'bank' | 'cheque';
    bankAccountId?: string;
    chequeNumber?: string;
    chequeDueDate?: string;
    chequeBank?: string;
    date: string;
    reference: string;
    notes?: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
    /** YZ-59 — set by approveVoucher() when a second person releases the voucher. */
    createdBy?: string;
    createdByName?: string;
    approvedBy?: string;
    approvedByName?: string;
  }): {
    success: boolean;
    payment?: Payment;
    overpaymentWarning?: string;
    error?: string;
    /** YZ-59 — the voucher was stored for a second person's approval; nothing was posted. */
    pendingApproval?: boolean;
    approvalRequest?: VoucherApprovalRequest;
  } {
    // RBAC: supplier payments require 'create' on suppliers (AP)
    const guard = AuthorizationService.enforce('suppliers', 'create', { userId: params.userId, userName: params.userName, isTest: params.isTest });
    if (!guard.allowed) return { success: false, error: guard.error };
    params = { ...params, userId: guard.userId, userName: guard.userName };

    // YZ-59 — فصل المهام على سند الصرف كذلك.
    const approvalGate = WorkflowService.voucherApprovalGate({
      module: 'suppliers',
      voucherKind: 'supplier_payment',
      actorId: guard.userId,
      actorName: guard.userName,
      isTest: params.isTest,
      summary: {
        partyName: (erpDb.getSnapshot().suppliers.find(sp => sp.id === params.supplierId) || {} as Supplier).name || params.supplierId,
        amount: params.amount,
        currency: params.currency,
        paymentMethod: params.paymentMethod,
        date: params.date,
        reference: params.reference,
      },
      payload: { ...params, userId: undefined, userName: undefined },
    });
    if (approvalGate.blocked) return { success: false, error: approvalGate.blocked };
    if (approvalGate.request) return { success: true, pendingApproval: true, approvalRequest: approvalGate.request };

    const db = erpDb.getSnapshot();
    const supplier = db.suppliers.find(s => s.id === params.supplierId);
    if (!supplier) return { success: false, error: 'المورد غير مسجل' };

    const paymentNumber = nextDocNumber(db as unknown as Record<string, unknown>, 'payments', 'VMT', 5, 'paymentNumber');
    const paymentId = generateErpId('pmt');
    const amountEGP = params.amount * (params.currency === 'USD' ? params.exchangeRate : 1);

    // Double Entry:
    // Debit: Trade Payables (Supplier)
    // Credit: Cash / Bank / Cheques Payable
    const debitAcc = 'acc-2101'; // supplier
    // YZ-02 fix (same bug as recordCustomerPayment): a bank payment to a
    // supplier used to always credit hardcoded acc-1102 no matter which real
    // bank account was selected (params.bankAccountId), even though that
    // bank's own currentBalance was already debited correctly below. Resolve
    // the selected bank's own GL account instead, exactly like
    // recordCustomerPayment / recordExportCollection do.
    let creditAcc = 'acc-1101'; // cash
    let selectedBank: typeof db.bankAccounts[number] | undefined;
    if (params.paymentMethod === 'bank') {
      selectedBank = params.bankAccountId ? db.bankAccounts.find(b => b.id === params.bankAccountId) : undefined;
      if (params.bankAccountId && !selectedBank) {
        return { success: false, error: 'الحساب البنكي المحدد غير موجود' };
      }
      creditAcc = selectedBank?.glAccountId || 'acc-1102';
    }
    if (params.paymentMethod === 'cheque') creditAcc = 'acc-2102'; // issued cheque

    // YZ-62: a cash payment leaves the cash box of the DOCUMENT's currency.
    if (params.paymentMethod === 'cash') {
      const cashRoute = AccountingEngine.cashAccountForCurrency(params.currency);
      if (cashRoute.error) return { success: false, error: cashRoute.error };
      creditAcc = cashRoute.accountId!;
    }

    // YZ-11 fix: no check existed for paying a supplier MORE than what's
    // actually owed to them. Non-blocking (an intentional prepayment/advance
    // can be legitimate), matching the established credit-limit-warning
    // pattern elsewhere, but no longer silent.
    // YZ-36: compared in EGP, because the supplier ledger itself is kept in EGP
    // (QA-24: purchase invoices add totalAmountEGP so the card ties to GL 2101).
    // Comparing a USD payment's document amount against an EGP balance compared
    // two different currencies.
    let overpaymentWarning: string | undefined;
    if (amountEGP > (supplier.currentBalance || 0) + 0.01) {
      overpaymentWarning = `تنبيه: المبلغ المدفوع (${amountEGP.toLocaleString('ar-EG')} ج.م${params.currency === 'USD' ? ` — ${params.amount.toLocaleString('ar-EG')} دولار بسعر ${params.exchangeRate}` : ''}) أكبر من رصيد مديونية المورد الحالي (${(supplier.currentBalance || 0).toLocaleString('ar-EG')} ج.م) — سينتج رصيد دائن (دفعة مقدمة) للمورد. تم التنفيذ وفق سياسة النظام.`;
    }

    // YZ-48 (تقرير الاختبار 2026-12-06): كان ممكن نعمل سند صرف من الخزينة أو
    // البنك بمبلغ أكبر من الرصيد المتاح، فيطلع رصيد الحساب سالب من غير أي تنبيه.
    // نمنع الصرف اللي مالوش غطاء ونقول الرصيد المتاح بالظبط.
    if (params.paymentMethod === 'cash' || params.paymentMethod === 'bank') {
      const payAcc = db.accounts.find(a => a.id === creditAcc);
      const available = payAcc?.currentBalance || 0;
      if (amountEGP > available + 0.01) {
        const accLabel = params.paymentMethod === 'cash'
          ? (payAcc?.nameAr || 'الخزينة')
          : (selectedBank ? `البنك ${selectedBank.bankName}` : 'البنك');
        return {
          success: false,
          error: `سند الصرف (${amountEGP.toLocaleString('ar-EG')} ج.م) أكبر من رصيد ${accLabel} المتاح (${available.toLocaleString('ar-EG')} ج.م). قلّل المبلغ، أو اختر حساب تاني، أو سجّل الإيداع/التحصيل الأول.`,
        };
      }
    }

    const journalLines = [
      {
        id: '',
        journalEntryId: '',
        accountId: debitAcc,
        accountCode: '2101',
        accountNameAr: `المورد: ${supplier.name}`,
        debit: amountEGP,
        credit: 0,
        currency: params.currency,
        originalAmount: params.amount,
        exchangeRate: params.exchangeRate,
        description: `سداد مستحقات المورد ${supplier.name}`,
      },
      {
        id: '',
        journalEntryId: '',
        accountId: creditAcc,
        accountCode: db.accounts.find(a => a.id === creditAcc)?.code
          || (creditAcc === 'acc-1101' ? '1101' : creditAcc === 'acc-2102' ? '2102' : '1102'),
        accountNameAr: params.paymentMethod === 'bank'
          ? (selectedBank ? `البنك: ${selectedBank.bankName} (${selectedBank.accountNumber})` : 'البنك')
          : (db.accounts.find(a => a.id === creditAcc)?.nameAr || 'أوراق دفع (شيكات صادرة)'),
        debit: 0,
        credit: amountEGP,
        currency: params.currency,
        originalAmount: params.amount,
        exchangeRate: params.exchangeRate,
        description: `سند صرف ${paymentNumber} للمورد ${supplier.name}`,
      }
    ];

    const jvResult = AccountingEngine.postJournal({
      date: params.date,
      reference: params.reference || paymentNumber,
      description: `سند صرف للمورد ${supplier.name} رقم ${paymentNumber}`,
      sourceDocumentType: 'supplier_payment',
      sourceDocumentId: paymentId,
      lines: journalLines,
    }, params.userId, params.userName, params.isTest);

    if (!jvResult.success) return { success: false, error: jvResult.error };

    let createdPayment: Payment | undefined;

    erpDb.mutate(draft => {
      // Update supplier balance.
      // YZ-36: in EGP — the same unit purchase invoices add (totalAmountEGP).
      // Subtracting the raw document amount left a USD supplier's balance short
      // by the whole FX difference ($500 relieved 500 EGP instead of 25,000),
      // and every later cancellation/return then carried that error forward.
      const sup = draft.suppliers.find(s => s.id === params.supplierId);
      if (sup) sup.currentBalance = (sup.currentBalance || 0) - amountEGP;

      // Update bank balance if bank
      if (params.paymentMethod === 'bank' && params.bankAccountId) {
        const bank = draft.bankAccounts.find(b => b.id === params.bankAccountId);
        if (bank) bank.currentBalance -= params.amount;
      }

      // Outgoing Cheque
      let chqId: string | undefined;
      if (params.paymentMethod === 'cheque' && params.chequeNumber) {
        chqId = generateErpId('chq');
        draft.cheques.push({
          id: chqId,
          chequeNumber: params.chequeNumber,
          type: 'outgoing',
          partyType: 'supplier',
          partyId: params.supplierId,
          bankName: params.chequeBank || 'بنك مصر',
          amount: params.amount,
          currency: params.currency,
          // Same as PATH A: the supplier-payment journal recognized this cheque
          // at the payment's documented rate — persist it for later transitions.
          exchangeRate: params.exchangeRate,
          issueDate: params.date,
          dueDate: params.chequeDueDate || params.date,
          status: 'issued',
          statusDate: params.date,
          relatedTransactionId: paymentId,
          // F8: the payment journal IS the recognition of this cheque (Dr 2101 | Cr 2102
          // + supplier balance already updated above) — never post it again downstream.
          receiptJournalId: jvResult.entry?.id,
        });
      }

      createdPayment = {
        id: paymentId,
        paymentNumber,
        paymentType: 'supplier_payment',
        partyId: params.supplierId,
        date: params.date,
        paymentMethod: params.paymentMethod,
        bankAccountId: params.bankAccountId,
        chequeId: chqId,
        amount: params.amount,
        currency: params.currency,
        exchangeRate: params.exchangeRate,
        amountEGP,
        reference: params.reference,
        notes: params.notes,
        journalEntryId: jvResult.entry?.id,
        isTest: params.isTest,
        createdBy: params.createdBy || guard.userId,
        createdByName: params.createdByName || guard.userName,
        approvedBy: params.approvedBy || guard.userId,
        approvedByName: params.approvedByName || guard.userName,
      };

      draft.payments.push(createdPayment);

      // F29: cash paid to a supplier is a treasury movement (GL 1101 was debited above).
      if (params.paymentMethod === 'cash' && amountEGP > 0) {
        draft.treasuryTransactions.push({
          id: generateErpId('ctx'),
          receiptNumber: nextDocNumber(draft as unknown as Record<string, unknown>, 'treasuryTransactions', 'CSH', 4, 'receiptNumber'),
          type: 'cash_payment',
          amount: amountEGP,
          currency: params.currency,
          exchangeRate: params.exchangeRate,
          partyName: supplier.name,
          date: params.date,
          description: `سداد نقدي للمورد - سند ${paymentNumber}`,
          glAccountId: creditAcc,
          documentType: 'supplier_payment',
          journalEntryId: jvResult.entry?.id,
          isTest: params.isTest,
        });
      }

      // Audit Log
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: params.userId || 'usr-admin',
        userName: params.userName || 'محاسب الخزينة',
        module: 'المدفوعات والموردين',
        action: 'create',
        recordId: paymentId,
        description: `تسجيل سند صرف ${paymentNumber} بقيمة ${params.amount.toLocaleString('ar-EG')} ${params.currency} للمورد ${supplier.name}`,
      });
    });

    return { success: true, payment: createdPayment, overpaymentWarning };
  }

  /**
   * Supplier allowance / extra charge as a REAL document (shows in the supplier statement).
   *  - 'discount': supplier grants a discount/credit  → Dr 2101 | Cr <glAccountId>   (payment document, no cash)
   *  - 'charge'  : extra cost payable to the supplier → Dr <glAccountId> | Cr 2101   (supplier_charge document)
   */
  public static recordSupplierAdjustment(params: {
    supplierId: string; kind: 'discount' | 'charge'; amount: number; glAccountId: string;
    date: string; reference?: string; notes?: string; userId?: string; userName?: string; isTest?: boolean;
  }): { success: boolean; payment?: Payment; error?: string } {
    const guard = AuthorizationService.enforce('suppliers', 'create', { userId: params.userId, userName: params.userName, isTest: params.isTest });
    if (!guard.allowed) return { success: false, error: guard.error };
    const db = erpDb.getSnapshot();
    const supplier = db.suppliers.find(s => s.id === params.supplierId);
    if (!supplier) return { success: false, error: 'المورد غير مسجل' };
    if (!(params.amount > 0)) return { success: false, error: 'المبلغ يجب أن يكون أكبر من صفر' };
    if (!db.accounts.find(a => a.id === params.glAccountId)) return { success: false, error: 'الحساب المقابل غير موجود' };
    const paymentNumber = nextDocNumber(db as unknown as Record<string, unknown>, 'payments', 'VMT', 5, 'paymentNumber');
    const paymentId = generateErpId('pmt');
    const isDiscount = params.kind === 'discount';
    const label = isDiscount ? 'خصم / تسوية دائنة من المورد' : 'مصروف / تكلفة مستحقة للمورد';
    const mk = (accountId: string, debit: number, credit: number) => ({ id: '', journalEntryId: '', accountId, accountCode: db.accounts.find(a => a.id === accountId)?.code || '', accountNameAr: db.accounts.find(a => a.id === accountId)?.nameAr || '', debit, credit, currency: 'EGP' as const, originalAmount: params.amount, exchangeRate: 1, description: `${label} - ${supplier.name}` });
    const jv = AccountingEngine.postJournal({
      date: params.date, reference: params.reference || paymentNumber, description: `${label} ${paymentNumber} - ${supplier.name}${params.notes ? ` - ${params.notes}` : ''}`,
      sourceDocumentType: 'supplier_adjustment', sourceDocumentId: paymentId,
      lines: isDiscount ? [mk('acc-2101', params.amount, 0), mk(params.glAccountId, 0, params.amount)] : [mk(params.glAccountId, params.amount, 0), mk('acc-2101', 0, params.amount)],
    }, guard.userId, guard.userName, params.isTest);
    if (!jv.success) return { success: false, error: jv.error };
    let created: Payment | undefined;
    erpDb.mutate(draft => {
      const sup = draft.suppliers.find(s => s.id === params.supplierId);
      if (sup) sup.currentBalance = (sup.currentBalance || 0) + (isDiscount ? -params.amount : params.amount);
      created = { id: paymentId, paymentNumber, paymentType: isDiscount ? 'supplier_payment' : 'supplier_charge', partyId: params.supplierId, date: params.date, paymentMethod: 'credit', amount: params.amount, currency: 'EGP', exchangeRate: 1, amountEGP: params.amount, reference: params.reference || paymentNumber, notes: `${label}${params.notes ? `: ${params.notes}` : ''}`, journalEntryId: jv.entry?.id, isTest: params.isTest };
      draft.payments.push(created);
      draft.auditLogs.push({ id: generateErpId('aud'), timestamp: new Date().toISOString(), userId: guard.userId || 'usr-admin', userName: guard.userName || 'محاسب', module: 'المدفوعات والموردين', action: 'create', recordId: paymentId, description: `${label} ${paymentNumber} بقيمة ${params.amount.toLocaleString('ar-EG')} ج.م - ${supplier.name}` });
    });
    return { success: true, payment: created };
  }

  /**
   * Endorse (hand over) a RECEIVED customer cheque to a supplier as payment.
   * The cheque leaves "cheques under collection" and settles the supplier directly:
   *   Dr 2101 supplier payable | Cr 1104 cheques under collection.
   * It is final: the cheque is never collected/cleared by us, so the supplier is never
   * credited a second time when the cheque is cashed by the supplier.
   */
  public static endorseCheque(params: { chequeId: string; supplierId: string; date: string; reference?: string; notes?: string; userId?: string; userName?: string; isTest?: boolean }):
    { success: boolean; payment?: Payment; error?: string } {
    const guard = AuthorizationService.enforce('cheques', 'post', { userId: params.userId, userName: params.userName, isTest: params.isTest });
    if (!guard.allowed) return { success: false, error: guard.error };
    const db = erpDb.getSnapshot();
    const cheque = db.cheques.find(c => c.id === params.chequeId);
    if (!cheque) return { success: false, error: 'الشيك غير موجود' };
    if (cheque.type !== 'incoming' || (cheque.status !== 'received' && cheque.status !== 'under_collection'))
      return { success: false, error: 'يمكن تظهير الشيكات الواردة المستلمة فقط (غير المحصّلة)' };
    if (cheque.currency !== 'EGP') return { success: false, error: 'تظهير شيكات العملة الأجنبية غير مدعوم' };
    const supplier = db.suppliers.find(s => s.id === params.supplierId);
    if (!supplier) return { success: false, error: 'المورد غير مسجل' };
    if (!cheque.receiptJournalId) return { success: false, error: 'الشيك غير مرحّل محاسبيًا بعد' };
    const underCollAcc = AccountingEngine.getMappedAccountId('cheques_under_collection', 'acc-1104');
    const paymentNumber = nextDocNumber(db as unknown as Record<string, unknown>, 'payments', 'VMT', 5, 'paymentNumber');
    const paymentId = generateErpId('pmt');
    const amount = cheque.amount;
    const note = params.notes || `تظهير شيك العميل رقم ${cheque.chequeNumber} للمورد ${supplier.name}`;
    const mk = (accountId: string, code: string, name: string, debit: number, credit: number) => ({ id: '', journalEntryId: '', accountId, accountCode: code, accountNameAr: name, debit, credit, currency: 'EGP' as const, originalAmount: amount, exchangeRate: 1, description: note });
    const jv = AccountingEngine.postJournal({
      date: params.date, reference: params.reference || `ENDORSE-${cheque.chequeNumber}`,
      description: `تظهير شيك ${cheque.chequeNumber} للمورد ${supplier.name} - ${paymentNumber}`,
      sourceDocumentType: 'supplier_payment', sourceDocumentId: paymentId,
      lines: [mk('acc-2101', '2101', `المورد: ${supplier.name}`, amount, 0), mk(underCollAcc, '1104', 'شيكات تحت التحصيل', 0, amount)],
    }, guard.userId, guard.userName, params.isTest);
    if (!jv.success) return { success: false, error: jv.error };
    let created: Payment | undefined;
    erpDb.mutate(draft => {
      const sup = draft.suppliers.find(s => s.id === params.supplierId);
      if (sup) sup.currentBalance = (sup.currentBalance || 0) - amount;
      const c = draft.cheques.find(x => x.id === params.chequeId);
      if (c) { c.status = 'endorsed'; c.statusDate = params.date; c.endorsedToSupplierId = params.supplierId; c.journalEntryId = jv.entry?.id; }
      created = { id: paymentId, paymentNumber, paymentType: 'supplier_payment', partyId: params.supplierId, date: params.date, paymentMethod: 'cheque', chequeId: params.chequeId,
        amount, currency: 'EGP', exchangeRate: 1, amountEGP: amount, reference: params.reference || `ENDORSE-${cheque.chequeNumber}`, notes: note, journalEntryId: jv.entry?.id, isTest: params.isTest };
      draft.payments.push(created);
      draft.auditLogs.push({ id: generateErpId('aud'), timestamp: new Date().toISOString(), userId: guard.userId || 'usr-admin', userName: guard.userName || 'النظام', module: 'الشيكات', action: 'create', recordId: params.chequeId, description: `تظهير شيك ${cheque.chequeNumber} للمورد ${supplier.name} بمبلغ ${amount}` });
    });
    return { success: true, payment: created };
  }

  /**
   * Monthly payroll posted by department.
   *   Dr each department expense account (gross entitlements − absence/penalty deductions)
   *   Cr 1116 employee advances (advances recovered from pay)
   *   Cr 2109 accrued payroll (net payable)
   * Payments afterwards are ordinary treasury/bank payments against 2109.
   */
  public static postPayroll(params: { date: string; reference: string; description: string; lines: Array<{ accountId: string; amount: number; description?: string }>; advancesRecovered?: number; userId?: string; userName?: string; isTest?: boolean }):
    { success: boolean; net?: number; error?: string } {
    const guard = AuthorizationService.enforce('accounting', 'post', { userId: params.userId, userName: params.userName, isTest: params.isTest });
    if (!guard.allowed) return { success: false, error: guard.error };
    const db = erpDb.getSnapshot();

    // YZ-14 fix: a payroll run with the SAME reference (e.g. the same pay
    // period) used to be accepted a second time with no check at all — a
    // payroll reference should never legitimately repeat, so this is a hard
    // rejection, matching the purchase-invoice duplicate-reference fix above.
    if (params.reference?.trim()) {
      const dup = db.journalEntries.find(
        je => je.sourceDocumentType === 'payroll' && je.reference?.trim() === params.reference.trim() && !je.isReversed
      );
      if (dup) {
        return { success: false, error: `يوجد بالفعل قيد رواتب (${dup.entryNumber}) بنفس المرجع (${params.reference}) — تأكد أن هذا الكشف ليس مُدخل مرتين` };
      }
    }

    const acc = (id: string) => db.accounts.find(a => a.id === id);
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const byAcc = new Map<string, number>();
    for (const l of params.lines) byAcc.set(l.accountId, r2((byAcc.get(l.accountId) || 0) + l.amount));
    const total = r2([...byAcc.values()].reduce((a, b) => a + b, 0));
    const adv = r2(params.advancesRecovered || 0);
    const net = r2(total - adv);
    if (total <= 0) return { success: false, error: 'لا توجد مبالغ رواتب' };
    const mk = (accountId: string, debit: number, credit: number, desc: string) => ({ id: '', journalEntryId: '', accountId, accountCode: acc(accountId)?.code || '', accountNameAr: acc(accountId)?.nameAr || '', debit, credit, currency: 'EGP' as const, originalAmount: debit || credit, exchangeRate: 1, description: desc });
    const lines = [...byAcc.entries()].map(([id, v]) => mk(id, v, 0, `${params.description} - ${acc(id)?.nameAr || id}`));
    if (adv > 0) lines.push(mk('acc-1116', 0, adv, 'سلف مستردة من الرواتب'));
    lines.push(mk('acc-2109', 0, net, `صافي الرواتب المستحقة - ${params.description}`));
    const jv = AccountingEngine.postJournal({ date: params.date, reference: params.reference, description: params.description, sourceDocumentType: 'payroll', sourceDocumentId: generateErpId('pay'), lines }, guard.userId, guard.userName, params.isTest);
    return jv.success ? { success: true, net } : { success: false, error: jv.error };
  }

  /**
   * Monthly family-support provision = 10% of the month's profit BEFORE the provision itself.
   * Dr 6112 (family-support provision expense) | Cr 2107 (provision liability).
   * Idempotent: posts only the difference between the target (10%) and what is already booked
   * for that month, so running it twice (or after late postings) keeps it at exactly 10%.
   */
  public static postFamilySupportProvision(params: { year: number; month: number; ratePercent?: number; tuitionAmount?: number; fixedTarget?: number; userId?: string; userName?: string; isTest?: boolean }):
    { success: boolean; profitBefore?: number; target?: number; posted?: number; error?: string } {
    const guard = AuthorizationService.enforce('accounting', 'post', { userId: params.userId, userName: params.userName, isTest: params.isTest });
    if (!guard.allowed) return { success: false, error: guard.error };
    const db = erpDb.getSnapshot();
    const mm = String(params.month).padStart(2, '0');
    const prefix = `${params.year}-${mm}`;
    const last = new Date(Date.UTC(params.year, params.month, 0)).getUTCDate();
    const date = `${prefix}-${String(last).padStart(2, '0')}`;
    const PROV = 'acc-6112';
    const catOf = new Map(db.accounts.map(a => [a.id, a.category]));
    let profit = 0; let booked = 0;
    for (const je of db.journalEntries) {
      if (!je.date.startsWith(prefix)) continue;
      for (const l of je.lines) {
        if (l.accountId === PROV) { booked += l.debit - l.credit; continue; }
        const c = catOf.get(l.accountId);
        if (c === 'Revenue') profit += l.credit - l.debit;
        else if (c === 'COGS' || c === 'Operating Expenses' || c === 'Other Expenses') profit -= l.debit - l.credit;
      }
    }
    profit = Math.round(profit * 100) / 100;
    const rate = (params.ratePercent ?? 10) / 100;
    const target = params.fixedTarget != null ? Math.round(params.fixedTarget * 100) / 100 : Math.max(0, Math.round(profit * rate * 100) / 100);   // fixedTarget: رقم المخصص المعتمد من شيت المخصص
    const delta = Math.round((target - booked) * 100) / 100;
    if (Math.abs(delta) < 0.005) return { success: true, profitBefore: profit, target, posted: 0 };
    const mk = (accountId: string, debit: number, credit: number) => ({ id: '', journalEntryId: '', accountId, accountCode: db.accounts.find(a => a.id === accountId)?.code || '', accountNameAr: db.accounts.find(a => a.id === accountId)?.nameAr || '', debit, credit, currency: 'EGP' as const, originalAmount: Math.abs(delta), exchangeRate: 1, description: `مخصص دعم الأسرة ${params.ratePercent ?? 10}% - ${prefix}` });
    const a = Math.abs(delta);
    const tuition = params.tuitionAmount || 0; // part of the provision earmarked for school fees (liability 2108), not a separate expense
    const jv = AccountingEngine.postJournal({
      date, reference: `FAM-${prefix}`, description: `مخصص دعم الأسرة ${params.ratePercent ?? 10}% من ربح شهر ${prefix} (الربح قبل المخصص ${profit.toLocaleString('en-US')})`,
      sourceDocumentType: 'family_support_provision', sourceDocumentId: generateErpId('fam'),
      lines: delta > 0
        ? (tuition > 0 && tuition < a
          ? [mk(PROV, a, 0), mk('acc-2107', 0, Math.round((a - tuition) * 100) / 100), mk('acc-2108', 0, tuition)]
          : [mk(PROV, a, 0), mk('acc-2107', 0, a)])
        : [mk('acc-2107', a, 0), mk(PROV, 0, a)],
    }, guard.userId, guard.userName, params.isTest);
    if (!jv.success) return { success: false, error: jv.error };
    return { success: true, profitBefore: profit, target, posted: delta };
  }

  /**
   * 5. Sales Representative Loading, Returns & Custody Reconciliation
   */
  public static openRepCustody(repId: string, notes?: string): { success: boolean; custody?: RepresentativeCustody; error?: string } {
    const db = erpDb.getSnapshot();
    const rep = db.salesReps.find(r => r.id === repId);
    if (!rep) return { success: false, error: 'المندوب غير مسجل' };

    // Check if open custody already exists
    const existing = db.representativeCustodies.find(c => c.repId === repId && c.status === 'open');
    if (existing) {
      return { success: false, error: `المندوب (${rep.name}) لديه عهدة مفتوحة بالفعل برقم (${existing.custodyNumber})، يجب تسويتها أولاً` };
    }

    const custodyNumber = nextDocNumber(db as unknown as Record<string, unknown>, 'representativeCustodies', 'CUST', 4, 'custodyNumber');
    const newCustody: RepresentativeCustody = {
      id: generateErpId('cst'),
      custodyNumber,
      repId,
      status: 'open',
      openDate: new Date().toISOString().split('T')[0],
      notes,
    };

    erpDb.mutate(draft => {
      draft.representativeCustodies.push(newCustody);
    });

    return { success: true, custody: newCustody };
  }

  public static loadGoodsToRep(params: {
    custodyId: string;
    itemId: string;
    quantity: number;
    unitPrice: number;
    warehouseId: string; // e.g. wh-local
    date: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; error?: string } {
    const db = erpDb.getSnapshot();
    const custody = db.representativeCustodies.find(c => c.id === params.custodyId && c.status === 'open');
    if (!custody) return { success: false, error: 'العهدة غير موجودة أو تم تسويتها' };

    const stock = InventoryEngine.getItemBalance(params.itemId, params.warehouseId);
    if (stock < params.quantity) {
      return { success: false, error: `الرصيد المتاح بالمستودع (${stock}) لا يكفي لتحميل (${params.quantity}) إلى المندوب` };
    }

    const item = db.items.find(i => i.id === params.itemId);

    // Issue from warehouse
    const moveRes = InventoryEngine.recordMovement({
      itemId: params.itemId,
      warehouseId: params.warehouseId,
      movementType: 'rep_loading',
      date: params.date,
      quantityIn: 0,
      quantityOut: params.quantity,
      unitCost: item?.standardCost ?? 0,
      documentType: 'تحميل عهدة مندوب',
      documentNumber: custody.custodyNumber,
      notes: `تحميل بضاعة لعهدة ${custody.custodyNumber}`,
    });

    if (!moveRes.success) return moveRes;

    // QA-07: loading goods to a representative moves inventory from the
    // warehouse to the CUSTODY. Without this journal the custody inventory
    // account 1107 stays at zero and the later custody sale / settlement
    // credits it into a NEGATIVE balance.
    //   Dr 1107 Representative Custody Inventory  (goods now with the rep)
    //   Cr 1109/1110 Finished Goods Warehouse        (goods left the warehouse)
    const loadCost = moveRes.actualCost || 0;
    const finishedAccId = params.warehouseId === 'wh-export'
      ? AccountingEngine.getMappedAccountId('inventory_finished_export', 'acc-1110')
      : AccountingEngine.getMappedAccountId('inventory_finished_local', 'acc-1109');
    const custodyAccId = AccountingEngine.getMappedAccountId('rep_custody', 'acc-1107');
    const finishedAccCode = params.warehouseId === 'wh-export' ? '1110' : '1109';

    if (loadCost > 0) {
      const jv = AccountingEngine.postJournal({
        date: params.date,
        reference: `CUSTODY-LOAD-${custody.custodyNumber}`,
        description: `تحميل بضاعة مندوب بعهدة ${custody.custodyNumber} - صنف ${item?.nameAr || params.itemId}`,
        sourceDocumentType: 'rep_custody_load',
        sourceDocumentId: custody.id,
        lines: [
          {
            id: '', journalEntryId: '', accountId: custodyAccId, accountCode: '1107',
            accountNameAr: 'عهد مناديب المبيعات (بضائع ونقدية)',
            debit: loadCost, credit: 0, currency: 'EGP' as const,
            originalAmount: loadCost, exchangeRate: 1, costCenterId: 'cc-sales',
            description: `بضاعة في عهدة المندوب ${custody.custodyNumber}`,
          },
          {
            id: '', journalEntryId: '', accountId: finishedAccId, accountCode: finishedAccCode,
            accountNameAr: 'مخزون الإنتاج التام',
            debit: 0, credit: loadCost, currency: 'EGP' as const,
            originalAmount: loadCost, exchangeRate: 1, costCenterId: 'cc-sales',
            description: `صرف من مستودع المنتج التام بعهدة ${custody.custodyNumber}`,
          },
        ],
      }, params.userId || 'usr-admin', params.userName || 'مدير المبيعات', params.isTest);
      if (!jv.success) return { success: false, error: jv.error || 'تعذر ترحيل قيد تحميل العهدة' };
    }

    erpDb.mutate(draft => {
      draft.custodyMovements.push({
        id: generateErpId('cstm'),
        custodyId: params.custodyId,
        itemId: params.itemId,
        movementType: 'loaded',
        quantity: params.quantity,
        unitPrice: params.unitPrice,
        date: params.date,
        referenceDoc: custody.custodyNumber,
      });
    });

    return { success: true };
  }

  public static returnGoodsFromRep(params: {
    custodyId: string;
    itemId: string;
    quantity: number;
    warehouseId: string;
    date: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; error?: string } {
    const db = erpDb.getSnapshot();
    const custody = db.representativeCustodies.find(c => c.id === params.custodyId && c.status === 'open');
    if (!custody) return { success: false, error: 'العهدة غير صالحة' };

    const item = db.items.find(i => i.id === params.itemId);

    // REP-04: a custody can only give back what it actually holds. Without this
    // guard an over-return injects units into the warehouse out of thin air
    // (inventory inflation with no custody movement or batch behind it).
    if (!(Number(params.quantity) > 0)) {
      return { success: false, error: 'كمية الإرجاع يجب أن تكون أكبر من صفر' };
    }
    const heldForItem = db.custodyMovements
      .filter(m => m.custodyId === custody.id && m.itemId === params.itemId)
      .reduce((s, m) => s + (m.movementType === 'loaded' ? m.quantity : -m.quantity), 0);
    if (params.quantity > heldForItem + 0.0001) {
      return {
        success: false,
        error: `الكمية المطلوب إرجاعها (${params.quantity}) تتجاوز رصيد العهدة الحالي من هذا الصنف (${heldForItem}) — لا يمكن إرجاع أكثر مما تحمله العهدة.`,
      };
    }

    // QA-27: goods coming BACK from a custody must re-enter stock at a real
    // cost. A zero cost here would create a zero-value batch that later blocks
    // costed postings and breaks inventory valuation.
    let returnUnitCost = 0;
    const prodCost = InventoryEngine.resolveActualUnitCost(params.itemId, params.warehouseId, 0);
    if (prodCost.ok) returnUnitCost = prodCost.unitCost;
    if (!(returnUnitCost > 0) && (item && item.actualCost > 0)) returnUnitCost = item.actualCost;
    if (!(returnUnitCost > 0)) {
      return {
        success: false,
        error: `لا يمكن إرجاع بضاعة العهدة للصنف (${item ? item.nameAr : params.itemId}): لا توجد تكلفة معرَّفة. يجب ضبط تكلفة الصنف قبل الإرجاع.`,
      };
    }

    const moveRes = InventoryEngine.recordMovement({
      itemId: params.itemId,
      warehouseId: params.warehouseId,
      movementType: 'rep_return',
      date: params.date,
      quantityIn: params.quantity,
      quantityOut: 0,
      unitCost: returnUnitCost,
      documentType: 'مرتجع عهدة مندوب',
      documentNumber: custody.custodyNumber,
      notes: `مرتجع بضاعة من عهدة ${custody.custodyNumber}`,
    });
    if (!moveRes.success) return { success: false, error: moveRes.error };

    // YZ-39: the movement above puts the returned units back into the warehouse
    // batch ledger AT THEIR REAL COST. Leaving that value unposted meant the
    // batch ledger gained stock with no GL entry, so inventory accounts fell
    // behind the physical valuation by every custody return (2,409.30 in the
    // full-run test). The return is a value transfer out of the custody account:
    //   Dr destination inventory account | Cr 1107
    // The settlement's shortfall calculation already includes this custody's
    // rep_custody_return credits, so the residual it writes off shrinks by the
    // same amount and 1107 still ends at zero when the custody closes.
    // Treasury: none (no cash moves).
    const returnWh = db.warehouses.find(w => w.id === params.warehouseId);
    const returnAccMap = inventoryAccountForWarehouse(returnWh?.type);
    const returnInvAcc = AccountingEngine.getMappedAccountId(returnAccMap.key, returnAccMap.fallback);
    const custodyAcc = AccountingEngine.getMappedAccountId('rep_custody', 'acc-1107');
    const returnValue = Math.round(params.quantity * returnUnitCost * 100) / 100;
    if (returnValue > 0) {
      const returnJv = AccountingEngine.postJournal({
        date: params.date,
        reference: `CUST-RET-${custody.custodyNumber}`,
        description: `إرجاع بضاعة من عهدة ${custody.custodyNumber} إلى ${params.warehouseId}`,
        sourceDocumentType: 'rep_custody_return',
        sourceDocumentId: custody.id,
        lines: [
          jl(returnInvAcc, returnValue, 0, returnValue, 1, 'EGP', `إرجاع بضاعة عهدة ${custody.custodyNumber} إلى المخزن`),
          jl(custodyAcc, 0, returnValue, returnValue, 1, 'EGP', `تخفيض قيمة عهدة ${custody.custodyNumber} بالبضاعة المرتجعة`),
        ],
      }, params.userId, params.userName, params.isTest);
      if (!returnJv.success) return { success: false, error: returnJv.error };
    }

    erpDb.mutate(draft => {
      draft.custodyMovements.push({
        id: generateErpId('cstm'),
        custodyId: params.custodyId,
        itemId: params.itemId,
        movementType: 'returned',
        quantity: params.quantity,
        unitPrice: item?.sellingPriceRetail || 0,
        date: params.date,
        referenceDoc: custody.custodyNumber,
      });
    });

    return { success: true };
  }

  /**
   * 6. Quality Inspections & Routing to Destination Warehouses
   */
  public static recordQualityInspection(params: {
    documentType: 'purchase_receipt' | 'production_output' | 'sales_return';
    documentNumber: string;
    itemId: string;
    batchNumber: string;
    inspectedQuantity: number;
    date: string;
    inspectorName: string;
    result: 'passed' | 'rejected' | 'conditional';
    destination: 'saleable' | 'raw_materials' | 'damaged' | 'scrap' | 'recycling';
    reason?: string;
    notes?: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; inspection?: QualityInspection; error?: string } {
    const guard = AuthorizationService.enforce('quality', 'create', { userId: params.userId, userName: params.userName, isTest: params.isTest });
    if (!guard.allowed) return { success: false, error: guard.error };
    const db = erpDb.getSnapshot();
    const item = db.items.find(i => i.id === params.itemId);
    if (!item) return { success: false, error: 'الصنف غير معرف' };

    // YZ-open-items #6: a quality inspection with a zero (or negative) inspected
    // quantity used to be accepted, producing an inspection record that says
    // nothing was inspected while still routing stock and appearing in reports.
    // The routing variant already refused it; this older entry point did not.
    if (!Number.isFinite(Number(params.inspectedQuantity)) || Number(params.inspectedQuantity) <= 0) {
      return { success: false, error: `كمية الفحص يجب أن تكون أكبر من صفر (المُدخلة: ${params.inspectedQuantity})` };
    }

    // BUG-4 of the 2026-12-06 live test report: the inspector on the report and
    // in the audit log must be the user who actually issued the inspection, not
    // whatever name the caller passed in.
    const actor = AuthService.getCurrentSession()?.user;
    const actorId = params.userId || actor?.id;
    const actorName = params.userName || actor?.name || actor?.username || params.inspectorName;
    const inspectorName = actorName || params.inspectorName || '';

    // Determine target warehouse based on destination chosen by quality personnel
    let targetWh = 'wh-local';
    if (params.destination === 'raw_materials' || params.destination === 'recycling') targetWh = 'wh-raw';
    if (params.destination === 'damaged') targetWh = 'wh-damaged';
    if (params.destination === 'scrap') targetWh = 'wh-scrap';
    if (params.destination === 'saleable') targetWh = 'wh-local';

    const inspId = generateErpId('qi');
    const insp: QualityInspection = {
      id: inspId,
      documentType: params.documentType,
      documentNumber: params.documentNumber,
      itemId: params.itemId,
      batchNumber: params.batchNumber,
      inspectedQuantity: params.inspectedQuantity,
      date: params.date,
      inspectorName,
      result: params.result,
      reason: params.reason,
      destination: params.destination,
      destinationWarehouseId: targetWh,
      notes: params.notes,
      isTest: params.isTest,
    };

    erpDb.mutate(draft => {
      draft.qualityInspections.push(insp);

      // Audit Log
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: actorId || 'usr-admin',
        userName: actorName || inspectorName,
        module: 'مراقبة الجودة',
        action: 'create',
        recordId: inspId,
        description: `فحص جودة ${params.documentNumber} للصنف ${item.nameAr}: النتيجة (${params.result}) والتوجيه إلى (${params.destination})`,
      });
    });

    return { success: true, inspection: insp };
  }

  /**
   * 7. Post a Sales Return: receive goods, route via quality, reverse revenue/VAT/receivable.
   * Reversal entry: Dr Sales Revenue (net), Dr VAT Output, Cr Customer Receivable.
   * Returned goods re-enter inventory at their ORIGINAL COGS (cost is not re-earned).
   */
  public static postSalesReturn(params: {
    customerId: string;
    invoiceId?: string;
    warehouseId?: string; // goods first land in this warehouse before inspection routing
    date: string;
    reason: string;
    lines: Array<{
      itemId: string;
      quantity: number;
      unitPrice: number; // original selling price (before VAT) to reverse
      vatRate: number;
      batchNumber?: string;
    }>;
    /** Optional per-item quality destination override (defaults to saleable restock) */
    inspectionOverrides?: Record<string, QualityInspection['destination']>;
    /**
     * ITEM 6 — REQUIRED only on the exception path (no linked invoice): the
     * explicit, approved tax treatment. A linked return inherits the original
     * line's rate and never needs this; 14% is never assumed just because a
     * value is missing.
     */
    exceptionTaxTreatment?: 'taxable' | 'exempt';
    /**
     * ITEM 6 — the exception path (no linked invoice) on a USD customer has no
     * historical invoice rate to inherit, so the EGP value of the reversal must
     * be converted at a DOCUMENTED rate supplied by the caller. A rate is never
     * invented and 1 is never assumed for a non-EGP customer.
     */
    exchangeRate?: number;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; salesReturn?: SalesReturn; error?: string } {
    const db = erpDb.getSnapshot();
    const customer = db.customers.find(c => c.id === params.customerId);
    if (!customer) return { success: false, error: 'العميل غير مسجل بالنظام' };
    if (!params.lines || params.lines.length === 0) return { success: false, error: 'يجب إدخال أصناف المرتجع' };

    // ITEM 6 — EXCEPTION PATH GUARDS: a return with NO original invoice must be
    // explicit — documented reason + approved tax treatment + approval-grade
    // permission. The default 14% can no longer be assumed from a missing value.
    if (!params.invoiceId) {
      if (!(params.reason || '').trim()) {
        return { success: false, error: 'مرتجع بدون فاتورة أصلية يتطلب سببًا موثقًا صريحًا' };
      }
      if (!params.exceptionTaxTreatment) {
        return {
          success: false,
          error: 'مرتجع بدون فاتورة أصلية يتطلب تحديد معاملة ضريبية صريحة (خاضع للضريبة / معفى) — لا يُقبل افتراض 14% لمجرد غياب الفاتورة',
        };
      }
      if (params.exceptionTaxTreatment === 'taxable') {
        for (const l of params.lines) {
          const rate = Number(l.vatRate);
          // A POSITIVE approved rate is required: this system has only
          // taxable/exempt (no zero-rated treatment), so 'taxable' with 0% is
          // a contradiction — it would post a labelled-taxable return with no
          // VAT at all. Zero-VAT outcomes must say 'exempt' explicitly.
          if (!Number.isFinite(rate) || rate <= 0) {
            return { success: false, error: 'مرتجع خاضع للضريبة بدون فاتورة أصلية يتطلب معاملة ضريبية معتمدة على كل صنف' };
          }
        }
      }
      const approveGuard = AuthorizationService.enforce('sales', 'approve', {
        userId: params.userId, userName: params.userName, isTest: params.isTest,
      });
      if (!approveGuard.allowed) {
        return { success: false, error: `مرتجع بدون فاتورة أصلية يتطلب صلاحية اعتماد: ${approveGuard.error}` };
      }
    }

    for (const l of params.lines) {
      if (!db.items.find(i => i.id === l.itemId)) return { success: false, error: 'صنف في المرتجع غير معرف بالنظام' };
      if (!db.customers.find(c => c.id === params.customerId)) return { success: false, error: 'العميل غير موجود' };
      if (Number(l.quantity) <= 0) return { success: false, error: 'كمية المرتجع يجب أن تكون أكبر من صفر' };
    }

    // BUG FIX (reported by the owner): a bonus/free quantity on the original
    // invoice line must be consumed AT MOST ONCE across all of that invoice's
    // returns, not re-granted to every return. priorBonusReturnedByItem tracks
    // how much of the original bonus has already been reversed as "free" by
    // earlier posted returns, so the current return only gets what's left —
    // see its use in lineEconomics below. Declared here (outer scope) so it
    // survives past this invoiceId block for that later computation.
    const priorBonusReturnedByItem = new Map<string, number>();

    // F22: a return must not exceed what was actually sold on the original
    // invoice line (paid quantity + bonus quantity). Returning more than was
    // sold creates inventory and COGS reversals that have no source sale to
    // reverse, which silently inflates inventory and deflates COGS.
    if (params.invoiceId) {
      // F22 — the ceiling is the quantity STILL returnable on that invoice:
      // (sold + bonus) − quantity already returned by earlier posted returns.
      // Checking only the invoice line let a customer return the same goods
      // repeatedly (10 + 10 against a 10-unit sale), inflating stock and
      // reversing COGS twice. Cancelled returns never consumed the ceiling.
      const invoice = db.salesInvoices.find(i => i.id === params.invoiceId);
      if (!invoice) return { success: false, error: 'فاتورة البيع الأصلية غير موجودة' };
      if (invoice.customerId !== params.customerId) {
        return { success: false, error: 'الفاتورة الأصلية لا تخص هذا العميل — لا يمكن ترحيل مرتجع على حساب عميل آخر' };
      }
      if (invoice.status !== 'posted') {
        return { success: false, error: `لا يمكن ترحيل مرتجع على فاتورة بحالة (${invoice.status}) — الفاتورة الأصلية يجب أن تكون مرحلة` };
      }
      const priorReturnedByItem = new Map<string, number>();
      for (const l of db.salesReturnLines) {
        const prior = db.salesReturns.find(r => r.id === l.returnId);
        if (!prior || prior.invoiceId !== params.invoiceId || prior.status === 'cancelled') continue;
        priorReturnedByItem.set(l.itemId, (priorReturnedByItem.get(l.itemId) || 0) + (Number(l.quantity) || 0));
        // Each earlier posted return line already recorded exactly how much of
        // ITS quantity was bonus (its own freeQuantity, set at F17/F22 below
        // when that return was posted) — summing it gives the bonus already
        // "spent" on this invoice, regardless of how many separate returns it
        // took.
        priorBonusReturnedByItem.set(l.itemId, (priorBonusReturnedByItem.get(l.itemId) || 0) + (Number(l.freeQuantity) || 0));
      }
      const invLines = db.salesInvoiceLines.filter(sl => sl.invoiceId === params.invoiceId);
      for (const l of params.lines) {
        const orig = invLines.find(sl => sl.itemId === l.itemId);
        if (!orig) {
          return {
            success: false,
            error: `الصنف (${(db.items.find(i => i.id === l.itemId)?.nameAr || l.itemId)}) غير موجود في الفاتورة الأصلية — مرتجع مرتبط بفاتورة يُقصر على أصنافها. لترجيع صنف خارجها استخدم المرتجع بدون فاتورة مع سبب واعتماد صريحين.`,
          };
        }
        const soldQty = Math.max(0, (orig.quantity || 0)) + Math.max(0, Number(orig.freeQuantity || 0));
        const alreadyReturned = priorReturnedByItem.get(l.itemId) || 0;
        const remainingQty = Math.max(0, soldQty - alreadyReturned);
        const requestedQty = Math.max(0, Number(l.quantity) || 0);
        if (requestedQty > remainingQty + 0.0001) {
          return {
            success: false,
            error: `كمية المرتجع المطلوبة من الصنف (${(db.items.find(i => i.id === l.itemId)?.nameAr || l.itemId)}) هي ${requestedQty} لكن المتبقي القابل للترجيع على هذه الفاتورة هو ${remainingQty} (بُيع ${soldQty} وسُبق ترجيع ${alreadyReturned}). لا يمكن ترجيع أكثر مما بُيع أو تكرار ترحيل نفس الكمية.`,
          };
        }
      }
    }

    // The channel decides which revenue and receivable accounts the reversal
    // hits, so it must come from the ORIGINAL INVOICE whenever the return is
    // linked to one. Reading the customer's CURRENT type instead meant a
    // wholesale invoice (revenue posted to 4102) was reversed into 4101 (retail)
    // as soon as the customer's type was anything but wholesale — 4102 stayed
    // overstated, 4101 understated, and the per-channel profitability report was
    // wrong by exactly that amount. The customer type is only the fallback for a
    // return with no original invoice.
    let channel: 'retail' | 'wholesale' | 'export' = customer.customerType === 'export' ? 'export' : (customer.customerType === 'wholesale' ? 'wholesale' : 'retail');
    // A linked return inherits the original invoice's historical rate (never
    // the current company rate — that would revalue posted history). The
    // exception path must be handed an explicit rate for a USD customer.
    //
    // Currency integrity rule (regression guard): the EGP legs of a return must
    // never be multiplied by a foreign rate. If the source invoice is EGP, the
    // rate is 1 and any caller-supplied rate is ignored — an EGP return must not
    // become 100 * 52.70 just because a USD rate was passed or stored.
    let exchangeRate = 1;
    let returnCurrency: 'EGP' | 'USD' = customer.currency === 'USD' ? 'USD' : 'EGP';
    if (params.invoiceId) {
      const invoice = db.salesInvoices.find(i => i.id === params.invoiceId);
      if (!invoice) return { success: false, error: 'فاتورة البيع الأصلية غير موجودة' };
      // Reverse the accounts the invoice itself was posted on, not the accounts
      // its customer would be posted on today.
      if (invoice.channel) channel = invoice.channel;
      if (invoice.currency === 'USD' && customer.currency !== 'USD') {
        return {
          success: false,
          error: 'لا يمكن ربط مرتجع عميل بالجنيه بفاتورة بالدولار — العملتان يجب أن تتطابقان',
        };
      }
      if (invoice.currency === 'EGP') {
        // EGP-denominated sales are posted at rate 1 and their EGP legs must stay
        // EGP. Force the rate to 1 so a stored/mis-typed USD rate on an EGP invoice
        // can never turn an EGP return into 100 x 52.70.
        returnCurrency = 'EGP';
        exchangeRate = 1;
      } else {
        // USD invoice for a USD customer: inherit the invoice's rate for the EGP legs.
        exchangeRate = invoice.exchangeRate || 1;
      }
    } else if (customer.currency === 'USD') {
      const given = Number(params.exchangeRate);
      if (!(given > 0)) {
        return {
          success: false,
          error: 'مرتجع بدون فاتورة أصلية لعميل بالدولار يتطلب سعر صرف موثقًا (جنيه للدولار) لاحتساب القيمة بالجنيه — لا يُفترض سعر 1 ولا سعر الشركة الحالي تلقائيًا',
        };
      }
      exchangeRate = given;
    }

    // Financial reversal amounts (net revenue + VAT at original selling prices)
    // F5: when the return references the original invoice, inherit the ACTUAL posted
    // VAT rate of that sale (taxable stays taxable, exempt/zero-rated stays zero).
    const originalInvoiceLines = params.invoiceId
      ? db.salesInvoiceLines.filter(sl => sl.invoiceId === params.invoiceId)
      : [];
    let revenueNet = 0;
    let vatTotal = 0;
    // F17 + F22: the return inherits BOTH the tax treatment AND the zero-value
    // bonus nature of the original line. Any quantity beyond the originally
    // invoiced (paid) quantity, up to the original bonus quantity, is reversed
    // at price 0.00 and carries no VAT — a bonus can never create revenue or VAT.
    const lineEconomics = params.lines.map(l => {
      const origLine = originalInvoiceLines.find(sl => sl.itemId === l.itemId);
      // ITEM 6 — the linked return inherits BOTH the rate AND the unit price of
      // the original invoice line (the caller's price is never used when the
      // invoice exists); the exception path honors its explicit treatment.
      const effectiveVatRate = origLine
        ? (origLine.vatRate || 0)
        : (params.exceptionTaxTreatment === 'exempt' ? 0 : (l.vatRate || 0));
      const effectiveUnitPrice = origLine ? (Number(origLine.unitPrice) || 0) : (Number(l.unitPrice) || 0);
      // BUG FIX: the original line's bonus/free quantity is a FIXED pool for
      // the whole invoice — once an earlier return has already reversed N
      // bonus units as free, only the remainder is left to give away here.
      // The previous logic re-read origLine.freeQuantity on every return with
      // no memory of earlier returns, so a 2-unit bonus got "refunded as
      // free" again on a second partial return of the same line, silently
      // shorting the customer's cash-back by the bonus value every repeat.
      const totalBonusQty = origLine
        ? Number(origLine.freeQuantity) || 0
        : Number((l as { freeQuantity?: number }).freeQuantity) || 0;
      const bonusAlreadyConsumed = origLine ? (priorBonusReturnedByItem.get(l.itemId) || 0) : 0;
      const bonusRemaining = Math.max(0, totalBonusQty - bonusAlreadyConsumed);
      const bonusQty = Math.min(l.quantity, bonusRemaining);
      const paidQty = Math.max(0, l.quantity - bonusQty);
      const lineNet = paidQty * effectiveUnitPrice;
      revenueNet += lineNet;
      vatTotal += lineNet * effectiveVatRate;
      return { line: l, origLine, bonusQty, paidQty, effectiveVatRate, lineNet };
    });
    // ITEM 6 — unified 2-decimal rounding: each total is rounded once, then the
    // amount added to receivables is their (already rounded) sum, so the journal
    // balances to the cent and matches the invoice's calculation basis.
    revenueNet = Math.round(revenueNet * 100) / 100;
    vatTotal = Math.round(vatTotal * 100) / 100;
    const totalAmount = Math.round((revenueNet + vatTotal) * 100) / 100;

    // COGS value of returned goods.
    // QA-09: the return must reverse the ECONOMIC effect of the original sale.
    // The original sales line already carries the real FIFO cost that was
    // charged to COGS, so THAT is the basis for restoring inventory. Only when
    // the return is not linked to an invoice line do we fall back to the FIFO
    // cost of the stock in the return warehouse, then to a configured standard
    // cost. If none exists the return is blocked with a clear message — a zero
    // or invented cost is never posted.
    let restockCost = 0;
    const receiptLines: Array<{ itemId: string; quantity: number; unitCost: number; routing: ReturnType<typeof qualityDestinationRouting> }> = [];
    for (const [idx, l] of params.lines.entries()) {
      const item = db.items.find(i => i.id === l.itemId);
      // Service items have no inventory to receive back — only their revenue/VAT
      // reversal (already computed above) applies; skip the cost/receipt step
      // entirely so returning an invoice with a service line never fails on a
      // "no reference cost" error that a non-stock item can never satisfy.
      if (item?.itemType === 'service') continue;
      const routing = qualityDestinationRouting(params.inspectionOverrides?.[l.itemId] || 'saleable');
      const origLine = lineEconomics[idx]?.origLine;
      let unitCost = Number(origLine?.unitCost) || 0;
      if (unitCost <= 0) {
        const resolved = InventoryEngine.resolveActualUnitCost(l.itemId, routing.warehouseId, l.quantity);
        if (resolved.ok) unitCost = resolved.unitCost;
      }
      if (!(unitCost > 0) && ((item && item.standardCost) || 0) > 0) unitCost = item ? item.standardCost : 0;
      if (!(unitCost > 0)) {
        return {
          success: false,
          error:
            `لا يمكن ترحيل مرتجع الصنف (${(item && item.nameAr) || l.itemId}): لا توجد تكلفة مرجعية معرَّافة. ` +
            `اربط المرتجع بفاتورة البيع الأصلية لاسترجاع تكلفتها المعتمدة.`,
        };
      }
      restockCost += l.quantity * unitCost;
      receiptLines.push({ itemId: l.itemId, quantity: l.quantity, unitCost, routing });
    }

    const returnId = generateErpId('sret');
    const returnNumber = nextDocNumber(erpDb.getSnapshot() as unknown as Record<string, unknown>, 'salesReturns', 'SRET', 5, 'returnNumber');

    // Reversal journal: Dr Revenue (net) + Dr VAT Output | Cr Receivable
    // `channel` is the ORIGINAL invoice's channel for a linked return (see
    // above), so the revenue reversal lands on the same 4101/4102/4103 account
    // the sale credited and the channel profitability report stays balanced.
    const revAcc = AccountingEngine.getMappedAccountId(
      channel === 'export' ? 'sales_export_revenue' : channel === 'wholesale' ? 'sales_wholesale_revenue' : 'sales_retail_revenue',
      channel === 'export' ? 'acc-4103' : channel === 'wholesale' ? 'acc-4102' : 'acc-4101'
    );
    const vatAcc = AccountingEngine.getMappedAccountId('sales_vat_output', 'acc-2103');
    const recvAcc = AccountingEngine.getMappedAccountId(
      channel === 'export' ? 'customer_receivable_export' : 'customer_receivable_local',
      channel === 'export' ? 'acc-1106' : 'acc-1105'
    );

    // The debit/credit fields of a journal line are ALWAYS EGP (the invoice
    // posts totalAmountEGP the same way); the original currency and rate are
    // carried on the line for audit. R-22: the old reversal posted the raw USD
    // net/VAT/total into the EGP fields, so a $1,000 return reduced the EGP
    // receivable by only 1,000 instead of 1,000 x rate.
    const retCurrency: 'EGP' | 'USD' = customer.currency === 'USD' ? 'USD' : 'EGP';
    const revenueNetEGP = Math.round(revenueNet * exchangeRate * 100) / 100;
    const vatTotalEGP = Math.round(vatTotal * exchangeRate * 100) / 100;
    const totalAmountEGP = Math.round(totalAmount * exchangeRate * 100) / 100;

    const revLines: JLine[] = [
      ...(revenueNet > 0 ? [jl(revAcc, revenueNetEGP, 0, revenueNet, exchangeRate, retCurrency, `مرتجع مبيعات ${returnNumber} - إلغاء إيراد`)] : []),
      ...(vatTotal > 0 ? [jl(vatAcc, vatTotalEGP, 0, vatTotal, exchangeRate, retCurrency, `مرتجع مبيعات ${returnNumber} - عكس ضريبة مخرجات`)] : []),
      ...(totalAmount > 0 ? [jl(recvAcc, 0, totalAmountEGP, totalAmount, exchangeRate, retCurrency, `مرتجع مبيعات ${returnNumber} - تخفيض مديونية العميل ${customer.name}`)] : []),
    ];

    // F17: returning a purely bonus (zero-value) line has NO revenue and NO VAT
    // to reverse — an empty journal is never posted (it would be unbalanced).
    let revJvId: string | undefined;
    if (revLines.length >= 2) {
      const revJv = AccountingEngine.postJournal({
        date: params.date,
        reference: returnNumber,
        description: `مرتجع مبيعات رقم ${returnNumber} للعميل ${customer.name} - السبب: ${params.reason}`,
        sourceDocumentType: 'sales_return',
        sourceDocumentId: returnId,
        lines: revLines,
      }, params.userId, params.userName, params.isTest);
      if (!revJv.success) return { success: false, error: revJv.error };
      revJvId = revJv.entry?.id;
    }

    // COGS reversal: Dr Inventory | Cr COGS (restores inventory value).
    // QA-21: the debit must go to the account that matches where the returned
    // goods actually landed. Goods routed to WH-04 (damaged) or WH-05 (scrap)
    // must NOT be added back to the saleable finished-goods account.
    const cogsAcc = AccountingEngine.getMappedAccountId(channel === 'export' ? 'cogs_export' : 'cogs_local', channel === 'export' ? 'acc-5102' : 'acc-5101');
    const inventoryAccountForRouting = (routingWarehouseId: string): { id: string; code: string } => {
      if (routingWarehouseId === 'wh-damaged') return { id: AccountingEngine.getMappedAccountId('inventory_damaged', 'acc-1111'), code: '1111' };
      if (routingWarehouseId === 'wh-scrap') return { id: AccountingEngine.getMappedAccountId('inventory_scrap', 'acc-1112'), code: '1112' };
      if (routingWarehouseId === 'wh-raw') return { id: AccountingEngine.getMappedAccountId('purchase_raw_inventory', 'acc-1108'), code: '1108' };
      return {
        id: AccountingEngine.getMappedAccountId(channel === 'export' ? 'inventory_finished_export' : 'inventory_finished_local', channel === 'export' ? 'acc-1110' : 'acc-1109'),
        code: channel === 'export' ? '1110' : '1109',
      };
    };
    const cogsLines: JLine[] = [];
    receiptLines.forEach((r, idx) => {
      const amt = r.quantity * r.unitCost;
      if (!(amt > 0)) return;
      const acc = inventoryAccountForRouting(r.routing.warehouseId);
      // Inventory, COGS and the batch ledger are all carried in EGP BASE units
      // (QA-01): the invoice rate converts revenue only, never the cost leg.
      // Applying exchangeRate here re-multiplied export return COGS by the rate.
      cogsLines.push(
        jl(acc.id, amt, 0, amt, 1, 'EGP', `مرتجع مبيعات ${returnNumber} - إعادة تقييم مخزون مرتجع إلى ${acc.code} (${r.routing.label})`),
        jl(cogsAcc, 0, amt, amt, 1, 'EGP', `مرتجع مبيعات ${returnNumber} - عكس تكلفة البضاعة المباعة`),
      );
    });
    const cogsJv = AccountingEngine.postJournal({
      date: params.date,
      reference: returnNumber,
      description: `مرتجع مبيعات ${returnNumber} - إعادة تكلفة البضاعة المرتجعة للمخزون`,
      sourceDocumentType: 'sales_return_cogs',
      sourceDocumentId: returnId,
      lines: cogsLines,
    }, params.userId, params.userName, params.isTest);
    if (!cogsJv.success) return { success: false, error: cogsJv.error };

    // Receive returned goods into their quality-routed warehouses at restored cost
    for (const r of receiptLines) {
      const mv = InventoryEngine.recordMovement({
        itemId: r.itemId,
        warehouseId: r.routing.warehouseId,
        movementType: 'sales_return',
        date: params.date,
        quantityIn: r.quantity,
        quantityOut: 0,
        unitCost: r.unitCost,
        documentType: 'مرتجع مبيعات',
        documentNumber: returnNumber,
        batchNumber: params.lines.find(l => l.itemId === r.itemId)?.batchNumber || undefined,
        notes: `مرتجع من ${customer.name} - توجيه: ${r.routing.label}`,
        isTest: params.isTest,
      });
      if (!mv.success) return { success: false, error: `فشل استلام مرتجع المبيعات: ${mv.error}` };
    }

    // ---------------------------------------------------------------------
    // F-WH fix — reverse the DOCUMENTED withholding attributable to the returned
    // goods. The original receipt is never edited and the withholding asset is
    // never mixed with trade receivables:
    //
    //   Dr customer receivable (the customer keeps the tax credit)
    //   Cr withholding tax receivable 1114 (the asset stops being recoverable)
    //
    // The amount is the invoice's withholding preview pro-rated to the returned
    // net value, capped by the still-unreversed documented amount of the receipts
    // linked to that invoice. A return with no linked documented withholding does
    // nothing (nothing to reverse), and a partially reversed receipt can never be
    // fully reversed twice.
    // ---------------------------------------------------------------------
    let withholdingReversalEGP = 0;
    const withholdingReversalParts: Array<{ paymentId: string; amount: number; before: number }> = [];
    if (params.invoiceId) {
      const invoice = db.salesInvoices.find(i => i.id === params.invoiceId);
      const invoiceSubtotal = Number(invoice?.subtotal) || 0;
      const invoiceWithholding = Number(invoice?.withholdingAmount) || 0;
      if (invoice && invoiceSubtotal > 0 && invoiceWithholding > 0 && revenueNet > 0) {
        const linkedReceipts = db.payments.filter(
          p => p.paymentType === 'customer_receipt'
            && p.status !== 'cancelled'
            && p.partyId === params.customerId
            && p.withholdingInvoiceId === invoice.id
            && Number(p.withholdingAmountEGP) > 0
        );
        const documentedTotal = Math.round(linkedReceipts.reduce((s, p) => s + Number(p.withholdingAmountEGP || 0), 0) * 100) / 100;
        const alreadyReversed = Math.round(linkedReceipts.reduce((s, p) => s + Number(p.withholdingReversedAmountEGP || 0), 0) * 100) / 100;
        const remaining = Math.round((documentedTotal - alreadyReversed) * 100) / 100;
        const attributable = Math.round(invoiceWithholding * (revenueNet / invoiceSubtotal) * 100) / 100;
        const reversalAmount = Math.max(0, Math.min(attributable, remaining));

        // The shared helper encodes the policy: reversal is allowed only when a
        // documented withholding exists AND it belongs to a real settlement cycle
        // (a receipt linked to this invoice).
        if (isWithholdingReversalAllowed(documentedTotal > 0, linkedReceipts.length > 0)
          && reversalAmount > 0.004) {
          // Distribute across the linked receipts (oldest first), never exceeding
          // each receipt's own unreversed documented amount.
          let left = reversalAmount;
          for (const p of linkedReceipts) {
            if (left <= 0.004) break;
            const before = Number(p.withholdingReversedAmountEGP || 0);
            const available = Math.round((Number(p.withholdingAmountEGP || 0) - before) * 100) / 100;
            const take = Math.round(Math.min(available, left) * 100) / 100;
            if (take <= 0) continue;
            withholdingReversalParts.push({ paymentId: p.id, amount: take, before });
            left = Math.round((left - take) * 100) / 100;
          }
          const distributed = Math.round(withholdingReversalParts.reduce((s, p) => s + p.amount, 0) * 100) / 100;

          if (distributed > 0.004) {
            const adjustmentId = generateErpId('wha');
            const adjustmentNumber = nextDocNumber(
              erpDb.getSnapshot() as unknown as Record<string, unknown>,
              'withholdingAdjustments', 'WHA', 5, 'adjustmentNumber'
            );
            const assetAcc = WorkflowService.withholdingReceivableAccId(db);
            const adjJv = AccountingEngine.postJournal({
              date: params.date,
              reference: adjustmentNumber,
              description: `تسوية خصم ضريبة دخل موثق مرتبط بمرتجع ${returnNumber} — استبعاد الجزء المرتجع فقط`,
              sourceDocumentType: 'withholding_adjustment',
              sourceDocumentId: adjustmentId,
              lines: [
                jl(recvAcc, distributed, 0, distributed, 1, 'EGP', `مرتجع ${returnNumber} — رد الجزء المرتجع من الخصم الموثق لرصيد العميل ${customer.name}`),
                jl(assetAcc, 0, distributed, distributed, 1, 'EGP', `عكس أصل ضريبة الخصم من المنبع المرتبط بالفاتورة ${invoice.invoiceNumber}`),
              ],
            }, params.userId, params.userName, params.isTest);
            if (!adjJv.success) return { success: false, error: `تعذّر عكس الخصم الموثق للمرتجع: ${adjJv.error}` };

            withholdingReversalEGP = distributed;
            const firstPart = withholdingReversalParts[0];
            erpDb.mutate(draft => {
              draft.withholdingAdjustments.push({
                id: adjustmentId,
                adjustmentNumber,
                type: 'return_reversal',
                adjustmentDate: params.date,
                paymentId: firstPart.paymentId,
                invoiceId: invoice.id,
                salesReturnId: returnId,
                amountEGP: distributed,
                journalEntryId: adjJv.entry?.id,
                reason: `عكس خصم موثق مرتبط بمرتجع ${returnNumber} (${linkedReceipts.length} سند تحصيل)`,
                isTest: params.isTest,
              });
              for (const part of withholdingReversalParts) {
                const pmt = draft.payments.find(p => p.id === part.paymentId);
                if (pmt) {
                  pmt.withholdingReversedAmountEGP = Math.round((Number(pmt.withholdingReversedAmountEGP || 0) + part.amount) * 100) / 100;
                }
              }
              draft.auditLogs.push({
                id: generateErpId('aud'),
                timestamp: new Date().toISOString(),
                userId: params.userId || 'usr-admin',
                userName: params.userName || 'مدير المبيعات',
                module: 'ضريبة الخصم - تسويات المرتجعات',
                action: 'post',
                recordId: adjustmentId,
                previousValue: JSON.stringify(withholdingReversalParts.map(p => ({ paymentId: p.paymentId, reversedBefore: p.before }))),
                newValue: JSON.stringify({ adjustmentNumber, amountEGP: distributed, salesReturnId: returnId, invoiceId: invoice.id }),
                description: `تسوية خصم منبع موثق ${adjustmentNumber} بمبلغ ${distributed.toLocaleString('ar-EG')} ج.م للمرتجع ${returnNumber} — لم يُعدّل أي سند تحصيل أصلي`,
              });
            });
          }
        }
      }
    }

    let created: SalesReturn | undefined;
    // The customer card is denormalised in the CUSTOMER's own currency (an
    // invoice adds `totalAmount`, which is already in that currency), so the
    // return must subtract the very same magnitude. The EGP journal legs are
    // converted separately above and must never leak into the card balance.
    erpDb.mutate(draft => {
      created = {
        id: returnId,
        returnNumber,
        invoiceId: params.invoiceId,
        customerId: params.customerId,
        date: params.date,
        reason: params.reason,
        totalAmount,
        totalVat: vatTotal,
        status: 'posted',
        journalEntryId: revJvId || cogsJv.entry?.id,
        withholdingReversedAmountEGP: withholdingReversalEGP > 0 ? withholdingReversalEGP : undefined,
        isTest: params.isTest,
      };
      draft.salesReturns.push(created);

      params.lines.forEach((l, idx) => {
        const routing = receiptLines[idx].routing;
        const econ = lineEconomics[idx];
        draft.salesReturnLines.push({
          id: `sretl-${returnId}-${idx + 1}`,
          returnId,
          itemId: l.itemId,
          quantity: l.quantity,
          // F17: a returned bonus piece stays at zero value.
          unitPrice: econ.bonusQty >= l.quantity ? 0 : l.unitPrice,
          batchNumber: l.batchNumber || '',
          freeQuantity: econ.bonusQty,
          vatRate: econ.effectiveVatRate,
          qualityDestination: (params.inspectionOverrides?.[l.itemId] as SalesReturnLine['qualityDestination']) || 'saleable',
          destinationWarehouseId: routing.warehouseId,
        });
      });

      // Reduce customer balance (they owe less)
      const cust = draft.customers.find(c => c.id === params.customerId);
      if (cust) {
        cust.currentBalance = (cust.currentBalance || 0) - totalAmount;
        // F-WH fix — the withheld portion is NOT refunded in cash by us: it stays
        // with the tax authority as the customer's credit, so the reversal debits
        // the customer again. The card must follow the same single movement as
        // the GL receivable, never a second one.
        if (withholdingReversalEGP > 0) {
          cust.currentBalance = Math.round((cust.currentBalance + withholdingReversalEGP) * 100) / 100;
        }
      }

      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: params.userId || 'usr-admin',
        userName: params.userName || 'مدير المبيعات',
        module: 'المبيعات - المرتجعات',
        action: 'post',
        recordId: returnId,
        description: `ترحيل مرتجع مبيعات ${returnNumber} بمبلغ ${totalAmount.toLocaleString('ar-EG')} ج.م للعميل ${customer.name}، التكلفة المعادة للمخزون ${restockCost.toLocaleString('ar-EG')} ج.م`,
      });
    });

    return { success: true, salesReturn: created };
  }

  /**
   * 8. Post a Purchase Return: issue goods back to supplier at their receipt cost,
   * reduce supplier payable, reverse inventory value and input VAT.
   */
  public static postPurchaseReturn(params: {
    supplierId: string;
    purchaseInvoiceId?: string;
    warehouseId: string;
    date: string;
    reason: string;
    lines: Array<{ itemId: string; quantity: number; batchNumber?: string }>;
    /**
     * Only for lines with NO invoice price (opening-balance stock / return without an invoice):
     * the VAT rate to split out (default 14%) and whether the stock cost already INCLUDES that VAT
     * (default true: opening stock is valued at the supplier price incl. VAT).
     */
    noInvoiceVat?: { rate?: number; costIncludesVat?: boolean };
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; purchaseReturn?: PurchaseReturn; error?: string } {
    const guard = AuthorizationService.enforce('purchasing', 'approve', { userId: params.userId, userName: params.userName, isTest: params.isTest });
    if (!guard.allowed) return { success: false, error: guard.error };
    const db = erpDb.getSnapshot();
    const supplier = db.suppliers.find(s => s.id === params.supplierId);
    if (!supplier) return { success: false, error: 'المورد غير مسجل بالنظام' };
    if (!params.lines || params.lines.length === 0) return { success: false, error: 'يجب إدخال أصناف المرتجع' };

    const returnId = generateErpId('pret');
    const returnNumber = nextDocNumber(erpDb.getSnapshot() as unknown as Record<string, unknown>, 'purchaseReturns', 'PRET', 5, 'returnNumber');

    // Determine actual cost per line from the original purchase invoice when available,
    // otherwise from the current batch cost in the warehouse.
    const sourceInvoice = params.purchaseInvoiceId ? db.purchaseInvoices.find(i => i.id === params.purchaseInvoiceId) : undefined;
    const costLines: Array<{ itemId: string; quantity: number; unitCost: number; unitPrice: number; batchNumber?: string; vatRate: number; priceFromStock?: boolean }> = [];

    for (const l of params.lines) {
      const item = db.items.find(i => i.id === l.itemId);
      if (!item) return { success: false, error: 'صنف في مرتجع المشتريات غير معرف بالنظام' };
      if (Number(l.quantity) <= 0) return { success: false, error: `كمية المرتجع يجب أن تكون أكبر من صفر (${item.nameAr})` };

      let unitCost = 0;
      let vatRate = 0;
      let priceFromStock = true; // no invoice price (e.g. opening-balance stock): use the actual stock cost
      if (sourceInvoice) {
        const invLine = db.purchaseInvoiceLines.find(pl => pl.purchaseInvoiceId === sourceInvoice.id && pl.itemId === l.itemId);
        if (invLine) {
          priceFromStock = false;
          unitCost = invLine.unitPrice;
          vatRate = invLine.vatRate || 0;
          // ITEM 4 — returnable cap: received qty minus qty already returned on
          // this invoice. Neither the quantity nor the amount may exceed what
          // the original posted invoice makes returnable.
          const alreadyReturned = db.purchaseReturns
            .filter(r => r.purchaseInvoiceId === sourceInvoice.id && r.status === 'posted')
            .reduce((s, r) => s + (r.lines || [])
              .filter(x => x.itemId === l.itemId)
              .reduce((s2, x) => s2 + (Number(x.quantity) || 0), 0), 0);
          const returnable = (Number(invLine.quantity) || 0) - alreadyReturned;
          if (Number(l.quantity) > returnable + 0.0001) {
            return {
              success: false,
              error: `لا يمكن إرجاع أكثر من القابل للإرجاع من الفاتورة ${sourceInvoice.invoiceNumber}: الصنف (${item.nameAr}) `
                + `المستلم ${invLine.quantity}، مرتجع سابق ${alreadyReturned}، المتبقي القابل للإرجاع ${Math.max(0, returnable)} — الطلب ${l.quantity}.`,
            };
          }
        }
      }
      costLines.push({ itemId: l.itemId, quantity: l.quantity, unitCost, unitPrice: unitCost, batchNumber: l.batchNumber, vatRate, priceFromStock });
    }

    // Issue goods from warehouse first (validates stock, computes actual FIFO cost)
    const issueResults: Array<ReturnType<typeof InventoryEngine.recordMovement>> = [];
    for (const l of costLines) {
      const mv = InventoryEngine.recordMovement({
        itemId: l.itemId,
        warehouseId: params.warehouseId,
        movementType: 'purchase_return',
        date: params.date,
        quantityIn: 0,
        quantityOut: l.quantity,
        unitCost: 0,
        documentType: 'مرتجع مشتريات',
        documentNumber: returnNumber,
        batchNumber: l.batchNumber,
        notes: `إرجاع للمورد ${supplier.name} - السبب: ${params.reason}`,
        isTest: params.isTest,
      });
      if (!mv.success) return { success: false, error: `فشل صرف مرتجع المشتريات: ${mv.error}` };
      issueResults.push(mv);
    }

    // Lines with no invoice price (opening-balance stock, or an item not on the invoice) are
    // returned at the ACTUAL FIFO cost that left the warehouse. The supplier credit note splits
    // the base amount from the VAT (default 14%): when the stock cost already includes VAT the
    // credit equals the cost (base = cost / 1.14); otherwise VAT is added on top of the cost.
    const nvRate = params.noInvoiceVat?.rate !== undefined ? Number(params.noInvoiceVat.rate) : 0.14;
    const nvIncl = params.noInvoiceVat?.costIncludesVat !== false;
    if (!(nvRate >= 0 && nvRate < 1)) return { success: false, error: 'نسبة الضريبة غير صحيحة' };
    costLines.forEach((cl, i) => {
      if (!cl.priceFromStock) return;
      const q = Number(cl.quantity) || 0;
      const cost = issueResults[i]?.actualCost || 0;
      const unitCost = q > 0 ? cost / q : 0;
      cl.unitCost = unitCost;
      cl.unitPrice = nvIncl ? unitCost / (1 + nvRate) : unitCost;
      cl.vatRate = nvRate;
    });

    // ITEM 4 — every per-line amount is rounded to 2 decimals first, and the
    // totals are the SUMS of those rounded lines, so the journal, the return
    // document and the supplier balance all agree to the cent.
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const lineAmounts = costLines.map(cl => ({
      net: r2(cl.quantity * cl.unitPrice),
      vat: r2(cl.quantity * cl.unitPrice * cl.vatRate),
    }));
    const invSubtotal = lineAmounts.reduce((s, a) => s + a.net, 0);
    const invVat = lineAmounts.reduce((s, a) => s + a.vat, 0);
    const totalAmount = r2(invSubtotal + invVat);

    // Journal: Dr Supplier Payable (subtotal + VAT) | Cr Inventory (actual issued cost) + Cr VAT Input
    const supAcc = AccountingEngine.getMappedAccountId('supplier_payable', 'acc-2101');
    // YZ-37: credit the account of the warehouse the goods leave, same rule as purchases.
    const returnWh = db.warehouses.find(w => w.id === params.warehouseId);
    const returnInvAccMap = inventoryAccountForWarehouse(returnWh?.type);
    const rawAcc = AccountingEngine.getMappedAccountId(returnInvAccMap.key, returnInvAccMap.fallback);
    const vatInAcc = AccountingEngine.getMappedAccountId('purchase_vat_input', 'acc-1113');

    // ITEM 4 — journal, with the FIFO/price difference routed to the EXISTING
    // material price variance account (5103) — never plugged into inventory:
    //   Dr supplier payable (invoice price + input VAT)
    //   Cr inventory (actual FIFO cost that left the warehouse)
    //   Cr VAT input (reverses the original document's input tax)
    //   ± price variance (invoice price vs FIFO carrying cost)
    const actualIssuedCost = r2(issueResults.reduce((s, r) => s + (r.actualCost || 0), 0));
    const priceVariance = r2(invSubtotal - actualIssuedCost);
    const varAcc = AccountingEngine.getMappedAccountId('variance_material_price', 'acc-5103');
    const lines: JLine[] = [
      jl(supAcc, totalAmount, 0, totalAmount, 1, 'EGP', `مرتجع مشتريات ${returnNumber} - تخفيض مستحقات المورد ${supplier.name}`),
      jl(rawAcc, 0, actualIssuedCost, actualIssuedCost, 1, 'EGP', `مرتجع مشتريات ${returnNumber} - صرف مخزون بالتكلفة الفعلية (FIFO)`),
      ...(invVat > 0 ? [jl(vatInAcc, 0, invVat, invVat, 1, 'EGP', `مرتجع مشتريات ${returnNumber} - عكس ضريبة مدخلات`)] : []),
      ...(Math.abs(priceVariance) >= 0.01
        ? [priceVariance > 0
            ? jl(varAcc, 0, priceVariance, priceVariance, 1, 'EGP', `مرتجع مشتريات ${returnNumber} - فرق سعر شراء (سعر الفاتورة أعلى من التكلفة الفعلية)`)
            : jl(varAcc, -priceVariance, 0, -priceVariance, 1, 'EGP', `مرتجع مشتريات ${returnNumber} - فرق سعر شراء (التكلفة الفعلية أعلى من سعر الفاتورة)`)]
        : []),
    ];

    // Safety: any residual rounding difference goes to the SAME variance
    // account — inventory value is never adjusted to force a balance.
    const dr = lines.reduce((s, l) => s + l.debit, 0);
    const cr = lines.reduce((s, l) => s + l.credit, 0);
    const diff = Number((dr - cr).toFixed(2));
    if (Math.abs(diff) >= 0.01) {
      lines.push(diff > 0
        ? jl(varAcc, 0, diff, diff, 1, 'EGP', `مرتجع مشتريات ${returnNumber} - فروق تقريب`)
        : jl(varAcc, -diff, 0, -diff, 1, 'EGP', `مرتجع مشتريات ${returnNumber} - فروق تقريب`));
    }

    const jv = AccountingEngine.postJournal({
      date: params.date,
      reference: returnNumber,
      description: `مرتجع مشتريات رقم ${returnNumber} للمورد ${supplier.name}`,
      sourceDocumentType: 'purchase_return',
      sourceDocumentId: returnId,
      lines,
    }, params.userId, params.userName, params.isTest);
    if (!jv.success) return { success: false, error: jv.error };

    let created: PurchaseReturn | undefined;
    erpDb.mutate(draft => {
      const returnLines: PurchaseReturnLine[] = costLines.map((cl, idx) => {
        const issued = issueResults[idx];
        const issuedQty = (issued?.consumedBatches || []).reduce((s, b) => s + b.quantity, 0) || cl.quantity;
        const issuedCost = Number((issued?.actualCost || 0).toFixed(2));
        return {
          id: `pretl-${returnId}-${idx + 1}`,
          returnId,
          itemId: cl.itemId,
          quantity: cl.quantity,
          unitId: db.items.find(i => i.id === cl.itemId)?.baseUnitId || 'unit-kg',
          unitPrice: cl.unitPrice,
          vatRate: cl.vatRate,
          vatAmount: lineAmounts[idx].vat,
          netTotal: lineAmounts[idx].net,
          batchNumber: cl.batchNumber,
          issuedUnitCost: issuedQty > 0 ? issuedCost / issuedQty : 0,
          issuedCostTotal: issuedCost,
        };
      });
      created = {
        id: returnId,
        returnNumber,
        purchaseInvoiceId: params.purchaseInvoiceId,
        supplierId: params.supplierId,
        warehouseId: params.warehouseId,
        date: params.date,
        reason: params.reason,
        totalAmount: invSubtotal,
        totalVat: invVat,
        status: 'posted',
        journalEntryId: jv.entry?.id,
        lines: returnLines,
        isTest: params.isTest,
      };
      draft.purchaseReturns.push(created);

      // Reduce supplier balance
      const sup = draft.suppliers.find(s => s.id === params.supplierId);
      if (sup) sup.currentBalance = (sup.currentBalance || 0) - totalAmount;

      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: params.userId || 'usr-admin',
        userName: params.userName || 'مدير المشتريات',
        module: 'المشتريات - المرتجعات',
        action: 'post',
        recordId: returnId,
        description: `ترحيل مرتجع مشتريات ${returnNumber} بمبلغ ${totalAmount.toLocaleString('ar-EG')} ج.م للمورد ${supplier.name}`,
      });
    });

    return { success: true, purchaseReturn: created };
  }

  /**
   * ITEM 12 — INTERNAL SCRAP SALE document (explicitly NOT a sales invoice):
   * unique number, date, item, quantity, price, buyer, user, wh-scrap issue,
   * VAT-EXEMPT by explicit user decision, revenue recognized in 4104.
   *
   * Entries (balanced, no invented counterpart accounts):
   *   Revenue: Dr cash (1101) or receivable (1105) | Cr 4104 scrap revenue
   *   Cost   (only when the scrap carries book value): Dr 5104 | Cr 1112
   * Stock leaves wh-scrap through the FIFO engine — selling above balance is
   * rejected, and a zero book value is respected (no value is invented).
   */
  public static createScrapSale(params: {
    itemId: string;
    quantity: number;
    unitPrice: number;
    unitId?: string;
    buyerName: string;
    paymentMethod: 'cash' | 'credit';
    date: string;
    notes?: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; scrapSale?: ScrapSaleDocument; error?: string } {
    // YZ-52 (بند 18): قرار المستخدم — بيع السكراب متاح لأمين المخزن كمان، لأنه
    // مستند صرف/إتلاف بضاعة مش بيع تجاري. الحارس بيقبل sales:create (المبيعات)
    // أو inventory:approve (أمين المخزن) بدل ما ندي أمين المخزن sales:create
    // اللي كانت هتفتح له إصدار فواتير بيع كاملة.
    const salesGuard = AuthorizationService.enforce('sales', 'create', {
      userId: params.userId, userName: params.userName, isTest: params.isTest,
    });
    let guard = salesGuard;
    if (!salesGuard.allowed) {
      const invGuard = AuthorizationService.enforce('inventory', 'approve', {
        userId: params.userId, userName: params.userName, isTest: params.isTest,
      });
      if (!invGuard.allowed) return { success: false, error: salesGuard.error };
      guard = invGuard;
    }

    const db = erpDb.getSnapshot();
    const item = db.items.find(i => i.id === params.itemId);
    if (!item) return { success: false, error: 'صنف السكراب غير مسجل بالنظام' };
    if (!(Number(params.quantity) > 0)) return { success: false, error: 'كمية بيع السكراب يجب أن تكون أكبر من صفر' };
    if (!(Number(params.unitPrice) > 0)) return { success: false, error: 'سعر بيع السكراب يجب أن يكون أكبر من صفر' };
    if (!(params.buyerName || '').trim()) return { success: false, error: 'يجب إدخال الجهة المستلمة / المشتري' };
    if (!params.date) return { success: false, error: 'تاريخ المستند مطلوب' };

    // Unit of measure: convert the entered quantity into the item's base unit.
    let qtyBase = Number(params.quantity);
    if (params.unitId && params.unitId !== item.baseUnitId) {
      try {
        qtyBase = qtyBase * getUnitConversion(db, params.unitId, item.baseUnitId);
      } catch (e) {
        return { success: false, error: `لا يوجد معامل تحويل وحدة لبيع السكراب (${item.nameAr}): ${(e as Error).message}` };
      }
    }
    qtyBase = Number(qtyBase.toFixed(6));

    // Above-balance sale is rejected by the FIFO engine (no negative scrap stock).
    const est = InventoryEngine.estimateIssueCost(item.id, 'wh-scrap', qtyBase);
    if (est.shortfall > 0) {
      const balance = InventoryEngine.getItemBalance(item.id, 'wh-scrap');
      return {
        success: false,
        error: `لا يمكن بيع السكراب فوق الرصيد: المتاح من (${item.nameAr}) في مخزن السكراب ${balance} والطلب ${qtyBase} ${item.baseUnitId}.`,
      };
    }

    const r2 = (n: number) => Math.round(n * 100) / 100;
    const totalValue = r2(qtyBase * Number(params.unitPrice));
    const unitCost = est.actualUnitCost || 0; // 0 when the scrap carries no book value
    const bookValue = r2(qtyBase * unitCost);

    const docNumber = nextDocNumber(
      db as unknown as Record<string, unknown>, 'scrapSales', 'SCRAP-SALE', 5, 'docNumber'
    );
    const docId = generateErpId('ssale');

    // ---- Revenue entry: Dr cash/receivable | Cr 4104 (VAT exempt by decision) ----
    const revAcc = params.paymentMethod === 'cash'
      ? AccountingEngine.getMappedAccountId('cash_treasury', 'acc-1101')
      : AccountingEngine.getMappedAccountId('customer_receivable_local', 'acc-1105');
    const scrapRevAcc = AccountingEngine.getMappedAccountId('scrap_sales_revenue', 'acc-4104');
    const revJv = AccountingEngine.postJournal({
      date: params.date,
      reference: docNumber,
      description: `بيع سكراب داخلي ${docNumber} — ${item.nameAr} × ${qtyBase} ${item.baseUnitId} للجهة ${params.buyerName} (معفى من الضريبة)`,
      sourceDocumentType: 'scrap_sale',
      sourceDocumentId: docId,
      lines: [
        jl(revAcc, totalValue, 0, totalValue, 1, 'EGP', `بيع سكراب ${docNumber} — ${params.paymentMethod === 'cash' ? 'نقدًا' : 'آجل (ذمم)'}`),
        jl(scrapRevAcc, 0, totalValue, totalValue, 1, 'EGP', `إيراد بيع السكراب ${docNumber} (4104)`),
      ],
    }, guard.userId, guard.userName, params.isTest);
    if (!revJv.success || !revJv.entry) return { success: false, error: revJv.error };

    // ---- Cost entry — ONLY when book value exists (never invented) ----
    let costJvId: string | undefined;
    if (bookValue > 0.005) {
      const scrapInvAcc = AccountingEngine.getMappedAccountId('inventory_scrap', 'acc-1112');
      const varAcc = AccountingEngine.getMappedAccountId('variance_material_quantity', 'acc-5104');
      const costJv = AccountingEngine.postJournal({
        date: params.date,
        reference: docNumber,
        description: `صرف قيمة دفترية لسكراب مبيع ${docNumber} — ${item.nameAr}`,
        sourceDocumentType: 'scrap_sale_cost',
        sourceDocumentId: docId,
        lines: [
          jl(varAcc, bookValue, 0, bookValue, 1, 'EGP', `خرج قيمة سكراب ${docNumber} من المخزون`),
          jl(scrapInvAcc, 0, bookValue, bookValue, 1, 'EGP', `تخفيض مخزون السكراب 1112 — ${docNumber}`),
        ],
      }, guard.userId, guard.userName, params.isTest);
      if (!costJv.success || !costJv.entry) {
        return { success: false, error: `تعذر ترحيل تكلفة بيع السكراب: ${costJv.error}` };
      }
      costJvId = costJv.entry.id;
    }

    // ---- Physical issue from wh-scrap (FIFO) ----
    const mv = InventoryEngine.recordMovement({
      itemId: item.id,
      warehouseId: 'wh-scrap',
      movementType: 'scrap',
      date: params.date,
      quantityIn: 0,
      quantityOut: qtyBase,
      unitCost: 0,
      documentType: 'بيع سكراب داخلي',
      documentNumber: docNumber,
      notes: `بيع سكراب ${docNumber} للجهة ${params.buyerName}`,
      isTest: params.isTest,
    });
    if (!mv.success) return { success: false, error: `فشل صرف السكراب من المخزن: ${mv.error}` };

    const created: ScrapSaleDocument = {
      id: docId,
      docNumber,
      date: params.date,
      itemId: item.id,
      quantity: qtyBase,
      unitId: item.baseUnitId,
      unitPrice: Number(params.unitPrice),
      unitCost,
      totalValue,
      bookValue,
      buyerName: params.buyerName.trim(),
      paymentMethod: params.paymentMethod,
      warehouseId: 'wh-scrap',
      status: 'posted',
      journalEntryId: revJv.entry.id,
      costJournalEntryId: costJvId,
      notes: params.notes,
      createdByUserId: guard.userId,
      createdByName: guard.userName,
      createdAt: new Date().toISOString(),
      isTest: params.isTest,
    };
    erpDb.mutate(draft => {
      draft.scrapSales.push(created);
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'المخزون - بيع السكراب',
        action: 'post',
        recordId: docId,
        description: `مستند بيع سكراب داخلي ${docNumber}: ${item.nameAr} × ${qtyBase} ${item.baseUnitId} بسعر ${params.unitPrice} = ${totalValue} ج.م للجهة ${params.buyerName} (${params.paymentMethod === 'cash' ? 'نقدًا' : 'آجل'}) — إيراد 4104، معفى من الضريبة`,
      });
    });

    return { success: true, scrapSale: created };
  }

  /**
   * ITEM 12 — cancel a scrap-sale document through an ACCOUNTING REVERSAL
   * (never by deleting the movement): reverse both entries, then return the
   * quantity to wh-scrap at its original book cost.
   */
  public static cancelScrapSale(params: {
    scrapSaleId: string;
    reason: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; error?: string } {
    const guard = AuthorizationService.enforce('sales', 'cancel', {
      userId: params.userId, userName: params.userName, isTest: params.isTest,
    });
    if (!guard.allowed) return { success: false, error: guard.error };

    const db = erpDb.getSnapshot();
    const doc = db.scrapSales.find(s => s.id === params.scrapSaleId);
    if (!doc) return { success: false, error: 'مستند بيع السكراب غير موجود' };
    if (doc.status === 'cancelled') return { success: false, error: 'مستند بيع السكراب ملغى بالفعل' };
    const reason = (params.reason || '').trim();
    if (!reason) return { success: false, error: 'إلغاء مستند بيع السكراب يتطلب سببًا صريحًا' };

    // 1) reverse the revenue entry (and the cost entry when one exists)
    const reversalIds: string[] = [];
    if (doc.journalEntryId) {
      const rev = AccountingEngine.reverseJournal(doc.journalEntryId, `إلغاء بيع سكراب ${doc.docNumber}: ${reason}`, params.userId || 'usr-admin', params.userName || 'مدير النظام', { allowDocumentOwned: true });
      if (!rev.success) return { success: false, error: rev.error };
      reversalIds.push(rev.reversalEntry!.id);
    }
    if (doc.costJournalEntryId) {
      const rev = AccountingEngine.reverseJournal(doc.costJournalEntryId, `إلغاء بيع سكراب ${doc.docNumber}: ${reason}`, params.userId || 'usr-admin', params.userName || 'مدير النظام', { allowDocumentOwned: true });
      if (!rev.success) return { success: false, error: rev.error };
      reversalIds.push(rev.reversalEntry!.id);
    }

    // 2) return the quantity to wh-scrap at its ORIGINAL book cost
    const item = db.items.find(i => i.id === doc.itemId);
    const back = InventoryEngine.recordMovement({
      itemId: doc.itemId,
      warehouseId: 'wh-scrap',
      movementType: 'scrap',
      date: new Date().toISOString().split('T')[0],
      quantityIn: doc.quantity,
      quantityOut: 0,
      unitCost: doc.unitCost || 0,
      documentType: 'إلغاء بيع سكراب',
      documentNumber: doc.docNumber,
      notes: `إرجاع سكراب بعد إلغاء ${doc.docNumber} — ${reason}`,
      isTest: params.isTest,
    });
    if (!back.success) return { success: false, error: `تعذر إرجاع السكراب للمخزن: ${back.error}` };

    erpDb.mutate(draft => {
      const target = draft.scrapSales.find(s => s.id === params.scrapSaleId);
      if (!target) return;
      target.status = 'cancelled';
      target.reversalJournalEntryIds = reversalIds;
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: params.userId || 'usr-admin',
        userName: params.userName || 'مدير النظام',
        module: 'المخزون - بيع السكراب',
        action: 'cancel',
        recordId: target.id,
        description: `إلغاء مستند بيع سكراب ${target.docNumber} (${item?.nameAr || target.itemId} × ${target.quantity}) بعكس محاسبي موثق — السبب: ${reason}`,
      });
    });
    return { success: true };
  }

  /**
   * 9. Approve & post a physical inventory count: stock adjustments + balanced journal.
   * Overage: Dr Inventory | Cr Inventory Adjustment Gain (mapped variance account).
   * Shortage: Dr Inventory Adjustment Loss (mapped variance) | Cr Inventory.
   */
  public static postInventoryCount(params: {
    warehouseId: string;
    date: string;
    lines: Array<{ itemId: string; systemQuantity: number; physicalQuantity: number; unitCost?: number; batchNumber?: string }>;
    approvedBy?: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; count?: InventoryCount; error?: string } {
    const guard = AuthorizationService.enforce('inventory', 'create', { userId: params.userId, userName: params.userName, isTest: params.isTest });
    if (!guard.allowed) return { success: false, error: guard.error };
    const db = erpDb.getSnapshot();
    const warehouse = db.warehouses.find(w => w.id === params.warehouseId);
    if (!warehouse) return { success: false, error: 'المستودع غير موجود' };
    if (!params.lines || params.lines.length === 0) return { success: false, error: 'لا توجد بنود جرد' };

    // A storekeeper restricted to specific warehouses (Settings → أمناء
    // المخازن) may not post a count for a warehouse outside that list.
    const whGuard = AuthorizationService.enforceWarehouse('inventory', 'create', params.warehouseId, {
      userId: params.userId, userName: params.userName, isTest: params.isTest,
    });
    if (!whGuard.allowed) return { success: false, error: whGuard.error };

    const countId = generateErpId('cnt');
    const countNumber = nextDocNumber(erpDb.getSnapshot() as unknown as Record<string, unknown>, 'inventoryCounts', 'STK-CNT', 4, 'countNumber');

    const varianceAccId = AccountingEngine.getMappedAccountId('variance_material_quantity', 'acc-5104');

    const jvLines: JLine[] = [];
    const countLineRecords: InventoryCountLine[] = [];
    let hasVariance = false;

    // Pre-compute lines & validate, then execute movement + journal atomically per variance line
    const movementsToExecute: Array<{ itemId: string; qty: number; unitCost: number; direction: 'in' | 'out' }> = [];

    // YZ-10 fix. Two problems with the raw screen input:
    // 1. physicalQuantity came straight from the count form with no sane
    //    bound at all — a typo or a stray extra digit (tested with values up
    //    to 1e9) posted a shortage/overage settlement of that size.
    // 2. systemQuantity was whatever the UI captured when the count MODAL
    //    was opened, which can go stale by the time it's actually posted
    //    (other movements may happen in between) — the same staleness this
    //    function already guards against for 'out' availability (YZ-09), but
    //    the variance itself was still computed from the possibly-stale
    //    screen value, not the real number at posting time.
    // Fix: recompute systemQuantity authoritatively here, from the engine,
    // at the moment of posting — and reject a physicalQuantity outside a
    // generous but sane bound (a single production facility's realistic
    // physical count, never a typo-scale number).
    const MAX_SANE_COUNT_QUANTITY = 10_000_000; // generous ceiling, well below the 1e9 that used to pass silently
    for (const l of params.lines) {
      const item = db.items.find(i => i.id === l.itemId);
      if (!item) return { success: false, error: `صنف الجرد غير معرف (${l.itemId})` };
      if (!Number.isFinite(l.physicalQuantity) || l.physicalQuantity < 0 || l.physicalQuantity > MAX_SANE_COUNT_QUANTITY) {
        return {
          success: false,
          error: `كمية الجرد الفعلي للصنف (${item.nameAr}) غير منطقية (${l.physicalQuantity}). يجب أن تكون رقماً موجباً ولا تتجاوز ${MAX_SANE_COUNT_QUANTITY.toLocaleString('ar-EG')}.`,
        };
      }
      const liveSystemQuantity = InventoryEngine.getItemBalance(l.itemId, params.warehouseId);
      const varianceQty = l.physicalQuantity - liveSystemQuantity;
      if (varianceQty === 0) continue;
      hasVariance = true;

      // QA-22: the count variance must be valued at the REAL cost of the stock in
      // the counted warehouse (FIFO), then a configured standard cost. The old
      // UI passed a hard-coded 50/unit which mis-stated every shrinkage.
      // A variance with no resolvable cost is refused, never booked at zero.
      const resolved = InventoryEngine.resolveActualUnitCost(l.itemId, params.warehouseId, Math.max(1, Math.abs(varianceQty)));
      let unitCost = 0;
      if (resolved.ok) {
        unitCost = resolved.unitCost;
      } else if (l.unitCost !== undefined && l.unitCost > 0) {
        unitCost = l.unitCost;
      } else if (item.standardCost > 0) {
        unitCost = item.standardCost;
      }
      if (!(unitCost > 0)) {
        return {
          success: false,
          error: `لا يمكن ترحيل جرد الصنف (${item.nameAr}) في ${warehouse.nameAr}: لا توجد تكلفة معرَّفة لتسوية الفروق. يجب ضبط تكلفة الصنف الفعلية أولاً.`,
        };
      }
      const varianceCost = varianceQty * unitCost;

      countLineRecords.push({
        id: `cntl-${countId}-${l.itemId}`,
        countId,
        itemId: l.itemId,
        batchNumber: l.batchNumber,
        systemQuantity: liveSystemQuantity,
        physicalQuantity: l.physicalQuantity,
        varianceQuantity: varianceQty,
        unitCost,
        varianceCost,
      });

      movementsToExecute.push({
        itemId: l.itemId,
        qty: Math.abs(varianceQty),
        unitCost,
        direction: varianceQty > 0 ? 'in' : 'out',
      });

      // Journal line per variance (overage = credit variance, shortage = debit variance)
      jvLines.push(
        varianceQty > 0
          ? jl(varianceAccId, 0, Math.abs(varianceCost), Math.abs(varianceCost), 1, 'EGP', `جرد ${countNumber} - فائض ${item.nameAr}`, 'cc-admin')
          : jl(varianceAccId, Math.abs(varianceCost), 0, Math.abs(varianceCost), 1, 'EGP', `جرد ${countNumber} - عجز ${item.nameAr}`, 'cc-admin')
      );
    }

    if (!hasVariance) {
      // Record the count with no variance; no journal needed
      let createdNoVar: InventoryCount | undefined;
      erpDb.mutate(draft => {
        createdNoVar = {
          id: countId,
          countNumber,
          date: params.date,
          warehouseId: params.warehouseId,
          status: 'posted',
          approvedBy: params.approvedBy,
          isTest: params.isTest,
        };
        draft.inventoryCounts.push(createdNoVar);
      });
      return { success: true, count: createdNoVar };
    }

    // Aggregate variance journal: group total overage/shortage against inventory account of that warehouse type
    const drTotal = jvLines.filter(l => l.debit > 0).reduce((s, l) => s + l.debit, 0);
    const crTotal = jvLines.filter(l => l.credit > 0).reduce((s, l) => s + l.credit, 0);
    const netShortage = drTotal - crTotal; // >0 means net shortage (inventory decreased)

    // Inventory account mapping by warehouse type
    const invAccId = warehouse.type === 'raw_materials'
      ? AccountingEngine.getMappedAccountId('purchase_raw_inventory', 'acc-1108')
      : warehouse.type === 'damaged'
        ? AccountingEngine.getMappedAccountId('inventory_damaged', 'acc-1111')
        : warehouse.type === 'scrap'
          ? AccountingEngine.getMappedAccountId('inventory_scrap', 'acc-1112')
          : warehouse.type === 'export_finished'
            ? AccountingEngine.getMappedAccountId('inventory_finished_export', 'acc-1110')
            : AccountingEngine.getMappedAccountId('inventory_finished_local', 'acc-1109');

    const netAbs = Math.abs(netShortage);
    const finalLines: JLine[] = [
      netShortage > 0
        ? jl(varianceAccId, netAbs, 0, netAbs, 1, 'EGP', `جرد ${countNumber} - عجز صافي`, 'cc-admin')
        : jl(varianceAccId, 0, netAbs, netAbs, 1, 'EGP', `جرد ${countNumber} - فائض صافي`, 'cc-admin'),
      netShortage > 0
        ? jl(invAccId, 0, netAbs, netAbs, 1, 'EGP', `جرد ${countNumber} - تخفيض مخزون بالمستودع ${warehouse.nameAr}`)
        : jl(invAccId, netAbs, 0, netAbs, 1, 'EGP', `جرد ${countNumber} - زيادة مخزون بالمستودع ${warehouse.nameAr}`),
    ];

    // YZ-09 fix. The code used to post the JOURNAL ENTRY first, then loop
    // over the stock movements — despite a comment above (now corrected)
    // claiming the opposite order. A shortage count can legitimately produce
    // an 'out' movement bigger than the stock actually on hand right now
    // (e.g. other movements happened between preparing and posting the
    // count, or systemQuantity was stale) — InventoryEngine.recordMovement
    // then correctly refuses it, but by then the journal entry was ALREADY
    // committed to the books with no InventoryCount document behind it at
    // all (that record is only created after the movement loop succeeds):
    // a phantom GL entry nothing in the app points to or can clean up.
    //
    // Fix: validate every 'out' movement's quantity against the item's real
    // current balance in this warehouse BEFORE posting anything — using the
    // exact same total-availability check recordMovement itself relies on
    // (FIFO never fails for a quantity that doesn't exceed the total
    // balance, since no specific batch is targeted here). Only once every
    // line is confirmed postable do we post the journal, then execute the
    // movements it describes.
    for (const m of movementsToExecute) {
      if (m.direction === 'out') {
        const available = InventoryEngine.getItemBalance(m.itemId, params.warehouseId);
        if (m.qty > available) {
          const item = db.items.find(i => i.id === m.itemId);
          return {
            success: false,
            error: `لا يمكن ترحيل جرد الصنف (${item?.nameAr || m.itemId}) في ${warehouse.nameAr}: الرصيد الفعلي المتاح الآن (${available}) أقل من كمية العجز المطلوب تسويتها (${m.qty}). يرجى تحديث بيانات الجرد قبل الترحيل.`,
          };
        }
      }
    }

    const jv = AccountingEngine.postJournal({
      date: params.date,
      reference: countNumber,
      description: `تسوية جرد فعلي بمستودع ${warehouse.nameAr}`,
      sourceDocumentType: 'inventory_count',
      sourceDocumentId: countId,
      lines: finalLines,
    }, params.userId, params.userName, params.isTest);
    if (!jv.success) return { success: false, error: jv.error };

    for (const m of movementsToExecute) {
      const mv = InventoryEngine.recordMovement({
        itemId: m.itemId,
        warehouseId: params.warehouseId,
        movementType: 'inventory_adjustment',
        date: params.date,
        quantityIn: m.direction === 'in' ? m.qty : 0,
        quantityOut: m.direction === 'out' ? m.qty : 0,
        unitCost: m.unitCost,
        documentType: 'تسوية جرد فعلي',
        documentNumber: countNumber,
        batchNumber: m.direction === 'in' ? undefined : undefined,
        notes: `جرد فعلي - فرق ${m.direction === 'in' ? '+' : '-'}${m.qty}`,
        isTest: params.isTest,
      });
      if (!mv.success) return { success: false, error: `فشل تعديل المخزون بعد ترحيل الجرد: ${mv.error}` };
    }

    let created: InventoryCount | undefined;
    erpDb.mutate(draft => {
      created = {
        id: countId,
        countNumber,
        date: params.date,
        warehouseId: params.warehouseId,
        status: 'posted',
        approvedBy: params.approvedBy,
        journalEntryId: jv.entry?.id,
        isTest: params.isTest,
      };
      draft.inventoryCounts.push(created);
      countLineRecords.forEach(cl => draft.inventoryCountLines.push(cl));

      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: params.userId || 'usr-admin',
        userName: params.userName || 'مدير المخازن',
        module: 'المخزون - الجرد',
        action: 'post',
        recordId: countId,
        description: `ترحيل جرد فعلي ${countNumber} بمستودع ${warehouse.nameAr} مع تسوية فروق بقيمة ${netAbs.toLocaleString('ar-EG')} ج.م`,
      });
    });

    return { success: true, count: created };
  }

  /**
   * 10. Register an export shipment with full profitability from actual values + FX accounting.
   * Creates the shipment record and posts product cost + export expenses to the GL.
   */
  public static createExportShipment(params: {
    customerId: string;
    shipmentDate: string;
    portOfOrigin: string;
    destinationPort: string;
    containerNumber?: string;
    usdRevenue: number;
    exchangeRate: number;
    /** F26: optional — when a linked invoice exists the real COGS is derived from it. */
    productCost?: number;
    shippingCost: number;
    portCosts: number;
    customsCost: number;
    otherExportCosts: number;
    /** Link to the export sales invoice (F12). When provided, revenue/FX/cost are
     *  derived from the real invoice — revenue/COGS/stock are posted ONLY by the invoice. */
    salesInvoiceId?: string;
    notes?: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; shipment?: ExportShipment; error?: string } {
    // RBAC: creating export shipments requires 'create' on export
    const guard = AuthorizationService.enforce('export', 'create', { userId: params.userId, userName: params.userName, isTest: params.isTest });
    if (!guard.allowed) return { success: false, error: guard.error };

    const db = erpDb.getSnapshot();
    const customer = db.customers.find(c => c.id === params.customerId);
    if (!customer) return { success: false, error: 'عميل التصدير غير مسجل بالنظام' };

    // EXPORT REPORT: a shipment with no linked export invoice leaves the revenue
    // (4103) and the receivable (1106) unposted — the goods leave on paper with
    // nothing behind them, and collecting the shipment later credits 1106 with no
    // receivable to settle. The invoice is mandatory now, not optional.
    if (!params.salesInvoiceId) {
      return {
        success: false,
        error:
          'لا يمكن إنشاء شحنة تصدير بدون فاتورة تصدير: اعمل فاتورة بيع بقناة «تصدير» بالدولار أولًا ثم اربط الشحنة بيها — ' +
          'الفاتورة هي اللي بترحّل الإيراد (4103) ومديونية عميل التصدير (1106) وتكلفة المبيعات.',
      };
    }

    // F12: link to the real export sales invoice when requested.
    // Revenue (4103), receivable (1106), COGS (5102) and WH-03 stock are posted by
    // createSalesInvoice(channel='export') — the shipment NEVER re-posts them.
    let usdRevenue = Number(params.usdRevenue);
    let exchangeRate = Number(params.exchangeRate);
    let productCost = Number(params.productCost) || 0;
    let productCostDerived = false;
    let linkedInvoice: SalesInvoice | undefined;
    if (params.salesInvoiceId) {
      const inv = db.salesInvoices.find(i => i.id === params.salesInvoiceId);
      if (!inv) return { success: false, error: 'فاتورة التصدير المرتبطة غير موجودة' };
      if (inv.channel !== 'export') return { success: false, error: 'يمكن ربط الشحنة بفاتورة بيع قناة التصدير فقط' };
      if (inv.currency !== 'USD') return { success: false, error: 'فاتورة التصدير يجب أن تكون بالدولار USD' };
      if (inv.customerId !== params.customerId) return { success: false, error: 'عميل الشحنة لا يطابق عميل الفاتورة المرتبطة' };
      if (inv.exportShipmentId && inv.exportShipmentId !== undefined) {
        // already linked to a (different) shipment
        const existing = db.exportShipments.find(s => s.id === inv.exportShipmentId);
        if (existing) return { success: false, error: `الفاتورة ${inv.invoiceNumber} مرتبطة بالفعل بالشحنة ${existing.shipmentNumber}` };
      }
      if (db.exportShipments.some(s => s.salesInvoiceId === inv.id)) {
        return { success: false, error: `الفاتورة ${inv.invoiceNumber} مرتبطة بالفعل بشحنة أخرى` };
      }
      if (!inv.journalEntryId) return { success: false, error: 'فاتورة التصدير يجب أن تكون مرحلة بالدفاتر قبل ربطها بشحنة' };
      linkedInvoice = inv;
      // Derive the shipment's commercial figures from the actual invoice (F12.4).
      usdRevenue = inv.subtotal;
      exchangeRate = inv.exchangeRate;
      // F26: finished-goods cost is AUTO-DERIVED from the linked invoice's lines
      // (quantity + free quantity x the line unit cost = the COGS the invoice posted).
      // The user is never asked to re-enter a cost the system already knows.
      const linesOfInvoice = db.salesInvoiceLines.filter(l => l.invoiceId === inv.id);
      const derivedFromLines = linesOfInvoice.reduce(
        (s, l) => s + ((l.quantity + (l.freeQuantity || 0)) * (l.unitCost || 0)),
        0
      );
      // The line unit cost is the EGP inventory/FIFO cost — the same value the
      // invoice booked as COGS. Converting it by the invoice exchange rate a
      // second time inflated the shipment cost (10 x 70 EGP became 35,000).
      productCost = derivedFromLines > 0 ? derivedFromLines : inv.cogsTotal;
      productCostDerived = true;
    }

    if (!productCostDerived && !(productCost > 0)) {
      return { success: false, error: 'تكلفة المنتج غير محددة — اربط الشحنة بفاتورة التصدير ليتم اشتقاق التكلفة تلقائيًا من تكلفة المبيعات الفعلية' };
    }

    if (exchangeRate <= 0) return { success: false, error: 'سعر الصرف يجب أن يكون أكبر من صفر' };
    if (usdRevenue <= 0) return { success: false, error: 'إيراد التصدير بالدولار يجب أن يكون أكبر من صفر' };

    const shipmentId = generateErpId('shp');
    const shipmentNumber = nextDocNumber(erpDb.getSnapshot() as unknown as Record<string, unknown>, 'exportShipments', 'EXP-SHP', 3, 'shipmentNumber');

    const egpValue = usdRevenue * exchangeRate;
    const totalCosts = productCost + params.shippingCost + params.portCosts + params.customsCost + params.otherExportCosts;
    const netProfitEGP = egpValue - totalCosts;
    const profitMarginPercent = egpValue > 0 ? (netProfitEGP / egpValue) * 100 : 0;

    // Logistics cost journal: Dr Export Costs 6104 | Cr Accrued Expenses 2104.
    // (F12.1: NEVER credits 6101 Salaries & Wages — fixed mapping key export_costs_payable.)
    let jvId: string | undefined;
    const costTotal = params.shippingCost + params.portCosts + params.customsCost + params.otherExportCosts;
    if (costTotal > 0) {
      const exportCostAcc = AccountingEngine.getMappedAccountId('export_costs', 'acc-6104');
      const accruedAcc = AccountingEngine.getMappedAccountId('export_costs_payable', 'acc-2104');
      const jv = AccountingEngine.postJournal({
        date: params.shipmentDate,
        reference: shipmentNumber,
        description: `تكاليف شحنة تصدير ${shipmentNumber} إلى ${params.destinationPort}`,
        sourceDocumentType: 'export_shipment_costs',
        sourceDocumentId: shipmentId,
        lines: [
          jl(exportCostAcc, costTotal, 0, costTotal, 1, 'EGP', `تكاليف شحن ونولون وتخليص شحنة ${shipmentNumber}`, 'cc-export'),
          jl(accruedAcc, 0, costTotal, costTotal, 1, 'EGP', `استحقاق تكاليف شحنة تصدير ${shipmentNumber}`, 'cc-export'),
        ],
      }, guard.userId, guard.userName, params.isTest);
      if (!jv.success) return { success: false, error: jv.error };
      jvId = jv.entry?.id;
    }

    let created: ExportShipment | undefined;
    erpDb.mutate(draft => {
      created = {
        id: shipmentId,
        shipmentNumber,
        customerId: params.customerId,
        shipmentDate: params.shipmentDate,
        portOfOrigin: params.portOfOrigin,
        destinationPort: params.destinationPort,
        containerNumber: params.containerNumber,
        usdRevenue,
        exchangeRate,
        egpValue,
        productCost,
        shippingCost: params.shippingCost,
        portCosts: params.portCosts,
        customsCost: params.customsCost,
        otherExportCosts: params.otherExportCosts,
        totalCosts,
        netProfitEGP,
        profitMarginPercent,
        collectionStatus: 'pending',
        collectedUsd: 0,
        status: 'shipped',
        salesInvoiceId: params.salesInvoiceId,
        notes: params.notes,
        isTest: params.isTest,
      };
      draft.exportShipments.push(created);

      // Back-link on the invoice (SalesInvoice.exportShipmentId — additive field).
      if (linkedInvoice) {
        const inv = draft.salesInvoices.find(i => i.id === linkedInvoice!.id);
        if (inv) inv.exportShipmentId = shipmentId;
      }

      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'التصدير',
        action: 'create',
        recordId: shipmentId,
        description: `تسجيل شحنة تصدير ${shipmentNumber}${linkedInvoice ? ` مرتبطة بالفاتورة ${linkedInvoice.invoiceNumber}` : ''}: إيراد ${usdRevenue.toLocaleString('en-US')}$ بسعر صرف ${exchangeRate}، صافي ربح ${netProfitEGP.toLocaleString('ar-EG')} ج.م (هامش ${profitMarginPercent.toFixed(1)}%)`,
      });
    });

    return { success: true, shipment: created };
  }

  /**
   * 11. Record export collection (USD receipt) with FX gain/loss vs the shipment's own rate.
   * The shipment's historical exchange rate is NEVER overwritten.
   */
  public static recordExportCollection(params: {
    shipmentId: string;
    amountUsd: number;
    actualExchangeRate: number;
    bankAccountId?: string; // defaults to USD bank (bank-2)
    date: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; error?: string } {
    // RBAC: recording export collections requires 'create' on export
    const guard = AuthorizationService.enforce('export', 'create', { userId: params.userId, userName: params.userName, isTest: params.isTest });
    if (!guard.allowed) return { success: false, error: guard.error };

    const db = erpDb.getSnapshot();
    const shipment = db.exportShipments.find(s => s.id === params.shipmentId);
    if (!shipment) return { success: false, error: 'شحنة التصدير غير موجودة' };
    // The collection settles the export invoice's receivable (1106). A shipment
    // created before the invoice rule (or by an older build) has no invoice, so
    // there is nothing to settle — crediting 1106 would invent a credit balance.
    if (!shipment.salesInvoiceId) {
      return {
        success: false,
        error:
          `لا يمكن تحصيل الشحنة ${shipment.shipmentNumber}: مفيش فاتورة تصدير مرتبطة بيها. ` +
          'اربط الشحنة بفاتورة تصدير مرحّلة الأول — التحصيل بيسدّد مديونية الفاتورة (1106)، ومفيش مديونية من غير فاتورة.',
      };
    }
    const linkedInvoice = db.salesInvoices.find(i => i.id === shipment.salesInvoiceId);
    if (!linkedInvoice || linkedInvoice.status !== 'posted') {
      return {
        success: false,
        error:
          `لا يمكن تحصيل الشحنة ${shipment.shipmentNumber}: الفاتورة المرتبطة بيها غير موجودة أو غير مرحّلة. ` +
          'راجع فاتورة التصدير قبل تسجيل التحصيل.',
      };
    }
    if (params.amountUsd <= 0) return { success: false, error: 'مبلغ التحصيل يجب أن يكون أكبر من صفر' };
    if (params.actualExchangeRate <= 0) return { success: false, error: 'سعر الصرف الفعلي يجب أن يكون أكبر من صفر' };

    const remainingUsd = shipment.usdRevenue - shipment.collectedUsd;
    if (params.amountUsd > remainingUsd + 0.0001) {
      return { success: false, error: `مبلغ التحصيل (${params.amountUsd}$) يتجاوز المتبقي على الشحنة (${remainingUsd}$)` };
    }

    const collectedEGP = params.amountUsd * params.actualExchangeRate;
    const bookedEGP = params.amountUsd * shipment.exchangeRate; // at the shipment's own historical rate
    const fxDifference = collectedEGP - bookedEGP; // positive = gain, negative = loss

    const bank = params.bankAccountId
      ? db.bankAccounts.find(b => b.id === params.bankAccountId)
      : db.bankAccounts.find(b => b.currency === 'USD');
    if (!bank) return { success: false, error: 'لا يوجد حساب بنكي بالدولار مسجل' };

    const bankAcc = bank.glAccountId;
    const recvAcc = AccountingEngine.getMappedAccountId('customer_receivable_export', 'acc-1106');

    const lines: JLine[] = [
      jl(bankAcc, collectedEGP, 0, collectedEGP, params.actualExchangeRate, 'EGP', `تحصيل شحنة ${shipment.shipmentNumber} بمبلغ ${params.amountUsd}$ بسعر ${params.actualExchangeRate}`),
      jl(recvAcc, 0, bookedEGP, bookedEGP, shipment.exchangeRate, 'EGP', `تسوية مديونية عميل التصدير بسعر الشحنة التاريخي (${shipment.exchangeRate})`),
    ];

    if (Math.abs(fxDifference) > 0.01) {
      const fxAcc = AccountingEngine.getMappedAccountId(fxDifference > 0 ? 'fx_gain' : 'fx_loss', fxDifference > 0 ? 'acc-4105' : 'acc-7101');
      lines.push(
        fxDifference > 0
          ? jl(fxAcc, 0, fxDifference, fxDifference, params.actualExchangeRate, 'EGP', `أرباح فروق صرف تحصيل ${shipment.shipmentNumber}`)
          : jl(fxAcc, Math.abs(fxDifference), 0, Math.abs(fxDifference), params.actualExchangeRate, 'EGP', `خسائر فروق صرف تحصيل ${shipment.shipmentNumber}`)
      );
    }

    const jv = AccountingEngine.postJournal({
      date: params.date,
      reference: `EXP-COL-${shipment.shipmentNumber}`,
      description: `تحصيل شحنة تصدير ${shipment.shipmentNumber} - فروق صرف ${fxDifference >= 0 ? 'ربح' : 'خسارة'} ${Math.abs(fxDifference).toFixed(2)} ج.م`,
      sourceDocumentType: 'export_collection',
      sourceDocumentId: shipment.id,
      lines,
    }, guard.userId, guard.userName, params.isTest);
    if (!jv.success) return { success: false, error: jv.error };

    erpDb.mutate(draft => {
      const shp = draft.exportShipments.find(s => s.id === params.shipmentId);
      if (shp) {
        shp.collectedUsd += params.amountUsd;
        shp.collectionStatus = shp.collectedUsd >= shp.usdRevenue - 0.0001
          ? 'collected'
          : (shp.collectedUsd > 0 ? 'partially_collected' : 'pending');
      }

      const bankAcct = draft.bankAccounts.find(b => b.id === bank.id);
      if (bankAcct) bankAcct.currentBalance += params.amountUsd; // USD balance

      // F12.6: the collection credits export receivable 1106 (booked at the shipment's
      // historical rate) — the export customer's denormalized balance must fall by the
      // same economic amount it accrued, keeping the card synchronized with the GL.
      const cust = draft.customers.find(c => c.id === shipment.customerId);
      if (cust) {
        cust.currentBalance = (cust.currentBalance || 0) - (cust.currency === 'USD' ? params.amountUsd : bookedEGP);
      }

      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'التصدير - التحصيلات',
        action: 'post',
        recordId: shipment.id,
        description: `تحصيل ${params.amountUsd}$ من شحنة ${shipment.shipmentNumber} بسعر ${params.actualExchangeRate} - فرق صرف ${fxDifference >= 0 ? 'ربح' : 'خسارة'} ${Math.abs(fxDifference).toFixed(2)} ج.م`,
      });
    });

    return { success: true };
  }

  /**
   * 12. Treasury cash transaction with GL posting (receipt / payment / transfer / advance custody).
   */
  public static recordTreasuryTransaction(params: {
    type: TreasuryTransaction['type'];
    amount: number;
    date: string;
    description: string;
    glAccountId: string; // counterparty GL account (revenue/expense/receivable...)
    targetGlAccountId?: string; // for cash_transfer: the second treasury/bank account
    partyName?: string;
    /** YZ-62 — عملة السند: تحدد خزينة الجنيه (1101) أو خزينة الدولار (1117). */
    currency?: 'EGP' | 'USD';
    /** YZ-62 — سعر الصرف المعلن على السند (إجباري للسند بالدولار). */
    exchangeRate?: number;
    /** YZ-53: صرف أكبر من رصيد الخزينة — يحتاج اعتماد + سبب مكتوب. */
    allowOverdraft?: boolean;
    overdraftReason?: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; transaction?: TreasuryTransaction; overdraftWarning?: string; error?: string } {
    const guard = AuthorizationService.enforce('treasury', 'create', { userId: params.userId, userName: params.userName, isTest: params.isTest });
    if (!guard.allowed) return { success: false, error: guard.error };
    const db = erpDb.getSnapshot();
    if (Number(params.amount) <= 0) return { success: false, error: 'المبلغ يجب أن يكون أكبر من صفر' };

    // YZ-62 — كل عملة في خزينتها. سند الدولار لا يلمس خزينة الجنيه، ولو مفيش
    // خزينة بالعملة دي النظام يرفض ويقول أنشئها الأول.
    const voucherCurrency: 'EGP' | 'USD' = params.currency === 'USD' ? 'USD' : 'EGP';
    const voucherRate = voucherCurrency === 'USD' ? Number(params.exchangeRate) : 1;
    if (voucherCurrency === 'USD' && !(voucherRate > 0)) {
      return { success: false, error: 'سند بعملة الدولار يتطلب سعر الصرف المعلن على السند — لا يُرحَّل دولار بسعر غير محدد' };
    }
    const cashRoute = AccountingEngine.cashAccountForCurrency(voucherCurrency);
    if (cashRoute.error) return { success: false, error: cashRoute.error };
    const cashAcc = cashRoute.accountId!;
    const targetAcc = db.accounts.find(a => a.id === params.glAccountId);
    if (!targetAcc) return { success: false, error: 'الحساب المحاسبي المحدد غير موجود بدليل الحسابات' };
    if (targetAcc.isHeader) return { success: false, error: 'لا يمكن الترحيل على حساب رئيسي تجميعي' };

    const countId = generateErpId('ctx');
    const receiptNumber = nextDocNumber(erpDb.getSnapshot() as unknown as Record<string, unknown>, 'treasuryTransactions', 'CSH', 4, 'receiptNumber');

    const isReceipt = params.type === 'cash_receipt';
    const isTransfer = params.type === 'cash_transfer';
    const amt = Number(params.amount);
    // The GL carries the EGP book value; the document keeps its own currency.
    const amtEGP = Math.round(amt * voucherRate * 100) / 100;

    // YZ-62: a transfer between two cash boxes of DIFFERENT currencies is not a
    // single-currency transfer — it is a sale of one currency for another. Use a
    // payment voucher out of the USD box plus a receipt voucher in the other box,
    // both at the documented rate.
    if (isTransfer && voucherCurrency === 'USD') {
      return {
        success: false,
        error: 'التحويل بين الخزائن يكون بين حسابين بنفس العملة — لتحويل الدولار: سند صرف من خزينة الدولار ثم سند قبض في الخزينة الأخرى بنفس سعر الصرف',
      };
    }

    // YZ-53 (تقرير الاختبار 2026-12-06): نفس قاعدة البنوك بالظبط — الافتراضي
    // رفض صرف/تحويل أكبر من رصيد الخزينة، والسحب على المكشوف يحتاج صلاحية
    // اعتماد على الخزينة + سبب مكتوب + سجل تدقيق.
    let overdraftWarning: string | undefined;
    let overdraftApprovedBy: string | undefined;
    if (!isReceipt) {
      const sourceAccId = isTransfer ? params.glAccountId : cashAcc;
      const sourceAcc = db.accounts.find(a => a.id === sourceAccId);
      if (sourceAcc) {
        const available = sourceAcc.currentBalance || 0;
        const resultingBalance = available - amtEGP;
        if (resultingBalance < 0) {
          if (!params.allowOverdraft) {
            return {
              success: false,
              error: `رصيد "${sourceAcc.nameAr}" هو ${available.toLocaleString('ar-EG')} ج.م ولا يكفي لصرف ${amtEGP.toLocaleString('ar-EG')} ج.م — الحركة هتخلّي الرصيد ${resultingBalance.toLocaleString('ar-EG')}. قلّل المبلغ، أو سجّل الإيداع/التحصيل الأول، أو فعّل «سحب على المكشوف» بسبب مكتوب لو ليك صلاحية الاعتماد.`,
            };
          }
          const overGuard = AuthorizationService.enforce('treasury', 'approve', { userId: params.userId, userName: params.userName, isTest: params.isTest });
          if (!overGuard.allowed) {
            return { success: false, error: `السحب على المكشوف من الخزينة يحتاج صلاحية «اعتماد» على الخزينة — ${overGuard.error || ''}`.trim() };
          }
          const reason = (params.overdraftReason || '').trim();
          if (!reason) {
            return { success: false, error: 'السحب على المكشوف يتطلب سببًا مكتوبًا يتسجل في سجل التدقيق' };
          }
          overdraftApprovedBy = overGuard.userName || params.userName || 'غير معروف';
          overdraftWarning = `تنبيه: رصيد "${sourceAcc.nameAr}" بقى سالب (${resultingBalance.toLocaleString('ar-EG')} ج.م) بسحب على المكشوف معتمد من ${overdraftApprovedBy} — السبب: ${reason}`;
        }
      }
    }

    // QA-30: the treasury counterparty must come from the appropriate EXISTING
    // source — never invented and never left blank. When the caller did not
    // name a party, resolve it from the mapped counterparty GL account (the
    // receivables/payables/control accounts that ARE the party), falling back
    // to the account's own Arabic name.
    let partyName = params.partyName?.trim() || '';
    if (!partyName && !isTransfer) {
      const recvIds = new Set(Object.entries(db.accountMappings || {})
        .filter(([, accId]) => ['acc-1105', 'acc-1106', 'acc-1107', 'acc-1110'].includes(accId))
        .map(([, accId]) => accId));
      if (recvIds.has(params.glAccountId)) {
        partyName = isReceipt ? 'تحصيل من عملاء (حساب تحكم)' : 'عهدة/توزيع على عملاء (حساب تحكم)';
      } else {
        partyName = targetAcc.nameAr;
      }
    } else if (!partyName && isTransfer) {
      partyName = targetAcc.nameAr;
    }

    const lines: JLine[] = [];
    if (isTransfer) {
      const targetAcc2 = params.targetGlAccountId ? db.accounts.find(a => a.id === params.targetGlAccountId) : undefined;
      if (!targetAcc2) return { success: false, error: 'الحساب الوجهة للتحويل النقدي غير موجود' };
      if (targetAcc2.isHeader) return { success: false, error: 'لا يمكن التحويل إلى حساب رئيسي تجميعي' };
      // Cash moves from source account (glAccountId) to destination (targetGlAccountId)
      lines.push(jl(params.targetGlAccountId!, amtEGP, 0, amt, voucherRate, voucherCurrency, `تحويل نقدي: ${params.description}`));
      lines.push(jl(params.glAccountId, 0, amtEGP, amt, voucherRate, voucherCurrency, `تحويل نقدي: ${params.description}`));
    } else if (isReceipt) {
      lines.push(jl(cashAcc, amtEGP, 0, amt, voucherRate, voucherCurrency, `توريد نقدية: ${params.description}`));
      lines.push(jl(params.glAccountId, 0, amtEGP, amt, voucherRate, voucherCurrency, `${params.description}${partyName ? ` (${partyName})` : ''}`));
    } else {
      // cash_payment & advance_custody: expense/asset debit, cash credit
      lines.push(jl(params.glAccountId, amtEGP, 0, amt, voucherRate, voucherCurrency, `${params.description}${partyName ? ` (${partyName})` : ''}`));
      lines.push(jl(cashAcc, 0, amtEGP, amt, voucherRate, voucherCurrency, `صرف نقدية: ${params.description}`));
    }

    const jv = AccountingEngine.postJournal({
      date: params.date,
      reference: receiptNumber,
      description: `حركة خزينة نقدية ${receiptNumber} - ${params.description}`,
      sourceDocumentType: 'treasury_transaction',
      sourceDocumentId: countId,
      lines,
    }, params.userId, params.userName, params.isTest);
    if (!jv.success) return { success: false, error: jv.error };

    let created: TreasuryTransaction | undefined;
    erpDb.mutate(draft => {
      created = {
        id: countId,
        receiptNumber,
        type: params.type,
        amount: amtEGP,
        currency: voucherCurrency,
        exchangeRate: voucherRate,
        partyName: partyName || undefined,
        date: params.date,
        description: params.description,
        glAccountId: params.glAccountId,
        documentType: params.type,
        journalEntryId: jv.entry?.id,
        isTest: params.isTest,
      };
      draft.treasuryTransactions.push(created);

      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: params.userId || 'usr-admin',
        userName: params.userName || 'محاسب الخزينة',
        module: 'إدارة الخزينة',
        action: 'create',
        recordId: countId,
        description: `تسجيل حركة خزينة ${receiptNumber} (${params.type}) بمبلغ ${amt.toLocaleString('ar-EG')} ${voucherCurrency}`
          + (voucherCurrency === 'USD' ? ` بسعر ${voucherRate} = ${amtEGP.toLocaleString('ar-EG')} ج.م` : ' ج.م')
          + (overdraftApprovedBy ? ` — سحب على المكشوف معتمد من ${overdraftApprovedBy}، السبب: ${(params.overdraftReason || '').trim()}` : ''),
      });
    });

    return { success: true, transaction: created, overdraftWarning };
  }

  /**
   * 13. Bank transaction with GL posting against the bank's own GL account.
   */
  public static recordBankTransaction(params: {
    bankAccountId: string;
    type: BankTransaction['type'];
    amount: number;
    date: string;
    reference: string;
    description: string;
    counterGlAccountId: string; // where the money goes to / comes from
    targetBankAccountId?: string; // for transfers
    /** YZ-53: سحب أكبر من الرصيد — يحتاج اعتماد + سبب مكتوب. */
    allowOverdraft?: boolean;
    overdraftReason?: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; transaction?: BankTransaction; overdraftWarning?: string; error?: string } {
    const guard = AuthorizationService.enforce('banks', 'create', { userId: params.userId, userName: params.userName, isTest: params.isTest });
    if (!guard.allowed) return { success: false, error: guard.error };
    const db = erpDb.getSnapshot();
    const bank = db.bankAccounts.find(b => b.id === params.bankAccountId);
    if (!bank) return { success: false, error: 'الحساب البنكي غير موجود' };
    const bankGl = db.accounts.find(a => a.id === bank.glAccountId);
    if (!bankGl) return { success: false, error: 'الحساب المحاسبي للبنك غير موجود بدليل الحسابات' };
    const counterAcc = params.counterGlAccountId ? db.accounts.find(a => a.id === params.counterGlAccountId) : undefined;
    if (!params.counterGlAccountId) return { success: false, error: 'الحساب المحاسبي المقابل مطلوب — اختر الحساب اللي الفلوس جاية منه أو رايحة له' };
    if (!counterAcc) return { success: false, error: 'الحساب المقابل غير موجود بدليل الحسابات' };
    if (Number(params.amount) <= 0) return { success: false, error: 'المبلغ يجب أن يكون أكبر من صفر' };

    // YZ-53 (تقرير الاختبار 2026-12-06): شاشة البنوك كانت بتسمح بسحب أكبر من
    // الرصيد (سحب 100 من بنك رصيده 0) وتطلّع الرصيد سالب، بينما نفس العملية
    // مرفوضة من سند الصرف. بقى السلوك واحد: الافتراضي رفض، والسحب على المكشوف
    // يحتاج صلاحية اعتماد على البنوك + سبب مكتوب + سجل تدقيق.
    let overdraftWarning: string | undefined;
    let overdraftApprovedBy: string | undefined;
    if (params.type === 'withdrawal' || params.type === 'bank_fee' || params.type === 'transfer') {
      const resultingBalance = bank.currentBalance - Number(params.amount);
      if (resultingBalance < 0) {
        const bankLabel = bank.bankName || bank.accountNumber || bank.id;
        const label = `رصيد الحساب البنكي "${bankLabel}"`;
        if (!params.allowOverdraft) {
          return {
            success: false,
            error: `${label} هو ${bank.currentBalance.toLocaleString('ar-EG')} ${bank.currency} ولا يكفي لسحب ${Number(params.amount).toLocaleString('ar-EG')} — الحركة هتخلّي الرصيد ${resultingBalance.toLocaleString('ar-EG')}. قلّل المبلغ، أو سجّل الإيداع الأول، أو فعّل «سحب على المكشوف» بسبب مكتوب لو ليك صلاحية الاعتماد.`,
          };
        }
        const overGuard = AuthorizationService.enforce('banks', 'approve', { userId: params.userId, userName: params.userName, isTest: params.isTest });
        if (!overGuard.allowed) {
          return { success: false, error: `السحب على المكشوف يحتاج صلاحية «اعتماد» على البنوك — ${overGuard.error || ''}`.trim() };
        }
        const reason = (params.overdraftReason || '').trim();
        if (!reason) {
          return { success: false, error: 'السحب على المكشوف يتطلب سببًا مكتوبًا يتسجل في سجل التدقيق' };
        }
        overdraftApprovedBy = overGuard.userName || params.userName || 'غير معروف';
        overdraftWarning = `تنبيه: رصيد الحساب البنكي "${bankLabel}" بقى سالب (${resultingBalance.toLocaleString('ar-EG')} ${bank.currency}) بسحب على المكشوف معتمد من ${overdraftApprovedBy} — السبب: ${reason}`;
      }
    }

    const txId = generateErpId('btx');
    const txNumber = nextDocNumber(erpDb.getSnapshot() as unknown as Record<string, unknown>, 'bankTransactions', 'BNK', 5, 'transactionNumber');
    const amt = Number(params.amount);

    const lines: JLine[] = [];
    if (params.type === 'deposit') {
      lines.push(jl(bank.glAccountId, amt, 0, amt, 1, 'EGP', `إيداع بنكي: ${params.description}`));
      lines.push(jl(params.counterGlAccountId, 0, amt, amt, 1, 'EGP', params.description));
    } else if (params.type === 'withdrawal' || params.type === 'bank_fee') {
      lines.push(jl(params.counterGlAccountId, amt, 0, amt, 1, 'EGP', params.description));
      lines.push(jl(bank.glAccountId, 0, amt, amt, 1, 'EGP', params.type === 'bank_fee' ? `عمولة بنكية: ${params.description}` : `سحب بنكي: ${params.description}`));
    } else if (params.type === 'transfer') {
      const targetBank = params.targetBankAccountId ? db.bankAccounts.find(b => b.id === params.targetBankAccountId) : undefined;
      if (!targetBank) return { success: false, error: 'الحساب البنكي الوجهة للتحويل غير موجود' };
      lines.push(jl(targetBank.glAccountId, amt, 0, amt, 1, 'EGP', `تحويل بنكي وارد: ${params.description}`));
      lines.push(jl(bank.glAccountId, 0, amt, amt, 1, 'EGP', `تحويل بنكي صادر: ${params.description}`));
    }

    const jv = AccountingEngine.postJournal({
      date: params.date,
      reference: params.reference || txNumber,
      description: `حركة بنكية ${txNumber} - ${params.description}`,
      sourceDocumentType: 'bank_transaction',
      sourceDocumentId: txId,
      lines,
    }, params.userId, params.userName, params.isTest);
    if (!jv.success) return { success: false, error: jv.error };

    let created: BankTransaction | undefined;
    erpDb.mutate(draft => {
      created = {
        id: txId,
        transactionNumber: txNumber,
        bankAccountId: params.bankAccountId,
        type: params.type,
        amount: amt,
        currency: bank.currency,
        date: params.date,
        reference: params.reference,
        description: params.description,
        journalEntryId: jv.entry?.id,
        isTest: params.isTest,
      };
      draft.bankTransactions.push(created);

      // Update bank book balance.
      // Bug found while working on YZ-11 (not one of the named 34 items, but
      // severe enough to fix immediately rather than leave): a 'transfer'
      // used to INCREASE the SOURCE bank's own currentBalance here, treating
      // it exactly like a deposit, while the target bank was ALSO increased
      // a few lines below — so every bank-to-bank transfer fabricated a
      // duplicate of the transferred amount out of nothing in the bank
      // sub-ledger specifically. The GL journal lines above were always
      // correct (debit target / credit source); only this separate
      // bankAccounts[].currentBalance tracker had the bug. A transfer must
      // decrease the source, same as a withdrawal.
      const b = draft.bankAccounts.find(x => x.id === params.bankAccountId);
      if (b) {
        if (params.type === 'deposit') b.currentBalance += amt;
        else b.currentBalance -= amt; // withdrawal, bank_fee, or transfer (source side)
      }
      if (params.type === 'transfer' && params.targetBankAccountId) {
        const tb = draft.bankAccounts.find(x => x.id === params.targetBankAccountId);
        if (tb) tb.currentBalance += amt;
      }

      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: params.userId || 'usr-admin',
        userName: params.userName || 'محاسب البنوك',
        module: 'إدارة البنوك',
        action: 'create',
        recordId: txId,
        description: `تسجيل حركة بنكية ${txNumber} (${params.type}) بمبلغ ${amt.toLocaleString('ar-EG')} على ${bank.bankName}`
          + (overdraftApprovedBy ? ` — سحب على المكشوف معتمد من ${overdraftApprovedBy}، السبب: ${(params.overdraftReason || '').trim()}` : ''),
      });
    });

    return { success: true, transaction: created, overdraftWarning };
  }

  /**
   * 14. Cheque status change — ONE coherent accounting lifecycle (F8/F9).
   * Recognition (settling the trade balance into the cheques account) happens EXACTLY
   * once per cheque and is tracked by Cheque.receiptJournalId:
   *  - incoming recognition:  Dr 1104 Cheques under collection | Cr 1105/1106 receivable
   *                           (+ customer.currentBalance -= amount)
   *      PATH A (recordCustomerPayment) posts it at payment time and stamps the id here;
   *      PATH B (registerCheque) posts it at registration; legacy cheques get it posted
   *      lazily on their first transition (ensureRecognition).
   *  - outgoing recognition:  Dr 2101 supplier payable | Cr 2102 Cheques payable
   *                           (+ supplier.currentBalance -= amount)
   * Transition journals (posted only when legal — enforced state machine):
   *  - received -> under_collection: recognition if missing, otherwise state change only
   *    (the 1104 debit already exists — never double-post the receivable).
   *  - -> collected (incoming): recognition if missing, then Dr Bank | Cr 1104.
   *  - -> paid (outgoing): recognition if missing, then Dr 2102 | Cr Bank.
   *  - -> bounced/returned: reverse ONLY the recognition that was actually posted
   *    (Dr receivable | Cr 1104 and restore customer balance; Dr 2102 | Cr 2101 and
   *    restore supplier balance). If nothing was ever recognized → status change only,
   *    so 1104/2102 can never be corrupted by a fabricated reversal.
   */
  public static updateChequeStatus(params: {
    chequeId: string;
    newStatus: ChequeStatus;
    date: string;
    /** YZ-50: the bank account the cheque was collected in / paid from. */
    bankAccountId?: string;
    reason?: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; error?: string } {
    // RBAC: cheque lifecycle transitions require 'post' on cheques (finance)
    const guard = AuthorizationService.enforce('cheques', 'post', { userId: params.userId, userName: params.userName, isTest: params.isTest });
    if (!guard.allowed) return { success: false, error: guard.error };

    const db = erpDb.getSnapshot();
    const cheque = db.cheques.find(c => c.id === params.chequeId);
    if (!cheque) return { success: false, error: 'الشيك غير موجود' };
    if (cheque.status === params.newStatus) return { success: false, error: 'الشيك موجود بهذه الحالة بالفعل' };

    // Party validation
    if (cheque.partyType === 'customer') {
      if (!db.customers.find(c => c.id === cheque.partyId)) return { success: false, error: 'عميل الشيك غير مسجل' };
    } else {
      if (!db.suppliers.find(s => s.id === cheque.partyId)) return { success: false, error: 'مورد الشيك غير مسجل' };
    }

    // F9: enforced state machine — invalid transitions are rejected up front.
    const ALLOWED_TRANSITIONS: Record<ChequeStatus, ChequeStatus[]> = {
      received: ['under_collection', 'collected', 'bounced', 'returned'],
      under_collection: ['collected', 'bounced', 'returned'],
      collected: [],
      endorsed: [],
      issued: ['paid', 'bounced', 'returned'],
      due: ['paid', 'bounced', 'returned'],
      paid: [],
      bounced: [],
      returned: [],
      // YZ-54: a cancelled cheque is terminal — it is reopened by re-registering
      // the cheque, never by moving the cancelled record forward.
      cancelled: [],
    };
    const allowedNext = ALLOWED_TRANSITIONS[cheque.status] || [];
    if (!allowedNext.includes(params.newStatus)) {
      return {
        success: false,
        error: `انتقال غير صالح للشيك: من (${cheque.status}) إلى (${params.newStatus}). الحالات المسموحة بعد الحالة الحالية: ${allowedNext.length ? allowedNext.join('، ') : 'لا يوجد (الشيك في حالة نهائية)'}`
      };
    }

    // YZ-50 (تقرير الاختبار 2026-12-06): البنك اللي الشيك اتحصّل فيه بقى اختيار
    // المستخدم. قبل كده كان بياخد أول حساب من نفس العملة بصمت، فمفيش طريقة
    // تتأكد إن التحصيل اتسجل على الحساب الصح — وخصوصًا حساب الدولار.
    const bank = params.bankAccountId
      ? db.bankAccounts.find(b => b.id === params.bankAccountId)
      : (cheque.currency === 'USD'
        ? (db.bankAccounts.find(b => b.currency === 'USD') || db.bankAccounts.find(b => b.currency === 'EGP') || db.bankAccounts[0])
        : (db.bankAccounts.find(b => b.currency === 'EGP') || db.bankAccounts[0]));
    if (params.bankAccountId && !bank) {
      return { success: false, error: 'الحساب البنكي المختار غير موجود' };
    }
    if (bank && cheque.currency === 'USD' && bank.currency !== 'USD') {
      return {
        success: false,
        error: `الشيك بالدولار: لازم يتحصّل على حساب بنكي بالدولار، والحساب المختار (${bank.bankName || bank.accountNumber || bank.id}) بالجنيه. اختار حساب دولار أو أنشئ واحد من شاشة البنوك.`,
      };
    }
    if (cheque.currency === 'USD' && (params.newStatus === 'collected' || params.newStatus === 'paid') && !db.bankAccounts.some(b => b.currency === 'USD')) {
      return { success: false, error: 'مفيش حساب بنكي بالدولار مسجّل: أنشئ حساب دولار من شاشة البنوك الأول وبعدين سجّل تحصيل الشيك.' };
    }
    const underCollAcc = AccountingEngine.getMappedAccountId('cheques_under_collection', 'acc-1104');
    const payableAcc = AccountingEngine.getMappedAccountId('cheques_payable', 'acc-2102');
    const recvAcc = AccountingEngine.getMappedAccountId(
      cheque.partyType === 'customer' && db.customers.find(c => c.id === cheque.partyId)?.currency === 'USD' ? 'customer_receivable_export' : 'customer_receivable_local',
      'acc-1105'
    );
    const supAcc = AccountingEngine.getMappedAccountId('supplier_payable', 'acc-2101');
    const bankAcc = bank?.glAccountId || AccountingEngine.getMappedAccountId('bank_egp', 'acc-1102');
    // F24: the bounce journal must IDENTIFY the exact customer (or supplier) the
    // receivable/AP effect is posted against — never a generic revenue account.
    const partyName = cheque.partyType === 'customer'
      ? (db.customers.find(c => c.id === cheque.partyId)?.name || '')
      : (db.suppliers.find(s => s.id === cheque.partyId)?.name || '');

    const isBounce = params.newStatus === 'bounced' || params.newStatus === 'returned';
    const needsRecognition = !cheque.receiptJournalId;

    // F-CHQ-FX — every journal below must move GL by the cheque's EGP value.
    // The recognition rate is the one stamped on the cheque (PATH A: the
    // payment's rate; PATH B: the registration rate), so a later collection or
    // bounce reverses EXACTLY what was posted — no FX noise, no rate 1.
    // Legacy USD cheques recorded before the rate existed fall back to the
    // company's current rate and SAY SO in the line, so nothing is invented.
    const chequeRate = cheque.currency === 'USD'
      ? (Number(cheque.exchangeRate) > 0 ? Number(cheque.exchangeRate) : Number(db.company?.currentUsdExchangeRate) || 1)
      : 1;
    const rateNote = cheque.currency === 'USD'
      ? (Number(cheque.exchangeRate) > 0 ? ` بسعر ${chequeRate}` : ` بسعر الشركة الحالي ${chequeRate} (شيك قديم بلا سعر موثق)`) 
      : '';
    const egp = cheque.amount * chequeRate;

    // Journal plan: optional recognition first, then the transition journal (if any).
    const plan: Array<{ description: string; reference: string; lines: JLine[]; isRecognition: boolean }> = [];

    if (cheque.type === 'incoming') {
      if (isBounce) {
        if (!needsRecognition) {
          plan.push({
            description: `ارتجاع شيك وارد رقم ${cheque.chequeNumber} من العميل ${partyName} - عكس الاعتراف بالأصلية (${cheque.receiptJournalId || ''})`,
            reference: `CHQ-${params.newStatus}-${cheque.chequeNumber}`,
            isRecognition: false,
            lines: [
              jl(recvAcc, egp, 0, cheque.amount, chequeRate, cheque.currency, `إعادة تحميل العميل ${partyName} بمديونية شيك مرتد ${cheque.chequeNumber}${rateNote}`),
              jl(underCollAcc, 0, egp, cheque.amount, chequeRate, cheque.currency, `عكس أوراق قبض شيك مرتد ${cheque.chequeNumber}${rateNote}`),
            ],
          });
        }
        // Not recognized yet → nothing to reverse: status change only (never fabricate an adjustment).
      } else if (params.newStatus === 'under_collection') {
        if (needsRecognition) {
          plan.push({
            description: `شيك وارد تحت التحصيل رقم ${cheque.chequeNumber} - الاعتراف بالتحصيل وخصم مديونية العميل`,
            reference: `CHQ-${params.newStatus}-${cheque.chequeNumber}`,
            isRecognition: true,
            lines: [
              jl(underCollAcc, egp, 0, cheque.amount, chequeRate, cheque.currency, `شيك وارد تحت التحصيل رقم ${cheque.chequeNumber}${rateNote}`),
              jl(recvAcc, 0, egp, cheque.amount, chequeRate, cheque.currency, `تحويل مديونية العميل لشيك تحت التحصيل ${cheque.chequeNumber}${rateNote}`),
            ],
          });
        }
        // Already recognized at received → state change only (never double-post 1104/1105).
      } else if (params.newStatus === 'collected') {
        if (needsRecognition) {
          plan.push({
            description: `تحصيل شيك وارد رقم ${cheque.chequeNumber} - الاعتراف الأصلي وخصم مديونية العميل`,
            reference: `CHQ-REC-${cheque.chequeNumber}`,
            isRecognition: true,
            lines: [
              jl(underCollAcc, egp, 0, cheque.amount, chequeRate, cheque.currency, `شيك وارد تحت التحصيل رقم ${cheque.chequeNumber}${rateNote}`),
              jl(recvAcc, 0, egp, cheque.amount, chequeRate, cheque.currency, `تحويل مديونية العميل لشيك تحت التحصيل ${cheque.chequeNumber}${rateNote}`),
            ],
          });
        }
        plan.push({
          description: `تحصيل شيك وارد رقم ${cheque.chequeNumber} وإيداعه بالبنك`,
          reference: `CHQ-${params.newStatus}-${cheque.chequeNumber}`,
          isRecognition: false,
          lines: [
            jl(bankAcc, egp, 0, cheque.amount, chequeRate, cheque.currency, `تحصيل شيك رقم ${cheque.chequeNumber} وإيداعه بالبنك${rateNote}`),
            jl(underCollAcc, 0, egp, cheque.amount, chequeRate, cheque.currency, `تسوية أوراق قبض محصلة ${cheque.chequeNumber}${rateNote}`),
          ],
        });
      }
    } else {
      // Outgoing (payable) cheque
      if (isBounce) {
        if (!needsRecognition) {
          plan.push({
            description: `ارتجاع شيك صادر رقم ${cheque.chequeNumber} للمورد ${partyName} - عكس الاعتراف بالأصلية (${cheque.receiptJournalId || ''})`,
            reference: `CHQ-${params.newStatus}-${cheque.chequeNumber}`,
            isRecognition: false,
            lines: [
              jl(payableAcc, egp, 0, cheque.amount, chequeRate, cheque.currency, `إلغاء ورقة دفع شيك مرتد ${cheque.chequeNumber}${rateNote}`),
              jl(supAcc, 0, egp, cheque.amount, chequeRate, cheque.currency, `إعادة تحميل المورد ${partyName} بمستحقات شيك مرتد ${cheque.chequeNumber}${rateNote}`),
            ],
          });
        }
      } else if (params.newStatus === 'paid') {
        if (needsRecognition) {
          plan.push({
            description: `صرف شيك صادر رقم ${cheque.chequeNumber} - الاعتراف الأصلي بورقة الدفع`,
            reference: `CHQ-REC-${cheque.chequeNumber}`,
            isRecognition: true,
            lines: [
              jl(supAcc, egp, 0, cheque.amount, chequeRate, cheque.currency, `اعتراف بورقة دفع للمورد ${cheque.chequeNumber}${rateNote}`),
              jl(payableAcc, 0, egp, cheque.amount, chequeRate, cheque.currency, `تسجيل أوراق دفع شيك صادر ${cheque.chequeNumber}${rateNote}`),
            ],
          });
        }
        plan.push({
          description: `صرف شيك صادر رقم ${cheque.chequeNumber} من البنك`,
          reference: `CHQ-${params.newStatus}-${cheque.chequeNumber}`,
          isRecognition: false,
          lines: [
            jl(payableAcc, egp, 0, cheque.amount, chequeRate, cheque.currency, `صرف شيك صادر رقم ${cheque.chequeNumber}${rateNote}`),
            jl(bankAcc, 0, egp, cheque.amount, chequeRate, cheque.currency, `خصم شيك صادر ${cheque.chequeNumber} من البنك${rateNote}`),
          ],
        });
      }
    }

    // Post the plan (all-or-nothing: recognition posts first; a failure aborts before
    // any status change, and both journals share the same date/period result).
    let lastJvId: string | undefined;
    let recognitionJvId = cheque.receiptJournalId;
    let balanceDelta = 0; // applied to the party's currentBalance
    for (const step of plan) {
      const jv = AccountingEngine.postJournal({
        date: params.date,
        reference: step.reference,
        description: step.description,
        sourceDocumentType: step.isRecognition ? 'cheque_recognition' : 'cheque_status_change',
        sourceDocumentId: cheque.id,
        lines: step.lines,
      }, params.userId, params.userName, params.isTest);
      if (!jv.success) return { success: false, error: jv.error };
      lastJvId = jv.entry?.id;
      if (step.isRecognition) {
        recognitionJvId = jv.entry?.id;
        balanceDelta -= cheque.amount; // settle the trade balance exactly once
      }
      if (isBounce && !step.isRecognition) {
        balanceDelta += cheque.amount; // restore what recognition deducted
      }
    }

    erpDb.mutate(draft => {
      const c = draft.cheques.find(x => x.id === params.chequeId);
      if (c) {
        c.status = params.newStatus;
        c.statusDate = params.date;
        if (lastJvId) c.journalEntryId = lastJvId;
        if (recognitionJvId) c.receiptJournalId = recognitionJvId;
        // YZ-50: stamp the bank the money actually landed in / left from.
        if (bank && (params.newStatus === 'collected' || params.newStatus === 'paid')) {
          c.bankAccountId = bank.id;
        }
      }

      // Keep denormalized party balances synchronized with the GL (never diverge).
      if (balanceDelta !== 0) {
        if (cheque.partyType === 'customer') {
          const cust = draft.customers.find(x => x.id === cheque.partyId);
          if (cust) cust.currentBalance = (cust.currentBalance || 0) + balanceDelta;
        } else {
          const sup = draft.suppliers.find(x => x.id === cheque.partyId);
          if (sup) sup.currentBalance = (sup.currentBalance || 0) + balanceDelta;
        }
      }

      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'إدارة الشيكات',
        action: 'edit',
        recordId: cheque.id,
        description: `تحديث حالة الشيك ${cheque.chequeNumber} إلى: ${params.newStatus}${plan.length ? ` مع ترحيل ${plan.length} قيد محاسبي` : ' (بدون قيد - لم يسبق الاعتراف بالأصلية)'}${balanceDelta !== 0 ? ` وتحديث رصيد الطرف بـ ${balanceDelta}` : ''}`,
      });
    });

    return { success: true };
  }

  /**
   * 15. Register a standalone incoming/outgoing cheque (manual registration).
   */
  public static registerCheque(params: {
    type: 'incoming' | 'outgoing';
    partyId: string;
    chequeNumber: string;
    bankName: string;
    /** Branch of the issuing bank (اسم الفرع) — optional. */
    bankBranch?: string;
    amount: number;
    currency: 'EGP' | 'USD';
    /** F-CHQ-FX — EGP-per-USD rate this cheque is recognized at (REQUIRED for USD). */
    exchangeRate?: number;
    issueDate: string;
    dueDate: string;
    notes?: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; cheque?: Cheque; error?: string } {
    // F15: manual cheque registration is no longer an unguarded write —
    // registering cheques requires 'create' on the cheques module.
    const guard = AuthorizationService.enforce('cheques', 'create', { userId: params.userId, userName: params.userName, isTest: params.isTest });
    if (!guard.allowed) return { success: false, error: guard.error };

    const db = erpDb.getSnapshot();
    if (!params.chequeNumber?.trim()) return { success: false, error: 'يرجى إدخال رقم الشيك' };
    if (Number(params.amount) <= 0) return { success: false, error: 'مبلغ الشيك يجب أن يكون أكبر من صفر' };
    const amount = Number(params.amount);

    // F-CHQ-FX — a USD cheque's GL effect must be booked in EGP at a DOCUMENTED
    // rate. The old path posted `amount` at rate 1 for every currency, so a
    // $500 cheque moved GL 1104/1105/1106 by only 500 EGP instead of
    // 500 × rate — understating receivables, cheques under collection and the
    // USD bank. USD now REQUIRES an explicit rate; EGP stays rate 1 (never
    // converted). The chosen rate is stamped on the cheque so every later
    // transition reverses at the very same rate.
    const chequeRate = params.currency === 'USD'
      ? (Number((params as { exchangeRate?: number }).exchangeRate) || 0)
      : 1;
    if (params.currency === 'USD' && !(chequeRate > 0)) {
      return { success: false, error: 'تسجيل شيك بالدولار يتطلب سعر صرف موثقًا (جنيه لكل دولار) — لا يُقبل الترحيل بسعر 1 افتراضيًا' };
    }

    // F-CHQ-03: a cheque's due date must not precede its issue date.
    // The same rule recordCustomerPayment/recordSupplierPayment enforce for
    // cheques created through the payment path must also apply to manual
    // registration, otherwise the same invalid state can be entered two ways.
    if (params.issueDate && params.dueDate) {
      const issue = new Date(params.issueDate);
      const due = new Date(params.dueDate);
      if (isNaN(issue.getTime()) || isNaN(due.getTime())) {
        return { success: false, error: 'تاريخ الإصدار وتاريخ الاستحقاق يجب أن يكونا تواريخ صحيحة' };
      }
      if (due < issue) {
        return { success: false, error: 'تاريخ استحقاق الشيك لا يمكن أن يكون قبل تاريخ إصداره' };
      }
    }

    const chequeId = generateErpId('chq');
    const chequeNumber = params.chequeNumber.trim();

    // QA-19: cheque numbers must be unique within their natural scope. The
    // existing business model scopes an incoming cheque to the CUSTOMER and an
    // outgoing cheque to the SUPPLIER, so two different banks may legitimately
    // reuse a number across different parties — but the SAME party cannot have
    // the same cheque number twice, which would double both the cheque account
    // and the receivable/AP effect.
    const duplicate = db.cheques.find(c =>
      c.chequeNumber.toLowerCase() === chequeNumber.toLowerCase() &&
      c.partyId === params.partyId &&
      c.status !== 'bounced' && c.status !== 'returned'
    );
    if (duplicate) {
      return {
        success: false,
        error: `رقم الشيك (${chequeNumber}) مسجل بالفعل للطرف نفسه بحالة (${duplicate.status}). يجب أن يكون رقم الشيك فريدًا — يُرجى التحقق من رقم الشيك.`,
      };
    }

    // F8: registration IS the business event that settles the trade balance —
    // the same recognition PATH A posts through recordCustomerPayment/recordSupplierPayment.
    const underCollAcc = AccountingEngine.getMappedAccountId('cheques_under_collection', 'acc-1104');
    const payableAcc = AccountingEngine.getMappedAccountId('cheques_payable', 'acc-2102');
    const supAcc = AccountingEngine.getMappedAccountId('supplier_payable', 'acc-2101');

    let recognitionLines: JLine[];
    let recognitionDesc: string;
    if (params.type === 'incoming') {
      const customer = db.customers.find(c => c.id === params.partyId);
      if (!customer) return { success: false, error: 'العميل غير مسجل بالنظام' };
      const recvAcc = AccountingEngine.getMappedAccountId(
        customer.currency === 'USD' ? 'customer_receivable_export' : 'customer_receivable_local',
        'acc-1105'
      );
      const egp = amount * chequeRate;
      recognitionLines = [
        jl(underCollAcc, egp, 0, amount, chequeRate, params.currency, `استلام شيك وارد رقم ${chequeNumber} تحت التحصيل${chequeRate !== 1 ? ` بسعر ${chequeRate}` : ''}`),
        jl(recvAcc, 0, egp, amount, chequeRate, params.currency, `تحويل مديونية العميل ${customer.name} إلى شيك وارد ${chequeNumber}${chequeRate !== 1 ? ` بسعر ${chequeRate}` : ''}`),
      ];
      recognitionDesc = `تسجيل شيك وارد ${chequeNumber} من العميل ${customer.name} وخصم المديونية`;
    } else {
      const supplier = db.suppliers.find(s => s.id === params.partyId);
      if (!supplier) return { success: false, error: 'المورد غير مسجل بالنظام' };
      const egp = amount * chequeRate;
      recognitionLines = [
        jl(supAcc, egp, 0, amount, chequeRate, params.currency, `سداد مستحقات المورد ${supplier.name} بشيك صادر ${chequeNumber}${chequeRate !== 1 ? ` بسعر ${chequeRate}` : ''}`),
        jl(payableAcc, 0, egp, amount, chequeRate, params.currency, `تسجيل أوراق دفع شيك صادر ${chequeNumber}${chequeRate !== 1 ? ` بسعر ${chequeRate}` : ''}`),
      ];
      recognitionDesc = `تسجيل شيك صادر ${chequeNumber} للمورد ${supplier.name}`;
    }

    const jv = AccountingEngine.postJournal({
      date: params.issueDate,
      reference: `CHQ-REG-${chequeNumber}`,
      description: recognitionDesc,
      sourceDocumentType: 'cheque_registration',
      sourceDocumentId: chequeId,
      lines: recognitionLines,
    }, guard.userId, guard.userName, params.isTest);
    if (!jv.success) return { success: false, error: jv.error };

    const newCheque: Cheque = {
      id: chequeId,
      chequeNumber,
      type: params.type,
      partyType: params.type === 'incoming' ? 'customer' : 'supplier',
      partyId: params.partyId,
      bankName: params.bankName?.trim() || 'بنك غير محدد',
      bankBranch: params.bankBranch?.trim() || undefined,
      amount,
      currency: params.currency,
      // F-CHQ-FX: the rate this cheque was recognized at — every later
      // transition must reuse it so the GL reverses symmetrically.
      exchangeRate: chequeRate,
      issueDate: params.issueDate,
      dueDate: params.dueDate,
      status: params.type === 'incoming' ? 'received' : 'issued',
      statusDate: params.issueDate,
      notes: params.notes,
      journalEntryId: jv.entry?.id,
      receiptJournalId: jv.entry?.id,
      isTest: params.isTest,
    };

    erpDb.mutate(draft => {
      draft.cheques.push(newCheque);

      // Keep the party balance synchronized with the recognition journal (F8).
      if (params.type === 'incoming') {
        const cust = draft.customers.find(c => c.id === params.partyId);
        if (cust) cust.currentBalance = (cust.currentBalance || 0) - amount;
      } else {
        const sup = draft.suppliers.find(s => s.id === params.partyId);
        if (sup) sup.currentBalance = (sup.currentBalance || 0) - amount;
      }

      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'إدارة الشيكات',
        action: 'create',
        recordId: chequeId,
        description: `تسجيل شيك ${params.type === 'incoming' ? 'وارد' : 'صادر'} رقم ${newCheque.chequeNumber} بمبلغ ${newCheque.amount} ${newCheque.currency} مع ترحيل قيد الاعتراف وتحديث رصيد الطرف`,
      });
    });

    return { success: true, cheque: newCheque };
  }

  /**
   * 15b. Representative master data — create (F2). Guarded by AuthorizationService.
   * No representatives are ever seeded automatically; the user registers them here.
   */
  public static createSalesRepresentative(params: {
    code: string;
    name: string;
    phone?: string;
    targetMonthlySales?: number;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; rep?: SalesRepresentative; error?: string } {
    const guard = AuthorizationService.enforce('representatives', 'create', { userId: params.userId, userName: params.userName, isTest: params.isTest });
    if (!guard.allowed) return { success: false, error: guard.error };

    const db = erpDb.getSnapshot();
    const code = (params.code || '').trim();
    const name = (params.name || '').trim();
    if (!code) return { success: false, error: 'كود المندوب مطلوب' };
    if (!name) return { success: false, error: 'اسم المندوب مطلوب' };
    if (db.salesReps.some(r => r.code.toLowerCase() === code.toLowerCase())) return { success: false, error: `كود المندوب (${code}) مستخدم بالفعل` };
    if (db.salesReps.some(r => r.name.trim() === name)) return { success: false, error: `المندوب (${name}) مسجل بالفعل` };

    const rep: SalesRepresentative = {
      id: generateErpId('rep'),
      code,
      name,
      phone: (params.phone || '').trim(),
      active: true,
      targetMonthlySales: Number(params.targetMonthlySales) || 0,
      isTest: params.isTest,
    };

    erpDb.mutate(draft => {
      draft.salesReps.push(rep);
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'المندوبون والعهد',
        action: 'create',
        recordId: rep.id,
        description: `تسجيل مندوب جديد: ${rep.code} - ${rep.name}`,
      });
    });

    return { success: true, rep };
  }

  /**
   * 15c. Representative master data — edit/deactivate (F2). Guarded by AuthorizationService.
   * Deactivation only hides the rep from NEW transaction dropdowns; historical
   * transactions referencing it remain valid.
   */
  public static updateSalesRepresentative(params: {
    repId: string;
    name?: string;
    phone?: string;
    active?: boolean;
    targetMonthlySales?: number;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; rep?: SalesRepresentative; error?: string } {
    const guard = AuthorizationService.enforce('representatives', 'edit', { userId: params.userId, userName: params.userName, isTest: params.isTest });
    if (!guard.allowed) return { success: false, error: guard.error };

    const db = erpDb.getSnapshot();
    const existing = db.salesReps.find(r => r.id === params.repId);
    if (!existing) return { success: false, error: 'المندوب غير موجود' };
    const name = params.name !== undefined ? params.name.trim() : existing.name;
    if (!name) return { success: false, error: 'اسم المندوب مطلوب' };
    if (db.salesReps.some(r => r.id !== existing.id && r.name.trim() === name)) return { success: false, error: `المندوب (${name}) مسجل بالفعل` };

    let updated: SalesRepresentative | undefined;
    erpDb.mutate(draft => {
      const rep = draft.salesReps.find(r => r.id === params.repId);
      if (!rep) return;
      rep.name = name;
      if (params.phone !== undefined) rep.phone = params.phone.trim();
      if (params.active !== undefined) rep.active = params.active;
      if (params.targetMonthlySales !== undefined) rep.targetMonthlySales = Number(params.targetMonthlySales) || 0;
      updated = { ...rep };
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'المندوبون والعهد',
        action: 'edit',
        recordId: rep.id,
        description: `تعديل المندوب ${rep.code} - ${rep.name}${params.active !== undefined ? (params.active ? ' (تفعيل)' : ' (تعطيل)') : ''}`,
      });
    });

    return { success: true, rep: updated };
  }

  /**
   * 16. Sell goods FROM a representative's custody to a customer (van sale).
   * Posts revenue + VAT + COGS against rep custody inventory account.
   */
  public static sellFromRepCustody(params: {
    custodyId: string;
    customerId: string;
    invoiceWarehouseId: string; // rep custody is accounted from wh-local
    paymentMethod: 'cash' | 'credit' | 'bank_transfer' | 'cheque';
    date: string;
    lines: Array<{ itemId: string; quantity: number; unitPrice: number; vatRate: number }>;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; invoice?: SalesInvoice; error?: string } {
    const db = erpDb.getSnapshot();
    const custody = db.representativeCustodies.find(c => c.id === params.custodyId && c.status === 'open');
    if (!custody) return { success: false, error: 'عهدة المندوب غير موجودة أو تم تسويتها' };
    const customer = db.customers.find(c => c.id === params.customerId);
    if (!customer) return { success: false, error: 'العميل غير مسجل بالنظام' };
    if (!params.lines || params.lines.length === 0) return { success: false, error: 'يجب إدخال أصناف البيع' };

    // Custody must hold enough of each item (loaded - sold - returned >= selling qty)
    for (const l of params.lines) {
      const loaded = db.custodyMovements
        .filter(m => m.custodyId === custody.id && m.itemId === l.itemId && m.movementType === 'loaded')
        .reduce((s, m) => s + m.quantity, 0);
      const sold = db.custodyMovements
        .filter(m => m.custodyId === custody.id && m.itemId === l.itemId && m.movementType === 'sold')
        .reduce((s, m) => s + m.quantity, 0);
      const returned = db.custodyMovements
        .filter(m => m.custodyId === custody.id && m.itemId === l.itemId && m.movementType === 'returned')
        .reduce((s, m) => s + m.quantity, 0);
      const available = loaded - sold - returned;
      if (l.quantity > available) {
        const item = db.items.find(i => i.id === l.itemId);
        return { success: false, error: `الكمية المتاحة بعهدة المندوب من (${item?.nameAr || l.itemId}) هي ${available} ولا تكفي لبيع ${l.quantity}` };
      }
    }

    let subtotal = 0;
    let vatTotal = 0;
    params.lines.forEach(l => {
      const lineNet = l.quantity * l.unitPrice;
      subtotal += lineNet;
      vatTotal += lineNet * (l.vatRate || 0);
    });
    const totalAmount = subtotal + vatTotal;

    const invoiceId = generateErpId('sinv');
    const invoiceNumber = nextDocNumber(erpDb.getSnapshot() as unknown as Record<string, unknown>, 'salesInvoices', 'SINV', 5, 'invoiceNumber');

    // Revenue side
    const revAcc = AccountingEngine.getMappedAccountId('sales_retail_revenue', 'acc-4101');
    const vatAcc = AccountingEngine.getMappedAccountId('sales_vat_output', 'acc-2103');
    let debitAcc: string;
    if (params.paymentMethod === 'cash') debitAcc = AccountingEngine.getMappedAccountId('cash_treasury', 'acc-1101');
    else if (params.paymentMethod === 'bank_transfer') debitAcc = AccountingEngine.getMappedAccountId('bank_egp', 'acc-1102');
    else debitAcc = AccountingEngine.getMappedAccountId('customer_receivable_local', 'acc-1105');

    const revLines: JLine[] = [
      jl(debitAcc, totalAmount, 0, totalAmount, 1, 'EGP', `بيع من عهدة مندوب ${custody.custodyNumber} - فاتورة ${invoiceNumber}`),
      jl(revAcc, 0, subtotal, subtotal, 1, 'EGP', `إيراد بيع مندوب ${invoiceNumber}`),
      ...(vatTotal > 0 ? [jl(vatAcc, 0, vatTotal, vatTotal, 1, 'EGP', `ضريبة مخرجات بيع مندوب ${invoiceNumber}`)] : []),
    ];

    const revJv = AccountingEngine.postJournal({
      date: params.date,
      reference: invoiceNumber,
      description: `بيع من عهدة المندوب ${custody.custodyNumber} - فاتورة ${invoiceNumber} للعميل ${customer.name}`,
      sourceDocumentType: 'rep_custody_sale',
      sourceDocumentId: invoiceId,
      lines: revLines,
    }, params.userId, params.userName, params.isTest);
    if (!revJv.success) return { success: false, error: revJv.error };

    // COGS side: custody inventory leaves the rep custody account
    let cogsTotal = 0;
    const cogsAcc = AccountingEngine.getMappedAccountId('cogs_local', 'acc-5101');
    const custodyAcc = AccountingEngine.getMappedAccountId('rep_custody', 'acc-1107');
    const cogsLines: JLine[] = [];

    const custMovements: CustodyMovement[] = [];
    for (const l of params.lines) {
      const est = InventoryEngine.estimateIssueCost(l.itemId, 'wh-local', l.quantity);
      const unitCost = est.actualUnitCost || 0;
      cogsTotal += l.quantity * unitCost;
      custMovements.push({
        id: generateErpId('cstm'),
        custodyId: custody.id,
        itemId: l.itemId,
        movementType: 'sold',
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        date: params.date,
        referenceDoc: invoiceNumber,
      });
    }

    if (cogsTotal > 0) {
      cogsLines.push(jl(cogsAcc, cogsTotal, 0, cogsTotal, 1, 'EGP', `تكلفة بضاعة مباعة من عهدة المندوب ${invoiceNumber}`));
      cogsLines.push(jl(custodyAcc, 0, cogsTotal, cogsTotal, 1, 'EGP', `خصم تكلفة بضاعة من عهدة المندوب ${custody.custodyNumber}`));
      const cogsJv = AccountingEngine.postJournal({
        date: params.date,
        reference: invoiceNumber,
        description: `تكلفة بيع عهدة المندوب ${custody.custodyNumber} - فاتورة ${invoiceNumber}`,
        sourceDocumentType: 'rep_custody_sale_cogs',
        sourceDocumentId: invoiceId,
        lines: cogsLines,
      }, params.userId, params.userName, params.isTest);
      if (!cogsJv.success) return { success: false, error: cogsJv.error };
    }

    let created: SalesInvoice | undefined;
    erpDb.mutate(draft => {
      created = {
        id: invoiceId,
        invoiceNumber,
        date: params.date,
        customerId: params.customerId,
        channel: customer.customerType === 'export' ? 'export' : (customer.customerType === 'wholesale' ? 'wholesale' : 'retail'),
        warehouseId: params.invoiceWarehouseId,
        repId: custody.repId,
        // YZ-34: the custody link MUST be stored on the invoice. Custody
        // settlement derives the shortfall of account 1107 from "this custody's
        // own legs", and it finds the sale-COGS credits through this id. Without
        // it the settlement wrote off the FULL loaded value on top of the COGS
        // already relieved, driving 1107 negative by exactly the sold value.
        custodyId: custody.id,
        paymentMethod: params.paymentMethod,
        currency: 'EGP',
        exchangeRate: 1,
        subtotal,
        discountAmount: 0,
        vatAmount: vatTotal,
        totalAmount,
        totalAmountEGP: totalAmount,
        cogsTotal,
        status: 'posted',
        journalEntryId: revJv.entry?.id,
        notes: `بيع من عهدة مندوب ${custody.custodyNumber}`,
        isTest: params.isTest,
      };
      draft.salesInvoices.push(created);

      params.lines.forEach((l, idx) => {
        draft.salesInvoiceLines.push({
          id: `sinvl-${invoiceId}-${idx + 1}`,
          invoiceId,
          itemId: l.itemId,
          quantity: l.quantity,
          freeQuantity: 0,
          unitPrice: l.unitPrice,
          unitCost: cogsTotal / Math.max(1, params.lines.reduce((s, x) => s + x.quantity, 0)),
          discount: 0,
          vatRate: l.vatRate,
          vatAmount: l.quantity * l.unitPrice * (l.vatRate || 0),
          totalBeforeVat: l.quantity * l.unitPrice,
          netTotal: l.quantity * l.unitPrice * (1 + (l.vatRate || 0)),
        });
      });

      custMovements.forEach(m => draft.custodyMovements.push(m));

      // YZ-33: cheque sales from a custody follow the same rule as any sale.
      if (params.paymentMethod === 'credit' || params.paymentMethod === 'cheque') {
        const cust = draft.customers.find(c => c.id === params.customerId);
        if (cust) cust.currentBalance = (cust.currentBalance || 0) + totalAmount;
      }

      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: params.userId || 'usr-admin',
        userName: params.userName || 'مندوب المبيعات',
        module: 'المبيعات - عهد المناديب',
        action: 'post',
        recordId: invoiceId,
        description: `بيع من عهدة المندوب ${custody.custodyNumber} فاتورة ${invoiceNumber} بمبلغ ${totalAmount.toLocaleString('ar-EG')} ج.م للعميل ${customer.name}`,
      });
    });

    return { success: true, invoice: created };
  }

  /**
   * 17. Settle & close a representative custody: validates reconciliation and posts cash collection.
   * Loaded - Sold - Returned = Remaining (must be zero physical remaining after settlement).
   */
  public static settleRepCustody(params: {
    custodyId: string;
    cashCollected?: number; // cash the rep hands over — capped by this custody's own cash sales (already recognised in 1101; NO new GL entry)
    cashRefunded?: number;  // cash the company pays out to the rep at settlement (treasury OUT)
    date: string;
    /** QA-20: settlement must never silently close a custody that still holds
     *  unsold goods. Return the goods to stock first (returnGoodsFromRep), or
     *  pass true to acknowledge the shortfall on the record. */
    acknowledgeRemainingGoods?: boolean;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): {
    success: boolean;
    error?: string;
    reconciliation?: Array<{ itemId: string; loaded: number; sold: number; returned: number; remaining: number }>;
    /** T-02: cash this custody's own cash sales already delivered to the treasury. */
    cashOnHand?: number;
    /** Echo of what the caller claimed to hand over (validated against cashOnHand). */
    cashCollected?: number;
    /** Echo of the treasury payout made in this settlement. */
    cashRefunded?: number;
    treasuryDelta?: number;
    /** D6: value of the ACKNOWLEDGED remaining goods written off 1107 at close
     *  (sourceDocumentType 'rep_custody_shortage') so no custody value is stranded. */
    shortageWriteOff?: { amount: number; accountId: string; journalEntryId?: string };
    unsoldGoods?: Array<{ itemId: string; remaining: number }>;
    warning?: string;
  } {
    const db = erpDb.getSnapshot();
    const custody = db.representativeCustodies.find(c => c.id === params.custodyId);
    if (!custody) return { success: false, error: 'العهدة غير موجودة' };
    if (custody.status !== 'open') return { success: false, error: 'العهدة تمت تسويتها بالفعل' };

    const movements = db.custodyMovements.filter(m => m.custodyId === custody.id);
    const itemIds = [...new Set(movements.map(m => m.itemId))];
    const reconciliation: Array<{ itemId: string; loaded: number; sold: number; returned: number; remaining: number }> = [];
    for (const itemId of itemIds) {
      const loaded = movements.filter(m => m.itemId === itemId && m.movementType === 'loaded').reduce((s, m) => s + m.quantity, 0);
      const sold = movements.filter(m => m.itemId === itemId && m.movementType === 'sold').reduce((s, m) => s + m.quantity, 0);
      const returned = movements.filter(m => m.itemId === itemId && m.movementType === 'returned').reduce((s, m) => s + m.quantity, 0);
      reconciliation.push({ itemId, loaded, sold, returned, remaining: loaded - sold - returned });
    }

    // QA-20: unsold goods must never disappear silently at settlement.
    const unsoldGoods = reconciliation
      .filter(r => r.remaining > 0.01)
      .map(r => ({ itemId: r.itemId, remaining: Number(r.remaining.toFixed(4)) }));
    let unsoldWarning: string | undefined;
    if (unsoldGoods.length > 0) {
      const detail = unsoldGoods.map(u => {
        const itm = db.items.find(i => i.id === u.itemId);
        return `${itm?.nameAr || u.itemId}: ${u.remaining}`;
      }).join('، ');
      unsoldWarning = `العهدة ${custody.custodyNumber} ما زالت تحتوي على بضاعة غير مباعة (${detail}). يجب إرجاعها إلى المخزون قبل التسوية.`;
      if (!params.acknowledgeRemainingGoods) {
        return { success: false, error: unsoldWarning, reconciliation, unsoldGoods };
      }
      // explicitly acknowledged — the settlement proceeds but the shortfall is
      // reported back so the caller can log it.
    }

    const cashCollected = Number(params.cashCollected) || 0;
    const cashRefunded = Number(params.cashRefunded) || 0;
    if (cashCollected < 0 || cashRefunded < 0) {
      return { success: false, error: 'مبالغ التسوية النقدية يجب أن تكون أرقامًا موجبة' };
    }

    // T-02 / requirement E: the ONLY cash a rep can hand over is the cash that
    // this custody's own CASH sales already delivered to the treasury (that sale
    // recognised the money in 1101 at posting). Anything above it has no cash
    // behind it and is refused BEFORE any write — never Dr 1101 | Cr 1107
    // against money the company never received, and never a negative 1107.
    const cashOnHand = db.salesInvoices
      .filter(i => i.custodyId === custody.id && i.paymentMethod === 'cash' && i.status === 'posted')
      .reduce((s, i) => s + (i.totalAmountEGP || 0), 0);
    if (cashCollected > cashOnHand + 0.005) {
      return {
        success: false,
        error: `المبلغ المطلوب تحصيله يتجاوز النقد الفعلي الموجود على هذه العهدة (النقد المتاح من مبيعات العهدة النقدية: ${cashOnHand.toFixed(2)} ج.م)`,
      };
    }
    // A payout is treasury OUT (Dr 1107 | Cr 1101) and can never exceed what the
    // rep actually handed over in the same settlement (S8).
    if (cashRefunded > cashCollected + 0.005) {
      return { success: false, error: 'المبلغ المُرتجع للمندوب لا يمكن أن يتجاوز النقد المُسلَّم في نفس التسوية' };
    }

    const rep = db.salesReps.find(r => r.id === custody.repId);

    // F21/T-02: treasury moves ONLY with a real REFUND.
    //  - cashCollected  -> NO entry: that cash was recognised in 1101 by the
    //    custody's own cash sale at posting; posting it again would double-count
    //    the money and drive GL 1107 negative.
    //  - cashRefunded   -> Dr Custody 1107 | Cr Cash 1101  (treasury OUT)
    //  - neither        -> purely non-cash: NO cash movement at all.
    let jvId: string | undefined;
    if (cashRefunded > 0) {
      const cashAcc = AccountingEngine.getMappedAccountId('cash_treasury', 'acc-1101');
      const custodyAcc = AccountingEngine.getMappedAccountId('rep_custody', 'acc-1107');
      const lines: JLine[] = [];
      lines.push(jl(custodyAcc, cashRefunded, 0, cashRefunded, 1, 'EGP', `زيادة عهدة المندوب النقدية ${custody.custodyNumber} (استرداد)`));
      lines.push(jl(cashAcc, 0, cashRefunded, cashRefunded, 1, 'EGP', `صرف نقدي لرد تسوية عهدة ${custody.custodyNumber}`));
      const jv = AccountingEngine.postJournal({
        date: params.date,
        reference: `CUST-SETTLE-${custody.custodyNumber}`,
        description: `تسوية عهدة مندوب ${custody.custodyNumber} - رد نقدي ${cashRefunded}`,
        sourceDocumentType: 'rep_custody_settlement',
        sourceDocumentId: custody.id,
        lines,
      }, params.userId, params.userName, params.isTest);
      if (!jv.success) return { success: false, error: jv.error };
      jvId = jv.entry?.id;
    }

    // D6 / D-CUSTODY-1 — an ACKNOWLEDGED settlement must never strand the value
    // of goods that never came back in 1107 while the custody closes. The
    // shortfall is written off so THIS custody's share of 1107 ends at zero:
    //   residual > 0 (value still carried):  Dr 6106 rep-expenses/shortage | Cr 1107
    //   residual < 0 (over-relieved):        Dr 1107 | Cr 6106
    // The residual is derived from this custody's OWN GL legs (load debits +
    // return credits + invoice-COGS credits on account 1107), never from the
    // shared 1107 balance, so other custodies are untouched.
    // Journal type 'rep_custody_shortage'. Treasury: none. Inventory: none —
    // the acknowledged goods genuinely never return to stock.
    let shortageWriteOff: { amount: number; accountId: string; journalEntryId?: string } | undefined;
    if (params.acknowledgeRemainingGoods && unsoldGoods.length > 0) {
      const custodyAccId = AccountingEngine.getMappedAccountId('rep_custody', 'acc-1107');
      const custodyInvoiceIds = new Set(db.salesInvoices.filter(i => i.custodyId === custody.id).map(i => i.id));
      // YZ-34: custody invoices written before the custodyId was stored on the
      // invoice are recovered through the custody's own 'sold' movements, which
      // carry the invoice number. Without this the sale-COGS credit on 1107 was
      // invisible to the shortfall and the full loaded value was written off a
      // second time.
      const custodyInvoiceNumbers = new Set(
        db.custodyMovements
          .filter(m => m.custodyId === custody.id && m.movementType === 'sold' && m.referenceDoc)
          .map(m => String(m.referenceDoc))
      );
      let goodsDr = 0;
      let goodsCr = 0;
      for (const j of db.journalEntries) {
        const ownDoc = (j.sourceDocumentType === 'rep_custody_load' || j.sourceDocumentType === 'rep_custody_return')
          && j.sourceDocumentId === custody.id;
        const legacyCogs = j.sourceDocumentType === 'rep_custody_sale_cogs'
          && !!j.reference && custodyInvoiceNumbers.has(String(j.reference));
        if (!ownDoc && !legacyCogs && !(j.sourceDocumentId && custodyInvoiceIds.has(j.sourceDocumentId))) continue;
        for (const l of j.lines) {
          if (l.accountId !== custodyAccId) continue;
          goodsDr += Number(l.debit) || 0;
          goodsCr += Number(l.credit) || 0;
        }
      }
      const goodsResidual = goodsDr - goodsCr;
      if (Math.abs(goodsResidual) > 0.01) {
        const shortageAccId = AccountingEngine.getMappedAccountId('rep_custody_shortage', 'acc-6106');
        const amt = Number(Math.abs(goodsResidual).toFixed(2));
        const lines: JLine[] = goodsResidual > 0
          ? [
              jl(shortageAccId, amt, 0, amt, 1, 'EGP', `إقرار عجز بضاعة عهدة ${custody.custodyNumber} — بضاعة لم تُعد ولم تُبَع`),
              jl(custodyAccId, 0, amt, amt, 1, 'EGP', `صرف قيمة البضاعة المتبقية بعهدة ${custody.custodyNumber}`),
            ]
          : [
              jl(custodyAccId, amt, 0, amt, 1, 'EGP', `تسوية فائض رصيد عهدة ${custody.custodyNumber}`),
              jl(shortageAccId, 0, amt, amt, 1, 'EGP', `عكس عجز بضاعة عهدة ${custody.custodyNumber}`),
            ];
        const jv = AccountingEngine.postJournal({
          date: params.date,
          reference: `CUST-SHORTAGE-${custody.custodyNumber}`,
          description: `تسوية عجز بضاعة عهدة ${custody.custodyNumber} عند التسوية بالإقرار بالبضاعة المتبقية`,
          sourceDocumentType: 'rep_custody_shortage',
          sourceDocumentId: custody.id,
          lines,
        }, params.userId, params.userName, params.isTest);
        if (!jv.success) return { success: false, error: jv.error || 'تعذر ترحيل قيد عجز العهدة' };
        shortageWriteOff = { amount: amt, accountId: shortageAccId, journalEntryId: jv.entry?.id };
      }
    }

    erpDb.mutate(draft => {
      const c = draft.representativeCustodies.find(x => x.id === params.custodyId);
      if (c) {
        c.status = 'settled';
        c.settleDate = params.date;
        c.closeDate = params.date;
      }

      // F21/F29: the treasury ledger carries the same cash the GL just moved.
      // (No cash_receipt row for cashCollected — that receipt was recorded when
      //  the custody's cash sale posted; a second one would double-count it.)
      const cashAcc = AccountingEngine.getMappedAccountId('cash_treasury', 'acc-1101');
      if (cashRefunded > 0) {
        draft.treasuryTransactions.push({
          id: generateErpId('ctx'),
          receiptNumber: nextDocNumber(draft as unknown as Record<string, unknown>, 'treasuryTransactions', 'CSH', 4, 'receiptNumber'),
          type: 'cash_payment',
          amount: cashRefunded,
          partyName: rep?.name || custody.custodyNumber,
          date: params.date,
          description: `صرف نقدي لرد تسوية عهدة المندوب ${custody.custodyNumber}`,
          glAccountId: cashAcc,
          documentType: 'rep_custody_settlement',
          journalEntryId: jvId,
          isTest: params.isTest,
        });
      }

      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: params.userId || 'usr-admin',
        userName: params.userName || 'مدير المبيعات',
        module: 'المناديب - تسوية العهد',
        action: 'approve',
        recordId: custody.id,
        description: `تسوية وإغلاق عهدة ${custody.custodyNumber}: ${reconciliation.length} صنف، بقايا غير مباعة ${reconciliation.filter(r => r.remaining > 0).length} صنف${cashCollected > 0 ? `، تحصيل نقدي ${cashCollected} (مُسجَّل مسبقًا في الخزينة ببيعات العهدة النقدية)` : ''}${jvId ? ` مع ترحيل القيد المحاسبي - حركة الخزينة ${-cashRefunded}` : ' (لا حركة خزينة جديدة عند التسوية)'}${shortageWriteOff ? `، ترحيل عجز بضاعة معترف بها ${shortageWriteOff.amount} ج.م لخروجها من 1107` : ''}`,
      });
    });

    return {
      success: true,
      reconciliation,
      cashOnHand: Number(cashOnHand.toFixed(2)),
      cashCollected,
      cashRefunded,
      // At settlement NOTHING moves for the collected cash (it has been in 1101
      // since its sale); only the refund takes money out of the treasury.
      treasuryDelta: Number((-cashRefunded).toFixed(2)),
      shortageWriteOff,
      unsoldGoods: unsoldGoods.length ? unsoldGoods : undefined,
      warning: unsoldWarning,
    };
  }

  /**
   * 18. Record a representative-specific expense (posted to GL with rep linkage).
   */
  public static recordExpense(params: {
    date: string;
    glAccountId: string;
    costCenterId: string;
    amount: number;
    vatAmount?: number;
    paymentMethod: 'cash' | 'bank';
    bankAccountId?: string;
    salesRepId?: string;
    description: string;
    reference?: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; expense?: Expense; error?: string } {
    const guard = AuthorizationService.enforce('expenses', 'create', { userId: params.userId, userName: params.userName, isTest: params.isTest });
    if (!guard.allowed) return { success: false, error: guard.error };
    const db = erpDb.getSnapshot();
    const glAcc = db.accounts.find(a => a.id === params.glAccountId);
    if (!glAcc) return { success: false, error: 'حساب المصروف غير موجود بدليل الحسابات' };
    if (glAcc.isHeader) return { success: false, error: 'لا يمكن الترحيل على حساب رئيسي تجميعي' };
    if (!db.costCenters.find(cc => cc.id === params.costCenterId)) return { success: false, error: 'مركز التكلفة غير موجود' };
    if (params.salesRepId && !db.salesReps.find(r => r.id === params.salesRepId)) return { success: false, error: 'المندوب غير مسجل' };
    if (Number(params.amount) <= 0) return { success: false, error: 'مبلغ المصروف يجب أن يكون أكبر من صفر' };
    // YZ-24 fix: a VAT amount bigger than the expense itself used to be
    // accepted with no check at all — VAT in Egypt tops out at 14%, so a tax
    // amount exceeding the expense amount is always a data-entry mistake.
    if (Number(params.vatAmount) > Number(params.amount)) {
      return { success: false, error: 'قيمة الضريبة أكبر من مبلغ المصروف نفسه — راجع الإدخال' };
    }

    const expenseId = generateErpId('exp');
    const expenseNumber = nextDocNumber(erpDb.getSnapshot() as unknown as Record<string, unknown>, 'expenses', 'EXP', 5, 'expenseNumber');
    const amount = Number(params.amount);
    const vatAmount = Number(params.vatAmount) || 0;
    const totalAmount = amount + vatAmount;

    let creditAcc: string;
    if (params.paymentMethod === 'bank') {
      const bank = params.bankAccountId ? db.bankAccounts.find(b => b.id === params.bankAccountId) : undefined;
      // YZ-48: a bank id that does not exist used to fall back silently to 1102.
      if (params.bankAccountId && !bank) {
        return { success: false, error: 'الحساب البنكي المحدد غير موجود' };
      }
      creditAcc = bank?.glAccountId || AccountingEngine.getMappedAccountId('bank_egp', 'acc-1102');
    } else {
      creditAcc = AccountingEngine.getMappedAccountId('cash_treasury', 'acc-1101');
    }

    // YZ-48 (تقرير الاختبار 2026-12-06): سند مصروف أكبر من رصيد الخزينة/البنك
    // كان بيتسجل عادي ويطلّع الحساب سالب. نمنعه ونقول المتاح.
    {
      const payAcc = db.accounts.find(a => a.id === creditAcc);
      const available = payAcc?.currentBalance || 0;
      if (totalAmount > available + 0.01) {
        const accLabel = params.paymentMethod === 'bank'
          ? (db.bankAccounts.find(b => b.id === params.bankAccountId)?.bankName || 'البنك')
          : 'الخزينة الرئيسية';
        return {
          success: false,
          error: `سند المصروف (${totalAmount.toLocaleString('ar-EG')} ج.م) أكبر من رصيد ${accLabel} المتاح (${available.toLocaleString('ar-EG')} ج.م). قلّل المبلغ أو اختر حساب تاني.`,
        };
      }
    }

    const lines: JLine[] = [
      jl(params.glAccountId, amount, 0, amount, 1, 'EGP', params.description, params.costCenterId),
      ...(vatAmount > 0 ? [jl(AccountingEngine.getMappedAccountId('purchase_vat_input', 'acc-1113'), vatAmount, 0, vatAmount, 1, 'EGP', `ضريبة مدخلات مصروف ${expenseNumber}`)] : []),
      jl(creditAcc, 0, totalAmount, totalAmount, 1, 'EGP', `سداد مصروف ${expenseNumber}`),
    ];

    const jv = AccountingEngine.postJournal({
      date: params.date,
      reference: params.reference || expenseNumber,
      description: `مصروف ${expenseNumber} - ${params.description}`,
      sourceDocumentType: 'expense',
      sourceDocumentId: expenseId,
      lines,
    }, params.userId, params.userName, params.isTest);
    if (!jv.success) return { success: false, error: jv.error };

    let created: Expense | undefined;
    erpDb.mutate(draft => {
      created = {
        id: expenseId,
        expenseNumber,
        date: params.date,
        glAccountId: params.glAccountId,
        costCenterId: params.costCenterId,
        salesRepId: params.salesRepId,
        amount,
        vatAmount,
        totalAmount,
        paymentMethod: params.paymentMethod,
        bankAccountId: params.paymentMethod === 'bank' ? params.bankAccountId : undefined,
        description: params.description,
        reference: params.reference || '',
        journalEntryId: jv.entry?.id,
        isTest: params.isTest,
      };
      draft.expenses.push(created);

      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: params.userId || 'usr-admin',
        userName: params.userName || 'المشرف العام (Admin)',
        module: 'إدارة المصروفات',
        action: 'create',
        recordId: expenseId,
        description: `تسجيل مصروف ${expenseNumber} بمبلغ ${totalAmount.toLocaleString('ar-EG')} ج.م - ${params.description}`,
      });
    });

    return { success: true, expense: created };
  }

  /**
   * 19. Quality inspection that PHYSICALLY MOVES rejected/conditional quantities out of
   * saleable inventory into the destination warehouse (with GL revaluation).
   * Saleable-passed goods are recorded but not moved.
   */
  public static recordQualityInspectionWithRouting(params: {
    documentType: QualityInspection['documentType'];
    documentNumber: string;
    itemId: string;
    batchNumber: string;
    inspectedQuantity: number;
    date: string;
    inspectorName: string;
    result: QualityInspection['result'];
    destination: QualityInspection['destination'];
    sourceWarehouseId?: string; // where the stock currently sits (defaults to wh-local)
    reason?: string;
    notes?: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; inspection?: QualityInspection; error?: string } {
    const db = erpDb.getSnapshot();
    const item = db.items.find(i => i.id === params.itemId);
    if (!item) return { success: false, error: 'الصنف غير معرف' };
    if (Number(params.inspectedQuantity) <= 0) return { success: false, error: 'الكمية المفحوصة يجب أن تكون أكبر من صفر' };

    // BUG-4 of the 2026-12-06 live test report: the inspector on the report and
    // in the audit log was whatever the form said (a hard-coded name), not the
    // user who actually issued the inspection. Resolve the acting user once and
    // use it for both, falling back to the caller's values when there is no
    // signed-in session (tests, scripts).
    const actor = AuthService.getCurrentSession()?.user;
    const actorId = params.userId || actor?.id;
    const actorName = params.userName || actor?.name || actor?.username || params.inspectorName;
    const inspectorName = actorName || params.inspectorName || '';

    const routing = qualityDestinationRouting(params.destination);
    const sourceWh = params.sourceWarehouseId || 'wh-local';

    const inspId = generateErpId('qi');

    // For rejected/conditional goods: physically move from source warehouse to destination
    if (params.result !== 'passed' && params.destination !== 'saleable' && sourceWh !== routing.warehouseId) {
      const est = InventoryEngine.estimateIssueCost(params.itemId, sourceWh, params.inspectedQuantity, params.batchNumber);
      if (est.available < params.inspectedQuantity) {
        return { success: false, error: `الكمية المتاحة من (${item.nameAr}) بمستودع المصدر هي ${est.available} ولا تكفي لتحويل ${params.inspectedQuantity} بعد الفحص` };
      }
      const unitCost = est.actualUnitCost || item.actualCost || item.standardCost || 0;

      // Move out of source
      const outMv = InventoryEngine.recordMovement({
        itemId: params.itemId,
        warehouseId: sourceWh,
        movementType: params.destination === 'recycling' ? 'recycling' : 'scrap',
        date: params.date,
        quantityIn: 0,
        quantityOut: params.inspectedQuantity,
        unitCost: 0,
        documentType: 'فحص جودة وتوجيه',
        documentNumber: params.documentNumber,
        batchNumber: params.batchNumber,
        notes: `فحص جودة: إخراج ${params.inspectedQuantity} من ${sourceWh} (${params.result})`,
        isTest: params.isTest,
      });
      if (!outMv.success) return { success: false, error: outMv.error };

      // Receive into destination at the same cost (value-neutral reclassification)
      const inMv = InventoryEngine.recordMovement({
        itemId: params.itemId,
        warehouseId: routing.warehouseId,
        movementType: params.destination === 'recycling' ? 'recycling' : 'scrap',
        date: params.date,
        quantityIn: params.inspectedQuantity,
        quantityOut: 0,
        unitCost,
        documentType: 'فحص جودة وتوجيه',
        documentNumber: params.documentNumber,
        batchNumber: params.batchNumber,
        notes: `فحص جودة: توجيه إلى ${routing.label}`,
        isTest: params.isTest,
      });
      if (!inMv.success) return { success: false, error: inMv.error };

      // GL reclassification: inventory accounts move value between warehouse accounts
      // The value leaves the inventory account of the SOURCE warehouse (raw materials are not finished goods).
      const fromAcc = sourceWh === 'wh-raw' ? AccountingEngine.getMappedAccountId('purchase_raw_inventory', 'acc-1108')
        : sourceWh === 'wh-damaged' ? AccountingEngine.getMappedAccountId('inventory_damaged', 'acc-1111')
        : sourceWh === 'wh-scrap' ? AccountingEngine.getMappedAccountId('inventory_scrap', 'acc-1112')
        : sourceWh === 'wh-export' ? AccountingEngine.getMappedAccountId('inventory_finished_export', 'acc-1110')
        : AccountingEngine.getMappedAccountId('inventory_finished_local', 'acc-1109');
      const toAcc = AccountingEngine.getMappedAccountId(routing.inventoryMappingKey, routing.fallbackAccId);
      const value = params.inspectedQuantity * unitCost;
      if (value > 0 && fromAcc !== toAcc) {
        const jv = AccountingEngine.postJournal({
          date: params.date,
          reference: `QC-${params.documentNumber}`,
          description: `إعادة تصنيف مخزون بعد فحص جودة ${params.documentNumber}: ${item.nameAr} -> ${routing.label}`,
          sourceDocumentType: 'quality_inspection_routing',
          sourceDocumentId: inspId,
          lines: [
            jl(toAcc, value, 0, value, 1, 'EGP', `استلام مخزون معاد تصنيفه: ${routing.label}`),
            jl(fromAcc, 0, value, value, 1, 'EGP', `خصم مخزون معاد تصنيفه من مستودع المصدر (${sourceWh})`),
          ],
        }, params.userId, params.userName, params.isTest);
        if (!jv.success) return { success: false, error: jv.error };
      }
    }

    const insp: QualityInspection = {
      id: inspId,
      documentType: params.documentType,
      documentNumber: params.documentNumber,
      itemId: params.itemId,
      batchNumber: params.batchNumber,
      inspectedQuantity: params.inspectedQuantity,
      date: params.date,
      inspectorName,
      result: params.result,
      reason: params.reason,
      destination: params.destination,
      destinationWarehouseId: routing.warehouseId,
      notes: params.notes,
      isTest: params.isTest,
    };

    erpDb.mutate(draft => {
      draft.qualityInspections.push(insp);

      // YZ-58: المحضر المعتمد هو اللي بيفتح التشغيلة (أو يقفلها) للحركة. حالة
      // التشغيلة بتتحدث في كل المخازن اللي فيها نفس رقم التشغيلة، لأن التحويل بين
      // المخازن بيعمل صف تشغيلة جديد بنفس الرقم.
      const newStatus = params.result === 'passed' ? 'passed' : params.result === 'conditional' ? 'conditional' : 'rejected';
      for (const b of draft.batches) {
        if (b.itemId !== params.itemId || b.batchNumber !== params.batchNumber) continue;
        b.qualityStatus = newStatus;
        b.qualityInspectionId = inspId;
        b.qualityInspectedAt = params.date;
      }

      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: actorId || 'usr-admin',
        userName: actorName || inspectorName,
        module: 'مراقبة الجودة',
        action: 'create',
        recordId: inspId,
        description: `فحص جودة ${params.documentNumber} للصنف ${item.nameAr}: النتيجة (${params.result}) والتوجيه إلى (${routing.label})${params.result !== 'passed' ? ' مع تنفيذ الحركة المخزنية والمحاسبية' : ''}`,
      });
    });

    return { success: true, inspection: insp };
  }
}
