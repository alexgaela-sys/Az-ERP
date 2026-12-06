// Year-end close (إقفال السنة المالية) and the carry-forward of the year's result
// to retained earnings (الأرباح المحتجزة 3102).
//
// What was missing before this: closing a MONTH was possible (AccountingView →
// الفترات المالية), but the year itself never closed. Revenue and expense
// accounts kept accumulating forever, so every new year started with last
// year's P&L balances still sitting on the trial balance and equity never
// received the year's result. Anyone who wanted a proper year-end had to build
// the closing entry by hand from the ledger — and if they got one line wrong the
// trial balance still balanced while equity was wrong.
//
// The rule here, same as the rest of the money documents:
//  - one balanced closing entry dated 31/12 of the year: every revenue and
//    expense account is zeroed by the opposite of its own balance, and the net
//    result lands on 3102 (credit = profit, debit = loss);
//  - nothing is deleted and no journal is edited — reopening a year posts a
//    documented reversal of the closing entry (the reversal.ts rule);
//  - closing needs a written reason, is limited to the Super Admin (the same
//    'cancel' guard the period close uses), and every close/reopen writes an
//    audit line;
//  - the year cannot be closed twice, and the close is refused while the
//    closing date's period is closed (the entry has nowhere to post).
//
// YZ-64 (تقرير الاختبار 2026-12-06): إقفال السنة وترحيل الأرباح المحتجزة.
import { erpDb, generateErpId } from './db';
import { AccountingEngine } from './accounting';
import { AuthorizationService, GuardOptions } from './authorization';
import {
  isDebitNatureCategory,
  type Account,
  type AccountCategory,
  type FiscalYearClose,
  type JournalLine,
} from '../types/erp';

export interface YearCloseOptions extends GuardOptions {
  reason?: string;
}

export interface YearCloseLine {
  accountId: string;
  accountCode: string;
  accountNameAr: string;
  category: AccountCategory;
  /** الرصيد قبل الإقفال: موجب = مدين، سالب = دائن. */
  balance: number;
  debit: number;
  credit: number;
}

export interface YearClosePreview {
  year: number;
  closingDate: string;
  retainedEarningsAccountId: string;
  retainedEarningsNameAr: string;
  revenueTotal: number;
  expenseTotal: number;
  /** موجب = ربح، سالب = خسارة. */
  netProfit: number;
  lines: YearCloseLine[];
  /** أسباب تمنع الإقفال الآن — فاضية يعني الإقفال جاهز. */
  blockers: string[];
  canClose: boolean;
  closed?: FiscalYearClose;
}

export interface YearCloseResult {
  success: boolean;
  error?: string;
  message?: string;
  close?: FiscalYearClose;
}

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const PNL_CATEGORIES: AccountCategory[] = ['Revenue', 'Other Income', 'COGS', 'Operating Expenses', 'Other Expenses'];
const CLOSE_SOURCE = 'year_close';

function bounds(year: number) {
  return { from: `${year}-01-01`, to: `${year}-12-31`, closingDate: `${year}-12-31` };
}

/** المدين والدائن لكل حساب إيراد/مصروف في السنة، من القيود المرحّلة نفسها. */
function pnlTotals(year: number): Map<string, { dr: number; cr: number }> {
  const db = erpDb.getSnapshot();
  const { from, to } = bounds(year);
  const totals = new Map<string, { dr: number; cr: number }>();
  const pnl = new Set(
    db.accounts.filter(a => !a.isHeader && PNL_CATEGORIES.includes(a.category)).map(a => a.id)
  );
  for (const je of db.journalEntries) {
    if (!je.isPosted) continue;
    // قيد الإقفال نفسه مش حركة السنة: بعد الإقفال أرصدة الحسابات بتبقى صفر،
    // وبعد إعادة الفتح قيد الإقفال + قيده العكسي بيتلاشوا مع بعض — فلو استثنينا
    // قيد الإقفال هنا كان العكسي هيفضل لوحده ويضاعف الإيراد.
    if (je.date < from || je.date > to) continue;
    for (const line of je.lines) {
      if (!pnl.has(line.accountId)) continue;
      const t = totals.get(line.accountId) || { dr: 0, cr: 0 };
      t.dr += Number(line.debit) || 0;
      t.cr += Number(line.credit) || 0;
      totals.set(line.accountId, t);
    }
  }
  return totals;
}

function activeClose(year: number): FiscalYearClose | undefined {
  const db = erpDb.getSnapshot();
  return (db.fiscalYearCloses || []).find(c => c.year === year && !c.reopenedAt);
}

function retainedEarningsAccount(): Account | undefined {
  const db = erpDb.getSnapshot();
  const id = AccountingEngine.getMappedAccountId('retained_earnings', 'acc-3102');
  return db.accounts.find(a => a.id === id) || db.accounts.find(a => a.code === '3102');
}

/** السنوات اللي فيها أي حركة مرحّلة — عشان شاشة الإقفال تعرضها من غير كتابة يدوية. */
function yearsWithEntries(): number[] {
  const db = erpDb.getSnapshot();
  const years = new Set<number>();
  for (const je of db.journalEntries) {
    if (!je.isPosted || je.sourceDocumentType === CLOSE_SOURCE) continue;
    const y = Number((je.date || '').slice(0, 4));
    if (y) years.add(y);
  }
  return Array.from(years);
}

export class YearCloseService {
  /** كل السنوات المتاحة للاختيار (اللي فيها حركة + المقفولة). */
  public static availableYears(): number[] {
    const closed = (erpDb.getSnapshot().fiscalYearCloses || []).map(c => c.year);
    return Array.from(new Set([...yearsWithEntries(), ...closed])).sort((a, b) => b - a);
  }

  public static listCloses(): FiscalYearClose[] {
    return (erpDb.getSnapshot().fiscalYearCloses || []).slice().sort((a, b) => b.year - a.year);
  }

  /**
   * معاينة الإقفال: أرصدة الإيرادات والمصروفات للسنة، صافي الربح/الخسارة،
   * والقيد اللي هيترحّل — من غير أي ترحيل.
   */
  public static preview(year: number): YearClosePreview {
    const db = erpDb.getSnapshot();
    const { closingDate } = bounds(year);
    const retained = retainedEarningsAccount();
    const totals = pnlTotals(year);
    const lines: YearCloseLine[] = [];
    let revenueTotal = 0;
    let expenseTotal = 0;

    for (const account of db.accounts) {
      if (account.isHeader || !PNL_CATEGORIES.includes(account.category)) continue;
      const t = totals.get(account.id);
      if (!t) continue;
      const balance = r2(t.dr - t.cr); // موجب = مدين
      if (Math.abs(balance) < 0.005) continue;
      // الإقفال = عكس الرصيد: حساب مدين بيتقفل بالدائن والعكس.
      const debit = balance < 0 ? r2(-balance) : 0;
      const credit = balance > 0 ? balance : 0;
      lines.push({
        accountId: account.id,
        accountCode: account.code,
        accountNameAr: account.nameAr,
        category: account.category,
        balance,
        debit,
        credit,
      });
      if (isDebitNatureCategory(account.category)) expenseTotal += balance;
      else revenueTotal += -balance;
    }

    revenueTotal = r2(revenueTotal);
    expenseTotal = r2(expenseTotal);
    const netProfit = r2(revenueTotal - expenseTotal);
    const closed = activeClose(year);

    const blockers: string[] = [];
    if (!retained) {
      blockers.push('حساب الأرباح المحتجزة (3102) مش موجود في دليل الحسابات — الإقفال محتاج الحساب ده عشان يستقبل نتيجة السنة');
    }
    if (closed) {
      blockers.push(`السنة ${year} مقفولة بالفعل بقيد ${closed.closingEntryNumber} بتاريخ ${closed.closedAt.slice(0, 10)} — افتحها الأول لو محتاج تعدّل`);
    }
    const period = AccountingEngine.isPeriodOpen(closingDate);
    if (!period.isOpen) {
      blockers.push(period.errorAr || `مفيش فترة مالية مفتوحة تغطي ${closingDate} — قيد الإقفال بتاريخ ${closingDate} ومحتاج الفترة دي مفتوحة`);
    }
    if (lines.length === 0) {
      blockers.push(`مفيش أرصدة إيرادات أو مصروفات مرحّلة في سنة ${year} — مفيش حاجة تتقفل`);
    }

    return {
      year,
      closingDate,
      retainedEarningsAccountId: retained?.id || '',
      retainedEarningsNameAr: retained ? `${retained.code} — ${retained.nameAr}` : '',
      revenueTotal,
      expenseTotal,
      netProfit,
      lines,
      blockers,
      canClose: blockers.length === 0,
      closed,
    };
  }

  /**
   * ترحيل قيد إقفال السنة. القيد بيفضل ثابت ومش بيتعدل: إعادة الفتح بترحيل
   * قيد عكسي موثق (reopenYear).
   */
  public static closeYear(year: number, opts: YearCloseOptions = {}): YearCloseResult {
    const guard = AuthorizationService.enforce('accounting', 'cancel', opts);
    if (!guard.allowed) {
      return { success: false, error: `إقفال السنة مقصور على المشرف العام (Super Admin) — ${guard.error || 'ليس لديك صلاحية على المحاسبة'}` };
    }
    const reason = (opts.reason || '').trim();
    if (reason.length < 3) {
      return { success: false, error: 'سبب إقفال السنة مطلوب — اكتب سبب الإقفال (بيتسجل في سجل العمليات)' };
    }

    const preview = this.preview(year);
    if (!preview.canClose) {
      return { success: false, error: preview.blockers[0] };
    }

    const closeId = generateErpId('ycl');
    const lines: JournalLine[] = preview.lines.map(l => ({
      id: '',
      journalEntryId: '',
      accountId: l.accountId,
      accountCode: l.accountCode,
      accountNameAr: l.accountNameAr,
      debit: l.debit,
      credit: l.credit,
      description: `إقفال حساب ${l.accountCode} — سنة ${year}`,
    } as JournalLine));

    // الطرف المقابل: صافي نتيجة السنة على الأرباح المحتجزة.
    if (Math.abs(preview.netProfit) >= 0.005) {
      const retained = retainedEarningsAccount();
      if (!retained) return { success: false, error: 'حساب الأرباح المحتجزة (3102) مش موجود في دليل الحسابات' };
      lines.push({
        id: '',
        journalEntryId: '',
        accountId: retained.id,
        accountCode: retained.code,
        accountNameAr: retained.nameAr,
        debit: preview.netProfit < 0 ? r2(-preview.netProfit) : 0,
        credit: preview.netProfit > 0 ? preview.netProfit : 0,
        description: `صافي ${preview.netProfit >= 0 ? 'ربح' : 'خسارة'} سنة ${year} — ترحيل للأرباح المحتجزة`,
      } as JournalLine);
    }

    const posted = AccountingEngine.postJournal({
      date: preview.closingDate,
      reference: `YEAR-CLOSE-${year}`,
      description: `إقفال السنة المالية ${year} — صافي ${preview.netProfit >= 0 ? 'ربح' : 'خسارة'} ${Math.abs(preview.netProfit).toLocaleString('ar-EG')} ج.م إلى ${preview.retainedEarningsNameAr}`,
      sourceDocumentType: CLOSE_SOURCE,
      sourceDocumentId: closeId,
      lines,
    }, guard.userId, guard.userName, opts.isTest);
    if (!posted.success || !posted.entry) {
      return { success: false, error: posted.error || 'تعذر ترحيل قيد إقفال السنة' };
    }

    const close: FiscalYearClose = {
      id: closeId,
      year,
      closedAt: new Date().toISOString(),
      closedByUserId: guard.userId || '',
      closedByUserName: guard.userName || '',
      reason,
      closingEntryId: posted.entry.id,
      closingEntryNumber: posted.entry.entryNumber,
      revenueTotal: preview.revenueTotal,
      expenseTotal: preview.expenseTotal,
      netProfit: preview.netProfit,
      retainedEarningsAccountId: preview.retainedEarningsAccountId,
      isTest: opts.isTest,
    };

    erpDb.mutate(draft => {
      draft.fiscalYearCloses = [...(draft.fiscalYearCloses || []), close];
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'المحاسبة العامة',
        action: 'cancel',
        recordId: closeId,
        description: `إقفال السنة المالية ${year} بقيد ${posted.entry!.entryNumber}: إيرادات ${preview.revenueTotal.toLocaleString('ar-EG')} — مصروفات ${preview.expenseTotal.toLocaleString('ar-EG')} — صافي ${preview.netProfit >= 0 ? 'ربح' : 'خسارة'} ${Math.abs(preview.netProfit).toLocaleString('ar-EG')} ج.م. السبب: ${reason}`,
      });
    });

    return {
      success: true,
      close,
      message: `تم إقفال سنة ${year}: ${preview.lines.length} حساب اتقفل، وصافي ${preview.netProfit >= 0 ? 'ربح' : 'خسارة'} ${Math.abs(preview.netProfit).toLocaleString('ar-EG')} ج.م اترحّل على ${preview.retainedEarningsNameAr} بقيد ${posted.entry.entryNumber}`,
    };
  }

  /**
   * إعادة فتح سنة مقفولة: قيد عكسي موثق لقيد الإقفال. القيد الأصلي بيفضل في
   * الدفاتر ومعلَّم إنه معكوس — مفيش حذف ولا تعديل.
   */
  public static reopenYear(year: number, opts: YearCloseOptions = {}): YearCloseResult {
    const guard = AuthorizationService.enforce('accounting', 'cancel', opts);
    if (!guard.allowed) {
      return { success: false, error: `إعادة فتح السنة مقصورة على المشرف العام (Super Admin) — ${guard.error || 'ليس لديك صلاحية على المحاسبة'}` };
    }
    const reason = (opts.reason || '').trim();
    if (reason.length < 3) {
      return { success: false, error: 'سبب إعادة الفتح مطلوب — اكتب سبب إعادة فتح السنة (بيتسجل في سجل العمليات)' };
    }
    const close = activeClose(year);
    if (!close) return { success: false, error: `السنة ${year} مش مقفولة — مفيش حاجة تتعاد` };

    const reversed = AccountingEngine.reverseJournal(close.closingEntryId, reason, guard.userId || '', guard.userName || '', { allowDocumentOwned: true });
    if (!reversed.success || !reversed.reversalEntry) {
      return { success: false, error: reversed.error || 'تعذر ترحيل القيد العكسي لإقفال السنة' };
    }

    const reopenNumber = reversed.reversalEntry.entryNumber;
    erpDb.mutate(draft => {
      const c = (draft.fiscalYearCloses || []).find(x => x.id === close.id);
      if (!c) return;
      c.reopenedAt = new Date().toISOString();
      c.reopenReason = reason;
      c.reopenEntryId = reversed.reversalEntry!.id;
      c.reopenEntryNumber = reopenNumber;
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'المحاسبة العامة',
        action: 'edit',
        recordId: close.id,
        description: `إعادة فتح السنة المالية ${year} بقيد عكسي ${reopenNumber} لقيد الإقفال ${close.closingEntryNumber}. السبب: ${reason}`,
      });
    });

    return { success: true, message: `تم إعادة فتح سنة ${year} بقيد عكسي ${reopenNumber} — أرصدة الإيرادات والمصروفات رجعت زي ما كانت` };
  }
}
