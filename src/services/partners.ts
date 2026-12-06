// Partners' current accounts and drawings (جاري الشركاء والمسحوبات).
//
// Before this the equity section had a single "جاري الشركاء" account that only
// the demo company ever had, and nothing wrote to it: a partner putting money in
// or taking money out was recorded as a plain journal, with no partner behind it
// and no way to answer "how much does partner X have in the company?" or "how
// much has he drawn this year?".
//
// The rules here:
//  - a partner is a row with a name and a share; his current-account balance is
//    the sum of his own movements, not a number typed on a screen;
//  - every movement posts a real journal: deposit (Dr cash/bank | Cr 3105),
//    withdrawal (Dr 3106 مسحوبات | Cr cash/bank), closing the drawings into the
//    current account (Dr 3105 | Cr 3106), and a profit distribution
//    (Dr 3102 الأرباح المحتجزة | Cr 3105);
//  - a withdrawal is refused when it is bigger than what the partner actually has
//    in the company (3105 credit balance minus drawings not yet closed), with the
//    exact numbers in the message — the cash box balance is checked too;
//  - nothing is deleted and no journal is edited; every movement keeps its entry
//    number and lands in the audit log.
//
// YZ-66 (تقرير الاختبار 2026-12-06): جاري الشركاء والمسحوبات.
import { erpDb, generateErpId } from './db';
import { AccountingEngine } from './accounting';
import { AuthorizationService, GuardOptions } from './authorization';
import type { JournalLine, Partner, PartnerMovement, PartnerMovementType } from '../types/erp';

export interface PartnerOptions extends GuardOptions {
  reason?: string;
}

export interface PartnerResult {
  success: boolean;
  error?: string;
  message?: string;
  movement?: PartnerMovement;
  partner?: Partner;
}

export interface PartnerBalance {
  partner: Partner;
  /** رصيد جاري الشريك: موجب = ليه عند الشركة (دائن). */
  balance: number;
  deposits: number;
  profitShares: number;
  drawings: number;
  drawingsClosed: number;
  openDrawings: number;
  sharePercent: number;
}

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const CURRENT_FALLBACK = 'acc-3105';
const DRAWINGS_FALLBACK = 'acc-3106';
const RETAINED_FALLBACK = 'acc-3102';

function line(accountId: string, code: string, nameAr: string, debit: number, credit: number, description: string): JournalLine {
  return {
    id: '', journalEntryId: '', accountId, accountCode: code, accountNameAr: nameAr,
    debit: r2(debit), credit: r2(credit), description,
  } as JournalLine;
}

export class PartnerService {
  public static listPartners(): Partner[] {
    return (erpDb.getSnapshot().partners || []).slice();
  }

  public static movementsOf(partnerId: string): PartnerMovement[] {
    return (erpDb.getSnapshot().partnerMovements || [])
      .filter(m => m.partnerId === partnerId)
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  }

  /** أرصدة كل الشركاء من حركاتهم — الرقم اللي بيتعرض هو اللي في الدفاتر. */
  public static balances(): PartnerBalance[] {
    const db = erpDb.getSnapshot();
    return (db.partners || []).map(partner => {
      let deposits = 0, profitShares = 0, drawings = 0, drawingsClosed = 0;
      for (const m of (db.partnerMovements || [])) {
        if (m.partnerId !== partner.id) continue;
        if (m.type === 'deposit') deposits = r2(deposits + m.amount);
        else if (m.type === 'profit_share') profitShares = r2(profitShares + m.amount);
        else if (m.type === 'withdrawal') drawings = r2(drawings + m.amount);
        else if (m.type === 'drawing_close') drawingsClosed = r2(drawingsClosed + (m.drawingsClosed || 0));
      }
      return {
        partner,
        balance: r2(deposits + profitShares - drawingsClosed),
        deposits,
        profitShares,
        drawings,
        drawingsClosed,
        openDrawings: r2(drawings - drawingsClosed),
        sharePercent: partner.sharePercent || 0,
      };
    });
  }

  public static createPartner(params: { name: string; sharePercent?: number; phone?: string; userId?: string; userName?: string; isTest?: boolean }): PartnerResult {
    const guard = AuthorizationService.enforce('accounting', 'create', params);
    if (!guard.allowed) return { success: false, error: guard.error };
    const name = (params.name || '').trim();
    if (name.length < 3) return { success: false, error: 'اسم الشريك مطلوب' };
    const share = r2(params.sharePercent || 0);
    if (share < 0 || share > 100) return { success: false, error: 'نسبة الحصة لازم تكون بين 0 و100' };
    const db = erpDb.getSnapshot();
    if ((db.partners || []).some(p => p.name.trim() === name)) return { success: false, error: `فيه شريك مسجل بنفس الاسم (${name})` };
    const totalShare = (db.partners || []).reduce((s, p) => s + (p.sharePercent || 0), 0);
    if (totalShare + share > 100.001) {
      return { success: false, error: `مجموع الحصص الحالي ${totalShare.toLocaleString('ar-EG')}٪ — إضافة ${share.toLocaleString('ar-EG')}٪ هيخلي الإجمالي أكبر من 100٪` };
    }
    const partner: Partner = {
      id: generateErpId('prt'),
      name,
      sharePercent: share,
      phone: (params.phone || '').trim() || undefined,
      active: true,
      isTest: params.isTest,
      createdByName: guard.userName,
      createdAt: new Date().toISOString(),
    };
    erpDb.mutate(draft => {
      draft.partners = [...(draft.partners || []), partner];
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'المحاسبة العامة',
        action: 'create',
        recordId: partner.id,
        description: `تسجيل شريك: ${name} بنسبة ${share.toLocaleString('ar-EG')}٪`,
      });
    });
    return { success: true, partner, message: `تم تسجيل الشريك ${name}` };
  }

  /** الطرف النقدي للحركة: خزينة الجنيه أو حساب بنكي. */
  private static cashLeg(method: 'cash' | 'bank', bankAccountId?: string): { accountId: string; code: string; nameAr: string; error?: string } {
    const db = erpDb.getSnapshot();
    if (method === 'bank') {
      const bank = db.bankAccounts.find(b => b.id === bankAccountId);
      if (!bank) return { accountId: '', code: '', nameAr: '', error: 'اختار الحساب البنكي' };
      const gl = db.accounts.find(a => a.id === bank.glAccountId);
      if (!gl) return { accountId: '', code: '', nameAr: '', error: 'الحساب البنكي مش مربوط بحساب في دليل الحسابات' };
      return { accountId: gl.id, code: gl.code, nameAr: gl.nameAr };
    }
    const cash = AccountingEngine.cashAccountForCurrency('EGP');
    const gl = cash.accountId ? db.accounts.find(a => a.id === cash.accountId) : undefined;
    if (!gl) return { accountId: '', code: '', nameAr: '', error: cash.error || 'خزينة الجنيه مش موجودة في دليل الحسابات' };
    return { accountId: gl.id, code: gl.code, nameAr: gl.nameAr };
  }

  private static accounts() {
    const db = erpDb.getSnapshot();
    const currentId = AccountingEngine.getMappedAccountId('partners_current', CURRENT_FALLBACK);
    const drawingsId = AccountingEngine.getMappedAccountId('partners_drawings', DRAWINGS_FALLBACK);
    const retainedId = AccountingEngine.getMappedAccountId('retained_earnings', RETAINED_FALLBACK);
    return {
      current: db.accounts.find(a => a.id === currentId),
      drawings: db.accounts.find(a => a.id === drawingsId),
      retained: db.accounts.find(a => a.id === retainedId),
    };
  }

  private static postMovement(params: {
    partner: Partner;
    type: PartnerMovementType;
    date: string;
    amount: number;
    description: string;
    lines: JournalLine[];
    guard: { userId?: string; userName?: string };
    isTest?: boolean;
    drawingsClosed?: number;
  }): PartnerResult {
    const id = generateErpId('pmv');
    const labels: Record<PartnerMovementType, string> = {
      deposit: 'إيداع شريك',
      withdrawal: 'مسحوبات شريك',
      drawing_close: 'إقفال مسحوبات شريك',
      profit_share: 'توزيع أرباح شريك',
    };
    const posted = AccountingEngine.postJournal({
      date: params.date,
      reference: `${labels[params.type]} — ${params.partner.name}`,
      description: `${labels[params.type]} ${params.partner.name}: ${params.description}`,
      sourceDocumentType: 'partner_movement',
      sourceDocumentId: id,
      lines: params.lines,
    }, params.guard.userId, params.guard.userName, params.isTest);
    if (!posted.success || !posted.entry) return { success: false, error: posted.error || 'تعذر ترحيل قيد حركة الشريك' };

    const movement: PartnerMovement = {
      id,
      partnerId: params.partner.id,
      date: params.date,
      type: params.type,
      amount: r2(params.amount),
      description: params.description,
      journalEntryId: posted.entry.id,
      journalEntryNumber: posted.entry.entryNumber,
      drawingsClosed: params.drawingsClosed ? r2(params.drawingsClosed) : undefined,
      isTest: params.isTest,
      createdByName: params.guard.userName,
      createdAt: new Date().toISOString(),
    };
    erpDb.mutate(draft => {
      draft.partnerMovements = [...(draft.partnerMovements || []), movement];
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: params.guard.userId || '',
        userName: params.guard.userName || '',
        module: 'المحاسبة العامة',
        action: 'post',
        recordId: movement.id,
        description: `${labels[params.type]} ${params.partner.name} بمبلغ ${r2(params.amount).toLocaleString('ar-EG')} ج.م بقيد ${posted.entry!.entryNumber}: ${params.description}`,
      });
    });
    return { success: true, movement, message: `${labels[params.type]} ${params.partner.name} بمبلغ ${r2(params.amount).toLocaleString('ar-EG')} ج.م — قيد ${posted.entry.entryNumber}` };
  }

  /** إيداع شريك: فلوس دخلت الشركة (مدين الخزينة/البنك، دائن جاري الشريك). */
  public static deposit(params: { partnerId: string; date: string; amount: number; method: 'cash' | 'bank'; bankAccountId?: string; description?: string; userId?: string; userName?: string; isTest?: boolean }): PartnerResult {
    const guard = AuthorizationService.enforce('accounting', 'post', params);
    if (!guard.allowed) return { success: false, error: guard.error };
    const db = erpDb.getSnapshot();
    const partner = (db.partners || []).find(p => p.id === params.partnerId);
    if (!partner) return { success: false, error: 'الشريك غير موجود' };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(params.date || '')) return { success: false, error: 'التاريخ مطلوب بصيغة YYYY-MM-DD' };
    const amount = r2(params.amount);
    if (!(amount > 0)) return { success: false, error: 'مبلغ الإيداع لازم يكون أكبر من صفر' };
    const acc = this.accounts();
    if (!acc.current) return { success: false, error: 'حساب جاري الشركاء (3105) مش موجود في دليل الحسابات' };
    const cash = this.cashLeg(params.method, params.bankAccountId);
    if (cash.error) return { success: false, error: cash.error };
    const description = (params.description || '').trim() || 'إيداع في جاري الشريك';

    return this.postMovement({
      partner, type: 'deposit', date: params.date, amount, description,
      guard: { userId: guard.userId, userName: guard.userName }, isTest: params.isTest,
      lines: [
        line(cash.accountId, cash.code, cash.nameAr, amount, 0, `إيداع ${partner.name}`),
        line(acc.current.id, acc.current.code, acc.current.nameAr, 0, amount, `جاري ${partner.name}`),
      ],
    });
  }

  /** مسحوبات شريك: فلوس خرجت (مدين مسحوبات الشركاء 3106، دائن الخزينة/البنك). */
  public static withdraw(params: { partnerId: string; date: string; amount: number; method: 'cash' | 'bank'; bankAccountId?: string; description?: string; userId?: string; userName?: string; isTest?: boolean }): PartnerResult {
    const guard = AuthorizationService.enforce('accounting', 'post', params);
    if (!guard.allowed) return { success: false, error: guard.error };
    const db = erpDb.getSnapshot();
    const partner = (db.partners || []).find(p => p.id === params.partnerId);
    if (!partner) return { success: false, error: 'الشريك غير موجود' };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(params.date || '')) return { success: false, error: 'التاريخ مطلوب بصيغة YYYY-MM-DD' };
    const amount = r2(params.amount);
    if (!(amount > 0)) return { success: false, error: 'مبلغ المسحوبات لازم يكون أكبر من صفر' };
    const acc = this.accounts();
    if (!acc.drawings) return { success: false, error: 'حساب مسحوبات الشركاء (3106) مش موجود في دليل الحسابات' };
    const cash = this.cashLeg(params.method, params.bankAccountId);
    if (cash.error) return { success: false, error: cash.error };

    // الحد المتاح: رصيد الشريك ناقص المسحوبات اللي لسه ما اتقفلتش.
    const row = this.balances().find(b => b.partner.id === partner.id);
    const available = r2((row?.balance || 0) - (row?.openDrawings || 0));
    if (amount > available) {
      return {
        success: false,
        error: `رصيد ${partner.name} المتاح ${available.toLocaleString('ar-EG')} ج.م لا يكفي لمسحوبات ${amount.toLocaleString('ar-EG')} ج.م — سجّل إيداع أو وزّع أرباح الأول، أو قلّل المبلغ`,
      };
    }
    const cashAcc = db.accounts.find(a => a.id === cash.accountId);
    if (cashAcc && (cashAcc.currentBalance || 0) < amount) {
      return { success: false, error: `رصيد "${cashAcc.nameAr}" ${(cashAcc.currentBalance || 0).toLocaleString('ar-EG')} ج.م لا يكفي لصرف ${amount.toLocaleString('ar-EG')} ج.م` };
    }
    const description = (params.description || '').trim() || 'مسحوبات شخصية';

    return this.postMovement({
      partner, type: 'withdrawal', date: params.date, amount, description,
      guard: { userId: guard.userId, userName: guard.userName }, isTest: params.isTest,
      lines: [
        line(acc.drawings.id, acc.drawings.code, acc.drawings.nameAr, amount, 0, `مسحوبات ${partner.name}`),
        line(cash.accountId, cash.code, cash.nameAr, 0, amount, `صرف مسحوبات ${partner.name}`),
      ],
    });
  }

  /**
   * إقفال مسحوبات الشريك على جاري حسابه (مدين 3105 / دائن 3106) — القيد اللي
   * بيخلّي المسحوبات تقلّل حصة الشريك في حقوق الملكية.
   */
  public static closeDrawings(params: { partnerId: string; date: string; amount?: number; description?: string; userId?: string; userName?: string; isTest?: boolean }): PartnerResult {
    const guard = AuthorizationService.enforce('accounting', 'post', params);
    if (!guard.allowed) return { success: false, error: guard.error };
    const db = erpDb.getSnapshot();
    const partner = (db.partners || []).find(p => p.id === params.partnerId);
    if (!partner) return { success: false, error: 'الشريك غير موجود' };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(params.date || '')) return { success: false, error: 'التاريخ مطلوب بصيغة YYYY-MM-DD' };
    const acc = this.accounts();
    if (!acc.current || !acc.drawings) return { success: false, error: 'حسابات جاري الشركاء أو المسحوبات مش موجودة في دليل الحسابات' };
    const row = this.balances().find(b => b.partner.id === partner.id);
    const open = r2(row?.openDrawings || 0);
    if (open <= 0) return { success: false, error: `مفيش مسحوبات مفتوحة للشريك ${partner.name}` };
    const amount = params.amount ? r2(params.amount) : open;
    if (amount <= 0) return { success: false, error: 'مبلغ الإقفال لازم يكون أكبر من صفر' };
    if (amount > open) return { success: false, error: `المسحوبات المفتوحة للشريك ${partner.name} ${open.toLocaleString('ar-EG')} ج.م — مش ممكن تقفل ${amount.toLocaleString('ar-EG')} ج.م` };
    const description = (params.description || '').trim() || 'إقفال مسحوبات على جاري الشريك';

    return this.postMovement({
      partner, type: 'drawing_close', date: params.date, amount, description, drawingsClosed: amount,
      guard: { userId: guard.userId, userName: guard.userName }, isTest: params.isTest,
      lines: [
        line(acc.current.id, acc.current.code, acc.current.nameAr, amount, 0, `إقفال مسحوبات ${partner.name}`),
        line(acc.drawings.id, acc.drawings.code, acc.drawings.nameAr, 0, amount, `إقفال مسحوبات ${partner.name}`),
      ],
    });
  }

  /** توزيع أرباح على الشريك من الأرباح المحتجزة إلى جاري حسابه. */
  public static distributeProfit(params: { partnerId: string; date: string; amount: number; description?: string; userId?: string; userName?: string; isTest?: boolean }): PartnerResult {
    const guard = AuthorizationService.enforce('accounting', 'post', params);
    if (!guard.allowed) return { success: false, error: guard.error };
    const db = erpDb.getSnapshot();
    const partner = (db.partners || []).find(p => p.id === params.partnerId);
    if (!partner) return { success: false, error: 'الشريك غير موجود' };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(params.date || '')) return { success: false, error: 'التاريخ مطلوب بصيغة YYYY-MM-DD' };
    const amount = r2(params.amount);
    if (!(amount > 0)) return { success: false, error: 'مبلغ التوزيع لازم يكون أكبر من صفر' };
    const acc = this.accounts();
    if (!acc.current || !acc.retained) return { success: false, error: 'حساب جاري الشركاء أو الأرباح المحتجزة مش موجود في دليل الحسابات' };
    // الرصيد المتاح في الأرباح المحتجزة (دائن) — مفيش توزيع أكبر من الموجود.
    const retainedBalance = acc.retained.currentBalance || 0;
    if (amount > retainedBalance) {
      return { success: false, error: `رصيد الأرباح المحتجزة ${retainedBalance.toLocaleString('ar-EG')} ج.م لا يكفي لتوزيع ${amount.toLocaleString('ar-EG')} ج.م — اقفل السنة الأول أو قلّل المبلغ` };
    }
    const description = (params.description || '').trim() || 'توزيع أرباح';

    return this.postMovement({
      partner, type: 'profit_share', date: params.date, amount, description,
      guard: { userId: guard.userId, userName: guard.userName }, isTest: params.isTest,
      lines: [
        line(acc.retained.id, acc.retained.code, acc.retained.nameAr, amount, 0, `توزيع أرباح ${partner.name}`),
        line(acc.current.id, acc.current.code, acc.current.nameAr, 0, amount, `جاري ${partner.name}`),
      ],
    });
  }
}
