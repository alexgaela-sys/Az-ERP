// Accounting Engine: Double-Entry Validation, Period Checking, Auto-Posting & Financial Statements
import { erpDb, generateErpId, INITIAL_ACCOUNTS, buildInitialPeriods } from './db';
import { JournalEntry, JournalLine, Account, AccountingPeriod, isDebitNatureCategory } from '../types/erp';
import { AuthorizationService, GuardOptions } from './authorization';

export interface ValidationResult {
  valid: boolean;
  errorAr?: string;
}

export class AccountingEngine {
  /**
   * Check if a given date falls inside an open accounting period.
   * Closed periods reject any new postings!
   */
  public static isPeriodOpen(dateStr: string): { isOpen: boolean; period?: AccountingPeriod; errorAr?: string } {
    const db = erpDb.getSnapshot();
    const targetDate = new Date(dateStr);
    
    // Find matching period
    const matchedPeriod = db.accountingPeriods.find(p => {
      const start = new Date(p.startDate);
      const end = new Date(p.endDate);
      end.setHours(23, 59, 59, 999);
      return targetDate >= start && targetDate <= end;
    });

    if (!matchedPeriod) {
      // If no exact period configured, verify if any closed period covers it
      const closedConflict = db.accountingPeriods.find(p => {
        if (!p.isClosed) return false;
        const start = new Date(p.startDate);
        const end = new Date(p.endDate);
        end.setHours(23, 59, 59, 999);
        return targetDate >= start && targetDate <= end;
      });
      if (closedConflict) {
        return { isOpen: false, period: closedConflict, errorAr: `لا يمكن ترحيل قيود في فترة مالية مغلقة (${closedConflict.nameAr})` };
      }
      // YZ-41 (قرار عبدالله، 5 ديسمبر): a date that NO accounting period covers
      // must be REJECTED, not posted silently. "Open by default" meant a
      // document dated in a month nobody ever opened (or opened wrongly) landed
      // in the ledger with no period governing it, and no closing could ever
      // cover it. The message names the exact date and the way out.
      return {
        isOpen: false,
        errorAr: `لا توجد فترة مالية تغطي تاريخ المستند (${dateStr}) — افتح فترة مالية تغطي التاريخ ده من تبويب "الفترات المالية والإقفال" قبل الترحيل`,
      };
    }

    if (matchedPeriod.isClosed) {
      return { isOpen: false, period: matchedPeriod, errorAr: `الفترة المالية (${matchedPeriod.nameAr}) مغلقة ماليًا ومحظور إجراء قيود يومية عليها` };
    }

    return { isOpen: true, period: matchedPeriod };
  }

  /**
   * Validate double entry journal constraints:
   * 1. Total Debit == Total Credit (Tolerance 0.001)
   * 2. No posting to header accounts
   * 3. Must have at least 2 lines
   * 4. Date must be in an open period
   */
  public static validateJournalEntry(entry: Omit<JournalEntry, 'id' | 'entryNumber' | 'isPosted' | 'totalDebit' | 'totalCredit' | 'createdUserId'>): ValidationResult {
    if (!entry.lines || entry.lines.length < 2) {
      return { valid: false, errorAr: 'القيد المحاسبي يجب أن يحتوي على طرفين على الأقل (مدين ودائن)' };
    }

    // YZ-12 fix: a document dated years in the future (e.g. 2030 or 2035,
    // tested and found to post without complaint) used to be accepted with
    // no sanity check at all — almost always a typo (wrong year/century)
    // rather than a real forward-dated transaction. This single choke point
    // (every workflow function ultimately posts through here) rejects a
    // document date more than 2 years past today, while still allowing
    // ordinary near-term post-dated items (post-dated cheques, etc.).
    const targetDateForSanity = new Date(entry.date);
    if (!isNaN(targetDateForSanity.getTime())) {
      const maxAllowedDate = new Date();
      maxAllowedDate.setFullYear(maxAllowedDate.getFullYear() + 2);
      if (targetDateForSanity > maxAllowedDate) {
        return { valid: false, errorAr: `تاريخ المستند (${entry.date}) بعيد جداً في المستقبل — يُرجى التأكد من صحة السنة قبل الترحيل` };
      }
    }

    // Verify open period
    const periodCheck = this.isPeriodOpen(entry.date);
    if (!periodCheck.isOpen) {
      return { valid: false, errorAr: periodCheck.errorAr || 'الفترة المحاسبية مغلقة' };
    }

    const db = erpDb.getSnapshot();
    const accountsMap = new Map<string, Account>();
    db.accounts.forEach(acc => accountsMap.set(acc.id, acc));

    let totalDebit = 0;
    let totalCredit = 0;
    // YZ-24 fix: a journal entry with the SAME account on both sides (e.g. a
    // manual entry debiting and crediting account 1101) used to be accepted
    // with no check at all — it is always meaningless for that account (its
    // balance nets to zero regardless of the amounts), so it is rejected
    // regardless of which amounts were entered.
    const debitedAccounts = new Set<string>();
    const creditedAccounts = new Set<string>();

    for (let i = 0; i < entry.lines.length; i++) {
      const line = entry.lines[i];
      const account = accountsMap.get(line.accountId);

      if (!account) {
        return { valid: false, errorAr: `الحساب رقم ${line.accountCode || line.accountId} غير موجود بدليل الحسابات` };
      }

      if (account.isHeader) {
        return { valid: false, errorAr: `مرفوض: لا يمكن الترحيل على حساب رئيسي تجميعي (${account.code} - ${account.nameAr})، يجب اختيار حساب فرعي تحليلي` };
      }

      const debit = Number(line.debit) || 0;
      const credit = Number(line.credit) || 0;

      if (debit < 0 || credit < 0) {
        return { valid: false, errorAr: 'لا يُسمح بإدخال مبالغ سالبة في طرفي القيد' };
      }

      if (debit === 0 && credit === 0) {
        return { valid: false, errorAr: `يجب تحديد مبلغ مدين أو دائن للسطر رقم ${i + 1}` };
      }

      if (debit > 0) debitedAccounts.add(line.accountId);
      if (credit > 0) creditedAccounts.add(line.accountId);

      totalDebit += debit;
      totalCredit += credit;
    }

    for (const accId of debitedAccounts) {
      if (creditedAccounts.has(accId)) {
        const acc = accountsMap.get(accId);
        return { valid: false, errorAr: `القيد مرفوض: نفس الحساب (${acc?.code || accId} - ${acc?.nameAr || ''}) موجود في طرفي القيد (مدين ودائن) — هذا لا يغيّر رصيده ولا معنى له محاسبيًا` };
      }
    }

    const difference = Math.abs(totalDebit - totalCredit);
    if (difference > 0.01) {
      return {
        valid: false,
        errorAr: `القيد غير متزن ماليًا! إجمالي المدين (${totalDebit.toFixed(2)}) لا يساوي إجمالي الدائن (${totalCredit.toFixed(2)}) - الفرق: ${difference.toFixed(2)} ج.م`
      };
    }

    return { valid: true };
  }

  /**
   * Post a balanced journal entry into General Ledger
   */
  public static postJournal(
    entryData: Omit<JournalEntry, 'id' | 'entryNumber' | 'isPosted' | 'totalDebit' | 'totalCredit' | 'createdUserId'>,
    userId: string = 'usr-admin',
    userName: string = 'مدير النظام',
    isTest?: boolean
  ): { success: boolean; entry?: JournalEntry; error?: string } {
    // YZ-42 (بند 14): a journal that BELONGS to a document (sales invoice,
    // purchase invoice, payment, cheque, production close, custody movement…)
    // is posted as part of that document's own action, and that action is
    // already gated by its module permission (sales:create, purchasing:create,
    // treasury:create…). Requiring accounting:post on top of it meant a Sales /
    // Purchasing / Treasury user could not create their own document at all —
    // the document was refused because its journal was. Manual journals, which
    // have no document behind them, still require accounting:post.
    const MANUAL_JOURNAL_TYPES = ['manual_journal', 'manual', 'opening_balance', ''];
    const isDocumentJournal = !!entryData.sourceDocumentType
      && !MANUAL_JOURNAL_TYPES.includes(entryData.sourceDocumentType);
    if (!isDocumentJournal) {
      const guard = AuthorizationService.enforce('accounting', 'post', { userId, userName, isTest } as GuardOptions);
      if (!guard.allowed) {
        return { success: false, error: guard.error };
      }
      userId = guard.userId;
      userName = guard.userName || userName;
    } else {
      userId = userId || AuthorizationService.SYSTEM_USER_ID;
      userName = userName || 'System Runner';
    }

    const validation = this.validateJournalEntry(entryData);
    if (!validation.valid) {
      return { success: false, error: validation.errorAr };
    }

    let createdEntry: JournalEntry | undefined;

    erpDb.mutate((draft) => {
      const totalDebit = entryData.lines.reduce((sum, l) => sum + (Number(l.debit) || 0), 0);
      const totalCredit = entryData.lines.reduce((sum, l) => sum + (Number(l.credit) || 0), 0);

      const count = draft.journalEntries.length + 1;
      const entryNumber = `JV-${new Date().getFullYear()}-${String(count).padStart(5, '0')}`;

      const newId = generateErpId('jv');
      createdEntry = {
        ...entryData,
        id: newId,
        entryNumber,
        isPosted: true,
        postedAt: new Date().toISOString(),
        totalDebit,
        totalCredit,
        createdUserId: userId,
        isTest,
        lines: entryData.lines.map((l, idx) => ({
          ...l,
          id: `jvl-${newId}-${idx + 1}`,
          journalEntryId: newId,
        }))
      };

      draft.journalEntries.push(createdEntry);

      // Update account balances (single canonical nature rule from types/erp.ts)
      createdEntry.lines.forEach((line) => {
        const acc = draft.accounts.find(a => a.id === line.accountId);
        if (acc) {
          const isDebitNature = isDebitNatureCategory(acc.category);
          const impact = isDebitNature ? (line.debit - line.credit) : (line.credit - line.debit);
          acc.currentBalance = (acc.currentBalance || 0) + impact;
        }
      });

      // Audit Log
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId,
        userName,
        module: 'المحاسبة العامة',
        action: 'post',
        recordId: newId,
        description: `ترحيل قيد يومية متزن رقم ${entryNumber} بقيمة ${totalDebit.toLocaleString('ar-EG')} ج.م: ${entryData.description}`,
      });
    });

    return { success: true, entry: createdEntry };
  }

  /**
   * Reverse an existing posted journal entry (Cancellation via reversal)
   */
  public static reverseJournal(
    originalEntryId: string, 
    reason: string, 
    userId: string = 'usr-admin',
    userName: string = 'مدير النظام',
    /**
     * YZ-open-items #4: internal document-cancel paths (documentAdmin, scrap
     * sale cancel) legitimately reverse the journals they own. A user picking
     * the same entry in the ledger screen must NOT be able to: reversing a
     * document-owned journal leaves stock and the party's subledger balance
     * un-synchronised (the document itself is still posted). Only those
     * internal callers pass `true`.
     */
    opts: { allowDocumentOwned?: boolean } = {},
  ): { success: boolean; reversalEntry?: JournalEntry; error?: string } {
    // YZ-42 (بند 14): internal document-cancel paths (documentAdmin, scrap sale)
    // already enforced that document module's own 'cancel' permission before
    // getting here. Requiring accounting:cancel on top of it blocked a Sales
    // Manager from cancelling their own invoice. Reversing from the ledger
    // screen still requires accounting:cancel.
    if (!opts.allowDocumentOwned) {
      const guard = AuthorizationService.enforce('accounting', 'cancel', { userId, userName } as GuardOptions);
      if (!guard.allowed) {
        return { success: false, error: guard.error };
      }
      userId = guard.userId;
      userName = guard.userName || userName;
    }

    const db = erpDb.getSnapshot();
    const original = db.journalEntries.find(j => j.id === originalEntryId);

    if (!original) {
      return { success: false, error: 'القيد المحاسبي الأصلي غير موجود' };
    }

    if (original.isReversed) {
      return { success: false, error: 'تم إلغاء وعكس هذا القيد المحاسبي مسبقًا' };
    }

    // F11: a reversal entry is ITSELF a reversal of its source journal. Reversing it
    // again would post a second, duplicate reversal of the same economic event while
    // the original journal stays flagged isReversed — i.e. the same transaction ends up
    // reversed twice. Independent (non-reversal) journals remain fully reversible.
    if (original.sourceDocumentType === 'journal_reversal') {
      return {
        success: false,
        error: `هذا القيد عكسي للقيد ${original.reference || original.entryNumber} ولا يجوز عكس القيد العكسي مرة أخرى؛ يتم التصحيح بقيد تسوية مستقل`,
      };
    }

    // YZ-open-items #4: a journal that belongs to a DOCUMENT must be cancelled
    // through that document, never reversed on its own from the ledger. The
    // reversal alone rebalances the GL while the document keeps its stock
    // movement and its effect on the customer/supplier card, so the subledger
    // and the GL drift apart silently. Manual journals (and legacy entries with
    // no source) stay fully reversible from the ledger.
    const DOCUMENT_OWNED_SOURCES = new Set([
      'purchase_invoice', 'sales_invoice', 'sales_return', 'sales_return_cogs',
      'purchase_return', 'supplier_payment', 'supplier_adjustment',
      'treasury_transaction', 'scrap_sale', 'scrap_sale_cost',
      'production_conversion_cost', 'quality_inspection_routing',
      'rep_custody_load', 'rep_custody_sale', 'rep_custody_sale_cogs',
      'rep_custody_settlement', 'rep_custody_shortage', 'withholding_adjustment',
    ]);
    if (!opts.allowDocumentOwned && DOCUMENT_OWNED_SOURCES.has(String(original.sourceDocumentType || ''))) {
      return {
        success: false,
        error: `هذا القيد تابع لمستند (${original.sourceDocumentType}) ولا يجوز عكسه من دفتر القيود — العكس لوحده بيسيب المخزون أو رصيد الطرف غير متزامن مع الأستاذ. ألغِ المستند نفسه من شاشته وسيتولى عكس كل قيوده.`,
      };
    }

    // YZ-46 (بند 11): a reversal used to be dated TODAY no matter when the original
    // was posted, and only today's period was checked. Cancelling a September
    // invoice in December left September's report showing a live invoice while the
    // reversal sat in December — the closed month was never corrected, and its
    // figures silently stopped matching the ledger. The reversal now carries the
    // ORIGINAL entry's date, so the month it was booked in nets out, and that
    // month's period must be open — a closed period is never rewritten behind the
    // user's back; reopen it first from the periods tab.
    const todayStr = new Date().toISOString().split('T')[0];
    const reversalDate = String(original.date || todayStr).slice(0, 10) || todayStr;
    const periodCheck = this.isPeriodOpen(reversalDate);
    if (!periodCheck.isOpen) {
      return {
        success: false,
        error: `لا يمكن إجراء قيد عكسي: القيد الأصلي بتاريخ ${reversalDate} — ${periodCheck.errorAr}`,
      };
    }

    let reversalEntry: JournalEntry | undefined;

    erpDb.mutate((draft) => {
      const origInDraft = draft.journalEntries.find(j => j.id === originalEntryId);
      if (!origInDraft) return;

      const reversalLines: JournalLine[] = origInDraft.lines.map((line, idx) => ({
        ...line,
        id: `rev-line-${originalEntryId}-${idx + 1}`,
        journalEntryId: '',
        debit: line.credit, // swap debit and credit
        credit: line.debit,
        description: `قيد عكسي للقيد ${origInDraft.entryNumber} - ${reason}`
      }));

      const count = draft.journalEntries.length + 1;
      const reversalNumber = `REV-${reversalDate.slice(0, 4)}-${String(count).padStart(5, '0')}`;
      const revId = generateErpId('rev');

      reversalEntry = {
        id: revId,
        entryNumber: reversalNumber,
        date: reversalDate,
        reference: `عكس قيد ${origInDraft.entryNumber}`,
        description: `قيد عكسي وإلغاء للقيد رقم ${origInDraft.entryNumber}: ${reason}`,
        sourceDocumentType: 'journal_reversal',
        sourceDocumentId: origInDraft.id,
        isPosted: true,
        postedAt: new Date().toISOString(),
        totalDebit: origInDraft.totalCredit,
        totalCredit: origInDraft.totalDebit,
        createdUserId: userId,
        lines: reversalLines.map(l => ({ ...l, journalEntryId: revId })),
      };

      origInDraft.isReversed = true;
      origInDraft.reversedByEntryId = revId;
      draft.journalEntries.push(reversalEntry);

      // Adjust account balances (canonical nature rule)
      reversalEntry.lines.forEach(line => {
        const acc = draft.accounts.find(a => a.id === line.accountId);
        if (acc) {
          const isDebitNature = isDebitNatureCategory(acc.category);
          const impact = isDebitNature ? (line.debit - line.credit) : (line.credit - line.debit);
          acc.currentBalance = (acc.currentBalance || 0) + impact;
        }
      });

      // Audit Log
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId,
        userName,
        module: 'المحاسبة العامة',
        action: 'reverse',
        recordId: revId,
        description: `إجراء قيد عكسي ${reversalNumber} لعكس القيد ${origInDraft.entryNumber}. السبب: ${reason}`,
      });
    });

    return { success: true, reversalEntry };
  }

  /**
   * Close or reopen an accounting period (F11). This is itself an authorization-
   * protected action: 'cancel' on accounting (Super Admin / Chief Accountant).
   */
  public static setPeriodClosed(
    periodId: string,
    closed: boolean,
    userId: string = 'usr-admin',
    userName: string = 'رئيس الحسابات'
  ): { success: boolean; error?: string } {
    const guard = AuthorizationService.enforce('accounting', 'cancel', { userId, userName } as GuardOptions);
    if (!guard.allowed) return { success: false, error: guard.error };

    const db = erpDb.getSnapshot();
    const period = db.accountingPeriods.find(p => p.id === periodId);
    if (!period) return { success: false, error: 'الفترة المالية غير موجودة' };
    if (period.isClosed === closed) return { success: false, error: `الفترة المالية (${period.nameAr}) بالفعل ${closed ? 'مغلقة' : 'مفتوحة'}` };

    erpDb.mutate(draft => {
      const p = draft.accountingPeriods.find(x => x.id === periodId);
      if (!p) return;
      p.isClosed = closed;
      if (closed) {
        p.closedAt = new Date().toISOString();
        p.closedBy = guard.userName;
      } else {
        p.closedAt = undefined;
        p.closedBy = undefined;
      }
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'المحاسبة العامة',
        action: closed ? 'cancel' : 'edit',
        recordId: periodId,
        description: `${closed ? 'إقفال' : 'إعادة فتح'} الفترة المالية ${p.nameAr}`,
      });
    });

    return { success: true };
  }

  /**
   * YZ-41: opening a period is what makes the "no period → reject" rule usable.
   * Before this there was no way at all to create a period from inside the app
   * (the only ones that ever existed were the hardcoded seed), so a document
   * dated in a new month could never be posted.
   * Guarded like the other period actions ('edit' on accounting).
   */
  public static createAccountingPeriod(params: {
    code?: string;
    nameAr?: string;
    startDate: string;
    endDate: string;
    userId?: string;
    userName?: string;
  }): { success: boolean; period?: AccountingPeriod; error?: string } {
    const guard = AuthorizationService.enforce('accounting', 'edit', { userId: params.userId, userName: params.userName } as GuardOptions);
    if (!guard.allowed) return { success: false, error: guard.error };

    const start = new Date(params.startDate);
    const end = new Date(params.endDate);
    if (isNaN(start.getTime()) || isNaN(end.getTime())) {
      return { success: false, error: 'تاريخ بداية أو نهاية الفترة غير صحيح' };
    }
    if (end < start) {
      return { success: false, error: 'تاريخ نهاية الفترة لا يمكن أن يكون قبل تاريخ بدايتها' };
    }

    const db = erpDb.getSnapshot();
    const startIso = params.startDate.slice(0, 10);
    const endIso = params.endDate.slice(0, 10);
    const overlap = db.accountingPeriods.find(p => {
      const ps = p.startDate.slice(0, 10);
      const pe = p.endDate.slice(0, 10);
      return startIso <= pe && endIso >= ps;
    });
    if (overlap) {
      return { success: false, error: `الفترة متداخلة مع فترة موجودة بالفعل (${overlap.nameAr}: ${overlap.startDate} → ${overlap.endDate})` };
    }

    const code = (params.code || startIso.slice(0, 7)).trim();
    if (db.accountingPeriods.some(p => p.code === code)) {
      return { success: false, error: `كود الفترة (${code}) مستخدم بالفعل` };
    }

    const period: AccountingPeriod = {
      id: generateErpId('per'),
      code,
      nameAr: (params.nameAr || `فترة ${startIso.slice(0, 7)}`).trim(),
      startDate: startIso,
      endDate: endIso,
      isClosed: false,
    };

    erpDb.mutate(draft => {
      draft.accountingPeriods.push(period);
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'المحاسبة العامة',
        action: 'create',
        recordId: period.id,
        description: `فتح فترة مالية جديدة ${period.nameAr} (${period.startDate} → ${period.endDate})`,
      });
    });

    return { success: true, period };
  }

  /**
   * YZ open-items #6: a brand-new company (fresh cloud tenant, or a local
   * install that somehow ended up with an empty chart of accounts — e.g. an
   * imported backup file that itself had none) has no accounts and no
   * accounting period to post into. Every posting path (sales, purchases,
   * payments, manual journals) references fixed default account IDs like
   * 'acc-1101', so with an empty chart every one of them fails validation —
   * silently, with no obvious fix inside the app. This is the one-time,
   * explicit recovery action: load the same default chart of accounts and
   * accounting period a brand-new install gets automatically
   * (createEmptyDatabase() in db.ts), without touching anything else.
   *
   * Deliberately refuses to run if accounts already exist — this is a
   * one-time bootstrap for an empty company, never a "reset/merge" tool, so
   * it can't silently duplicate or clobber a chart someone already built.
   */
  public static loadDefaultChartOfAccountsAndPeriod(
    userId: string = 'usr-admin',
    userName: string = 'رئيس الحسابات'
  ): { success: boolean; error?: string; accountsAdded?: number; periodsAdded?: number } {
    const guard = AuthorizationService.enforce('accounting', 'edit', { userId, userName } as GuardOptions);
    if (!guard.allowed) return { success: false, error: guard.error };

    const db = erpDb.getSnapshot();
    if (db.accounts.length > 0) {
      return { success: false, error: 'يوجد دليل حسابات بالفعل — هذا الإجراء مخصص فقط لشركة جديدة بدون أي حسابات' };
    }

    let periodsAdded = 0;
    erpDb.mutate(draft => {
      draft.accounts = INITIAL_ACCOUNTS.map(a => ({ ...a }));
      if (draft.accountingPeriods.length === 0) {
        draft.accountingPeriods = buildInitialPeriods();
        periodsAdded = draft.accountingPeriods.length;
      }
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'المحاسبة العامة',
        action: 'edit',
        recordId: 'default-chart-bootstrap',
        description: `تحميل دليل الحسابات الافتراضي (${INITIAL_ACCOUNTS.length} حساب)${periodsAdded ? ` وفتح فترة محاسبية افتراضية (${periodsAdded})` : ''} لشركة جديدة`,
      });
    });

    return { success: true, accountsAdded: INITIAL_ACCOUNTS.length, periodsAdded };
  }

  /**
   * Helper to retrieve configured Account ID from mappings
   */
  public static getMappedAccountId(key: string, defaultFallbackId: string): string {
    const db = erpDb.getSnapshot();
    return db.accountMappings[key] || defaultFallbackId;
  }

  /**
   * YZ-62 — الخزينة حسب عملة المستند: نقد الجنيه لخزينة الجنيه ونقد الدولار
   * لخزينة الدولار. لو مفيش حساب خزينة بالعملة دي في الدليل، بيرجّع رسالة رفض
   * واضحة بدل ما يحط الدولار في خزينة الجنيه.
   */
  public static cashAccountForCurrency(currency: 'EGP' | 'USD'): { accountId?: string; error?: string } {
    const db = erpDb.getSnapshot();
    const accountId = currency === 'USD'
      ? this.getMappedAccountId('cash_usd_treasury', 'acc-1117')
      : this.getMappedAccountId('cash_treasury', 'acc-1101');
    const account = db.accounts.find(a => a.id === accountId);
    if (!account || account.isHeader) {
      return {
        error: `مفيش خزينة ${currency === 'USD' ? 'دولار أمريكي' : 'جنيه'} معرّفة في دليل الحسابات — `
          + `أنشئ حساب الخزينة (${currency === 'USD' ? '1117' : '1101'}) أو اربطه من ربط الحسابات الأول، `
          + 'لأن كل عملة لازم تكون في خزينتها هي.',
      };
    }
    return { accountId };
  }
}
