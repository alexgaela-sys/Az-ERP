// YZ-63 (تقرير الاختبار، بند 9) — المصروفات المستحقة والمقدمة (إطفاء).
//
// مستحق: المصروف بيتحمّل على الفترة الحالية (مدين مصروف) والالتزام بيتسجل على
// 2104 لحد ما يتدفع (دائن 2104)؛ عند السداد: مدين 2104 / دائن خزينة أو بنك.
//
// مقدم: الفلوس بتتدفع الأول (مدين 1118 / دائن خزينة أو بنك)، وبعدها بتتطفأ
// شهريًا على المصروف (مدين مصروف / دائن 1118) على عدد الفترات المتفق عليه.
//
// كل خطوة قيد مستقل، والإطفاء بيترفض يتكرر لنفس الشهر — فتشغيله مرتين مش
// بيحمّل المصروف مرتين.
import { erpDb, generateErpId, nextDocNumber } from './db';
import { AccountingEngine } from './accounting';
import { AuthorizationService } from './authorization';
import { AccrualDocument, AccrualScheduleLine } from '../types/erp';

interface JLineLike {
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
  description?: string;
}

export class AccrualService {
  private static round2(n: number): number {
    return Math.round(n * 100) / 100;
  }

  private static line(db: ReturnType<typeof erpDb.getSnapshot>, accountId: string, debit: number, credit: number, description: string): JLineLike {
    const acc = db.accounts.find(a => a.id === accountId);
    return {
      id: '', journalEntryId: '', accountId,
      accountCode: acc?.code || '', accountNameAr: acc?.nameAr || '',
      debit, credit,
      currency: 'EGP' as const,
      originalAmount: debit || credit,
      exchangeRate: 1,
      description,
    };
  }

  /** تاريخ مضاف إليه شهور، مع تثبيت اليوم على آخر يوم في الشهر لو الشهر أقصر. */
  private static addMonths(date: string, months: number): string {
    const [y, m, d] = date.split('-').map(Number);
    const base = new Date(Date.UTC(y, m - 1 + months, 1));
    const lastDay = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 0)).getUTCDate();
    const day = Math.min(d, lastDay);
    return `${base.getUTCFullYear()}-${String(base.getUTCMonth() + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  /**
   * تسجيل مصروف مستحق أو مقدم.
   * المستحق: مدين مصروف / دائن 2104. المقدم: مدين 1118 / دائن خزينة أو بنك.
   */
  public static create(params: {
    kind: 'accrued' | 'prepaid';
    date: string;
    amount: number;
    expenseAccountId: string;
    months?: number;
    partyName?: string;
    description: string;
    paymentMethod?: 'cash' | 'bank';
    bankAccountId?: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; error?: string; accrual?: AccrualDocument } {
    const guard = AuthorizationService.enforce('expenses', 'create', {
      userId: params.userId, userName: params.userName, isTest: params.isTest,
    });
    if (!guard.allowed) return { success: false, error: guard.error };

    const db = erpDb.getSnapshot();
    const amount = this.round2(Number(params.amount));
    if (!(amount > 0)) return { success: false, error: 'المبلغ يجب أن يكون أكبر من صفر' };
    const date = String(params.date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { success: false, error: 'التاريخ مطلوب بصيغة YYYY-MM-DD' };
    const description = (params.description || '').trim();
    if (!description) return { success: false, error: 'بيان المصروف مطلوب' };

    const expenseAcc = db.accounts.find(a => a.id === params.expenseAccountId);
    if (!expenseAcc || expenseAcc.isHeader) return { success: false, error: 'حساب المصروف غير موجود أو رئيسي تجميعي' };

    const balanceKey = params.kind === 'accrued' ? 'accrued_expenses' : 'prepaid_expenses';
    const balanceFallback = params.kind === 'accrued' ? 'acc-2104' : 'acc-1118';
    const balanceAccountId = AccountingEngine.getMappedAccountId(balanceKey, balanceFallback);
    const balanceAcc = db.accounts.find(a => a.id === balanceAccountId);
    if (!balanceAcc || balanceAcc.isHeader) {
      return {
        success: false,
        error: params.kind === 'accrued'
          ? 'حساب المصروفات المستحقة (2104) مش موجود في دليل الحسابات — اربطه من ربط الحسابات الأول'
          : 'حساب المصروفات المقدمة (1118) مش موجود في دليل الحسابات — أنشئه أو اربطه الأول',
      };
    }

    let months = 0;
    if (params.kind === 'prepaid') {
      months = Math.trunc(Number(params.months) || 0);
      if (months < 1 || months > 60) {
        return { success: false, error: 'عدد شهور الإطفاء لازم يكون بين شهر و60 شهر' };
      }
    }

    // المقدم بيتدفع فعلاً وقت التسجيل — لازم يكون فيه فلوس كفاية في الخزينة/البنك.
    let creditAccountId = balanceAccountId;
    if (params.kind === 'prepaid') {
      const method = params.paymentMethod === 'bank' ? 'bank' : 'cash';
      if (method === 'bank') {
        const bank = params.bankAccountId ? db.bankAccounts.find(b => b.id === params.bankAccountId) : undefined;
        if (params.bankAccountId && !bank) return { success: false, error: 'الحساب البنكي المحدد غير موجود' };
        creditAccountId = bank?.glAccountId || AccountingEngine.getMappedAccountId('bank_egp', 'acc-1102');
      } else {
        const route = AccountingEngine.cashAccountForCurrency('EGP');
        if (route.error) return { success: false, error: route.error };
        creditAccountId = route.accountId!;
      }
      const payAcc = db.accounts.find(a => a.id === creditAccountId);
      const available = payAcc?.currentBalance || 0;
      if (amount > available + 0.01) {
        return {
          success: false,
          error: `رصيد "${payAcc?.nameAr || 'الخزينة'}" ${available.toLocaleString('ar-EG')} ج.م لا يكفي لدفع ${amount.toLocaleString('ar-EG')} ج.م مقدماً — قلّل المبلغ أو سجّل الإيداع الأول`,
        };
      }
    }

    const docNumber = nextDocNumber(db as unknown as Record<string, unknown>, 'accruals', params.kind === 'accrued' ? 'ACR' : 'PPD', 5, 'docNumber');
    const docId = generateErpId('acr');

    const lines: JLineLike[] = params.kind === 'accrued'
      ? [
        this.line(db, params.expenseAccountId, amount, 0, `مصروف مستحق ${docNumber} — ${description}`),
        this.line(db, balanceAccountId, 0, amount, `التزام مستحق ${docNumber} — ${description}`),
      ]
      : [
        this.line(db, balanceAccountId, amount, 0, `مصروف مقدم ${docNumber} — ${description}`),
        this.line(db, creditAccountId, 0, amount, `دفع مقدماً ${docNumber} — ${description}`),
      ];

    const jv = AccountingEngine.postJournal({
      date,
      reference: docNumber,
      description: params.kind === 'accrued'
        ? `إثبات مصروف مستحق ${docNumber} — ${description}`
        : `دفع مصروف مقدم ${docNumber} — ${description}`,
      sourceDocumentType: params.kind === 'accrued' ? 'accrued_expense' : 'prepaid_expense',
      sourceDocumentId: docId,
      lines,
    }, guard.userId, guard.userName, params.isTest);
    if (!jv.success) return { success: false, error: jv.error };

    // جدول الإطفاء للمقدم: قسط شهري، والشهر الأخير بياخد الباقي عشان المجموع
    // يساوي المبلغ بالظبط من غير كسور.
    const schedule: AccrualScheduleLine[] = [];
    let monthlyAmount: number | undefined;
    if (params.kind === 'prepaid') {
      monthlyAmount = this.round2(amount / months);
      for (let i = 1; i <= months; i += 1) {
        const isLast = i === months;
        const lineAmount = isLast
          ? this.round2(amount - monthlyAmount * (months - 1))
          : monthlyAmount;
        schedule.push({
          id: `${docId}-m${i}`,
          date: this.addMonths(date, i),
          amount: lineAmount,
          isPosted: false,
        });
      }
    }

    let created: AccrualDocument | undefined;
    erpDb.mutate(draft => {
      created = {
        id: docId,
        docNumber,
        kind: params.kind,
        date,
        amount,
        expenseAccountId: params.expenseAccountId,
        balanceAccountId,
        partyName: (params.partyName || '').trim() || undefined,
        description,
        status: 'open',
        months: params.kind === 'prepaid' ? months : undefined,
        monthlyAmount,
        settledAmount: 0,
        remainingAmount: amount,
        schedule,
        settlements: [],
        journalEntryId: jv.entry?.id,
        isTest: params.isTest,
        createdBy: guard.userId,
        createdByName: guard.userName,
        createdAt: new Date().toISOString(),
      };
      if (!Array.isArray(draft.accruals)) draft.accruals = [];
      draft.accruals.push(created);

      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId || 'usr-admin',
        userName: guard.userName || 'مدير النظام',
        module: 'المصروفات',
        action: 'create',
        recordId: docId,
        description: `${params.kind === 'accrued' ? 'إثبات مصروف مستحق' : 'تسجيل مصروف مقدم'} ${docNumber} بمبلغ ${amount.toLocaleString('ar-EG')} ج.م — ${description}`
          + (params.kind === 'prepaid' ? ` (يُطفأ على ${months} شهر بواقع ${monthlyAmount?.toLocaleString('ar-EG')} ج.م شهريًا)` : ''),
      });
    });

    return { success: true, accrual: created };
  }

  /**
   * سداد مصروف مستحق: مدين 2104 / دائن خزينة أو بنك. بيرفض أكبر من المتبقي.
   */
  public static settleAccrued(params: {
    accrualId: string;
    date: string;
    amount?: number;
    paymentMethod: 'cash' | 'bank';
    bankAccountId?: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; error?: string; paid?: number; remaining?: number } {
    const guard = AuthorizationService.enforce('expenses', 'create', {
      userId: params.userId, userName: params.userName, isTest: params.isTest,
    });
    if (!guard.allowed) return { success: false, error: guard.error };

    const db = erpDb.getSnapshot();
    const doc = (db.accruals || []).find(a => a.id === params.accrualId);
    if (!doc) return { success: false, error: 'المستند غير موجود' };
    if (doc.kind !== 'accrued') return { success: false, error: 'السداد بيتم للمصروفات المستحقة فقط — المقدم بيتطفأ' };
    if (doc.status === 'cancelled') return { success: false, error: 'المستند ملغي' };

    const remaining = this.round2(doc.remainingAmount);
    if (remaining <= 0) return { success: false, error: 'المستند مسدَّد بالكامل' };

    const amount = this.round2(Number(params.amount) || remaining);
    if (!(amount > 0)) return { success: false, error: 'المبلغ يجب أن يكون أكبر من صفر' };
    if (amount > remaining + 0.01) {
      return { success: false, error: `المبلغ أكبر من المتبقي على المستند (${remaining.toLocaleString('ar-EG')} ج.م)` };
    }

    let creditAccountId: string;
    if (params.paymentMethod === 'bank') {
      const bank = params.bankAccountId ? db.bankAccounts.find(b => b.id === params.bankAccountId) : undefined;
      if (params.bankAccountId && !bank) return { success: false, error: 'الحساب البنكي المحدد غير موجود' };
      creditAccountId = bank?.glAccountId || AccountingEngine.getMappedAccountId('bank_egp', 'acc-1102');
    } else {
      const route = AccountingEngine.cashAccountForCurrency('EGP');
      if (route.error) return { success: false, error: route.error };
      creditAccountId = route.accountId!;
    }
    const payAcc = db.accounts.find(a => a.id === creditAccountId);
    const available = payAcc?.currentBalance || 0;
    if (amount > available + 0.01) {
      return {
        success: false,
        error: `رصيد "${payAcc?.nameAr || 'الخزينة'}" ${available.toLocaleString('ar-EG')} ج.م لا يكفي لسداد ${amount.toLocaleString('ar-EG')} ج.م`,
      };
    }

    const date = String(params.date || '').slice(0, 10);
    const jv = AccountingEngine.postJournal({
      date,
      reference: `${doc.docNumber}-PAY`,
      description: `سداد مصروف مستحق ${doc.docNumber} — ${doc.description}`,
      sourceDocumentType: 'accrued_expense_settlement',
      sourceDocumentId: doc.id,
      lines: [
        this.line(db, doc.balanceAccountId, amount, 0, `سداد الالتزام المستحق ${doc.docNumber}`),
        this.line(db, creditAccountId, 0, amount, `دفع ${doc.docNumber} — ${doc.description}`),
      ],
    }, guard.userId, guard.userName, params.isTest);
    if (!jv.success) return { success: false, error: jv.error };

    let newRemaining = remaining;
    erpDb.mutate(draft => {
      const target = (draft.accruals || []).find(a => a.id === doc.id);
      if (!target) return;
      target.settlements.push({
        id: generateErpId('acrpay'),
        date,
        amount,
        paymentMethod: params.paymentMethod,
        bankAccountId: params.bankAccountId,
        journalEntryId: jv.entry?.id,
        createdByName: guard.userName,
      });
      target.settledAmount = this.round2(target.settledAmount + amount);
      target.remainingAmount = this.round2(target.amount - target.settledAmount);
      newRemaining = target.remainingAmount;
      if (target.remainingAmount <= 0.01) {
        target.remainingAmount = 0;
        target.status = 'settled';
      }
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId || 'usr-admin',
        userName: guard.userName || 'مدير النظام',
        module: 'المصروفات',
        action: 'update',
        recordId: target.id,
        description: `سداد ${amount.toLocaleString('ar-EG')} ج.م من المصروف المستحق ${target.docNumber} — المتبقي ${target.remainingAmount.toLocaleString('ar-EG')} ج.م`,
      });
    });

    return { success: true, paid: amount, remaining: newRemaining };
  }

  /**
   * إطفاء المصروفات المقدمة المستحقة حتى تاريخ معين: كل قسط مستحق ولسه مش
   * مرحّل بيتعمل بقيده (مدين مصروف / دائن 1118). تشغيله تاني مش بيكرر أي قسط.
   */
  public static amortizeDue(params: {
    asOfDate: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; error?: string; postedCount?: number; postedAmount?: number; skipped?: number } {
    const guard = AuthorizationService.enforce('expenses', 'post', {
      userId: params.userId, userName: params.userName, isTest: params.isTest,
    });
    if (!guard.allowed) return { success: false, error: guard.error };

    const asOfDate = String(params.asOfDate || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOfDate)) return { success: false, error: 'تاريخ الإطفاء مطلوب بصيغة YYYY-MM-DD' };

    const db = erpDb.getSnapshot();
    const due = (db.accruals || []).filter(a => a.kind === 'prepaid' && a.status !== 'cancelled');
    const posts: { docId: string; lineId: string; date: string; amount: number; expenseAccountId: string; balanceAccountId: string; docNumber: string; description: string }[] = [];
    for (const doc of due) {
      for (const line of doc.schedule || []) {
        if (line.isPosted) continue;
        if (line.date > asOfDate) continue;
        posts.push({
          docId: doc.id, lineId: line.id, date: line.date, amount: line.amount,
          expenseAccountId: doc.expenseAccountId, balanceAccountId: doc.balanceAccountId,
          docNumber: doc.docNumber, description: doc.description,
        });
      }
    }
    if (posts.length === 0) {
      return { success: true, postedCount: 0, postedAmount: 0, skipped: due.length };
    }

    let postedCount = 0;
    let postedAmount = 0;
    for (const post of posts) {
      const jv = AccountingEngine.postJournal({
        date: post.date,
        reference: `${post.docNumber}-AM${post.date.slice(5, 7)}`,
        description: `إطفاء مصروف مقدم ${post.docNumber} لشهر ${post.date.slice(0, 7)} — ${post.description}`,
        sourceDocumentType: 'prepaid_amortization',
        sourceDocumentId: post.docId,
        lines: [
          this.line(db, post.expenseAccountId, post.amount, 0, `إطفاء مصروف مقدم ${post.docNumber} — ${post.description}`),
          this.line(db, post.balanceAccountId, 0, post.amount, `إطفاء مصروف مقدم ${post.docNumber}`),
        ],
      }, guard.userId, guard.userName, params.isTest);
      if (!jv.success) {
        return { success: false, error: `تعذر إطفاء ${post.docNumber} لشهر ${post.date}: ${jv.error}`, postedCount, postedAmount };
      }
      postedCount += 1;
      postedAmount = this.round2(postedAmount + post.amount);
      const jvId = jv.entry?.id;
      erpDb.mutate(draft => {
        const doc = (draft.accruals || []).find(a => a.id === post.docId);
        if (!doc) return;
        const line = (doc.schedule || []).find(l => l.id === post.lineId);
        if (line) {
          line.isPosted = true;
          line.journalEntryId = jvId;
        }
        doc.settledAmount = this.round2(doc.settledAmount + post.amount);
        doc.remainingAmount = this.round2(doc.amount - doc.settledAmount);
        if (doc.remainingAmount <= 0.01) {
          doc.remainingAmount = 0;
          doc.status = 'settled';
        }
      });
    }

    erpDb.mutate(draft => {
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId || 'usr-admin',
        userName: guard.userName || 'مدير النظام',
        module: 'المصروفات',
        action: 'post',
        recordId: `amortize-${asOfDate}`,
        description: `إطفاء المصروفات المقدمة المستحقة حتى ${asOfDate}: ${postedCount} قسط بإجمالي ${postedAmount.toLocaleString('ar-EG')} ج.م`,
      });
    });

    return { success: true, postedCount, postedAmount, skipped: due.length - postedCount };
  }
}
