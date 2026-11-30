// ITEM 13 — application settings (stored in the database schema, persisted to
// localStorage with everything else). Values are validated here; the UI never
// writes the schema directly.
import { erpDb, generateErpId } from './db';
import { AuthorizationService } from './authorization';

export class SettingsService {
  /** Days-before-expiry threshold for the "near expiry" bucket (default 10, always positive). */
  public static getExpiryWarningDays(): number {
    const db = erpDb.getSnapshot();
    const value = Number(db.settings?.expiryWarningDays);
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 10;
  }

  public static setExpiryWarningDays(params: {
    days: number;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; error?: string; value?: number } {
    const guard = AuthorizationService.enforce('inventory', 'edit', {
      userId: params.userId, userName: params.userName, isTest: params.isTest,
    });
    if (!guard.allowed) return { success: false, error: guard.error };

    const days = Number(params.days);
    if (!Number.isFinite(days) || !Number.isInteger(days) || days < 1 || days > 3650) {
      return { success: false, error: 'عتبة الصلاحية يجب أن تكون عدد أيام صحيحًا بين 1 و 3650' };
    }
    const previous = this.getExpiryWarningDays();
    erpDb.mutate(draft => {
      draft.settings = { ...(draft.settings || { expiryWarningDays: 10 }), expiryWarningDays: days };
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'المخزون - الإعدادات',
        action: 'edit',
        recordId: 'settings.expiryWarningDays',
        description: `تعديل عتبة تقرير الصلاحية من ${previous} إلى ${days} يوم`,
      });
    });
    return { success: true, value: days };
  }

  /** Deviation % above which a USD document's recorded exchangeRate vs. the
   *  official CBE rate for its date is worth flagging (smart-analyst
   *  exchange-rate addendum). Default 3, always positive. Deviations under
   *  getFxNeverFlagBelowPercent() are never flagged regardless of this
   *  setting (normal buy/sell spread noise). */
  public static getFxDeviationThresholdPercent(): number {
    const db = erpDb.getSnapshot();
    const value = Number(db.settings?.fxDeviationThresholdPercent);
    return Number.isFinite(value) && value > 0 ? value : 3;
  }

  /** Floor below which a USD document's fx deviation is NEVER flagged, no
   *  matter how high fxDeviationThresholdPercent is set. Default 1 (normal
   *  buy/sell spread around the CBE midpoint). */
  public static getFxNeverFlagBelowPercent(): number {
    const db = erpDb.getSnapshot();
    const value = Number(db.settings?.fxNeverFlagBelowPercent);
    return Number.isFinite(value) && value > 0 ? value : 1;
  }

  public static setFxNeverFlagBelowPercent(params: {
    percent: number;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; error?: string; value?: number } {
    const guard = AuthorizationService.enforce('accounting', 'edit', {
      userId: params.userId, userName: params.userName, isTest: params.isTest,
    });
    if (!guard.allowed) return { success: false, error: guard.error };

    const percent = Number(params.percent);
    if (!Number.isFinite(percent) || percent <= 0 || percent > 100) {
      return { success: false, error: 'حد تجاهل انحراف سعر الدولار يجب أن يكون رقمًا بين 0 و100' };
    }
    const previous = this.getFxNeverFlagBelowPercent();
    erpDb.mutate(draft => {
      draft.settings = { ...draft.settings, fxNeverFlagBelowPercent: percent };
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'الحسابات - الإعدادات',
        action: 'edit',
        recordId: 'settings.fxNeverFlagBelowPercent',
        description: `تعديل حد تجاهل انحراف سعر الدولار من ${previous}% إلى ${percent}%`,
      });
    });
    return { success: true, value: percent };
  }

  public static setFxDeviationThresholdPercent(params: {
    percent: number;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; error?: string; value?: number } {
    const guard = AuthorizationService.enforce('accounting', 'edit', {
      userId: params.userId, userName: params.userName, isTest: params.isTest,
    });
    if (!guard.allowed) return { success: false, error: guard.error };

    const percent = Number(params.percent);
    if (!Number.isFinite(percent) || percent <= 0 || percent > 100) {
      return { success: false, error: 'نسبة انحراف سعر الدولار يجب أن تكون رقمًا بين 0 و100' };
    }
    const previous = this.getFxDeviationThresholdPercent();
    erpDb.mutate(draft => {
      draft.settings = { ...draft.settings, fxDeviationThresholdPercent: percent };
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'الحسابات - الإعدادات',
        action: 'edit',
        recordId: 'settings.fxDeviationThresholdPercent',
        description: `تعديل حد انحراف سعر الدولار من ${previous}% إلى ${percent}%`,
      });
    });
    return { success: true, value: percent };
  }
}
