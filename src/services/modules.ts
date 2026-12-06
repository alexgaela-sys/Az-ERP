// Module activation per business type (تفعيل الموديولات حسب نوع النشاط) — YZ-68، بند 16.
//
// The company already records its activity (تصنيع / تجارة / خدمات), but only the
// sidebar read it: a trading company still reached the production and costing
// screens by their tab id, and there was no way for the owner to switch a module
// off for a company that simply does not use it.
//
// The rule here:
//  - the activity type supplies the DEFAULTS: a trading or services business
//    starts without production / quality / costing;
//  - the company settings supply the actual list, so the owner can bring a module
//    back or switch another one off, and every change is audited;
//  - a disabled module is hidden from the menu AND refused when reached by its
//    tab id — the screen never opens, it explains why instead.
import { erpDb, generateErpId } from './db';
import { AuthorizationService, GuardOptions } from './authorization';

export type ModuleKey =
  | 'dashboard' | 'sales' | 'cashier' | 'customers' | 'representatives'
  | 'purchasing' | 'suppliers' | 'items' | 'inventory'
  | 'manufacturing' | 'quality' | 'costing'
  | 'export'
  | 'accounting' | 'opening' | 'treasury' | 'banks' | 'cheques' | 'expenses' | 'payroll'
  | 'reports' | 'users' | 'audit' | 'settings';

export type BusinessType = 'manufacturing' | 'trading' | 'services';

export interface ModuleDef {
  key: ModuleKey;
  labelAr: string;
  groupAr: string;
  /** أنواع النشاط اللي الموديول بيدخل فيها افتراضيًا. */
  defaultFor: BusinessType[];
  /** موديول أساسي مالوش لازم يتقفل (الشاشات اللي كل شركة محتاجاها). */
  core?: boolean;
}

const ALL: BusinessType[] = ['manufacturing', 'trading', 'services'];
const NOT_SERVICES: BusinessType[] = ['manufacturing', 'trading'];

export const MODULE_DEFS: ModuleDef[] = [
  { key: 'dashboard', labelAr: 'لوحة القيادة', groupAr: 'لوحة التحكم', defaultFor: ALL, core: true },
  { key: 'sales', labelAr: 'فواتير المبيعات', groupAr: 'المبيعات', defaultFor: ALL },
  { key: 'cashier', labelAr: 'شاشة الكاشير', groupAr: 'المبيعات', defaultFor: ALL },
  { key: 'customers', labelAr: 'العملاء', groupAr: 'المبيعات', defaultFor: ALL },
  { key: 'representatives', labelAr: 'المندوبون والعهد', groupAr: 'المبيعات', defaultFor: NOT_SERVICES },
  { key: 'purchasing', labelAr: 'فواتير المشتريات', groupAr: 'المشتريات', defaultFor: ALL },
  { key: 'suppliers', labelAr: 'الموردون', groupAr: 'المشتريات', defaultFor: ALL },
  { key: 'items', labelAr: 'الأصناف والمنتجات', groupAr: 'المخزون', defaultFor: ALL },
  { key: 'inventory', labelAr: 'المستودعات والمخزون', groupAr: 'المخزون', defaultFor: NOT_SERVICES },
  { key: 'manufacturing', labelAr: 'الإنتاج', groupAr: 'الإنتاج والجودة', defaultFor: ['manufacturing'] },
  { key: 'quality', labelAr: 'الجودة', groupAr: 'الإنتاج والجودة', defaultFor: ['manufacturing'] },
  { key: 'costing', labelAr: 'التكاليف', groupAr: 'الإنتاج والجودة', defaultFor: ['manufacturing'] },
  { key: 'export', labelAr: 'الشحنات والتحصيل', groupAr: 'التصدير', defaultFor: NOT_SERVICES },
  { key: 'accounting', labelAr: 'المحاسبة', groupAr: 'الحسابات', defaultFor: ALL, core: true },
  { key: 'opening', labelAr: 'أرصدة أول المدة', groupAr: 'الحسابات', defaultFor: ALL },
  { key: 'treasury', labelAr: 'الخزينة', groupAr: 'الحسابات', defaultFor: ALL },
  { key: 'banks', labelAr: 'البنوك', groupAr: 'الحسابات', defaultFor: ALL },
  { key: 'cheques', labelAr: 'الشيكات', groupAr: 'الحسابات', defaultFor: ALL },
  { key: 'expenses', labelAr: 'المصروفات', groupAr: 'الحسابات', defaultFor: ALL },
  { key: 'payroll', labelAr: 'الرواتب', groupAr: 'الحسابات', defaultFor: ALL },
  { key: 'reports', labelAr: 'التقارير', groupAr: 'الإعدادات', defaultFor: ALL, core: true },
  { key: 'users', labelAr: 'المستخدمون والصلاحيات', groupAr: 'الإعدادات', defaultFor: ALL, core: true },
  { key: 'audit', labelAr: 'سجل العمليات', groupAr: 'الإعدادات', defaultFor: ALL },
  { key: 'settings', labelAr: 'الإعدادات', groupAr: 'الإعدادات', defaultFor: ALL, core: true },
];

const BUSINESS_TYPE_AR: Record<BusinessType, string> = {
  manufacturing: 'تصنيع',
  trading: 'تجارة',
  services: 'خدمات',
};

export class ModuleService {
  public static businessType(): BusinessType {
    const bt = erpDb.getSnapshot().company.businessType;
    // شركة قديمة من غير النوع ده بتتصرف كتصنيع (كل حاجة ظاهرة).
    return bt === 'trading' || bt === 'services' ? bt : 'manufacturing';
  }

  public static businessTypeLabel(): string {
    return BUSINESS_TYPE_AR[this.businessType()];
  }

  /** الافتراضي من نوع النشاط. */
  public static defaultsFor(bt: BusinessType): ModuleKey[] {
    return MODULE_DEFS.filter(m => m.defaultFor.includes(bt)).map(m => m.key);
  }

  /** القايمة الفعلية: إعدادات الشركة لو موجودة، وإلا افتراضي النشاط. */
  public static enabledKeys(): ModuleKey[] {
    const saved = erpDb.getSnapshot().company.enabledModules;
    if (Array.isArray(saved)) {
      // الموديولات الأساسية مالهاش لازم تختفي حتى لو القايمة قديمة ناقصة.
      const set = new Set<ModuleKey>(saved as ModuleKey[]);
      MODULE_DEFS.filter(m => m.core).forEach(m => set.add(m.key));
      return Array.from(set);
    }
    return this.defaultsFor(this.businessType());
  }

  public static isEnabled(key: string): boolean {
    const def = MODULE_DEFS.find(m => m.key === key);
    if (!def) return true; // شاشة مش موديول مسجل — متتغطاش
    return this.enabledKeys().includes(def.key);
  }

  public static labelFor(key: string): string {
    return MODULE_DEFS.find(m => m.key === key)?.labelAr || key;
  }

  /** سبب إغلاق الشاشة، بصياغة تشرح لمين بيرجع القرار. */
  public static disabledReason(key: string): string {
    const def = MODULE_DEFS.find(m => m.key === key);
    if (!def) return 'الشاشة دي مش مفعّلة للشركة';
    const bt = this.businessType();
    return `شاشة «${def.labelAr}» مش مفعّلة لنشاط الشركة (${BUSINESS_TYPE_AR[bt]}). ` +
      'تقدر تفعّلها من إعدادات الشركة ← الموديولات المفعّلة، بصلاحية تعديل الإعدادات.';
  }

  /** فتح/قفل موديول لشركة — بيتحفظ في إعدادات الشركة وفي سجل التدقيق. */
  public static setEnabled(key: ModuleKey, enabled: boolean, options?: GuardOptions): { success: boolean; error?: string } {
    const g = AuthorizationService.enforce('settings', 'edit', options);
    if (!g.allowed) return { success: false, error: g.error };
    const def = MODULE_DEFS.find(m => m.key === key);
    if (!def) return { success: false, error: 'الموديول غير معروف' };
    if (!enabled && def.core) return { success: false, error: `«${def.labelAr}» موديول أساسي — مش بيتقفل` };

    const current = this.enabledKeys();
    const next = enabled
      ? Array.from(new Set([...current, key]))
      : current.filter(k => k !== key);
    if (next.length === current.length && enabled === current.includes(key)) {
      return { success: true };
    }

    erpDb.mutate(draft => {
      draft.company.enabledModules = next;
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: g.userId, userName: g.userName,
        module: 'إعدادات الشركة', action: 'edit', recordId: 'company-modules',
        description: `${enabled ? 'تفعيل' : 'قفل'} موديول «${def.labelAr}» (${key}) لنشاط ${BUSINESS_TYPE_AR[this.businessType()]} بواسطة ${g.userName}`,
      });
    });
    return { success: true };
  }

  /** استرجاع الافتراضي حسب نوع النشاط. */
  public static resetToDefaults(options?: GuardOptions): { success: boolean; error?: string } {
    const g = AuthorizationService.enforce('settings', 'edit', options);
    if (!g.allowed) return { success: false, error: g.error };
    erpDb.mutate(draft => {
      delete draft.company.enabledModules;
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: g.userId, userName: g.userName,
        module: 'إعدادات الشركة', action: 'edit', recordId: 'company-modules',
        description: `رجّع موديولات الشركة لافتراضي نشاط ${BUSINESS_TYPE_AR[this.businessType()]} بواسطة ${g.userName}`,
      });
    });
    return { success: true };
  }
}
