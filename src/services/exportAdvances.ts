// Advances from export customers (دفعات مقدمة من عملاء التصدير) — account 2106.
//
// The export cycle had no way to hold a customer's money before the invoice: a
// USD transfer that arrived before shipping could only be recorded as a
// collection against a shipment, so an advance either sat unrecorded or was
// posted as revenue/receivable that did not exist yet. The ledger even showed a
// 2106 line as information only, while nothing in the system ever posted to it.
//
// The rules here:
//  - an advance is a document (2106): Dr the USD bank or the USD cash box |
//    Cr 2106, at the rate the money actually arrived at;
//  - applying it to an export invoice takes it out of 2106 at the advance's own
//    rate and reduces the export receivable 1106 at the invoice's rate; the
//    difference between the two rates is a realised FX gain (4105) or loss
//    (7101) — the same rule the export collections already follow;
//  - an advance cannot be applied twice, above its remaining balance, or to an
//    invoice that is not a posted export invoice; nothing is deleted and every
//    movement keeps its entry number and lands in the audit log.
//
// YZ-68 (تقرير الاختبار 2026-12-06): بند 14 من البروسيس التصديري.
import { erpDb, generateErpId } from './db';
import { AccountingEngine } from './accounting';
import { AuthorizationService, GuardOptions } from './authorization';
import { ExportQuotationService } from './exportQuotations';
import type { ExportAdvance, JournalLine } from '../types/erp';

export interface ExportAdvanceOptions extends GuardOptions {
  reason?: string;
}

export interface ExportAdvanceResult {
  success: boolean;
  error?: string;
  message?: string;
  advance?: ExportAdvance;
}

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const ADVANCE_FALLBACK = 'acc-2106';

function line(accountId: string, code: string, nameAr: string, debit: number, credit: number, description: string, egpAmount?: number, rate?: number, currency?: string): JournalLine {
  return {
    id: '', journalEntryId: '', accountId, accountCode: code, accountNameAr: nameAr,
    debit: r2(debit), credit: r2(credit), description,
    ...(egpAmount !== undefined ? { egpAmount: r2(egpAmount) } : {}),
    ...(rate !== undefined ? { exchangeRate: rate } : {}),
    ...(currency ? { currency } : {}),
  } as JournalLine;
}

export class ExportAdvanceService {
  public static list(): ExportAdvance[] {
    return (erpDb.getSnapshot().exportAdvances || []).slice().sort((a, b) => (a.date < b.date ? 1 : -1));
  }

  public static openAdvances(): ExportAdvance[] {
    return this.list().filter(a => a.remainingUsd > 0.0001);
  }

  private static advanceAccount() {
    const db = erpDb.getSnapshot();
    const id = AccountingEngine.getMappedAccountId('export_customer_advance', ADVANCE_FALLBACK);
    return db.accounts.find(a => a.id === id) || db.accounts.find(a => a.code === '2106');
  }

  /** تسجيل دفعة مقدمة من عميل تصدير: مدين البنك/الخزينة الدولارية، دائن 2106. */
  public static record(params: {
    customerId: string;
    date: string;
    amountUsd: number;
    exchangeRate: number;
    method: 'bank' | 'cash';
    bankAccountId?: string;
    description?: string;
    /** عرض السعر/الأوردر اللي الدفعة بتخصه — إلزامي لو العميل عنده عرض مفتوح. */
    quotationId?: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): ExportAdvanceResult {
    const guard = AuthorizationService.enforce('export', 'create', params);
    if (!guard.allowed) return { success: false, error: guard.error };

    const db = erpDb.getSnapshot();
    const customer = db.customers.find(c => c.id === params.customerId);
    if (!customer) return { success: false, error: 'العميل غير موجود' };
    if (customer.customerType !== 'export') {
      return { success: false, error: `العميل ${customer.name} مش عميل تصدير — الدفعات المقدمة على 2106 لعملاء التصدير بس` };
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(params.date || '')) return { success: false, error: 'تاريخ الدفعة مطلوب بصيغة YYYY-MM-DD' };
    const usd = r2(params.amountUsd);
    if (!(usd > 0)) return { success: false, error: 'مبلغ الدفعة لازم يكون أكبر من صفر' };
    const rate = r2(params.exchangeRate);
    if (!(rate > 0)) return { success: false, error: 'سعر الصرف مطلوب — سجّل سعر الدولار اللي الفلوس وصلت بيه' };

    // ربط الدفعة بالعرض/الأوردر: إلزامي لو العميل عنده عرض مفتوح، والعميل لوحده
    // حالة احتياطية بس (قرار صاحب النظام 2026-12-06).
    const openQuotes = ExportQuotationService.openFor(customer.id);
    let linkedQuoteId: string | undefined;
    let linkedQuoteNumber: string | undefined;
    if (params.quotationId) {
      const q = openQuotes.find(x => x.id === params.quotationId);
      if (!q) {
        return {
          success: false,
          error: openQuotes.length
            ? `عرض السعر المختار مش من عروض ${customer.name} المفتوحة — المتاح: ${openQuotes.map(x => x.quotationNumber).join(' / ')}`
            : `${customer.name} مفيش ليه عرض سعر مفتوح — سجّل العرض الأول أو سيب الدفعة على العميل`,
        };
      }
      linkedQuoteId = q.id;
      linkedQuoteNumber = q.quotationNumber;
    } else if (openQuotes.length > 0) {
      return {
        success: false,
        error: `العميل ${customer.name} عنده ${openQuotes.length} عرض سعر مفتوح (${openQuotes.map(x => x.quotationNumber).join(' / ')}) — اربط الدفعة بالعرض اللي بتمثله`,
      };
    }

    const advAcc = this.advanceAccount();
    if (!advAcc) return { success: false, error: 'حساب الدفعات المقدمة من عملاء التصدير (2106) مش موجود في دليل الحسابات' };

    let cashAcc: { id: string; code: string; nameAr: string } | undefined;
    let bankId: string | undefined;
    if (params.method === 'bank') {
      const bank = params.bankAccountId
        ? db.bankAccounts.find(b => b.id === params.bankAccountId)
        : db.bankAccounts.find(b => b.currency === 'USD');
      if (!bank) return { success: false, error: 'مفيش حساب بنكي بالدولار — سجّل الحساب البنكي الأول' };
      if (bank.currency !== 'USD') return { success: false, error: `الحساب البنكي ${bank.bankName} بالجنيه — دفعات التصدير بالدولار، اختار حساب دولاري` };
      const gl = db.accounts.find(a => a.id === bank.glAccountId);
      if (!gl) return { success: false, error: 'الحساب البنكي مش مربوط بحساب في دليل الحسابات' };
      cashAcc = { id: gl.id, code: gl.code, nameAr: gl.nameAr };
      bankId = bank.id;
    } else {
      const cash = AccountingEngine.cashAccountForCurrency('USD');
      const gl = cash.accountId ? db.accounts.find(a => a.id === cash.accountId) : undefined;
      if (!gl) return { success: false, error: cash.error || 'خزينة الدولار (1117) مش موجودة في دليل الحسابات' };
      cashAcc = { id: gl.id, code: gl.code, nameAr: gl.nameAr };
    }

    const egp = r2(usd * rate);
    const id = generateErpId('exadv');
    const seq = (db.exportAdvances || []).length + 1;
    const advanceNumber = `EXP-ADV-${params.date.slice(0, 4)}-${String(seq).padStart(4, '0')}`;

    const posted = AccountingEngine.postJournal({
      date: params.date,
      reference: advanceNumber,
      description: `دفعة مقدمة من عميل تصدير ${customer.name} — ${usd.toLocaleString('ar-EG')} دولار بسعر ${rate}`,
      sourceDocumentType: 'export_advance',
      sourceDocumentId: id,
      lines: [
        line(cashAcc.id, cashAcc.code, cashAcc.nameAr, egp, 0, `دفعة مقدمة ${customer.name} — ${usd}$ بسعر ${rate}`, egp, rate, 'EGP'),
        line(advAcc.id, advAcc.code, advAcc.nameAr, 0, egp, `دفعة مقدمة من ${customer.name} (${usd}$)`, egp, rate, 'EGP'),
      ],
    }, guard.userId, guard.userName, params.isTest);
    if (!posted.success || !posted.entry) return { success: false, error: posted.error || 'تعذر ترحيل قيد الدفعة المقدمة' };

    const advance: ExportAdvance = {
      id,
      advanceNumber,
      customerId: customer.id,
      customerName: customer.name,
      date: params.date,
      amountUsd: usd,
      exchangeRate: rate,
      amountEgp: egp,
      method: params.method,
      bankAccountId: bankId,
      description: (params.description || '').trim() || 'دفعة مقدمة قبل الشحن',
      quotationId: linkedQuoteId,
      quotationNumber: linkedQuoteNumber,
      status: 'open',
      appliedUsd: 0,
      remainingUsd: usd,
      applications: [],
      journalEntryId: posted.entry.id,
      journalEntryNumber: posted.entry.entryNumber,
      isTest: params.isTest,
      createdByName: guard.userName,
      createdAt: new Date().toISOString(),
    };

    erpDb.mutate(draft => {
      draft.exportAdvances = [...(draft.exportAdvances || []), advance];
      if (bankId) {
        const b = draft.bankAccounts.find(x => x.id === bankId);
        if (b) b.currentBalance = r2(b.currentBalance + usd); // USD balance
      }
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'التصدير',
        action: 'create',
        recordId: id,
        description: `دفعة مقدمة ${advanceNumber} من ${customer.name}: ${usd.toLocaleString('ar-EG')}$ بسعر ${rate} (${egp.toLocaleString('ar-EG')} ج.م) على 2106 — قيد ${posted.entry!.entryNumber}`,
      });
    });

    return { success: true, advance, message: `تم تسجيل دفعة مقدمة ${advanceNumber} — ${usd.toLocaleString('ar-EG')}$ على حساب 2106` };
  }

  /**
   * تطبيق دفعة مقدمة على فاتورة تصدير: تخرج من 2106 بسعر الدفعة، وتقلّل 1106
   * بسعر الفاتورة، وفرق السعرين ربح/خسارة عملة.
   */
  public static apply(params: {
    advanceId: string;
    invoiceId: string;
    date: string;
    amountUsd?: number;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): ExportAdvanceResult {
    const guard = AuthorizationService.enforce('export', 'create', params);
    if (!guard.allowed) return { success: false, error: guard.error };

    const db = erpDb.getSnapshot();
    const advance = (db.exportAdvances || []).find(a => a.id === params.advanceId);
    if (!advance) return { success: false, error: 'الدفعة المقدمة غير موجودة' };
    if (advance.remainingUsd <= 0.0001) return { success: false, error: `الدفعة ${advance.advanceNumber} اتطبقت بالكامل — مفيش متبقي` };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(params.date || '')) return { success: false, error: 'تاريخ التطبيق مطلوب بصيغة YYYY-MM-DD' };

    const invoice = db.salesInvoices.find(i => i.id === params.invoiceId);
    if (!invoice) return { success: false, error: 'الفاتورة غير موجودة' };
    if (invoice.status !== 'posted') return { success: false, error: `الفاتورة ${invoice.invoiceNumber} غير مرحّلة — التطبيق على فاتورة مرحّلة بس` };
    if (invoice.channel !== 'export') return { success: false, error: `الفاتورة ${invoice.invoiceNumber} مش فاتورة تصدير` };
    if (invoice.customerId !== advance.customerId) {
      return { success: false, error: `الدفعة لعميل (${advance.customerName}) والفاتورة لعميل تاني — مفيش تطبيق بين عميلين` };
    }

    // المتبقي على الفاتورة بالدولار = إجماليها ناقص اللي اتطبق عليها من دفعات مقدمة.
    const appliedOnInvoice = (db.exportAdvances || [])
      .flatMap(a => a.applications || [])
      .filter(ap => ap.invoiceId === invoice.id)
      .reduce((s, ap) => s + ap.amountUsd, 0);
    const invoiceRemainingUsd = r2(invoice.totalAmount - appliedOnInvoice);
    if (invoiceRemainingUsd <= 0.0001) return { success: false, error: `الفاتورة ${invoice.invoiceNumber} مغطاة بالكامل بدفعات مقدمة` };

    const usd = r2(params.amountUsd && params.amountUsd > 0 ? params.amountUsd : advance.remainingUsd);
    if (usd > advance.remainingUsd + 0.0001) {
      return { success: false, error: `المتبقي في الدفعة ${advance.remainingUsd.toLocaleString('ar-EG')}$ — مش ممكن تطبيق ${usd.toLocaleString('ar-EG')}$` };
    }
    if (usd > invoiceRemainingUsd + 0.0001) {
      return { success: false, error: `المتبقي على الفاتورة ${invoiceRemainingUsd.toLocaleString('ar-EG')}$ — مش ممكن تطبيق ${usd.toLocaleString('ar-EG')}$` };
    }

    const advAcc = this.advanceAccount();
    if (!advAcc) return { success: false, error: 'حساب 2106 مش موجود في دليل الحسابات' };
    const recvId = AccountingEngine.getMappedAccountId('customer_receivable_export', 'acc-1106');
    const recvAcc = db.accounts.find(a => a.id === recvId);
    if (!recvAcc) return { success: false, error: 'حساب مديونية عملاء التصدير (1106) مش موجود' };

    const egpAtAdvanceRate = r2(usd * advance.exchangeRate);
    const egpAtInvoiceRate = r2(usd * invoice.exchangeRate);
    const fxDifference = r2(egpAtAdvanceRate - egpAtInvoiceRate); // موجب = فرق لصالح الشركة

    const lines: JournalLine[] = [
      line(advAcc.id, advAcc.code, advAcc.nameAr, egpAtAdvanceRate, 0, `تطبيق دفعة ${advance.advanceNumber} على الفاتورة ${invoice.invoiceNumber}`, egpAtAdvanceRate, advance.exchangeRate, 'EGP'),
      line(recvAcc.id, recvAcc.code, recvAcc.nameAr, 0, egpAtInvoiceRate, `تسوية مديونية ${invoice.invoiceNumber} بسعر الفاتورة ${invoice.exchangeRate}`, egpAtInvoiceRate, invoice.exchangeRate, 'EGP'),
    ];
    if (Math.abs(fxDifference) > 0.01) {
      const fxId = AccountingEngine.getMappedAccountId(fxDifference > 0 ? 'fx_gain' : 'fx_loss', fxDifference > 0 ? 'acc-4105' : 'acc-7101');
      const fxAcc = db.accounts.find(a => a.id === fxId);
      if (fxAcc) {
        lines.push(fxDifference > 0
          ? line(fxAcc.id, fxAcc.code, fxAcc.nameAr, 0, fxDifference, `فرق صرف دفعة ${advance.advanceNumber} على ${invoice.invoiceNumber}`, fxDifference, invoice.exchangeRate, 'EGP')
          : line(fxAcc.id, fxAcc.code, fxAcc.nameAr, Math.abs(fxDifference), 0, `فرق صرف دفعة ${advance.advanceNumber} على ${invoice.invoiceNumber}`, Math.abs(fxDifference), invoice.exchangeRate, 'EGP'));
      }
    }

    const posted = AccountingEngine.postJournal({
      date: params.date,
      reference: `EXP-ADV-APPLY-${advance.advanceNumber}`,
      description: `تطبيق دفعة مقدمة ${advance.advanceNumber} على فاتورة التصدير ${invoice.invoiceNumber} — ${usd.toLocaleString('ar-EG')}$`,
      sourceDocumentType: 'export_advance_application',
      sourceDocumentId: advance.id,
      lines,
    }, guard.userId, guard.userName, params.isTest);
    if (!posted.success || !posted.entry) return { success: false, error: posted.error || 'تعذر ترحيل قيد التطبيق' };

    const application = {
      id: generateErpId('exadva'),
      date: params.date,
      invoiceId: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      amountUsd: usd,
      amountEgpAtAdvanceRate: egpAtAdvanceRate,
      amountEgpAtInvoiceRate: egpAtInvoiceRate,
      fxDifference,
      journalEntryId: posted.entry.id,
      journalEntryNumber: posted.entry.entryNumber,
      createdByName: guard.userName,
      createdAt: new Date().toISOString(),
    };

    erpDb.mutate(draft => {
      const target = (draft.exportAdvances || []).find(a => a.id === advance.id);
      if (!target) return;
      target.applications = [...(target.applications || []), application];
      target.appliedUsd = r2(target.appliedUsd + usd);
      target.remainingUsd = r2(target.amountUsd - target.appliedUsd);
      target.status = target.remainingUsd > 0.0001 ? 'open' : 'applied';

      const cust = draft.customers.find(c => c.id === invoice.customerId);
      if (cust) cust.currentBalance = (cust.currentBalance || 0) - (cust.currency === 'USD' ? usd : egpAtInvoiceRate);

      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'التصدير',
        action: 'post',
        recordId: advance.id,
        description: `تطبيق ${advance.advanceNumber} على ${invoice.invoiceNumber}: ${usd.toLocaleString('ar-EG')}$ — من 2106 ${egpAtAdvanceRate.toLocaleString('ar-EG')} ج.م، من 1106 ${egpAtInvoiceRate.toLocaleString('ar-EG')} ج.م، فرق صرف ${fxDifference.toLocaleString('ar-EG')} ج.م — قيد ${posted.entry!.entryNumber}`,
      });
    });

    return {
      success: true,
      message: `تم تطبيق ${usd.toLocaleString('ar-EG')}$ من ${advance.advanceNumber} على ${invoice.invoiceNumber} — فرق صرف ${fxDifference.toLocaleString('ar-EG')} ج.م (${fxDifference >= 0 ? 'ربح 4105' : 'خسارة 7101'})`,
    };
  }
}
