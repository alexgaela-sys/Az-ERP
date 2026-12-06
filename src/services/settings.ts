// ITEM 13 — application settings (stored in the database schema, persisted to
// localStorage with everything else). Values are validated here; the UI never
// writes the schema directly.
import { erpDb, generateErpId } from './db';
import { AuthorizationService } from './authorization';
import { ItemType } from '../types/erp';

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

  /** Monthly-deviation report: revenue drop % vs the previous month that makes
   *  a month worth flagging (default 15, always positive). Read by the Smart
   *  Analyst's trend check and by the sales-analysis report, so both agree. */
  public static getSalesRevenueDropThresholdPercent(): number {
    return this.readSalesThresholds(erpDb.getSnapshot()).revenueDropPercent;
  }

  /** Pure reader for the two monthly-deviation thresholds, so a check that is
   *  handed a snapshot (the Smart Analyst) applies exactly the same values and
   *  defaults as the settings screen — one source of truth, no duplicated 15/5. */
  public static readSalesThresholds(db: { settings?: { salesRevenueDropThresholdPercent?: number; salesMarginDropThresholdPoints?: number } }): {
    revenueDropPercent: number;
    marginDropPoints: number;
  } {
    const r = Number(db.settings?.salesRevenueDropThresholdPercent);
    const m = Number(db.settings?.salesMarginDropThresholdPoints);
    return {
      revenueDropPercent: Number.isFinite(r) && r > 0 ? r : 15,
      marginDropPoints: Number.isFinite(m) && m > 0 ? m : 5,
    };
  }

  /** Monthly-deviation report: margin drop in POINTS vs the previous month that
   *  makes a month worth flagging (default 5, always positive). */
  public static getSalesMarginDropThresholdPoints(): number {
    return this.readSalesThresholds(erpDb.getSnapshot()).marginDropPoints;
  }

  public static setSalesRevenueDropThresholdPercent(params: {
    percent: number;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; error?: string; value?: number } {
    const guard = AuthorizationService.enforce('sales', 'edit', {
      userId: params.userId, userName: params.userName, isTest: params.isTest,
    });
    if (!guard.allowed) return { success: false, error: guard.error };

    const percent = Number(params.percent);
    if (!Number.isFinite(percent) || percent <= 0 || percent > 100) {
      return { success: false, error: 'حد تنبيه نزول المبيعات يجب أن يكون رقمًا أكبر من صفر وأقل من أو يساوي 100' };
    }
    const previous = this.getSalesRevenueDropThresholdPercent();
    erpDb.mutate(draft => {
      draft.settings = { ...(draft.settings || { expiryWarningDays: 10 }), salesRevenueDropThresholdPercent: percent };
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'المبيعات - الإعدادات',
        action: 'edit',
        recordId: 'settings.salesRevenueDropThresholdPercent',
        description: `تعديل حد تنبيه نزول المبيعات الشهرية من ${previous}٪ إلى ${percent}٪`,
      });
    });
    return { success: true, value: percent };
  }

  public static setSalesMarginDropThresholdPoints(params: {
    points: number;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; error?: string; value?: number } {
    const guard = AuthorizationService.enforce('sales', 'edit', {
      userId: params.userId, userName: params.userName, isTest: params.isTest,
    });
    if (!guard.allowed) return { success: false, error: guard.error };

    const points = Number(params.points);
    if (!Number.isFinite(points) || points <= 0 || points > 100) {
      return { success: false, error: 'حد تنبيه نزول الهامش يجب أن يكون رقمًا أكبر من صفر وأقل من أو يساوي 100 نقطة' };
    }
    const previous = this.getSalesMarginDropThresholdPoints();
    erpDb.mutate(draft => {
      draft.settings = { ...(draft.settings || { expiryWarningDays: 10 }), salesMarginDropThresholdPoints: points };
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'المبيعات - الإعدادات',
        action: 'edit',
        recordId: 'settings.salesMarginDropThresholdPoints',
        description: `تعديل حد تنبيه نزول الهامش الشهري من ${previous} نقطة إلى ${points} نقطة`,
      });
    });
    return { success: true, value: points };
  }

  /**
   * YZ-58 — which item types (categories) must pass an approved quality
   * inspection before their production batch may leave the warehouse.
   * Default ['finished_product']: raw materials and packaging are not gated.
   */
  public static getQcRequiredItemTypes(): ItemType[] {
    const db = erpDb.getSnapshot();
    const configured = db.settings?.qcRequiredItemTypes;
    if (Array.isArray(configured)) return configured.filter(t => typeof t === 'string') as ItemType[];
    return ['finished_product'];
  }

  public static setQcRequiredItemTypes(params: {
    itemTypes: ItemType[];
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): { success: boolean; error?: string; value?: ItemType[] } {
    // Managers only: this decides what the QC gate covers, so it is the same
    // permission that approves an inspection (quality:approve).
    const guard = AuthorizationService.enforce('quality', 'approve', {
      userId: params.userId, userName: params.userName, isTest: params.isTest,
    });
    if (!guard.allowed) return { success: false, error: guard.error };

    const allowed: ItemType[] = ['finished_product', 'raw_material', 'packaging_material', 'damaged', 'scrap', 'recyclable'];
    const wanted = Array.from(new Set((params.itemTypes || []).filter(t => allowed.includes(t))));
    const previous = this.getQcRequiredItemTypes();
    erpDb.mutate(draft => {
      draft.settings = { ...(draft.settings || { expiryWarningDays: 10 }), qcRequiredItemTypes: wanted };
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'الجودة - الإعدادات',
        action: 'edit',
        recordId: 'settings.qcRequiredItemTypes',
        description: `تعديل أنواع الأصناف التي تحتاج فحص جودة قبل الخروج من (${previous.join(', ') || 'لا شيء'}) إلى (${wanted.join(', ') || 'لا شيء'})`,
      });
    });
    return { success: true, value: wanted };
  }
}
