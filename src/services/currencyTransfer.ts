// YZ-64 (طلب صاحب النظام 2026-12-06) — تحويل عملة بين خزينتين/بنكين.
//
// الفلوس بتتنقل من حساب بعملة لحساب بعملة تانية بسعر التحويل الفعلي:
//  - الحساب المصدر بيتقفل بقيمته الدفترية (الدولار اللي في الخزينة شايل قيمة
//    جنيه مسجلة من وقت ما دخل، مش بسعر النهاردة).
//  - الحساب المستلم بيتفتح بقيمة الصرف الفعلية.
//  - الفرق بينهم ربح أو خسارة فروق عملة على 4105 / 7101 — نفس قاعدة سندات
//    التحصيل الدولارية.
// ولو الحسابين بنفس العملة يبقى تحويل عادي بدون أي فرق.
import { erpDb, generateErpId, nextDocNumber } from './db';
import { AccountingEngine } from './accounting';
import { AuthorizationService } from './authorization';
import { TreasuryTransaction } from '../types/erp';

export interface CurrencyAccountOption {
  accountId: string;
  label: string;
  currency: 'EGP' | 'USD';
  balanceEGP: number;
  /** للخزائن/البنوك الدولارية: عدد الدولارات الموجودة فعلاً. */
  usdUnits?: number;
  /** القيمة الدفترية للوحدة الدولارية بالجنيه. */
  bookRate?: number;
}

export class CurrencyTransferService {
  private static round2(n: number): number {
    return Math.round(n * 100) / 100;
  }

  /**
   * سعر الصرف الدفتري لحساب دولاري: رصيده بالجنيه ÷ عدد الدولارات اللي دخلته
   * من سطور القيود المُرحّلة (قيود إعادة التقييم ما بتزوّدش دولارات).
   */
  public static bookRateForAccount(accountId: string): { usdUnits: number; bookRate: number } {
    const db = erpDb.getSnapshot();
    let units = 0;
    for (const entry of db.journalEntries) {
      if (!entry.isPosted || entry.isReversed) continue;
      if (entry.sourceDocumentType === 'fx_revaluation') continue;
      for (const line of entry.lines) {
        if (line.accountId !== accountId) continue;
        const rate = Number(line.exchangeRate) || 0;
        if (!(rate > 0)) continue;
        units += ((Number(line.debit) || 0) - (Number(line.credit) || 0)) / rate;
      }
    }
    const balance = db.accounts.find(a => a.id === accountId)?.currentBalance || 0;
    const usdUnits = Math.round(units * 100) / 100;
    const bookRate = usdUnits > 0 ? balance / usdUnits : 0;
    return { usdUnits, bookRate };
  }

  /** عملة الحساب: عملة البنك لو الحساب حساب بنكي، وإلا عملة الخزينة. */
  public static accountCurrency(accountId: string): 'EGP' | 'USD' {
    const db = erpDb.getSnapshot();
    const bank = db.bankAccounts.find(b => b.glAccountId === accountId);
    if (bank) return bank.currency;
    if (accountId === 'acc-1117') return 'USD';
    return 'EGP';
  }

  /** الحسابات اللي يصلح التحويل منها/إليها: خزائن النقد + حسابات البنوك. */
  public static accounts(): CurrencyAccountOption[] {
    const db = erpDb.getSnapshot();
    const options: CurrencyAccountOption[] = [];
    const cashIds = ['acc-1101', 'acc-1117'];
    for (const id of cashIds) {
      const acc = db.accounts.find(a => a.id === id);
      if (!acc || acc.isHeader) continue;
      const currency = this.accountCurrency(id);
      const pos = currency === 'USD' ? this.bookRateForAccount(id) : undefined;
      options.push({
        accountId: id,
        label: `${acc.code} — ${acc.nameAr}`,
        currency,
        balanceEGP: this.round2(acc.currentBalance || 0),
        usdUnits: pos?.usdUnits,
        bookRate: pos?.bookRate,
      });
    }
    for (const bank of db.bankAccounts) {
      const acc = db.accounts.find(a => a.id === bank.glAccountId);
      if (!acc || acc.isHeader) continue;
      const pos = bank.currency === 'USD' ? this.bookRateForAccount(bank.glAccountId) : undefined;
      options.push({
        accountId: bank.glAccountId,
        label: `${acc.code} — ${bank.bankName} (${bank.accountNumber})`,
        currency: bank.currency,
        balanceEGP: this.round2(acc.currentBalance || 0),
        usdUnits: pos?.usdUnits,
        bookRate: pos?.bookRate,
      });
    }
    return options;
  }

  /**
   * تحويل عملة: بيتحوّل المبلغ من حساب بعملة لحساب بعملة تانية بسعر معلن.
   * بيرفض لو الرصيد مش كافي، أو لو الحساب مش موجود، أو لو السعر مش موجب.
   */
  public static transfer(params: {
    fromAccountId: string;
    toAccountId: string;
    amount: number;
    rate: number;
    date: string;
    description?: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): {
    success: boolean;
    error?: string;
    receivedAmount?: number;
    fxDifference?: number;
    transaction?: TreasuryTransaction;
    message?: string;
  } {
    const guard = AuthorizationService.enforce('treasury', 'create', {
      userId: params.userId, userName: params.userName, isTest: params.isTest,
    });
    if (!guard.allowed) return { success: false, error: guard.error };

    const db = erpDb.getSnapshot();
    if (params.fromAccountId === params.toAccountId) {
      return { success: false, error: 'حساب المصدر وحساب الاستلام لازم يكونوا مختلفين' };
    }
    const from = db.accounts.find(a => a.id === params.fromAccountId);
    const to = db.accounts.find(a => a.id === params.toAccountId);
    if (!from || from.isHeader) return { success: false, error: 'حساب المصدر غير موجود أو رئيسي تجميعي' };
    if (!to || to.isHeader) return { success: false, error: 'حساب الاستلام غير موجود أو رئيسي تجميعي' };

    const amount = Number(params.amount);
    if (!(amount > 0)) return { success: false, error: 'المبلغ المحوَّل يجب أن يكون أكبر من صفر' };

    const fromCurrency = this.accountCurrency(params.fromAccountId);
    const toCurrency = this.accountCurrency(params.toAccountId);
    const sameCurrency = fromCurrency === toCurrency;

    const rate = sameCurrency ? 1 : Number(params.rate);
    if (!sameCurrency && !(rate > 0)) {
      return { success: false, error: 'سعر التحويل مطلوب — لا يُنقل مبلغ بين عملتين بسعر غير محدد' };
    }

    // القيمة الدفترية للخارج من الحساب المصدر (بالجنيه) والقيمة الفعلية للداخل.
    const fromBook = fromCurrency === 'USD' ? this.bookRateForAccount(params.fromAccountId) : undefined;
    const sourceBookValueEGP = fromCurrency === 'USD'
      ? this.round2(amount * (fromBook?.bookRate || 0))
      : this.round2(amount);
    if (fromCurrency === 'USD' && !(sourceBookValueEGP > 0)) {
      return {
        success: false,
        error: 'مفيش سعر دفترى معروف للنقد الدولاري في الحساب المصدر — سجّل حركة دولارية فيه الأول أو استخدم حساب بعملة الجنيه',
      };
    }
    // القيمة الفعلية الداخلة للحساب المستلم: لو المصدر دولار يبقى المبلغ × سعر
    // التحويل، ولو المصدر جنيه يبقى هو هو المبلغ (الجنيه مالوش تقييم تاني).
    const receivedValueEGP = fromCurrency === 'USD' ? this.round2(amount * rate) : this.round2(amount);
    // المبلغ المستلم بوحدة الحساب المستلم: لو المستلم دولار يبقى المبلغ بالجنيه ÷ السعر.
    const receivedInDestCurrency = toCurrency === 'EGP'
      ? receivedValueEGP
      : this.round2(receivedValueEGP / rate);

    // الرصيد: بنقارن بالقيمة الدفترية بالجنيه (وهي اللي في الأستاذ).
    const available = from.currentBalance || 0;
    if (sourceBookValueEGP > available + 0.01) {
      return {
        success: false,
        error: `رصيد "${from.nameAr}" ${available.toLocaleString('ar-EG')} ج.م لا يكفي لتحويل ${amount.toLocaleString('ar-EG')} ${fromCurrency} (قيمتها الدفترية ${sourceBookValueEGP.toLocaleString('ar-EG')} ج.م). قلّل المبلغ أو سجّل إيداع الأول.`,
      };
    }

    const fxDifference = this.round2(receivedValueEGP - sourceBookValueEGP);
    const date = String(params.date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { success: false, error: 'تاريخ التحويل مطلوب بصيغة YYYY-MM-DD' };

    const description = (params.description || '').trim()
      || `تحويل ${amount.toLocaleString('ar-EG')} ${fromCurrency} من ${from.nameAr} إلى ${to.nameAr}`
        + (sameCurrency ? '' : ` بسعر ${rate}`);

    const lines = [
      {
        id: '', journalEntryId: '', accountId: params.toAccountId,
        accountCode: to.code, accountNameAr: to.nameAr,
        debit: receivedValueEGP, credit: 0,
        currency: toCurrency, originalAmount: receivedInDestCurrency, exchangeRate: sameCurrency ? 1 : rate,
        description: `${description} — الوارد`,
      },
      {
        id: '', journalEntryId: '', accountId: params.fromAccountId,
        accountCode: from.code, accountNameAr: from.nameAr,
        debit: 0, credit: sourceBookValueEGP,
        currency: fromCurrency, originalAmount: amount,
        exchangeRate: fromCurrency === 'USD' ? (fromBook?.bookRate || 0) : 1,
        description: `${description} — الصادر (بالقيمة الدفترية)`,
      },
    ];
    if (fxDifference !== 0) {
      const isGain = fxDifference > 0;
      const absDiff = Math.abs(fxDifference);
      const fxAcc = AccountingEngine.getMappedAccountId(isGain ? 'fx_gain' : 'fx_loss', isGain ? 'acc-4105' : 'acc-7101');
      lines.push({
        id: '', journalEntryId: '', accountId: fxAcc,
        accountCode: isGain ? '4105' : '7101',
        accountNameAr: isGain ? 'أرباح فروق عملة' : 'خسائر فروق عملة',
        debit: isGain ? 0 : absDiff, credit: isGain ? absDiff : 0,
        currency: 'EGP' as const, originalAmount: absDiff, exchangeRate: 1,
        description: `${isGain ? 'أرباح' : 'خسائر'} فروق عملة من ${description}`,
      });
    }

    const reference = nextDocNumber(db as unknown as Record<string, unknown>, 'treasuryTransactions', 'FX', 4, 'receiptNumber');
    const jv = AccountingEngine.postJournal({
      date,
      reference,
      description,
      sourceDocumentType: 'currency_transfer',
      sourceDocumentId: generateErpId('fxtr'),
      lines,
    }, guard.userId, guard.userName, params.isTest);
    if (!jv.success) return { success: false, error: jv.error };

    let created: TreasuryTransaction | undefined;
    erpDb.mutate(draft => {
      // أرصدة البنوك المرتبطة بالحسابين بتتحرك بنفس القيمة الدفترية/الفعلية.
      const fromBank = draft.bankAccounts.find(b => b.glAccountId === params.fromAccountId);
      if (fromBank) fromBank.currentBalance -= amount;
      const toBank = draft.bankAccounts.find(b => b.glAccountId === params.toAccountId);
      if (toBank) toBank.currentBalance += receivedInDestCurrency;

      created = {
        id: generateErpId('ctx'),
        receiptNumber: reference,
        type: 'currency_transfer',
        amount: receivedValueEGP,
        currency: fromCurrency,
        exchangeRate: sameCurrency ? 1 : rate,
        partyName: to.nameAr,
        date,
        description,
        glAccountId: params.fromAccountId,
        toAccountId: params.toAccountId,
        documentType: 'currency_transfer',
        journalEntryId: jv.entry?.id,
        isTest: params.isTest,
      };
      draft.treasuryTransactions.push(created);

      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId || 'usr-admin',
        userName: guard.userName || 'مدير النظام',
        module: 'إدارة الخزينة',
        action: 'create',
        recordId: created.id,
        description: `تحويل عملة ${reference}: ${amount.toLocaleString('ar-EG')} ${fromCurrency} من ${from.nameAr} إلى `
          + `${receivedInDestCurrency.toLocaleString('ar-EG')} ${toCurrency} في ${to.nameAr}`
          + (sameCurrency ? ' (نفس العملة، بدون فرق)' : ` بسعر ${rate}`)
          + (fxDifference !== 0 ? ` — فرق عملة ${fxDifference > 0 ? 'ربح' : 'خسارة'} ${Math.abs(fxDifference).toLocaleString('ar-EG')} ج.م` : ''),
      });
    });

    return {
      success: true,
      receivedAmount: receivedInDestCurrency,
      fxDifference,
      transaction: created,
      message: `تم التحويل: ${amount.toLocaleString('ar-EG')} ${fromCurrency} → ${receivedInDestCurrency.toLocaleString('ar-EG')} ${toCurrency}`
        + (fxDifference !== 0 ? `، وفرق العملة ${fxDifference > 0 ? 'ربح' : 'خسارة'} ${Math.abs(fxDifference).toLocaleString('ar-EG')} ج.م` : ''),
    };
  }
}
