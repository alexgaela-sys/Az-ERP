// Fixed assets and their depreciation (الأصول الثابتة والإهلاك).
//
// Before this the system had the accounts (1210 آلات، 1214 سيارات … 1299 مجمع
// الإهلاك، 6110 مصروف الإهلاك) but nothing that used them: an asset was either
// never recorded, or recorded as a one-off journal nobody could depreciate. The
// monthly depreciation that the income statement depends on was typed by hand
// every month — and when it was skipped the profit was overstated with no trace.
//
// The rules here:
//  - an asset is registered with its cost, salvage value and useful life; the
//    purchase entry (Dr asset / Cr cash or bank) is posted by the service, or
//    skipped when the asset was already capitalised by another document;
//  - straight-line monthly depreciation, one journal per asset per month
//    (Dr 6110 / Cr 1299), never more than cost − salvage, and idempotent —
//    the run remembers the last month it posted for each asset;
//  - the run is refused as a whole (nothing posted) when any month it would
//    post into sits in a closed period, and the message names the month;
//  - disposal (sale or scrap) needs a written reason, depreciates the months
//    before the disposal date, then clears the cost and the accumulated
//    depreciation and posts the difference to 4106 (gain) or 7102 (loss);
//  - every entry lands in the audit log, and nothing is ever deleted.
//
// YZ-65 (تقرير الاختبار 2026-12-06): الأصول الثابتة والإهلاك.
import { erpDb, generateErpId } from './db';
import { AccountingEngine } from './accounting';
import { AuthorizationService, GuardOptions } from './authorization';
import type { FixedAsset, JournalLine } from '../types/erp';

export interface FixedAssetOptions extends GuardOptions {
  reason?: string;
}

export interface FixedAssetResult {
  success: boolean;
  error?: string;
  message?: string;
  asset?: FixedAsset;
}

export interface DepreciationResult {
  success: boolean;
  error?: string;
  message?: string;
  postedCount?: number;
  postedAmount?: number;
  perAsset?: Array<{ code: string; nameAr: string; months: number; amount: number }>;
  skipped?: Array<{ code: string; nameAr: string; why: string }>;
}

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const monthKey = (d: string) => d.slice(0, 7);
const lastDayOfMonth = (ym: string) => {
  const [y, m] = ym.split('-').map(Number);
  return `${ym}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
};
const nextMonth = (ym: string) => {
  const [y, m] = ym.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
};
const monthsBetween = (fromYm: string, toYm: string): string[] => {
  const out: string[] = [];
  let cur = fromYm;
  let guard = 0;
  while (cur <= toYm && guard < 1200) {
    out.push(cur);
    cur = nextMonth(cur);
    guard++;
  }
  return out;
};

const DEP_EXPENSE_FALLBACK = 'acc-6110';
const ACCUM_FALLBACK = 'acc-1299';
const GAIN_ACCOUNT = 'acc-4106';
const LOSS_ACCOUNT = 'acc-7102';

function line(accountId: string, code: string, nameAr: string, debit: number, credit: number, description: string): JournalLine {
  return {
    id: '', journalEntryId: '', accountId, accountCode: code, accountNameAr: nameAr,
    debit: r2(debit), credit: r2(credit), description,
  } as JournalLine;
}

export class FixedAssetService {
  public static list(): FixedAsset[] {
    return (erpDb.getSnapshot().fixedAssets || []).slice();
  }

  /** الأقساط الشهرية المتبقية لكل أصل (للعرض قبل التشغيل). */
  public static pendingMonths(asset: FixedAsset, asOfYm: string): string[] {
    if (asset.status !== 'active') return [];
    const start = asset.lastDepreciatedThrough
      ? nextMonth(asset.lastDepreciatedThrough)
      : nextMonth(monthKey(asset.purchaseDate));
    if (start > asOfYm) return [];
    return monthsBetween(start, asOfYm);
  }

  /** تسجيل أصل جديد وترحيل قيد الشراء (إلا لو الأصل مُرسمل بالفعل). */
  public static create(params: {
    nameAr: string;
    assetAccountId: string;
    purchaseDate: string;
    cost: number;
    salvageValue?: number;
    usefulLifeMonths: number;
    payFrom: 'cash' | 'bank' | 'none';
    bankAccountId?: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): FixedAssetResult {
    const guard = AuthorizationService.enforce('accounting', 'post', params);
    if (!guard.allowed) return { success: false, error: guard.error };

    const db = erpDb.getSnapshot();
    const name = (params.nameAr || '').trim();
    if (name.length < 3) return { success: false, error: 'اسم الأصل مطلوب' };
    const cost = r2(params.cost);
    if (!(cost > 0)) return { success: false, error: 'تكلفة الأصل لازم تكون أكبر من صفر' };
    const salvage = r2(params.salvageValue || 0);
    if (salvage < 0) return { success: false, error: 'القيمة التخريدية مش ممكن تكون بالسالب' };
    if (salvage >= cost) return { success: false, error: 'القيمة التخريدية لازم تكون أقل من التكلفة' };
    const life = Math.round(Number(params.usefulLifeMonths) || 0);
    if (life <= 0 || life > 600) return { success: false, error: 'العمر الإنتاجي لازم يكون بين شهر و600 شهر' };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(params.purchaseDate || '')) return { success: false, error: 'تاريخ الشراء مطلوب بصيغة YYYY-MM-DD' };
    const assetAccount = db.accounts.find(a => a.id === params.assetAccountId && !a.isHeader);
    if (!assetAccount) return { success: false, error: 'حساب الأصل مش موجود في دليل الحسابات' };
    if (assetAccount.category !== 'Assets') return { success: false, error: `الحساب ${assetAccount.code} مش حساب أصول` };

    const accum = AccountingEngine.getMappedAccountId('accumulated_depreciation', ACCUM_FALLBACK);
    const depExpense = AccountingEngine.getMappedAccountId('depreciation_expense', DEP_EXPENSE_FALLBACK);
    if (!db.accounts.some(a => a.id === accum)) return { success: false, error: 'حساب مجمع الإهلاك (1299) مش موجود في دليل الحسابات' };
    if (!db.accounts.some(a => a.id === depExpense)) return { success: false, error: 'حساب مصروف الإهلاك (6110) مش موجود في دليل الحسابات' };

    let payAccountId = '';
    let payAccountCode = '';
    let payAccountName = '';
    if (params.payFrom !== 'none') {
      if (params.payFrom === 'bank') {
        const bank = db.bankAccounts.find(b => b.id === params.bankAccountId);
        if (!bank) return { success: false, error: 'اختار الحساب البنكي اللي اتدفع منه' };
        const gl = db.accounts.find(a => a.id === bank.glAccountId);
        if (!gl) return { success: false, error: 'الحساب البنكي مش مربوط بحساب في دليل الحسابات' };
        payAccountId = gl.id; payAccountCode = gl.code; payAccountName = gl.nameAr;
      } else {
        const cash = AccountingEngine.cashAccountForCurrency('EGP');
        if (cash.error || !cash.accountId) return { success: false, error: cash.error || 'خزينة الجنيه مش موجودة في دليل الحسابات' };
        const gl = db.accounts.find(a => a.id === cash.accountId);
        if (!gl) return { success: false, error: 'خزينة الجنيه مش موجودة في دليل الحسابات' };
        payAccountId = gl.id; payAccountCode = gl.code; payAccountName = gl.nameAr;
        if ((gl.currentBalance || 0) < cost) {
          return { success: false, error: `رصيد "${gl.nameAr}" ${(gl.currentBalance || 0).toLocaleString('ar-EG')} ج.م لا يكفي لشراء أصل بـ ${cost.toLocaleString('ar-EG')} ج.م — اختار البنك أو سجّل الأصل كمرسمل بالفعل` };
        }
      }
    }

    const monthly = r2((cost - salvage) / life);
    const id = generateErpId('fa');
    const existing = (db.fixedAssets || []).length + 1;
    const code = `FA-${params.purchaseDate.slice(0, 4)}-${String(existing).padStart(4, '0')}`;

    let entryId: string | undefined;
    let entryNumber: string | undefined;
    if (params.payFrom !== 'none') {
      const posted = AccountingEngine.postJournal({
        date: params.purchaseDate,
        reference: code,
        description: `شراء أصل ثابت: ${name}`,
        sourceDocumentType: 'fixed_asset',
        sourceDocumentId: id,
        lines: [
          line(assetAccount.id, assetAccount.code, assetAccount.nameAr, cost, 0, `تكلفة أصل — ${name}`),
          line(payAccountId, payAccountCode, payAccountName, 0, cost, `دفع ثمن أصل — ${name}`),
        ],
      }, guard.userId, guard.userName, params.isTest);
      if (!posted.success || !posted.entry) return { success: false, error: posted.error || 'تعذر ترحيل قيد شراء الأصل' };
      entryId = posted.entry.id;
      entryNumber = posted.entry.entryNumber;
    }

    const asset: FixedAsset = {
      id,
      code,
      nameAr: name,
      assetAccountId: assetAccount.id,
      accumulatedAccountId: accum,
      expenseAccountId: depExpense,
      purchaseDate: params.purchaseDate,
      cost,
      salvageValue: salvage,
      usefulLifeMonths: life,
      monthlyDepreciation: monthly,
      accumulatedDepreciation: 0,
      bookValue: cost,
      status: 'active',
      acquisitionEntryId: entryId,
      acquisitionEntryNumber: entryNumber,
      isTest: params.isTest,
      createdByName: guard.userName,
      createdAt: new Date().toISOString(),
    };

    erpDb.mutate(draft => {
      draft.fixedAssets = [...(draft.fixedAssets || []), asset];
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'المحاسبة العامة',
        action: 'create',
        recordId: id,
        description: `تسجيل أصل ثابت ${code} — ${name} بتكلفة ${cost.toLocaleString('ar-EG')} ج.م وعمر ${life} شهر (قسط شهري ${monthly.toLocaleString('ar-EG')})${entryNumber ? ` وقيد الشراء ${entryNumber}` : ' بدون قيد شراء (مرسمل بالفعل)'}`,
      });
    });

    return {
      success: true,
      asset,
      message: `تم تسجيل الأصل ${code} — قسط شهري ${monthly.toLocaleString('ar-EG')} ج.م${entryNumber ? ` وقيد الشراء ${entryNumber}` : ''}`,
    };
  }

  /**
   * إهلاك كل الأصول المستحقة حتى شهر معيّن: قيد لكل أصل لكل شهر.
   * بيترفض بالكامل لو أي شهر محتاج ترحيل واقع في فترة مقفولة.
   */
  public static depreciateDue(params: {
    asOfDate: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): DepreciationResult {
    const guard = AuthorizationService.enforce('accounting', 'post', params);
    if (!guard.allowed) return { success: false, error: guard.error };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(params.asOfDate || '')) return { success: false, error: 'تاريخ الإهلاك مطلوب بصيغة YYYY-MM-DD' };
    const asOfYm = monthKey(params.asOfDate);

    const db = erpDb.getSnapshot();
    const assets = (db.fixedAssets || []).filter(a => a.status === 'active');
    if (assets.length === 0) return { success: false, error: 'مفيش أصول ثابتة نشطة مسجلة — سجّل الأصل الأول' };

    // كل الشهور المطلوبة لكل أصل، وبعدها فحص الفترات قبل أي ترحيل.
    const plan = assets.map(a => ({ asset: a, months: this.pendingMonths(a, asOfYm) })).filter(p => p.months.length > 0);
    if (plan.length === 0) {
      return { success: true, postedCount: 0, postedAmount: 0, perAsset: [], message: `مفيش إهلاك مستحق لحد ${asOfYm} — كل الأصول محسوبة` };
    }
    const closedMonths: string[] = [];
    for (const p of plan) {
      for (const m of p.months) {
        const date = lastDayOfMonth(m);
        const period = AccountingEngine.isPeriodOpen(date);
        if (!period.isOpen && !closedMonths.includes(m)) closedMonths.push(m);
      }
    }
    if (closedMonths.length > 0) {
      return {
        success: false,
        error: `الفترات المالية لشهر ${closedMonths.join('، ')} مقفولة — افتحها الأول عشان قيود الإهلاك تترحّل (مفيش أي قيد اترحّل)`,
      };
    }

    const perAsset: Array<{ code: string; nameAr: string; months: number; amount: number }> = [];
    let postedCount = 0;
    let postedAmount = 0;
    const failures: string[] = [];

    for (const p of plan) {
      const a = p.asset;
      const remaining = r2(a.cost - a.salvageValue - a.accumulatedDepreciation);
      let amount = 0;
      let months = 0;
      for (const m of p.months) {
        const left = r2(a.cost - a.salvageValue - (a.accumulatedDepreciation + amount));
        if (left <= 0) break;
        const thisAmount = Math.min(a.monthlyDepreciation, left);
        const date = lastDayOfMonth(m);
        const posted = AccountingEngine.postJournal({
          date,
          reference: a.code,
          description: `إهلاك شهر ${m} — ${a.nameAr} (${a.code})`,
          sourceDocumentType: 'fixed_asset_depreciation',
          sourceDocumentId: a.id,
          lines: [
            line(a.expenseAccountId, db.accounts.find(x => x.id === a.expenseAccountId)?.code || '6110', db.accounts.find(x => x.id === a.expenseAccountId)?.nameAr || 'مصروف إهلاك', thisAmount, 0, `إهلاك ${m} — ${a.nameAr}`),
            line(a.accumulatedAccountId, db.accounts.find(x => x.id === a.accumulatedAccountId)?.code || '1299', db.accounts.find(x => x.id === a.accumulatedAccountId)?.nameAr || 'مجمع الإهلاك', 0, thisAmount, `إهلاك ${m} — ${a.nameAr}`),
          ],
        }, guard.userId, guard.userName, params.isTest);
        if (!posted.success) { failures.push(`${a.code} ${m}: ${posted.error || 'تعذر الترحيل'}`); break; }
        amount = r2(amount + thisAmount);
        months++;
        erpDb.mutate(draft => {
          const target = (draft.fixedAssets || []).find(x => x.id === a.id);
          if (!target) return;
          target.accumulatedDepreciation = r2(target.accumulatedDepreciation + thisAmount);
          target.bookValue = r2(target.cost - target.accumulatedDepreciation);
          target.lastDepreciatedThrough = m;
        });
      }
      if (months > 0) {
        postedCount += months;
        postedAmount = r2(postedAmount + amount);
        perAsset.push({ code: a.code, nameAr: a.nameAr, months, amount });
      } else if (remaining <= 0) {
        perAsset.push({ code: a.code, nameAr: a.nameAr, months: 0, amount: 0 });
      }
    }

    if (failures.length > 0) {
      return { success: false, error: `الإهلاك وقف: ${failures[0]}${postedAmount ? ` — اللي اترحّل قبل كده ${postedAmount.toLocaleString('ar-EG')} ج.م` : ''}` };
    }

    erpDb.mutate(draft => {
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'المحاسبة العامة',
        action: 'post',
        recordId: 'fixed_assets_depreciation',
        description: `إهلاك الأصول حتى ${params.asOfDate}: ${postedCount} قيد بإجمالي ${postedAmount.toLocaleString('ar-EG')} ج.م`,
      });
    });

    return {
      success: true,
      postedCount,
      postedAmount,
      perAsset,
      message: postedCount
        ? `تم ترحيل ${postedCount} قيد إهلاك بإجمالي ${postedAmount.toLocaleString('ar-EG')} ج.م حتى ${params.asOfDate}`
        : `مفيش إهلاك مستحق لحد ${asOfDateLabel(params.asOfDate)} — كل الأصول محسوبة`,
    };
  }

  /**
   * استبعاد أصل (بيع أو تكهين): إهلاك الشهور السابقة، وبعدها إخراج التكلفة
   * ومجمع الإهلاك، والفرق ربح على 4106 أو خسارة على 7102.
   */
  public static dispose(params: {
    assetId: string;
    date: string;
    proceeds: number;
    method: 'sale' | 'scrap';
    reason?: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): FixedAssetResult {
    const guard = AuthorizationService.enforce('accounting', 'cancel', params);
    if (!guard.allowed) return { success: false, error: `استبعاد الأصل مقصور على المشرف العام (Super Admin) — ${guard.error || 'ليس لديك صلاحية'}` };
    const reason = (params.reason || '').trim();
    if (reason.length < 3) return { success: false, error: 'سبب الاستبعاد مطلوب (بيتسجل في سجل العمليات)' };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(params.date || '')) return { success: false, error: 'تاريخ الاستبعاد مطلوب بصيغة YYYY-MM-DD' };
    const proceeds = r2(params.proceeds || 0);
    if (proceeds < 0) return { success: false, error: 'مبلغ البيع مش ممكن يكون بالسالب' };
    if (params.method === 'scrap' && proceeds > 0) return { success: false, error: 'التكهين من غير مبلغ بيع — لو اتباع اختار «بيع»' };

    const db = erpDb.getSnapshot();
    const asset = (db.fixedAssets || []).find(a => a.id === params.assetId);
    if (!asset) return { success: false, error: 'الأصل غير موجود' };
    if (asset.status === 'disposed') return { success: false, error: 'الأصل ده مستبعد بالفعل' };
    if (params.date < asset.purchaseDate) return { success: false, error: 'تاريخ الاستبعاد قبل تاريخ الشراء' };

    // إهلاك الشهور قبل تاريخ الاستبعاد الأول
    const dep = this.depreciateDue({ asOfDate: params.date, userId: guard.userId, userName: guard.userName, isTest: params.isTest });
    if (!dep.success) return { success: false, error: dep.error };
    const fresh = (erpDb.getSnapshot().fixedAssets || []).find(a => a.id === params.assetId)!;
    const accumulated = fresh.accumulatedDepreciation;
    const bookValue = r2(fresh.cost - accumulated);
    const gainLoss = r2(proceeds - bookValue);

    const assetAcc = db.accounts.find(a => a.id === fresh.assetAccountId);
    const accumAcc = db.accounts.find(a => a.id === fresh.accumulatedAccountId);
    const gainAcc = db.accounts.find(a => a.id === GAIN_ACCOUNT);
    const lossAcc = db.accounts.find(a => a.id === LOSS_ACCOUNT);
    if (!assetAcc || !accumAcc) return { success: false, error: 'حساب الأصل أو مجمع الإهلاك مش موجود' };
    if (gainLoss > 0 && !gainAcc) return { success: false, error: 'حساب أرباح بيع الأصول (4106) مش موجود — افتح دليل الحسابات' };
    if (gainLoss < 0 && !lossAcc) return { success: false, error: 'حساب خسائر بيع الأصول (7102) مش موجود — افتح دليل الحسابات' };

    const lines: JournalLine[] = [];
    if (accumulated > 0) lines.push(line(accumAcc.id, accumAcc.code, accumAcc.nameAr, accumulated, 0, `إخراج مجمع إهلاك ${fresh.code}`));
    if (proceeds > 0) {
      const cash = AccountingEngine.cashAccountForCurrency('EGP');
      const cashAcc = cash.accountId ? db.accounts.find(a => a.id === cash.accountId) : undefined;
      if (!cashAcc) return { success: false, error: cash.error || 'خزينة الجنيه مش موجودة' };
      lines.push(line(cashAcc.id, cashAcc.code, cashAcc.nameAr, proceeds, 0, `بيع أصل ${fresh.code}`));
    }
    lines.push(line(assetAcc.id, assetAcc.code, assetAcc.nameAr, 0, fresh.cost, `إخراج أصل ${fresh.code}`));
    if (gainLoss > 0 && gainAcc) lines.push(line(gainAcc.id, gainAcc.code, gainAcc.nameAr, 0, gainLoss, `ربح بيع أصل ${fresh.code}`));
    if (gainLoss < 0 && lossAcc) lines.push(line(lossAcc.id, lossAcc.code, lossAcc.nameAr, -gainLoss, 0, `خسارة استبعاد ${fresh.code}`));

    const posted = AccountingEngine.postJournal({
      date: params.date,
      reference: fresh.code,
      description: `${params.method === 'sale' ? 'بيع' : 'تكهين'} أصل ثابت ${fresh.code} — ${fresh.nameAr}. السبب: ${reason}`,
      sourceDocumentType: 'fixed_asset_disposal',
      sourceDocumentId: fresh.id,
      lines,
    }, guard.userId, guard.userName, params.isTest);
    if (!posted.success || !posted.entry) return { success: false, error: posted.error || 'تعذر ترحيل قيد الاستبعاد' };

    erpDb.mutate(draft => {
      const target = (draft.fixedAssets || []).find(x => x.id === fresh.id);
      if (!target) return;
      target.status = 'disposed';
      target.bookValue = 0;
      target.disposal = {
        date: params.date,
        method: params.method,
        proceeds,
        gainLoss,
        reason,
        journalEntryId: posted.entry!.id,
        journalEntryNumber: posted.entry!.entryNumber,
        disposedAt: new Date().toISOString(),
        disposedByName: guard.userName,
      };
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'المحاسبة العامة',
        action: 'cancel',
        recordId: fresh.id,
        description: `${params.method === 'sale' ? 'بيع' : 'تكهين'} الأصل ${fresh.code} — ${fresh.nameAr} بقيد ${posted.entry!.entryNumber}: قيمة دفترية ${bookValue.toLocaleString('ar-EG')}، بيع ${proceeds.toLocaleString('ar-EG')}، ${gainLoss >= 0 ? 'ربح' : 'خسارة'} ${Math.abs(gainLoss).toLocaleString('ar-EG')} ج.م. السبب: ${reason}`,
      });
    });

    return {
      success: true,
      message: `تم استبعاد ${fresh.code} بقيد ${posted.entry.entryNumber} — ${gainLoss >= 0 ? 'ربح' : 'خسارة'} ${Math.abs(gainLoss).toLocaleString('ar-EG')} ج.م`,
    };
  }
}

function asOfDateLabel(d: string) {
  return d;
}
