// YZ-62 (تقرير اختبار 2026-12-06) — إعادة تقييم خزينة الدولار في نهاية الفترة.
//
// الخزينة النقدية بالدولار محفوظة في الدفاتر بالقيمة الدفترية بالجنيه (حساب
// 1117)، والوحدات الدولارية نفسها محفوظة على سطور القيود المُرحّلة (currency
// + originalAmount). في نهاية الفترة نقارن القيمة الدفترية بالقيمة بسعر
// الإقفال: الفرق يترحّل ربح/خسارة فروق عملة على حساب 4105 / 7101، والحساب
// نفسه يتحرك بالفرق — فمافيش مبلغ مخترع ولا رصيد بيتغير من غير قيد.
import { erpDb, generateErpId } from './db';
import { AccountingEngine } from './accounting';
import { AuthorizationService } from './authorization';
import { FxRateCheckService } from './fxRateCheck';

export interface UsdCashPosition {
  accountId: string;
  /** عدد الدولارات الموجودة فعلاً في الخزينة (من سطور القيود المُرحّلة). */
  usdUnits: number;
  /** القيمة الدفترية بالجنيه كما هي في الأستاذ العام. */
  bookValueEGP: number;
  /** سعر الصرف الرسمي المتاح لهذا التاريخ، لو موجود. */
  officialRate?: number;
  officialRateAsOf?: string;
}

export class FxRevaluationService {
  private static round2(n: number): number {
    return Math.round(n * 100) / 100;
  }

  private static accountId(): string {
    return AccountingEngine.cashAccountForCurrency('USD').accountId || 'acc-1117';
  }

  /**
   * موقف خزينة الدولار الآن: الوحدات الدولارية من سطور القيود المُرحّلة على
   * حساب 1117، والقيمة الدفترية من رصيد الحساب نفسه.
   */
  public static usdCashPosition(date?: string): UsdCashPosition {
    const db = erpDb.getSnapshot();
    const accountId = this.accountId();
    let usdUnits = 0;

    for (const entry of db.journalEntries) {
      if (!entry.isPosted || entry.isReversed) continue;
      // A revaluation entry only restates the EGP value of dollars already in
      // the box — it never adds or removes dollars, so it must not change the
      // unit count (otherwise every revaluation would invent currency).
      if (entry.sourceDocumentType === 'fx_revaluation') continue;
      for (const line of entry.lines) {
        if (line.accountId !== accountId) continue;
        // The USD face amount of the movement. Every line is booked in EGP at
        // the rate it was posted at, so the face amount is EGP / rate — and a
        // line posted in USD carries that same rate with its own original
        // amount. Lines with no rate cannot be split into units and are skipped.
        const rate = Number(line.exchangeRate) || 0;
        if (!(rate > 0)) continue;
        const netEGP = (Number(line.debit) || 0) - (Number(line.credit) || 0);
        usdUnits += netEGP / rate;
      }
    }

    const bookValueEGP = this.round2(db.accounts.find(a => a.id === accountId)?.currentBalance || 0);
    const official = date ? FxRateCheckService.getOfficialRateForDate(date) : null;

    return {
      accountId,
      usdUnits: Math.round(usdUnits * 100) / 100,
      bookValueEGP,
      officialRate: official?.rate,
      officialRateAsOf: official?.asOfDate,
    };
  }

  /**
   * إعادة تقييم خزينة الدولار في تاريخ الإقفال بسعر صرف معلن.
   * بترفض: مفيش دولارات في الخزينة، أو مفيش سعر صرف، أو التاريخ ده اتقيّم قبله.
   */
  public static revalueUsdCash(params: {
    date: string;
    rate?: number;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): {
    success: boolean;
    error?: string;
    journalEntryId?: string;
    usdUnits?: number;
    bookValueEGP?: number;
    targetEGP?: number;
    difference?: number;
    message?: string;
  } {
    const guard = AuthorizationService.enforce('accounting', 'post', {
      userId: params.userId, userName: params.userName, isTest: params.isTest,
    });
    if (!guard.allowed) return { success: false, error: guard.error };

    const date = String(params.date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return { success: false, error: 'تاريخ الإقفال مطلوب بصيغة YYYY-MM-DD' };
    }

    const db = erpDb.getSnapshot();
    const position = this.usdCashPosition(date);

    if (position.usdUnits === 0) {
      return { success: false, error: 'مفيش نقد دولاري في خزينة الدولار — مفيش حاجة تُعاد تقييمها' };
    }

    const rate = Number(params.rate) > 0 ? Number(params.rate) : (position.officialRate || 0);
    if (!(rate > 0)) {
      return {
        success: false,
        error: 'سعر صرف الإقفال مطلوب — أدخل سعر الدولار الرسمي في تاريخ الإقفال، أو حمّل أسعار البنك المركزي لهذا التاريخ',
      };
    }

    const reference = `FX-USD-CASH-${date}`;
    const already = db.journalEntries.some(e =>
      e.isPosted && !e.isReversed && e.sourceDocumentType === 'fx_revaluation' && e.reference === reference
    );
    if (already) {
      return { success: false, error: `خزينة الدولار اتقيّمت بالفعل في تاريخ ${date} — عكس القيد الأول لو محتاج تعدّل` };
    }

    const targetEGP = this.round2(position.usdUnits * rate);
    const difference = this.round2(targetEGP - position.bookValueEGP);
    if (Math.abs(difference) < 0.01) {
      return {
        success: true,
        usdUnits: position.usdUnits,
        bookValueEGP: position.bookValueEGP,
        targetEGP,
        difference: 0,
        message: `خزينة الدولار مطابقة بسعر ${rate} — مفيش فرق يستاهل قيد (${position.usdUnits.toLocaleString('ar-EG')} دولار = ${targetEGP.toLocaleString('ar-EG')} ج.م)`,
      };
    }

    const accountId = position.accountId;
    const gainAcc = AccountingEngine.getMappedAccountId('fx_gain', 'acc-4105');
    const lossAcc = AccountingEngine.getMappedAccountId('fx_loss', 'acc-7101');
    const isGain = difference > 0;
    const absDiff = Math.abs(difference);

    const jv = AccountingEngine.postJournal({
      date,
      reference,
      description: `إعادة تقييم خزينة الدولار في ${date} — ${position.usdUnits.toLocaleString('ar-EG')} دولار بسعر ${rate}`,
      sourceDocumentType: 'fx_revaluation',
      sourceDocumentId: generateErpId('fxrev'),
      lines: [
        {
          id: '', journalEntryId: '', accountId,
          accountCode: db.accounts.find(a => a.id === accountId)?.code || '1117',
          accountNameAr: db.accounts.find(a => a.id === accountId)?.nameAr || 'الخزينة - دولار أمريكي',
          debit: isGain ? absDiff : 0,
          credit: isGain ? 0 : absDiff,
          currency: 'EGP' as const,
          originalAmount: absDiff,
          exchangeRate: 1,
          description: `${isGain ? 'زيادة' : 'نقص'} قيمة النقد الدولاري بسعر الإقفال ${rate}`,
        },
        {
          id: '', journalEntryId: '',
          accountId: isGain ? gainAcc : lossAcc,
          accountCode: isGain ? '4105' : '7101',
          accountNameAr: isGain ? 'أرباح فروق عملة' : 'خسائر فروق عملة',
          debit: isGain ? 0 : absDiff,
          credit: isGain ? absDiff : 0,
          currency: 'EGP' as const,
          originalAmount: absDiff,
          exchangeRate: 1,
          description: `${isGain ? 'أرباح' : 'خسائر'} فروق عملة من إعادة تقييم خزينة الدولار في ${date}`,
        },
      ],
    }, guard.userId, guard.userName, params.isTest);

    if (!jv.success) return { success: false, error: jv.error };

    erpDb.mutate(draft => {
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId || 'usr-admin',
        userName: guard.userName || 'مدير النظام',
        module: 'الخزينة والمقبوضات',
        action: 'update',
        recordId: jv.entry?.id || reference,
        description: `إعادة تقييم خزينة الدولار في ${date}: ${position.usdUnits.toLocaleString('ar-EG')} دولار بسعر ${rate} — القيمة الدفترية ${position.bookValueEGP.toLocaleString('ar-EG')} ج.م والقيمة الجديدة ${targetEGP.toLocaleString('ar-EG')} ج.م (${isGain ? 'ربح' : 'خسارة'} ${absDiff.toLocaleString('ar-EG')} ج.م)`,
      });
    });

    return {
      success: true,
      journalEntryId: jv.entry?.id,
      usdUnits: position.usdUnits,
      bookValueEGP: position.bookValueEGP,
      targetEGP,
      difference,
      message: `تمت إعادة التقييم: ${position.usdUnits.toLocaleString('ar-EG')} دولار بسعر ${rate} = ${targetEGP.toLocaleString('ar-EG')} ج.م، والفرق ${isGain ? 'ربح' : 'خسارة'} ${absDiff.toLocaleString('ar-EG')} ج.م ترحّل على ${isGain ? '4105' : '7101'}`,
    };
  }
}
