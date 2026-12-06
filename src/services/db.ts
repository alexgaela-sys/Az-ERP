// Real Relational Database Store with Referencing, Transactions, and Persistence
import { 
  Company, Warehouse, Branch, Item, Unit, UnitConversion, Batch, BomHeader, BomLine,
  ProductionOrder, ProductionConsumption, ProductionWaste, QualityInspection, 
  Customer, Supplier, SalesRepresentative, RepresentativeCustody, CustodyMovement, 
  SalesInvoice, SalesInvoiceLine, SalesReturn, SalesReturnLine, PurchaseInvoice, 
  PurchaseInvoiceLine, PurchaseReturn, InventoryTransaction, InventoryCount, 
  InventoryCountLine, Payment, PaymentAllocation, Cheque, BankAccount, BankTransaction, 
  TreasuryTransaction, Expense, CostCenter, Account, JournalEntry, AccountingPeriod, 
  StandardCostRate, SalesForecast, AccountMapping, AuditLog, User, ExportShipment,
  ProductFamily, ProductionPayrollDistribution, ScrapSaleDocument, AppSettings,
  InvoiceTemplateSettings, WithholdingAdjustment, FxRate, VoucherApprovalRequest,
  AccrualDocument,
  FiscalYearClose,
  FixedAsset,
  Partner,
  PartnerMovement,
  ExportAdvance,
  ExportQuotation,
  isDebitNatureCategory
} from '../types/erp';
import { CloudSync, SyncHost } from './cloud/syncEngine';
import { readOfflineCache, type OfflineCache } from './cloud/offlineCache';
import { DEMO_MODE, DEMO_STORAGE_KEYS } from './demoMode';
import {
  DEMO_ITEMS,
  DEMO_CONTAINER_ITEMS,
  DEMO_CARTON_ITEMS,
  DEMO_CHIP_ITEMS,
  DEMO_SUPPLIERS,
} from '../data/demoCatalog';

/**
 * `--mode demo` builds set __DEMO_BUILD__ to true at build time (see
 * vite.config.ts). Outside that build the flag is undefined — `typeof` on an
 * undeclared identifier is safe — and the app behaves exactly as before.
 */
// Vite replaces __DEMO_BUILD__ with true/false at build time, so this folds to a
// plain constant and the real catalogs drop out of the demo bundle. In node
// scripts (tests) the identifier is undeclared and `typeof` yields undefined.
const DEMO_BUILD = typeof __DEMO_BUILD__ !== 'undefined' && __DEMO_BUILD__ === true;

// -----------------------------------------------------------------------------
// Deterministic Document Numbering & ID Generation (Centralized, Collision-free)
// -----------------------------------------------------------------------------
let idCounter = 0;
/**
 * Storage mode, fixed at build time. Default 'local' = the original behaviour
 * (everything in this browser's localStorage). VITE_ERP_STORAGE=supabase makes
 * the app start empty and wait for the cloud store to be connected (see
 * src/components/cloud/CloudGate.tsx) — it never reads or writes the old
 * localStorage copy on its own.
 */
export const CLOUD_STORAGE_MODE: boolean = (() => {
  // /demo always runs local, even in the cloud build: the demo link must never
  // connect to the shared database (see demoMode.ts).
  if (DEMO_MODE) return false;
  try {
    return String((import.meta as any).env?.VITE_ERP_STORAGE ?? '') === 'supabase';
  } catch {
    return false;
  }
})();


let lastIdStamp = 0;

/**
 * Generates a unique, monotonically increasing ID with prefix.
 * Replaces scattered Math.random() identity generation so financial/inventory
 * records can never collide (e.g. two records created in the same millisecond).
 */
export function generateErpId(prefix: string): string {
  idCounter += 1;
  let stamp = Date.now();
  if (stamp <= lastIdStamp) {
    stamp = lastIdStamp + 1;
  }
  lastIdStamp = stamp;
  return `${prefix}-${stamp.toString(36)}-${idCounter.toString(36).padStart(3, '0')}`;
}

/**
 * Centralized document-number generator (SINV-2026-00001 style).
 * Uses a deterministic sequence per document family so numbers never duplicate
 * and remain ordered even when records are deleted.
 */
export function nextDocNumber(
  draft: { [k: string]: unknown },
  listKey: string,
  prefix: string,
  padLength: number = 5,
  numberField: string = 'documentNumber'
): string {
  const list = (draft as Record<string, Array<Record<string, unknown>>>)[listKey];
  let max = 0;
  if (Array.isArray(list)) {
    for (const rec of list) {
      const num = String(rec?.[numberField] || '');
      const match = num.match(/(\d+)$/);
      if (match) max = Math.max(max, parseInt(match[1], 10));
    }
  }
  return `${prefix}-${new Date().getFullYear()}-${String(max + 1).padStart(padLength, '0')}`;
}

export interface ERPDatabaseSchema {
  company: Company;
  /**
   * Ids of the one-off data migrations that already ran on THIS database.
   *
   * A migration that rewrites the user's own records (product names, the
   * material catalogue) must run exactly once. Without a marker it re-applied
   * itself on every page load, silently undoing whatever the company had
   * renamed — reported in the live test as renamed products coming back after a
   * reload. New migrations append their id here when they finish.
   */
  appliedMigrations?: string[];
  warehouses: Warehouse[];
  /** Optional multi-branch layer on top of warehouses. Empty for every company
   *  that hasn't explicitly added a second branch — see types/erp.ts Branch. */
  branches: Branch[];
  items: Item[];
  units: Unit[];
  unitConversions: UnitConversion[];
  batches: Batch[];
  boms: BomHeader[];
  bomLines: BomLine[];
  productionOrders: ProductionOrder[];
  productionConsumptions: ProductionConsumption[];
  productionWastes: ProductionWaste[];
  qualityInspections: QualityInspection[];
  customers: Customer[];
  suppliers: Supplier[];
  salesReps: SalesRepresentative[];
  representativeCustodies: RepresentativeCustody[];
  custodyMovements: CustodyMovement[];
  salesInvoices: SalesInvoice[];
  salesInvoiceLines: SalesInvoiceLine[];
  salesReturns: SalesReturn[];
  salesReturnLines: SalesReturnLine[];
  purchaseInvoices: PurchaseInvoice[];
  purchaseInvoiceLines: PurchaseInvoiceLine[];
  purchaseReturns: PurchaseReturn[];
  inventoryTransactions: InventoryTransaction[];
  inventoryCounts: InventoryCount[];
  inventoryCountLines: InventoryCountLine[];
  payments: Payment[];
  /** YZ-59 — vouchers waiting for a second person's approval (segregation of duties). */
  voucherApprovals: VoucherApprovalRequest[];
  paymentAllocations: PaymentAllocation[];
  cheques: Cheque[];
  bankAccounts: BankAccount[];
  bankTransactions: BankTransaction[];
  treasuryTransactions: TreasuryTransaction[];
  expenses: Expense[];
  /** YZ-63 — مصروفات مستحقة ومقدمة (إطفاء على الفترات). */
  accruals: AccrualDocument[];
  /** YZ-64 — السنوات المالية المقفولة وقيد إقفال كل سنة. */
  fiscalYearCloses: FiscalYearClose[];
  /** YZ-65 — سجل الأصول الثابتة وإهلاكها. */
  fixedAssets: FixedAsset[];
  /** YZ-66 — الشركاء وحركات جاري حساباتهم. */
  partners: Partner[];
  partnerMovements: PartnerMovement[];
  /** YZ-68 — دفعات مقدمة من عملاء التصدير (2106). */
  exportAdvances: ExportAdvance[];
  /** YZ-68 — عروض أسعار التصدير (بند 14/د). */
  exportQuotations: ExportQuotation[];
  costCenters: CostCenter[];
  accounts: Account[];
  journalEntries: JournalEntry[];
  accountingPeriods: AccountingPeriod[];
  standardCostRates: StandardCostRate[];
  forecasts: SalesForecast[];
  accountMappings: Record<string, string>; // mapping key -> accountId
  users: User[];
  auditLogs: AuditLog[];
  exportShipments: ExportShipment[];
  /** ITEM 3 — posted payroll/cost distributions over production orders. */
  payrollDistributions: ProductionPayrollDistribution[];
  /** ITEM 12 — internal scrap-sale documents. */
  scrapSales: ScrapSaleDocument[];
  /** F-WH fix — documented withholding reversed by sales returns. */
  withholdingAdjustments: WithholdingAdjustment[];
  /** ITEM 13 — application settings (expiry warning threshold, …). */
  settings: AppSettings;
  /** Smart-analyst exchange-rate addendum: officially-published EGP/USD
   *  rates by date, server-managed only — see types/erp.ts FxRate. */
  fxRates: FxRate[];
}

/**
 * Default printable-invoice design. Presentation only — it never changes any
 * total, tax, withholding, accounting or inventory calculation.
 */
export const DEFAULT_INVOICE_TEMPLATE: InvoiceTemplateSettings = {
  showLogo: true,
  logoDataUrl: '',
  headerTextAr: '',
  headerTextEn: '',
  footerText: 'شكرًا لتعاملكم معنا — هذه الفاتورة صادرة إلكترونيًا من نظام الحسابات.',
  showTaxNumber: true,
  showAddress: true,
  showPhone: true,
  showEmail: false,
  showCustomerTax: true,
  showWarehouse: true,
  showWithholding: true,
  showNetDue: true,
  netDueLabel: 'صافي المستحق بعد الضرائب والاستقطاعات',
  accentColor: '#0f172a',
  textColor: '#0f172a',
  titleFontSize: 20,
  bodyFontSize: 12,
  tableFontSize: 12,
  alignment: 'center',
  showAccentBar: true,
};

/** ITEM 13 — default settings; the expiry threshold is adjustable and must stay positive. */
export const INITIAL_SETTINGS: AppSettings = {
  expiryWarningDays: 10,
  invoiceTemplate: { ...DEFAULT_INVOICE_TEMPLATE },
  // YZ-58 — finished goods need an approved QC inspection before they can leave
  // the warehouse. Raw materials and packaging stay outside the gate.
  qcRequiredItemTypes: ['finished_product'],
};

// /demo keeps its database under its own key, so opening the demo link on a
// computer that holds the real company's data reads and writes nothing of it.
const STORAGE_KEY = DEMO_MODE ? DEMO_STORAGE_KEYS.database : 'abdullah_erp_db_v1';

export const INITIAL_COMPANY: Company = {
  id: 'comp-1',
  code: 'YZ-01',
  nameAr: '',
  nameEn: '',
  taxNumber: '',
  commercialRegister: '',
  address: '',
  phone: '',
  baseCurrency: 'EGP',
  exportCurrency: 'USD',
  currentUsdExchangeRate: 1,
  // Optional contact/identity fields — empty until the administrator supplies them.
  logoDataUrl: '',
  email: '',
  website: '',
  contactName: '',
  contactPhone: '',
};

// NOTE (scope limit — revisit with the onboarding wizard, task #21): these
// 5 warehouse IDs ('wh-raw' / 'wh-local' / 'wh-export' / 'wh-damaged' / 'wh-scrap')
// are hardcoded as defaults and accounting-routing keys in dozens of places
// across workflows.ts, manufacturing.ts, pricing.ts and most view components —
// not only in demo/seed data. Shipping a single generic warehouse here would
// silently break sales/purchase/inventory posting for every new company until
// that routing is refactored to a dynamic "default warehouse" concept. Until
// that refactor, every company (generic or demo) gets this same manufacturing-
// flow warehouse set; only the manager names (which WERE fake people) are
// genericized. Items/BOMs/suppliers remain demo-only (see createEmptyDatabase).
export const INITIAL_WAREHOUSES: Warehouse[] = [
  {
    id: 'wh-raw',
    code: 'WH-01',
    nameAr: 'مستودع المواد الخام ومواد التعبئة',
    type: 'raw_materials',
    location: 'عنبر 1 - المجمع الصناعي',
    managerName: '',
    active: true,
  },
  {
    id: 'wh-local',
    code: 'WH-02',
    nameAr: 'مستودع المنتج التام المحلي',
    type: 'local_finished',
    location: 'عنبر 2 - التوزيع المحلي',
    managerName: '',
    active: true,
  },
  {
    id: 'wh-export',
    code: 'WH-03',
    nameAr: 'مستودع المنتج التام للتصدير',
    type: 'export_finished',
    location: 'عنبر 3 - رصيف الشحن الخارجي',
    managerName: '',
    active: true,
  },
  {
    id: 'wh-damaged',
    code: 'WH-04',
    nameAr: 'مستودع التوالف والمعيب',
    type: 'damaged',
    location: 'عنبر العزل والفحص',
    managerName: '',
    active: true,
  },
  {
    id: 'wh-scrap',
    code: 'WH-05',
    nameAr: 'مستودع الهالك / السكراب',
    type: 'scrap',
    location: 'ساحة السكراب والمخلفات',
    managerName: '',
    active: true,
  },
];

export const INITIAL_UNITS: Unit[] = [
  { id: 'unit-carton', code: 'CTN', nameAr: 'كرتونة', isBase: true },
  { id: 'unit-kg', code: 'KG', nameAr: 'كيلوجرام', isBase: true },
  { id: 'unit-gram', code: 'GRAM', nameAr: 'جرام', isBase: true },
  { id: 'unit-ton', code: 'TON', nameAr: 'طن', isBase: false },
  { id: 'unit-piece', code: 'PCS', nameAr: 'قطعة', isBase: true },
  { id: 'unit-roll', code: 'ROLL', nameAr: 'بكرة تغليف', isBase: true },
];

// Ground-truth unit conversion, built from the declared unit conversions.
export function unitConversion(db: ERPDatabaseSchema, fromUnitId: string, toUnitId: string): number | null {
  if (fromUnitId === toUnitId) return 1;
  const direct = db.unitConversions.find(
    (c) => c.fromUnitId === fromUnitId && c.toUnitId === toUnitId
  );
  if (direct) return direct.factor;
  const inverse = db.unitConversions.find(
    (c) => c.fromUnitId === toUnitId && c.toUnitId === fromUnitId
  );
  if (inverse) return 1 / inverse.factor;
  return null;
}

export function getUnitConversion(db: ERPDatabaseSchema, fromUnitId: string, toUnitId: string): number {
  const factor = unitConversion(db, fromUnitId, toUnitId);
  if (factor === null) {
    throw new Error(
      `Missing unit conversion from ${fromUnitId} to ${toUnitId} — the ERP cannot convert these two units safely. ` +
      'Configure the pair in unitConversions before using them in BOM requirements or stock movements.'
    );
  }
  return factor;
}

export const INITIAL_UNIT_CONVERSIONS: UnitConversion[] = [
  { id: 'uc-1', fromUnitId: 'unit-ton', toUnitId: 'unit-kg', factor: 1000 },
  // UOM change (master UAT): finished goods are measured in PCS. Small raw-material
  // requirements stay decimal-exact: 75 GRAM = 0.075 KG per PCS.
  { id: 'uc-2', fromUnitId: 'unit-gram', toUnitId: 'unit-kg', factor: 0.001 },
  { id: 'uc-3', fromUnitId: 'unit-kg', toUnitId: 'unit-gram', factor: 1000 },
  { id: 'uc-4', fromUnitId: 'unit-kg', toUnitId: 'unit-ton', factor: 0.001 },
];

export const INITIAL_COST_CENTERS: CostCenter[] = [
  { id: 'cc-prod', code: 'CC-101', nameAr: 'مركز تكلفة الإنتاج والتصنيع', active: true },
  { id: 'cc-sales', code: 'CC-201', nameAr: 'مركز تكلفة المبيعات والتسويق', active: true },
  { id: 'cc-dist', code: 'CC-301', nameAr: 'مركز تكلفة التوزيع والنقل', active: true },
  { id: 'cc-admin', code: 'CC-401', nameAr: 'مركز تكلفة الإدارة العامة', active: true },
  { id: 'cc-export', code: 'CC-501', nameAr: 'مركز تكلفة التصدير والعمليات الخارجية', active: true },
];

export const INITIAL_ACCOUNTS: Account[] = [
  // 1 الأصول (Assets)
  { id: 'acc-1', code: '1', nameAr: 'الأصول', nameEn: 'Assets', category: 'Assets', isHeader: true, level: 1, currentBalance: 0 },
  { id: 'acc-11', code: '11', nameAr: 'الأصول المتداولة', nameEn: 'Current Assets', category: 'Assets', isHeader: true, parentId: 'acc-1', level: 2, currentBalance: 0 },
  { id: 'acc-1101', code: '1101', nameAr: 'الخزينة الرئيسية النقدية', nameEn: 'Main Cash Treasury', category: 'Assets', isHeader: false, parentId: 'acc-11', level: 3, currentBalance: 0 },
  { id: 'acc-1102', code: '1102', nameAr: 'البنك الرئيسي - حساب جاري بالجنيه', nameEn: 'Main Bank - EGP', category: 'Assets', isHeader: false, parentId: 'acc-11', level: 3, currentBalance: 0 },
  { id: 'acc-1103', code: '1103', nameAr: 'بنك التصدير - حساب بالدولار', nameEn: 'Export Bank - USD', category: 'Assets', isHeader: false, parentId: 'acc-11', level: 3, currentBalance: 0 },
  { id: 'acc-1104', code: '1104', nameAr: 'أوراق قبض (شيكات تحت التحصيل)', nameEn: 'Cheques Under Collection', category: 'Assets', isHeader: false, parentId: 'acc-11', level: 3, currentBalance: 0 },
  { id: 'acc-1105', code: '1105', nameAr: 'عملاء تجاريون - محلي', nameEn: 'Trade Receivables - Local', category: 'Assets', isHeader: false, parentId: 'acc-11', level: 3, currentBalance: 0 },
  { id: 'acc-1106', code: '1106', nameAr: 'عملاء تجاريون - تصدير (USD)', nameEn: 'Trade Receivables - Export', category: 'Assets', isHeader: false, parentId: 'acc-11', level: 3, currentBalance: 0 },
  { id: 'acc-1107', code: '1107', nameAr: 'عهد مناديب المبيعات (بضائع ونقدية)', nameEn: 'Sales Reps Custody', category: 'Assets', isHeader: false, parentId: 'acc-11', level: 3, currentBalance: 0 },
  { id: 'acc-1108', code: '1108', nameAr: 'مخزون المواد الخام ومواد التعبئة', nameEn: 'Raw & Packaging Materials Inventory', category: 'Assets', isHeader: false, parentId: 'acc-11', level: 3, currentBalance: 0 },
  { id: 'acc-1109', code: '1109', nameAr: 'مخزون الإنتاج التام - محلي', nameEn: 'Finished Goods Inventory - Local', category: 'Assets', isHeader: false, parentId: 'acc-11', level: 3, currentBalance: 0 },
  { id: 'acc-1110', code: '1110', nameAr: 'مخزون الإنتاج التام - تصدير', nameEn: 'Finished Goods Inventory - Export', category: 'Assets', isHeader: false, parentId: 'acc-11', level: 3, currentBalance: 0 },
  { id: 'acc-1111', code: '1111', nameAr: 'مخزون التوالف والمعيب', nameEn: 'Damaged Goods Inventory', category: 'Assets', isHeader: false, parentId: 'acc-11', level: 3, currentBalance: 0 },
  { id: 'acc-1112', code: '1112', nameAr: 'مخزون الهالك والسكراب', nameEn: 'Scrap Inventory', category: 'Assets', isHeader: false, parentId: 'acc-11', level: 3, currentBalance: 0 },
  { id: 'acc-1113', code: '1113', nameAr: 'ضريبة القيمة المضافة - مدخلات ومشتريات', nameEn: 'VAT Input Tax', category: 'Assets', isHeader: false, parentId: 'acc-11', level: 3, currentBalance: 0 },
  // F-WH fix — a DEDICATED asset for income tax withheld at source. It must never
  // be mixed with trade receivables (1105); existing 1105 balances are not moved.
  { id: 'acc-1114', code: '1114', nameAr: 'أصل ضريبة الخصم والتحصيل من المنبع', nameEn: 'Withholding Tax Receivable', category: 'Assets', isHeader: false, parentId: 'acc-11', level: 3, currentBalance: 0 },
  // YZ-62 — الخزينة حسب العملة: خزينة دولار منفصلة عن خزينة الجنيه، فالنقد
  // الدولاري بيتراقب بالدولار ويُعاد تقييمه بالجنيه في نهاية الفترة.
  { id: 'acc-1117', code: '1117', nameAr: 'الخزينة - دولار أمريكي', nameEn: 'Cash on Hand - USD', category: 'Assets', isHeader: false, parentId: 'acc-11', level: 3, currentBalance: 0 },
  // YZ-63 — مصروفات مقدمة (إيجار/تأمين/اشتراكات مدفوعة مقدماً) تُطفأ شهرياً.
  { id: 'acc-1118', code: '1118', nameAr: 'مصروفات مقدمة (تُطفأ على الفترات)', nameEn: 'Prepaid Expenses', category: 'Assets', isHeader: false, parentId: 'acc-11', level: 3, currentBalance: 0 },

  // 2 الخصوم (Liabilities)
  { id: 'acc-2', code: '2', nameAr: 'الالتزامات والخصوم', nameEn: 'Liabilities', category: 'Liabilities', isHeader: true, level: 1, currentBalance: 0 },
  { id: 'acc-21', code: '21', nameAr: 'الالتزامات المتداولة', nameEn: 'Current Liabilities', category: 'Liabilities', isHeader: true, parentId: 'acc-2', level: 2, currentBalance: 0 },
  { id: 'acc-2101', code: '2101', nameAr: 'موردو الخامات والتعبئة - محلي', nameEn: 'Trade Payables - Local', category: 'Liabilities', isHeader: false, parentId: 'acc-21', level: 3, currentBalance: 0 },
  { id: 'acc-2102', code: '2102', nameAr: 'أوراق دفع (شيكات صادرة للدفع)', nameEn: 'Cheques Payable', category: 'Liabilities', isHeader: false, parentId: 'acc-21', level: 3, currentBalance: 0 },
  { id: 'acc-2103', code: '2103', nameAr: 'ضريبة القيمة المضافة - مخرجات ومبيعات', nameEn: 'VAT Output Tax', category: 'Liabilities', isHeader: false, parentId: 'acc-21', level: 3, currentBalance: 0 },
  { id: 'acc-2104', code: '2104', nameAr: 'مصروفات مستحقة ومخصصات', nameEn: 'Accrued Expenses', category: 'Liabilities', isHeader: false, parentId: 'acc-21', level: 3, currentBalance: 0 },

  // 3 حقوق الملكية (Equity)
  { id: 'acc-3', code: '3', nameAr: 'حقوق الملكية', nameEn: 'Equity', category: 'Equity', isHeader: true, level: 1, currentBalance: 0 },
  { id: 'acc-3101', code: '3101', nameAr: 'رأس المال المصدر والمدفوع', nameEn: 'Paid-in Capital', category: 'Equity', isHeader: false, parentId: 'acc-3', level: 2, currentBalance: 0 },
  { id: 'acc-3102', code: '3102', nameAr: 'الأرباح / الخسائر المرحلة', nameEn: 'Retained Earnings', category: 'Equity', isHeader: false, parentId: 'acc-3', level: 2, currentBalance: 0 },

  // 4 الإيرادات (Revenue)
  { id: 'acc-4', code: '4', nameAr: 'الإيرادات والمبيعات', nameEn: 'Revenue', category: 'Revenue', isHeader: true, level: 1, currentBalance: 0 },
  { id: 'acc-4101', code: '4101', nameAr: 'إيراد مبيعات التجزئة المحلية', nameEn: 'Retail Sales Revenue', category: 'Revenue', isHeader: false, parentId: 'acc-4', level: 2, currentBalance: 0 },
  { id: 'acc-4102', code: '4102', nameAr: 'إيراد مبيعات الجملة المحلية', nameEn: 'Wholesale Sales Revenue', category: 'Revenue', isHeader: false, parentId: 'acc-4', level: 2, currentBalance: 0 },
  { id: 'acc-4103', code: '4103', nameAr: 'إيراد مبيعات التصدير (USD)', nameEn: 'Export Sales Revenue', category: 'Revenue', isHeader: false, parentId: 'acc-4', level: 2, currentBalance: 0 },
  { id: 'acc-4104', code: '4104', nameAr: 'إيرادات بيع الهالك والسكراب', nameEn: 'Scrap Sales Revenue', category: 'Revenue', isHeader: false, parentId: 'acc-4', level: 2, currentBalance: 0 },
  { id: 'acc-4105', code: '4105', nameAr: 'أرباح فروق أسعار العملات الأجنبية', nameEn: 'Foreign Exchange Gain', category: 'Revenue', isHeader: false, parentId: 'acc-4', level: 2, currentBalance: 0 },

  // 5 تكلفة المبيعات والتصنيع (COGS & Variances)
  { id: 'acc-5', code: '5', nameAr: 'تكلفة المبيعات وفروق التصنيع', nameEn: 'Cost of Goods Sold', category: 'COGS', isHeader: true, level: 1, currentBalance: 0 },
  { id: 'acc-5101', code: '5101', nameAr: 'تكلفة البضاعة المباعة - محلي', nameEn: 'COGS - Local Market', category: 'COGS', isHeader: false, parentId: 'acc-5', level: 2, currentBalance: 0 },
  { id: 'acc-5102', code: '5102', nameAr: 'تكلفة البضاعة المباعة - تصدير', nameEn: 'COGS - Export Market', category: 'COGS', isHeader: false, parentId: 'acc-5', level: 2, currentBalance: 0 },
  { id: 'acc-5103', code: '5103', nameAr: 'فروق أسعار شراء المواد (Price Variance)', nameEn: 'Material Price Variance', category: 'COGS', isHeader: false, parentId: 'acc-5', level: 2, currentBalance: 0 },
  { id: 'acc-5104', code: '5104', nameAr: 'فروق كميات استهلاك المواد (Quantity Variance)', nameEn: 'Material Quantity Variance', category: 'COGS', isHeader: false, parentId: 'acc-5', level: 2, currentBalance: 0 },
  { id: 'acc-5105', code: '5105', nameAr: 'فروق تكلفة العمالة المباشرة', nameEn: 'Direct Labor Variance', category: 'COGS', isHeader: false, parentId: 'acc-5', level: 2, currentBalance: 0 },
  { id: 'acc-5106', code: '5106', nameAr: 'فروق تكلفة استهلاك الكهرباء', nameEn: 'Electricity Variance', category: 'COGS', isHeader: false, parentId: 'acc-5', level: 2, currentBalance: 0 },
  { id: 'acc-5107', code: '5107', nameAr: 'فروق تكلفة استهلاك الغاز الطبيعي', nameEn: 'Gas Variance', category: 'COGS', isHeader: false, parentId: 'acc-5', level: 2, currentBalance: 0 },
  { id: 'acc-5108', code: '5108', nameAr: 'فروق تكاليف الصيانة وقطع الغيار', nameEn: 'Maintenance Variance', category: 'COGS', isHeader: false, parentId: 'acc-5', level: 2, currentBalance: 0 },
  { id: 'acc-5109', code: '5109', nameAr: 'فروق التكاليف الصناعية الإضافية', nameEn: 'Manufacturing Overhead Variance', category: 'COGS', isHeader: false, parentId: 'acc-5', level: 2, currentBalance: 0 },

  // 6 المصروفات التشغيلية والبيعية (Operating Expenses)
  { id: 'acc-6', code: '6', nameAr: 'المصروفات التشغيلية والعمومية', nameEn: 'Operating Expenses', category: 'Operating Expenses', isHeader: true, level: 1, currentBalance: 0 },
  { id: 'acc-6101', code: '6101', nameAr: 'مصروفات الرواتب والأجور', nameEn: 'Salaries and Wages', category: 'Operating Expenses', isHeader: false, parentId: 'acc-6', level: 2, currentBalance: 0 },
  { id: 'acc-6102', code: '6102', nameAr: 'مصروفات كهرباء ومياه المرافق العامة', nameEn: 'Office Utilities', category: 'Operating Expenses', isHeader: false, parentId: 'acc-6', level: 2, currentBalance: 0 },
  { id: 'acc-6103', code: '6103', nameAr: 'مصروفات النقل والشحن والتوزيع الداخلي', nameEn: 'Local Distribution & Freight', category: 'Operating Expenses', isHeader: false, parentId: 'acc-6', level: 2, currentBalance: 0 },
  { id: 'acc-6104', code: '6104', nameAr: 'مصروفات نولون وتخليص وموانئ التصدير', nameEn: 'Export Shipping, Port & Customs', category: 'Operating Expenses', isHeader: false, parentId: 'acc-6', level: 2, currentBalance: 0 },
  { id: 'acc-6105', code: '6105', nameAr: 'مصروفات الدعاية والإعلان والترويج', nameEn: 'Marketing & Promotion', category: 'Operating Expenses', isHeader: false, parentId: 'acc-6', level: 2, currentBalance: 0 },
  { id: 'acc-6106', code: '6106', nameAr: 'عمولات ومصروفات مناديب المبيعات الميدانية', nameEn: 'Sales Rep Expenses & Commissions', category: 'Operating Expenses', isHeader: false, parentId: 'acc-6', level: 2, currentBalance: 0 },
  { id: 'acc-6107', code: '6107', nameAr: 'مصروفات الصيانة العامة للمقرات والمعدات', nameEn: 'General Maintenance', category: 'Operating Expenses', isHeader: false, parentId: 'acc-6', level: 2, currentBalance: 0 },
  { id: 'acc-6108', code: '6108', nameAr: 'إيجار المقرات والمستودعات', nameEn: 'Facility Rent', category: 'Operating Expenses', isHeader: false, parentId: 'acc-6', level: 2, currentBalance: 0 },
  { id: 'acc-6109', code: '6109', nameAr: 'مصاريف وعمولات بنكية', nameEn: 'Bank Charges & Fees', category: 'Operating Expenses', isHeader: false, parentId: 'acc-6', level: 2, currentBalance: 0 },

  // 7 بنود أخرى (Other Expenses)
  { id: 'acc-7', code: '7', nameAr: 'المصروفات والخسائر الأخرى', nameEn: 'Other Expenses', category: 'Other Expenses', isHeader: true, level: 1, currentBalance: 0 },
  { id: 'acc-7101', code: '7101', nameAr: 'خسائر فروق تقييم العملة الأجنبية', nameEn: 'Foreign Exchange Loss', category: 'Other Expenses', isHeader: false, parentId: 'acc-7', level: 2, currentBalance: 0 },
];

export const INITIAL_ACCOUNT_MAPPINGS: Record<string, string> = {
  // Purchases & Payables
  purchase_raw_inventory: 'acc-1108',
  purchase_vat_input: 'acc-1113',
  supplier_payable: 'acc-2101',

  // Sales & Receivables
  sales_retail_revenue: 'acc-4101',
  sales_wholesale_revenue: 'acc-4102',
  sales_export_revenue: 'acc-4103',
  sales_vat_output: 'acc-2103',
  customer_receivable_local: 'acc-1105',
  customer_receivable_export: 'acc-1106',
  cogs_local: 'acc-5101',
  cogs_export: 'acc-5102',
  inventory_finished_local: 'acc-1109',
  inventory_finished_export: 'acc-1110',

  // Rep Custody
  rep_custody: 'acc-1107',
  // D6 — acknowledged unsold goods at settlement are written off here
  // (Dr 6106 | Cr 1107) so no custody value is stranded on close.
  rep_custody_shortage: 'acc-6106',

  // Cash, Banks, Cheques
  cash_treasury: 'acc-1101',
  cash_usd_treasury: 'acc-1117',
  prepaid_expenses: 'acc-1118',
  accrued_expenses: 'acc-2104',
  bank_egp: 'acc-1102',
  bank_usd: 'acc-1103',
  cheques_under_collection: 'acc-1104',
  cheques_payable: 'acc-2102',

  // F-WH: withholding income tax at source (only an informational preview at
  // invoice time; the receivable asset is posted only when the actual withholding
  // is documented at settlement/receipt). Does NOT reduce revenue or receivable.
  // F-WH fix — posted to a DEDICATED asset account, never to trade receivables.
  withholding_tax_receivable: 'acc-1114',

  // Production & Inventory
  inventory_damaged: 'acc-1111',
  inventory_scrap: 'acc-1112',
  scrap_sales_revenue: 'acc-4104',

  // Variances
  variance_material_price: 'acc-5103',
  variance_material_quantity: 'acc-5104',
  variance_direct_labor: 'acc-5105',
  variance_electricity: 'acc-5106',
  variance_gas: 'acc-5107',
  variance_maintenance: 'acc-5108',
  variance_overhead: 'acc-5109',

  // FX
  fx_gain: 'acc-4105',
  fx_loss: 'acc-7101',

  // Equity — where a closed year's profit/loss lands (YZ-64)
  retained_earnings: 'acc-3102',

  // Fixed assets (YZ-65)
  accumulated_depreciation: 'acc-1299',
  depreciation_expense: 'acc-6110',

  // Export advances (YZ-68)
  export_customer_advance: 'acc-2106',

  // Partners (YZ-66)
  partners_current: 'acc-3105',
  partners_drawings: 'acc-3106',

  // Expenses
  expenses_default: 'acc-6101',
  // FIX 6 — credit side of a recorded conversion cost: an ACCRUED LIABILITY,
  // never an expense account (crediting 6101 made an unrelated expense go
  // negative every time a conversion cost was booked).
  conversion_cost_payable: 'acc-2104',
  rep_expense: 'acc-6106',
  export_costs: 'acc-6104',
  bank_fees: 'acc-6109',
  // Credit side for export logistics cost accrual (Accrued Expenses - مصروفات مستحقة)
  export_costs_payable: 'acc-2104',
};

/**
 * YZ-40: a brand-new install must be able to post TODAY. The hardcoded
 * September/October 2026 seed went stale the moment the calendar moved past
 * it — a fresh company in December had no open period covering its own dates.
 * These are generated from the current date: the current month open, the two
 * previous months open (late-entry window), and nothing else.
 */
export function buildInitialPeriods(now: Date = new Date()): AccountingPeriod[] {
  const months: AccountingPeriod[] = [];
  for (let back = 2; back >= 0; back--) {
    const d = new Date(now.getFullYear(), now.getMonth() - back, 1);
    const year = d.getFullYear();
    const month = d.getMonth() + 1;
    const code = `${year}-${String(month).padStart(2, '0')}`;
    const lastDay = new Date(year, month, 0).getDate();
    months.push({
      id: `per-${code}`,
      code,
      nameAr: `فترة ${d.toLocaleDateString('ar-EG', { month: 'long', year: 'numeric' })}`,
      startDate: `${code}-01`,
      endDate: `${code}-${String(lastDay).padStart(2, '0')}`,
      isClosed: false,
    });
  }
  return months;
}

export const INITIAL_PERIODS: AccountingPeriod[] = [
  {
    id: 'per-2026-09',
    code: '2026-09',
    nameAr: 'فترة سبتمبر 2026',
    startDate: '2026-09-01',
    endDate: '2026-09-30',
    isClosed: false,
  },
  {
    id: 'per-2026-10',
    code: '2026-10',
    nameAr: 'فترة أكتوبر 2026',
    startDate: '2026-10-01',
    endDate: '2026-10-31',
    isClosed: false,
  },
  {
    id: 'per-2026-08',
    code: '2026-08',
    nameAr: 'فترة أغسطس 2026 (مغلقة)',
    startDate: '2026-08-01',
    endDate: '2026-08-31',
    isClosed: true,
    closedAt: '2026-09-05T10:00:00.000Z',
    closedBy: 'المدير المالي',
  }
];

// Standard conversion rates are declared OPEN-ENDED (effectiveFrom .. 2099-12-31)
// so they stay selectable for the current period. Historical / future windows are
// still fully supported — QA-16 selects the rate whose window actually contains
// the transaction date, never merely the one flagged `active`.
export const INITIAL_STANDARD_COST_RATES: StandardCostRate[] = [
  {
    id: 'scr-1',
    costType: 'direct_labor',
    costTypeNameAr: 'عمالة مباشرة',
    baseQuantity: 1000,
    rate: 250, // 250 EGP per 1000 cartons
    effectiveFrom: '2026-01-01',
    effectiveTo: '2099-12-31',
    status: 'active',
  },
  {
    id: 'scr-2',
    costType: 'electricity',
    costTypeNameAr: 'كهرباء صناعية',
    baseQuantity: 1000,
    rate: 100, // 100 EGP per 1000 cartons
    effectiveFrom: '2026-01-01',
    effectiveTo: '2099-12-31',
    status: 'active',
  },
  {
    id: 'scr-3',
    costType: 'gas',
    costTypeNameAr: 'غاز طبيعي',
    baseQuantity: 1000,
    rate: 5, // 5 EGP per 1000 cartons
    effectiveFrom: '2026-01-01',
    effectiveTo: '2099-12-31',
    status: 'active',
  },
  {
    id: 'scr-4',
    costType: 'maintenance',
    costTypeNameAr: 'صيانة دورية وقطع غيار',
    baseQuantity: 1000,
    rate: 50, // 50 EGP per 1000 cartons
    effectiveFrom: '2026-01-01',
    effectiveTo: '2099-12-31',
    status: 'active',
  },
  {
    id: 'scr-5',
    costType: 'supervision',
    costTypeNameAr: 'إشراف ومراقبة إنتاج',
    baseQuantity: 1000,
    rate: 30, // 30 EGP per 1000 cartons
    effectiveFrom: '2026-01-01',
    effectiveTo: '2099-12-31',
    status: 'active',
  },
];

// NOTE: only used in local/on-premise mode (createEmptyDatabase() skips this
// entirely when CLOUD_STORAGE_MODE is true — the real admin there comes from
// Supabase Auth + erp_members, see CloudGate / cloudIdentity.ts). This is the
// one default account a fresh local install can log in with; change the
// password immediately after first login (Users screen → تعديل).
export const INITIAL_USERS: User[] = [
  {
    id: 'usr-admin',
    username: 'admin',
    password: 'admin123',
    name: 'المدير',
    email: 'admin@yz-erp.local',
    role: 'Super Admin',
    active: true,
    createdAt: new Date().toISOString(),
  }
];

// -----------------------------------------------------------------------------
// Primary packaging master records (containers / trays / liners / stickers /
// napkins). Every record is a SEPARATE item — never one generic "علبة".
// All prices and costs stay ZERO on purpose: the administrator enters the real
// supplier price. Nothing in the costing engine may silently substitute a value
// for a zero (see resolveActualUnitCost in services/inventory.ts).
// -----------------------------------------------------------------------------
function pkgItem(
  id: string,
  code: string,
  nameAr: string,
  nameEn: string,
  unitId: string = 'unit-piece',
): Item {
  return {
    id,
    code,
    barcode: '',
    nameAr,
    nameEn,
    itemType: 'packaging_material',
    baseUnitId: unitId,
    purchaseUnitId: unitId,
    vatRate: 0.14,
    vatCategory: 'standard',
    trackBatch: false,
    trackExpiry: false,
    expiryPeriodDays: 0,
    standardCost: 0,
    actualCost: 0,
    sellingPriceRetail: 0,
    sellingPriceWholesale: 0,
    sellingPriceExportUSD: 0,
    active: true,
    minStockLevel: 0,
  };
}

const REAL_CONTAINER_AND_PACKAGING_ITEMS: Item[] = [
  pkgItem('item-pkg-box-single', 'PKG-BOX-SGL', 'علبة سينجل', 'Single Box'),
  pkgItem('item-pkg-box-duo', 'PKG-BOX-DUO', 'علبة ديو', 'Duo Box'),
  pkgItem('item-pkg-tray', 'PKG-TRY-01', 'طبق', 'Tray'),
  pkgItem('item-pkg-sauce-tray', 'PKG-TRY-02', 'طبق صوصات', 'Sauce Tray'),
  pkgItem('item-pkg-liner', 'PKG-LIN-01', 'جلافز', 'Liner'),
  pkgItem('item-pkg-sticker', 'PKG-STK-01', 'ستيكر', 'Sticker'),
  pkgItem('item-pkg-napkin', 'PKG-NAP-01', 'مناديل مبللة', 'Wet Napkins'),
  pkgItem('item-pkg-glue', 'PKG-GLU-01', 'غراء (بالكيلو)', 'Glue', 'unit-kg'),
];

// Neutral (or empty) in a --mode demo build: the real names are not shipped to
// the public demo link. See data/demoCatalog.ts.
export const CONTAINER_AND_PACKAGING_ITEMS: Item[] = DEMO_BUILD ? DEMO_CONTAINER_ITEMS : REAL_CONTAINER_AND_PACKAGING_ITEMS;

// Secondary packaging: kraft shipping cartons consumed at 1 carton per
// 15 SINGLE pieces and per 8 DUO pieces (NOT one carton per piece).
const REAL_SHIPPING_CARTON_ITEMS: Item[] = [
  pkgItem('item-pkg-kraft-single', 'PKG-KRF-SGL', 'كرتون بني خارجي سنجل', 'Kraft Shipping Carton — Single'),
  pkgItem('item-pkg-kraft-duo', 'PKG-KRF-DUO', 'كرتون بني ديو', 'Kraft Shipping Carton — Duo'),
];

// Neutral (or empty) in a --mode demo build: the real names are not shipped to
// the public demo link. See data/demoCatalog.ts.
export const SHIPPING_CARTON_ITEMS: Item[] = DEMO_BUILD ? DEMO_CARTON_ITEMS : REAL_SHIPPING_CARTON_ITEMS;

// Primary food material: the chip / fire-finger. Base unit is KG so that
// decimal requirements (75 g = 0.075 KG) and the 1 KG -> 0.005 ROLL film ratio
// are expressed without losing precision.
//
// ISSUE 2 FIX: it is a RAW MATERIAL (like the sauces), not packaging. Same id,
// same code, same Arabic name, same KG unit — only `itemType` is corrected.
const REAL_CHIP_AND_FRYING_ITEMS: Item[] = [
  {
    ...pkgItem('item-raw-chip', 'RM-CHIP-01', 'شيبس / فاير فينجر', 'Chips / Fire Finger', 'unit-kg'),
    itemType: 'raw_material',
  },
  // Per-flavour ready-made chips bought from the supplier by KG (production sheet, Nov 2026).
  ...([
    ['item-raw-chip-chicken', 'RM-CHIP-CHK', 'شيبس ذرة محمص بالدجاج', 'Roasted corn chips - chicken'],
    ['item-raw-chip-beef-bbq', 'RM-CHIP-BBQ', 'شيبس ذرة محمص باللحم باربكيو', 'Roasted corn chips - beef BBQ'],
    ['item-raw-chip-krinkle', 'RM-CHIP-KRK', 'كرينكل شيبس الذرة بالدجاج', 'Krinkle corn chips - chicken'],
    ['item-raw-chip-fire-lemon', 'RM-CHIP-FFL', 'فاير فينجر ليمون', 'Fire finger - lemon'],
    ['item-raw-chip-fire-shrimp', 'RM-CHIP-FFS', 'فاير فينجر جمبري', 'Fire finger - shrimp'],
    ['item-raw-chip-nacho-salt', 'RM-CHIP-NSL', 'ناتشوز شيبس مملح', 'Nacho chips - salted'],
    ['item-raw-chip-nacho-cheese', 'RM-CHIP-NCH', 'ناتشوز شيبس بالجبنة', 'Nacho chips - cheese'],
    ['item-raw-chip-nacho-paprika', 'RM-CHIP-NPR', 'ناتشوز شيبس بالبابريكا (الفلفل الحلو)', 'Nacho chips - paprika'],
    ['item-raw-chip-dibi-shells', 'RM-CHIP-DBS', 'ديبي شيلز مقرمشات مملحة', 'Dibi shells - salted'],
  ] as const).map(([id, code, ar, en]): Item => ({
    ...pkgItem(id, code, ar, en, 'unit-kg'),
    itemType: 'raw_material',
  })),
];

// Neutral (or empty) in a --mode demo build: the real names are not shipped to
// the public demo link. See data/demoCatalog.ts.
export const CHIP_AND_FRYING_ITEMS: Item[] = DEMO_BUILD ? DEMO_CHIP_ITEMS : REAL_CHIP_AND_FRYING_ITEMS;

// Production Master Catalog: Exact 11 Finished Products (SnakDip) & Essential Raw Materials/Packaging
// All prices, costs, and balances are zero until entered by the administrator.
const REAL_PRODUCTION_ITEMS: Item[] = [
  // Raw Materials (WH-01)
  {
    id: 'item-raw-corn',
    code: 'RM-CORN-01',
    barcode: '',
    nameAr: 'ذرة صفراء مجروشة',
    nameEn: 'Milled Yellow Corn',
    itemType: 'raw_material',
    baseUnitId: 'unit-kg',
    purchaseUnitId: 'unit-ton',
    vatRate: 0,
    vatCategory: 'exempt',
    trackBatch: true,
    trackExpiry: true,
    expiryPeriodDays: 365,
    standardCost: 0,
    actualCost: 0,
    sellingPriceRetail: 0,
    sellingPriceWholesale: 0,
    sellingPriceExportUSD: 0,
    active: true,
    minStockLevel: 0,
  },
  {
    id: 'item-raw-oil',
    code: 'RM-OIL-01',
    barcode: '',
    nameAr: 'زيت نخيل أولين نقي',
    nameEn: 'Refined Palm Olein Oil',
    itemType: 'raw_material',
    baseUnitId: 'unit-kg',
    purchaseUnitId: 'unit-ton',
    vatRate: 0,
    vatCategory: 'exempt',
    trackBatch: true,
    trackExpiry: true,
    expiryPeriodDays: 365,
    standardCost: 0,
    actualCost: 0,
    sellingPriceRetail: 0,
    sellingPriceWholesale: 0,
    sellingPriceExportUSD: 0,
    active: true,
    minStockLevel: 0,
  },
  {
    id: 'item-raw-flavor-sweet-chili',
    code: 'RM-FLV-01',
    barcode: '',
    nameAr: 'صوص سويت شيلي',
    nameEn: 'Sweet Chili Sauce',
    itemType: 'raw_material',
    baseUnitId: 'unit-piece',
    purchaseUnitId: 'unit-piece',
    vatRate: 0.14,
    vatCategory: 'standard',
    trackBatch: true,
    trackExpiry: true,
    expiryPeriodDays: 180,
    standardCost: 0,
    actualCost: 0,
    sellingPriceRetail: 0,
    sellingPriceWholesale: 0,
    sellingPriceExportUSD: 0,
    active: true,
    minStockLevel: 0,
  },
  {
    id: 'item-raw-flavor-spicy-grilled',
    code: 'RM-FLV-02',
    barcode: '',
    nameAr: 'صوص سبايسي مشوي',
    nameEn: 'Spicy Grilled Sauce',
    itemType: 'raw_material',
    baseUnitId: 'unit-piece',
    purchaseUnitId: 'unit-piece',
    vatRate: 0.14,
    vatCategory: 'standard',
    trackBatch: true,
    trackExpiry: true,
    expiryPeriodDays: 180,
    standardCost: 0,
    actualCost: 0,
    sellingPriceRetail: 0,
    sellingPriceWholesale: 0,
    sellingPriceExportUSD: 0,
    active: true,
    minStockLevel: 0,
  },
  {
    id: 'item-raw-flavor-honey-mustard',
    code: 'RM-FLV-03',
    barcode: '',
    nameAr: 'صوص مستردة',
    nameEn: 'Honey Mustard Sauce',
    itemType: 'raw_material',
    baseUnitId: 'unit-piece',
    purchaseUnitId: 'unit-piece',
    vatRate: 0.14,
    vatCategory: 'standard',
    trackBatch: true,
    trackExpiry: true,
    expiryPeriodDays: 180,
    standardCost: 0,
    actualCost: 0,
    sellingPriceRetail: 0,
    sellingPriceWholesale: 0,
    sellingPriceExportUSD: 0,
    active: true,
    minStockLevel: 0,
  },
  {
    id: 'item-raw-flavor-smokey-burger',
    code: 'RM-FLV-04',
    barcode: '',
    nameAr: 'صوص برجر',
    nameEn: 'Burger Sauce',
    itemType: 'raw_material',
    baseUnitId: 'unit-piece',
    purchaseUnitId: 'unit-piece',
    vatRate: 0.14,
    vatCategory: 'standard',
    trackBatch: true,
    trackExpiry: true,
    expiryPeriodDays: 180,
    standardCost: 0,
    actualCost: 0,
    sellingPriceRetail: 0,
    sellingPriceWholesale: 0,
    sellingPriceExportUSD: 0,
    active: true,
    minStockLevel: 0,
  },
  {
    id: 'item-raw-flavor-honey-bbq',
    code: 'RM-FLV-05',
    barcode: '',
    nameAr: 'صوص باربكيو',
    nameEn: 'BBQ Sauce',
    itemType: 'raw_material',
    baseUnitId: 'unit-piece',
    purchaseUnitId: 'unit-piece',
    vatRate: 0.14,
    vatCategory: 'standard',
    trackBatch: true,
    trackExpiry: true,
    expiryPeriodDays: 180,
    standardCost: 0,
    actualCost: 0,
    sellingPriceRetail: 0,
    sellingPriceWholesale: 0,
    sellingPriceExportUSD: 0,
    active: true,
    minStockLevel: 0,
  },
  {
    id: 'item-pkg-film',
    code: 'PKG-FLM-01',
    barcode: '',
    nameAr: 'رول',
    nameEn: 'Packaging Film Roll',
    itemType: 'packaging_material',
    baseUnitId: 'unit-roll',
    purchaseUnitId: 'unit-roll',
    vatRate: 0.14,
    vatCategory: 'standard',
    trackBatch: true,
    trackExpiry: false,
    expiryPeriodDays: 0,
    standardCost: 0,
    actualCost: 0,
    sellingPriceRetail: 0,
    sellingPriceWholesale: 0,
    sellingPriceExportUSD: 0,
    active: true,
    minStockLevel: 0,
  },

  // ---- PRIMARY PACKAGING: containers, trays, liners, stickers, napkins ----
  ...CONTAINER_AND_PACKAGING_ITEMS,

  // ---- PRIMARY FOOD MATERIAL: the chip / fire-finger itself (KG, decimal) ----
  ...CHIP_AND_FRYING_ITEMS,
  {
    id: 'item-pkg-carton',
    code: 'PKG-BOX-01',
    barcode: '',
    nameAr: 'كراتين شحن وتعبئة',
    nameEn: 'Master Shipping Cartons',
    itemType: 'packaging_material',
    baseUnitId: 'unit-piece',
    purchaseUnitId: 'unit-piece',
    vatRate: 0.14,
    vatCategory: 'standard',
    trackBatch: false,
    trackExpiry: false,
    expiryPeriodDays: 0,
    standardCost: 0,
    actualCost: 0,
    sellingPriceRetail: 0,
    sellingPriceWholesale: 0,
    sellingPriceExportUSD: 0,
    active: true,
    minStockLevel: 0,
  },

  // ---- SECONDARY PACKAGING: kraft shipping cartons (single / duo ratios) ----
  ...SHIPPING_CARTON_ITEMS,

  // EXACT 11 Finished Products (Source: https://snakdip.com/collections/all-product)
  // SINGLE PRODUCTS — 6:
  {
    id: 'item-fp-s1',
    code: 'FP-SNG-01',
    barcode: '',
    nameAr: 'أصابع سوبر هيت + صوص سويت تشيلي',
    nameEn: 'Superheat Fingers + Sweet Chili Dip',
    itemType: 'finished_product',
    productFamily: 'Single',
    flavor: 'Sweet Chili Dip',
    baseUnitId: 'unit-piece',
    vatRate: 0.14,
    vatCategory: 'standard',
    trackBatch: true,
    trackExpiry: true,
    expiryPeriodDays: 180,
    standardCost: 0,
    actualCost: 0,
    sellingPriceRetail: 0,
    sellingPriceWholesale: 0,
    sellingPriceExportUSD: 0,
    active: true,
    minStockLevel: 0,
  },
  {
    id: 'item-fp-s2',
    code: 'FP-SNG-02',
    barcode: '',
    nameAr: 'أصابع سوبر هيت + صوص سبايسي جريلد',
    nameEn: 'SuperHeat Fingers + Spicy Grilled Dip',
    itemType: 'finished_product',
    productFamily: 'Single',
    flavor: 'Spicy Grilled Dip',
    baseUnitId: 'unit-piece',
    vatRate: 0.14,
    vatCategory: 'standard',
    trackBatch: true,
    trackExpiry: true,
    expiryPeriodDays: 180,
    standardCost: 0,
    actualCost: 0,
    sellingPriceRetail: 0,
    sellingPriceWholesale: 0,
    sellingPriceExportUSD: 0,
    active: true,
    minStockLevel: 0,
  },
  {
    id: 'item-fp-s3',
    code: 'FP-SNG-03',
    barcode: '',
    nameAr: 'تشيكن كرينكل + صوص هاني ماسترد',
    nameEn: 'Chicken Krinkl + Honey Mustard Dip',
    itemType: 'finished_product',
    productFamily: 'Single',
    flavor: 'Honey Mustard Dip',
    baseUnitId: 'unit-piece',
    vatRate: 0.14,
    vatCategory: 'standard',
    trackBatch: true,
    trackExpiry: true,
    expiryPeriodDays: 180,
    standardCost: 0,
    actualCost: 0,
    sellingPriceRetail: 0,
    sellingPriceWholesale: 0,
    sellingPriceExportUSD: 0,
    active: true,
    minStockLevel: 0,
  },
  {
    id: 'item-fp-s4',
    code: 'FP-SNG-04',
    barcode: '',
    nameAr: 'تشيز ناتشو + صوص سموكي برجر',
    nameEn: 'Cheese Nacho + Smokey Burger Dip',
    itemType: 'finished_product',
    productFamily: 'Single',
    flavor: 'Smokey Burger Dip',
    baseUnitId: 'unit-piece',
    vatRate: 0.14,
    vatCategory: 'standard',
    trackBatch: true,
    trackExpiry: true,
    expiryPeriodDays: 180,
    standardCost: 0,
    actualCost: 0,
    sellingPriceRetail: 0,
    sellingPriceWholesale: 0,
    sellingPriceExportUSD: 0,
    active: true,
    minStockLevel: 0,
  },
  {
    id: 'item-fp-s5',
    code: 'FP-SNG-05',
    barcode: '',
    nameAr: 'بابريكا ناتشو + صوص سويت تشيلي',
    nameEn: 'Paprika Nacho + Sweet Chili Dip',
    itemType: 'finished_product',
    productFamily: 'Single',
    flavor: 'Sweet Chili Dip',
    baseUnitId: 'unit-piece',
    vatRate: 0.14,
    vatCategory: 'standard',
    trackBatch: true,
    trackExpiry: true,
    expiryPeriodDays: 180,
    standardCost: 0,
    actualCost: 0,
    sellingPriceRetail: 0,
    sellingPriceWholesale: 0,
    sellingPriceExportUSD: 0,
    active: true,
    minStockLevel: 0,
  },
  {
    id: 'item-fp-s6',
    code: 'FP-SNG-06',
    barcode: '',
    nameAr: 'سولتد ناتشو + صوص هاني باربيكيو',
    nameEn: 'Salted Nacho + Honey BBQ Dip',
    itemType: 'finished_product',
    productFamily: 'Single',
    flavor: 'Honey BBQ Dip',
    baseUnitId: 'unit-piece',
    vatRate: 0.14,
    vatCategory: 'standard',
    trackBatch: true,
    trackExpiry: true,
    expiryPeriodDays: 180,
    standardCost: 0,
    actualCost: 0,
    sellingPriceRetail: 0,
    sellingPriceWholesale: 0,
    sellingPriceExportUSD: 0,
    active: true,
    minStockLevel: 0,
  },

  // DUO PRODUCTS — 5:
  {
    id: 'item-fp-d1',
    code: 'FP-DUO-01',
    barcode: '',
    nameAr: 'دجاج مشوي + سويت تشيلي وهاني باربيكيو (DUO BOX)',
    nameEn: 'Grilled Chicken + Sweet Chili & Honey BBQ (DUO BOX)',
    itemType: 'finished_product',
    productFamily: 'Duo',
    flavor: 'Sweet Chili & Honey BBQ',
    baseUnitId: 'unit-piece',
    vatRate: 0.14,
    vatCategory: 'standard',
    trackBatch: true,
    trackExpiry: true,
    expiryPeriodDays: 180,
    standardCost: 0,
    actualCost: 0,
    sellingPriceRetail: 0,
    sellingPriceWholesale: 0,
    sellingPriceExportUSD: 0,
    active: true,
    minStockLevel: 0,
  },
  {
    id: 'item-fp-d2',
    code: 'FP-DUO-02',
    barcode: '',
    nameAr: 'ديبي شيلز + سويت تشيلي وهاني باربيكيو (DUO BOX)',
    nameEn: 'Dippy Shells + Sweet Chili & Honey BBQ (DUO BOX)',
    itemType: 'finished_product',
    productFamily: 'Duo',
    flavor: 'Sweet Chili & Honey BBQ',
    baseUnitId: 'unit-piece',
    vatRate: 0.14,
    vatCategory: 'standard',
    trackBatch: true,
    trackExpiry: true,
    expiryPeriodDays: 180,
    standardCost: 0,
    actualCost: 0,
    sellingPriceRetail: 0,
    sellingPriceWholesale: 0,
    sellingPriceExportUSD: 0,
    active: true,
    minStockLevel: 0,
  },
  {
    id: 'item-fp-d3',
    code: 'FP-DUO-03',
    barcode: '',
    nameAr: 'دجاج مشوي + سويت تشيلي وسبايسي جريلد (DUO BOX)',
    nameEn: 'Grilled Chicken + Sweet Chili & Spicy Grilled (DUO BOX)',
    itemType: 'finished_product',
    productFamily: 'Duo',
    flavor: 'Sweet Chili & Spicy Grilled',
    baseUnitId: 'unit-piece',
    vatRate: 0.14,
    vatCategory: 'standard',
    trackBatch: true,
    trackExpiry: true,
    expiryPeriodDays: 180,
    standardCost: 0,
    actualCost: 0,
    sellingPriceRetail: 0,
    sellingPriceWholesale: 0,
    sellingPriceExportUSD: 0,
    active: true,
    minStockLevel: 0,
  },
  {
    id: 'item-fp-d4',
    code: 'FP-DUO-04',
    barcode: '',
    nameAr: 'لحم مشوي + سموكي برجر وهاني ماسترد (DUO BOX)',
    nameEn: 'Grilled Meat + Smoky Burger & Honey Mustard (DUO BOX)',
    itemType: 'finished_product',
    productFamily: 'Duo',
    flavor: 'Smoky Burger & Honey Mustard',
    baseUnitId: 'unit-piece',
    vatRate: 0.14,
    vatCategory: 'standard',
    trackBatch: true,
    trackExpiry: true,
    expiryPeriodDays: 180,
    standardCost: 0,
    actualCost: 0,
    sellingPriceRetail: 0,
    sellingPriceWholesale: 0,
    sellingPriceExportUSD: 0,
    active: true,
    minStockLevel: 0,
  },
  {
    id: 'item-fp-d5',
    code: 'FP-DUO-05',
    barcode: '',
    nameAr: 'لحم مشوي + سموكي برجر وهاني باربيكيو (DUO BOX)',
    nameEn: 'Grilled Meat + Smoky Burger & Honey BBQ (DUO BOX)',
    itemType: 'finished_product',
    productFamily: 'Duo',
    flavor: 'Smoky Burger & Honey BBQ',
    baseUnitId: 'unit-piece',
    vatRate: 0.14,
    vatCategory: 'standard',
    trackBatch: true,
    trackExpiry: true,
    expiryPeriodDays: 180,
    standardCost: 0,
    actualCost: 0,
    sellingPriceRetail: 0,
    sellingPriceWholesale: 0,
    sellingPriceExportUSD: 0,
    active: true,
    minStockLevel: 0,
  }
];

/**
 * The master file the app starts from. The real list above carries the
 * factory's own product, material and packaging names; a `--mode demo` build
 * (the public demo link) uses the neutral list from data/demoCatalog instead,
 * so the real names are not in the shipped demo JavaScript at all.
 */
export const INITIAL_PRODUCTION_ITEMS: Item[] = DEMO_BUILD ? DEMO_ITEMS : REAL_PRODUCTION_ITEMS;

/**
 * CANONICAL FINISHED-PRODUCT CATALOG.
 *
 * The eleven finished products are identified by their RECIPE, never by their
 * category: each entry states the exact sauce item(s) the recipe requires, the
 * packaging family (Single vs Duo) and therefore the correct container and
 * shipping-carton master record.
 *
 * IDs are NOT changed — the existing 11 items, their BOMs, stock and documents
 * keep their identity. Only the canonical display names and the recipe mapping
 * are (re)stated here, and `applyMasterDataMigration` applies them additively.
 */
export interface FinishedProductRecipe {
  code: string;
  nameAr: string;
  nameEn: string;
  family: ProductFamily;
  /** Exact sauce item id(s) this recipe consumes, in recipe order. */
  sauceItemIds: string[];
}

const REAL_FINISHED_PRODUCTS: Record<string, FinishedProductRecipe> = {
  'item-fp-s1': { code: 'FP-SNG-01', nameAr: 'سنجل فاير سويت',   nameEn: 'Single Fire Sweet',     family: 'Single', sauceItemIds: ['item-raw-flavor-sweet-chili'] },
  'item-fp-s2': { code: 'FP-SNG-02', nameAr: 'سنجل فاير سبايسي', nameEn: 'Single Fire Spicy',     family: 'Single', sauceItemIds: ['item-raw-flavor-spicy-grilled'] },
  'item-fp-s3': { code: 'FP-SNG-03', nameAr: 'سنجل ناتشوز باربكيو', nameEn: 'Single Nacho BBQ',      family: 'Single', sauceItemIds: ['item-raw-flavor-honey-bbq'] },
  'item-fp-s4': { code: 'FP-SNG-04', nameAr: 'سنجل ناتشوز سويت', nameEn: 'Single Nacho Sweet',    family: 'Single', sauceItemIds: ['item-raw-flavor-sweet-chili'] },
  'item-fp-s5': { code: 'FP-SNG-05', nameAr: 'سنجل ناتشوز برجر', nameEn: 'Single Nacho Burger',   family: 'Single', sauceItemIds: ['item-raw-flavor-smokey-burger'] },
  'item-fp-s6': { code: 'FP-SNG-06', nameAr: 'سنجل كرينكل مستردة', nameEn: 'Single Krinkl Mustard', family: 'Single', sauceItemIds: ['item-raw-flavor-honey-mustard'] },
  'item-fp-d1': { code: 'FP-DUO-01', nameAr: 'ديو لحمة برجر باربكيو', nameEn: 'Duo Beef Burger BBQ',     family: 'Duo', sauceItemIds: ['item-raw-flavor-smokey-burger', 'item-raw-flavor-honey-bbq'] },
  'item-fp-d2': { code: 'FP-DUO-02', nameAr: 'ديو لحمة برجر مستردة', nameEn: 'Duo Beef Burger Mustard', family: 'Duo', sauceItemIds: ['item-raw-flavor-smokey-burger', 'item-raw-flavor-honey-mustard'] },
  'item-fp-d3': { code: 'FP-DUO-03', nameAr: 'ديو فراخ سويت سبايسي', nameEn: 'Duo Chicken Sweet Spicy',  family: 'Duo', sauceItemIds: ['item-raw-flavor-sweet-chili', 'item-raw-flavor-spicy-grilled'] },
  'item-fp-d4': { code: 'FP-DUO-04', nameAr: 'ديو فراخ سويت باربكيو', nameEn: 'Duo Chicken Sweet BBQ',    family: 'Duo', sauceItemIds: ['item-raw-flavor-sweet-chili', 'item-raw-flavor-honey-bbq'] },
  'item-fp-d5': { code: 'FP-DUO-05', nameAr: 'ديو قوقعة سويت باربكيو', nameEn: 'Duo Koosa Sweet BBQ',     family: 'Duo', sauceItemIds: ['item-raw-flavor-sweet-chili', 'item-raw-flavor-honey-bbq'] },
};

/**
 * The factory's real product recipes. The demo builds its own bill of materials
 * (see services/demoSeed.ts), so a `--mode demo` build ships this as an empty
 * record and the real recipes never reach the browser.
 */
export const CANONICAL_FINISHED_PRODUCTS: Record<string, FinishedProductRecipe> = DEMO_BUILD
  ? {}
  : REAL_FINISHED_PRODUCTS;

// -----------------------------------------------------------------------------
// PRODUCTION RATES — the ONLY place the recipe quantities are declared.
// Everything downstream scales them linearly; nothing is hard-coded downstream.
//
// BASE = 1,000 finished pieces (PCS). Finished products are measured in PCS,
// raw materials keep their own independent UOM (KG / PCS / ROLL).
// -----------------------------------------------------------------------------
export const PRODUCTION_RATES_CHIP_KG_PER_PIECE = 800 / 1000;

export const PRODUCTION_RATES = {
  /** grams of sauce per finished piece (0.075 KG = 75 g, full decimal precision) */
  /** sauce is supplied by the PIECE: 1 sauce piece per sauce flavour per finished piece (name kept for compatibility) */
  SAUCE_KG_PER_PIECE: 1,
  /** chips consumed per SINGLE piece / per DUO piece */
  CHIPS_PER_SINGLE: 1,
  CHIPS_PER_DUO: 2,
  /**
   * Finished (fried) chip yield in KG per chip piece.
   * Derived from the configured chip input rate (CORN_KG_PER_1000 spread over
   * CHIPS_PER_SINGLE pieces), so it declares NO new business fact:
   * 1 chip/piece x 1000 pieces = 800 KG of chips per 1,000 finished pieces.
   */
  CHIP_KG_PER_PIECE: PRODUCTION_RATES_CHIP_KG_PER_PIECE,
  /** 1 KG of chips consumes 0.005 ROLL of film — decimals must survive scaling */
  ROLL_PER_KG_CHIPS: 0.005,
  /** raw inputs that produce the chips, per 1,000 finished pieces */
  CORN_KG_PER_1000: 800,
  OIL_KG_PER_1000: 180,
  /** 1 kraft carton per N finished pieces (SINGLE 15, DUO 8) — NOT 1:1 */
  SINGLE_CARTON_RATIO: 15,
  DUO_CARTON_RATIO: 8,
} as const;

/**
 * Production Bill of Materials for the 11 finished products.
 * Each product gets an active V1 BOM on PCS base 1,000 built ONLY from raw /
 * packaging master records that exist in INITIAL_PRODUCTION_ITEMS above.
 *
 * Per 1,000 finished pieces:
 *   common raw   : corn 800 KG, oil 180 KG (frying inputs for the chips)
 *   chips        : 1 per SINGLE piece / 2 per DUO piece
 *   film (رول)   : chips_KG x 0.005  -> 0.005 ROLL per KG, never rounded to 0
 *   sauce        : 0.075 KG per sauce unit the recipe requires (1 for SINGLE,
 *                  2 for DUO) — each DUO recipe names its OWN two sauces
 *   container    : علبة سينجل (Single) or علبة ديو (Duo)
 *   tray/labels  : 1 tray, 1 sticker, 1 wet napkin per SINGLE;
 *                  2 stickers + 2 napkins per DUO, plus 1 tray + 1 sauce tray
 *                  + 1 liner per DUO
 *   kraft carton : 1 per 15 SINGLE pieces, 1 per 8 DUO pieces
 */
function buildInitialBoms(): { boms: BomHeader[]; bomLines: BomLine[] } {
  const boms: BomHeader[] = [];
  const bomLines: BomLine[] = [];
  const BASE = 1000;

  INITIAL_PRODUCTION_ITEMS
    .filter(i => i.itemType === 'finished_product')
    .forEach(fp => {
      const recipe = CANONICAL_FINISHED_PRODUCTS[fp.id];
      if (!recipe) return;
      const bomId = `bom-${fp.id}`;
      boms.push({
        id: bomId,
        bomNumber: `BOM-${fp.code}-V1`,
        finishedItemId: fp.id,
        version: 1,
        baseQuantity: BASE,
        unitId: 'unit-piece',
        active: true,
        effectiveDate: '2026-01-01',
        notes: `معادلة تصنيع ${BASE} قطعة من ${recipe.nameAr}`,
      });

      const isDuo = recipe.family === 'Duo';
      // Chips are consumed BY PIECE (1 per SINGLE piece, 2 per DUO piece) but the
      // chip material is KG-based, so the BOM carries the resulting KG weight —
      // which is also what drives the packaging film.
      const chipPieces = (isDuo ? PRODUCTION_RATES.CHIPS_PER_DUO : PRODUCTION_RATES.CHIPS_PER_SINGLE) * BASE;
      const chipKg = chipPieces * PRODUCTION_RATES.CHIP_KG_PER_PIECE;
      const lines: Array<{ materialItemId: string; quantityRequired: number; unitId: string }> = [
        // --- raw inputs for the chips / frying ---
        { materialItemId: 'item-raw-corn', quantityRequired: PRODUCTION_RATES.CORN_KG_PER_1000, unitId: 'unit-kg' },
        { materialItemId: 'item-raw-oil', quantityRequired: PRODUCTION_RATES.OIL_KG_PER_1000, unitId: 'unit-kg' },
        // --- the chip / fire-finger itself, in KG (its own base unit) ---
        {
          materialItemId: 'item-raw-chip',
          quantityRequired: Number(chipKg.toFixed(4)),
          unitId: 'unit-kg',
        },
        // --- packaging film: 1 KG of chips consumes 0.005 ROLL ---
        { materialItemId: 'item-pkg-film', quantityRequired: Number((chipKg * PRODUCTION_RATES.ROLL_PER_KG_CHIPS).toFixed(6)), unitId: 'unit-roll' },
        // --- sauces: one entry per sauce the recipe actually requires ---
        ...recipe.sauceItemIds.map(id => ({
          materialItemId: id,
          quantityRequired: PRODUCTION_RATES.SAUCE_KG_PER_PIECE * BASE,
          unitId: 'unit-piece',
        })),
        // --- primary container: singles and duos use DIFFERENT boxes ---
        {
          materialItemId: isDuo ? 'item-pkg-box-duo' : 'item-pkg-box-single',
          quantityRequired: BASE,
          unitId: 'unit-piece',
        },
        // --- tray / liner / sticker / napkin ---
        { materialItemId: 'item-pkg-tray', quantityRequired: BASE, unitId: 'unit-piece' },
        ...(isDuo
          ? [
              { materialItemId: 'item-pkg-sauce-tray', quantityRequired: BASE, unitId: 'unit-piece' },
              { materialItemId: 'item-pkg-liner', quantityRequired: BASE, unitId: 'unit-piece' },
            ]
          : []),
        { materialItemId: 'item-pkg-sticker', quantityRequired: isDuo ? 2 * BASE : BASE, unitId: 'unit-piece' },
        { materialItemId: 'item-pkg-napkin', quantityRequired: isDuo ? 2 * BASE : BASE, unitId: 'unit-piece' },
        // --- kraft shipping carton: 1 per 15 SINGLE / per 8 DUO ---
        {
          materialItemId: isDuo ? 'item-pkg-kraft-duo' : 'item-pkg-kraft-single',
          quantityRequired: Number((BASE / (isDuo ? PRODUCTION_RATES.DUO_CARTON_RATIO : PRODUCTION_RATES.SINGLE_CARTON_RATIO)).toFixed(3)),
          unitId: 'unit-piece',
        },
      ];

      lines.forEach((l, idx) => {
        bomLines.push({
          id: `bline-${bomId}-${idx + 1}`,
          bomId,
          materialItemId: l.materialItemId,
          quantityRequired: l.quantityRequired,
          unitId: l.unitId,
        });
      });
    });

  return { boms, bomLines };
}

export const INITIAL_PRODUCTION_BOMS: { boms: BomHeader[]; bomLines: BomLine[] } = buildInitialBoms();

export const INITIAL_BANK_ACCOUNTS: BankAccount[] = [
  {
    id: 'bank-1',
    bankName: '',
    accountNumber: '',
    branch: '',
    currency: 'EGP',
    currentBalance: 0,
    glAccountId: 'acc-1102',
    active: true,
  },
  {
    id: 'bank-2',
    bankName: '',
    accountNumber: '',
    branch: '',
    currency: 'USD',
    currentBalance: 0,
    glAccountId: 'acc-1103',
    active: true,
  }
];

// Clean Database initialization with configuration / master data only
export function createEmptyDatabase(options?: { demo?: boolean }): ERPDatabaseSchema {
  const includeDemo = options?.demo === true;
  // SEED IMMUTABILITY: every seeded record is copied, never shared by reference.
  // A live database (and `resetToClean`) must never mutate the INITIAL_* constants —
  // otherwise editing company data would rewrite the "factory default" fallback
  // and a later reset would silently keep the edited values.
  const fresh: ERPDatabaseSchema = {
    company: { ...INITIAL_COMPANY },
    warehouses: INITIAL_WAREHOUSES.map(w => ({ ...w })),
    branches: [],
    // A brand-new company starts with NO items/BOMs/suppliers/sales reps — those
    // are specific to one business, never a sane default for "any activity".
    // The snack-factory catalog below is only seeded when demo data is explicitly
    // requested (see createDemoManufacturingDatabase), e.g. for sales demos.
    items: includeDemo ? INITIAL_PRODUCTION_ITEMS.map(i => ({ ...i })) : [],
    units: INITIAL_UNITS.map(u => ({ ...u })),
    unitConversions: INITIAL_UNIT_CONVERSIONS.map(c => ({ ...c })),
    batches: [],
    boms: includeDemo ? INITIAL_PRODUCTION_BOMS.boms.map(b => ({ ...b })) : [],
    bomLines: includeDemo ? INITIAL_PRODUCTION_BOMS.bomLines.map(l => ({ ...l })) : [],
    productionOrders: [],
    productionConsumptions: [],
    productionWastes: [],
    qualityInspections: [],
    customers: [],
    suppliers: includeDemo ? INITIAL_SUPPLIERS.map(s => ({ ...s })) : [],
    salesReps: includeDemo ? INITIAL_SALES_REPS.map(r => ({ ...r })) : [],
    representativeCustodies: [],
    custodyMovements: [],
    salesInvoices: [],
    salesInvoiceLines: [],
    salesReturns: [],
    salesReturnLines: [],
    purchaseInvoices: [],
    purchaseInvoiceLines: [],
    purchaseReturns: [],
    inventoryTransactions: [],
    inventoryCounts: [],
    inventoryCountLines: [],
    payments: [],
    voucherApprovals: [],
    paymentAllocations: [],
    cheques: [],
    bankAccounts: INITIAL_BANK_ACCOUNTS.map(b => ({ ...b })),
    bankTransactions: [],
    treasuryTransactions: [],
    accruals: [],
    fiscalYearCloses: [],
    fixedAssets: [],
    partners: [],
    partnerMovements: [],
    exportAdvances: [],
    exportQuotations: [],
    expenses: [],
    costCenters: INITIAL_COST_CENTERS.map(c => ({ ...c })),
    accounts: INITIAL_ACCOUNTS.map(a => ({ ...a })),
    journalEntries: [],
    accountingPeriods: buildInitialPeriods(),
    standardCostRates: INITIAL_STANDARD_COST_RATES.map(r => ({ ...r })),
    forecasts: [],
    accountMappings: { ...INITIAL_ACCOUNT_MAPPINGS },
  // Cloud mode: the real first user is created by CloudGate's bootstrap flow
  // (see cloudIdentity.ts) and linked to Supabase Auth — seeding a placeholder
  // here too would just leave a confusing, unusable duplicate "admin" record.
  // Local/on-premise mode: there is no cloud bootstrap, so a fresh install needs
  // at least one working local account to log in with at all.
  users: CLOUD_STORAGE_MODE ? [] : INITIAL_USERS.map(u => ({ ...u })),
  auditLogs: [],
  exportShipments: [],
  payrollDistributions: [],
  scrapSales: [],
  withholdingAdjustments: [],
  settings: {
    ...INITIAL_SETTINGS,
    invoiceTemplate: { ...(INITIAL_SETTINGS.invoiceTemplate || DEFAULT_INVOICE_TEMPLATE) },
  },
  fxRates: [],
};

  // ISSUE 1 FIX — a FRESH install must produce the CURRENT master data
  // directly. Previously the migrations ran only when localStorage already
  // held a database, so a brand-new browser showed the previous
  // finished-product names while an existing install was migrated correctly.
  // Running the same additive migrations over the fresh database makes BOTH
  // paths converge on identical master data, with one single source of truth
  // (the migrations) instead of names duplicated across the seed and the
  // migration — which is what let the two drift apart.
  // applyMasterDataMigration (the snack-chip product/BOM catalog) and the named
  // loan/partner accounts inside applyFullChartMigration are specific to one
  // real business — they only run for the explicit demo path, in their original
  // position in the chain (applyUomMigration depends on the finished-product
  // items applyMasterDataMigration adds). Everything else is generic
  // bookkeeping scaffolding that EVERY company needs and therefore runs for
  // every company.
  //
  // BUG-2 of the 2026-12-06 live test report: a new company used to be created
  // WITHOUT the generic part of the chart, so posting payroll failed outright
  // ("acc-5110: الحساب غير موجود بدليل الحسابات") and every other posting that
  // targets a full-chart account (depreciation 6110, provisions 2107/2108,
  // production labour 5110/5111, accrued payroll 2109, sales/admin salaries
  // 6118-6122) would fail the same way. The generic accounts are now part of a
  // fresh company; only the business-specific ones stay demo-only.
  const afterMasterData = includeDemo ? applyMasterDataMigration(fresh) : fresh;
  const afterGenericMigrations = applyEmployeeCipLoanAccountsMigration(applyWithholdingAccountMigration(applyUomMigration(afterMasterData)));
  return applyFullChartMigration(afterGenericMigrations, { includeBusinessSpecific: includeDemo });
}

/**
 * The full snack-chip manufacturing showcase (11 products, BOMs, real-looking
 * suppliers, sales rep, and the extended chart of accounts) — for exploring the
 * product or running a sales demo. Never the default for a new real company.
 */
export function createDemoManufacturingDatabase(): ERPDatabaseSchema {
  return createEmptyDatabase({ demo: true });
}

/**
 * ADDITIVE migration: employee custody (1115) and advances (1116), construction-in-progress (1201,
 * under a new non-current-assets header 12) and loans & instalments (2105). Never touches
 * existing accounts or balances.
 */
export function applyEmployeeCipLoanAccountsMigration(db: ERPDatabaseSchema): ERPDatabaseSchema {
  const accounts = Array.isArray(db.accounts) ? db.accounts : [];
  const add = (a: Account) => { if (!accounts.some(x => x.id === a.id)) accounts.push(a); };
  add({ id: 'acc-1115', code: '1115', nameAr: 'عهد الموظفين', nameEn: 'Employee Custody', category: 'Assets', isHeader: false, parentId: 'acc-11', level: 3, currentBalance: 0 });
  add({ id: 'acc-1116', code: '1116', nameAr: 'سلف الموظفين', nameEn: 'Employee Advances', category: 'Assets', isHeader: false, parentId: 'acc-11', level: 3, currentBalance: 0 });
  // YZ-62 — خزينة الدولار (تُضاف لكل قاعدة قائمة، ولا تلمس أي رصيد).
  add({ id: 'acc-1117', code: '1117', nameAr: 'الخزينة - دولار أمريكي', nameEn: 'Cash on Hand - USD', category: 'Assets', isHeader: false, parentId: 'acc-11', level: 3, currentBalance: 0 });
  // YZ-63 — مصروفات مقدمة (تُضاف لكل قاعدة قائمة، ولا تلمس أي رصيد).
  add({ id: 'acc-1118', code: '1118', nameAr: 'مصروفات مقدمة (تُطفأ على الفترات)', nameEn: 'Prepaid Expenses', category: 'Assets', isHeader: false, parentId: 'acc-11', level: 3, currentBalance: 0 });
  add({ id: 'acc-12', code: '12', nameAr: 'الأصول غير المتداولة', nameEn: 'Non-Current Assets', category: 'Assets', isHeader: true, parentId: 'acc-1', level: 2, currentBalance: 0 });
  add({ id: 'acc-1201', code: '1201', nameAr: 'أعمال تحت التنفيذ (تجهيزات وإنشاءات)', nameEn: 'Construction in Progress', category: 'Assets', isHeader: false, parentId: 'acc-12', level: 3, currentBalance: 0 });
  add({ id: 'acc-2105', code: '2105', nameAr: 'قروض وأقساط (قرض سيارة)', nameEn: 'Loans & Instalments', category: 'Liabilities', isHeader: false, parentId: 'acc-21', level: 3, currentBalance: 0 });
  db.accounts = accounts;
  return db;
}

/**
 * ADDITIVE migration (comprehensive chart): fixed assets by class + accumulated depreciation,
 * depreciation / loan-interest / social-support / tuition / R&D / production-labour accounts,
 * partner loan, provisions, partners' current account and export customer advances.
 */
export function applyFullChartMigration(
  db: ERPDatabaseSchema,
  options?: { includeBusinessSpecific?: boolean }
): ERPDatabaseSchema {
  const accounts = Array.isArray(db.accounts) ? db.accounts : [];
  const add = (a: Account) => { if (!accounts.some(x => x.id === a.id)) accounts.push(a); };
  const A = (code: string, nameAr: string, nameEn: string, category: Account['category'], parentId: string, level = 3): Account =>
    ({ id: `acc-${code}`, code, nameAr, nameEn, category, isHeader: false, parentId, level, currentBalance: 0 });
  add({ id: 'acc-12', code: '12', nameAr: 'الأصول غير المتداولة', nameEn: 'Non-Current Assets', category: 'Assets', isHeader: true, parentId: 'acc-1', level: 2, currentBalance: 0 });
  add(A('1210', 'آلات ومعدات', 'Machinery & Equipment', 'Assets', 'acc-12'));
  add(A('1211', 'عدد وأدوات واستاندات', 'Tools & Racks', 'Assets', 'acc-12'));
  add(A('1212', 'أثاث وتجهيزات', 'Furniture & Fittings', 'Assets', 'acc-12'));
  add(A('1213', 'أجهزة كمبيوتر وموبايلات', 'Computers & Phones', 'Assets', 'acc-12'));
  add(A('1214', 'سيارات', 'Vehicles', 'Assets', 'acc-12'));
  add(A('1215', 'تجهيز المصنع وصالة الإنتاج', 'Factory Fit-out', 'Assets', 'acc-12'));
  add(A('1216', 'أجهزة تكييف', 'Air Conditioners', 'Assets', 'acc-12'));
  add(A('1299', 'مجمع إهلاك الأصول الثابتة', 'Accumulated Depreciation', 'Assets', 'acc-12'));
  // ---- accounts specific to the demo business (partner loan, its CIP items and
  // its bank loans, partners' current account). A new real company must NOT be
  // seeded with another business's named accounts, so these stay demo-only.
  if (options?.includeBusinessSpecific) {
  add({ id: 'acc-22', code: '22', nameAr: 'الالتزامات طويلة الأجل', nameEn: 'Long-term Liabilities', category: 'Liabilities', isHeader: true, parentId: 'acc-2', level: 2, currentBalance: 0 });
  add(A('2201', 'قرض أ/ أحمد نور (تمويل المصنع)', 'Partner Loan - Ahmed Nour', 'Liabilities', 'acc-22'));
  add(A('1202', 'أعمال تحت التنفيذ - أسانسير البضائع', 'CIP - Goods Elevator', 'Assets', 'acc-12'));
  add(A('1203', 'أعمال تحت التنفيذ - تجهيز مخزن الكورنيش', 'CIP - Corniche Warehouse', 'Assets', 'acc-12'));
  add(A('1204', 'أعمال تحت التنفيذ - الرسم الهندسي للمصنع الجديد', 'CIP - New Factory Engineering Drawing', 'Assets', 'acc-12'));
  if (!DEMO_BUILD) add(A('2202', 'قرض استثمار - المصرية الخليجية', 'Investment Loan - Egyptian Gulf Bank', 'Liabilities', 'acc-22'));
  add(A('2203', 'قرض السيارة - المصرف المتحد', 'Car Loan - United Bank', 'Liabilities', 'acc-22'));
  add(A('2204', 'فوائد قرض السيارة المؤجلة (مقابل)', 'Deferred Car Loan Interest (contra)', 'Liabilities', 'acc-22'));
  add(A('3104', 'جاري الشركاء', "Partners' Current Account", 'Equity', 'acc-3', 2));
  }
  add(A('5110', 'أجور عمال الإنتاج', 'Direct Production Labour', 'COGS', 'acc-5', 2));
  add(A('6110', 'مصروف إهلاك الأصول الثابتة', 'Depreciation Expense', 'Operating Expenses', 'acc-6', 2));
  // YZ-65 — نتيجة استبعاد/بيع أصل ثابت (مش فروق عملة، ومش إيراد بيع سكراب).
  add(A('4106', 'أرباح بيع واستبعاد أصول ثابتة', 'Gain on Disposal of Fixed Assets', 'Other Income', 'acc-4', 2));
  add(A('7102', 'خسائر بيع واستبعاد أصول ثابتة', 'Loss on Disposal of Fixed Assets', 'Other Expenses', 'acc-7', 2));
  // YZ-66 — جاري الشركاء والمسحوبات: 3105 رصيد الشريك، و3106 مسحوباته (حساب
  // مقابل بيقلّل حقوق الملكية لحد ما يتقفل على 3105).
  add(A('2106', 'دفعات مقدمة من عملاء التصدير', 'Advances from Export Customers', 'Liabilities', 'acc-21', 3));
  add(A('3105', 'جاري الشركاء', "Partners' Current Accounts", 'Equity', 'acc-3', 2));
  add(A('3106', 'مسحوبات الشركاء', "Partners' Drawings", 'Equity', 'acc-3', 2));
  add(A('6111', 'فوائد القروض والأقساط', 'Loan Interest', 'Operating Expenses', 'acc-6', 2));
  add(A('6112', 'الدعم الاجتماعي والمساعدات', 'Social Support', 'Operating Expenses', 'acc-6', 2));
  add(A('6113', 'الرسوم الدراسية', 'Tuition Fees', 'Operating Expenses', 'acc-6', 2));
  add(A('6114', 'بحث وتطوير', 'Research & Development', 'Operating Expenses', 'acc-6', 2));
  add(A('6115', 'عينات تسويق', 'Marketing Samples', 'Operating Expenses', 'acc-6', 2));
  add(A('6116', 'مصروفات سيارات ووقود', 'Vehicle & Fuel Expenses', 'Operating Expenses', 'acc-6', 2));
  add(A('6117', 'مصروفات عمومية وإدارية أخرى', 'Other G&A', 'Operating Expenses', 'acc-6', 2));
  // Payroll split by department (salary sheet) so production labour reaches product cost and the income statement groups properly.
  add(A('2109', 'رواتب وأجور مستحقة', 'Accrued Payroll', 'Liabilities', 'acc-21'));
  add(A('5111', 'رواتب كوادر الإنتاج والجودة', 'Production & Quality Staff Salaries', 'COGS', 'acc-5', 2));
  add(A('6118', 'رواتب قسم المبيعات', 'Sales Department Salaries', 'Operating Expenses', 'acc-6', 2));
  add(A('6119', 'رواتب الإدارة والمالية', 'Admin & Finance Salaries', 'Operating Expenses', 'acc-6', 2));
  add(A('6120', 'مرتب الإدارة العليا (CEO)', 'CEO Salary', 'Operating Expenses', 'acc-6', 2));
  add(A('6121', 'بدل انتقالات الإدارة العليا', 'Executive Transport Allowance', 'Operating Expenses', 'acc-6', 2));
  add(A('6122', 'عمولات إنتاج', 'Production Commissions', 'Operating Expenses', 'acc-6', 2));
  for (const a of accounts) if (a.id === 'acc-6101') { a.nameAr = 'رواتب وأجور أخرى (أشهر سابقة)'; }
  db.accounts = accounts;
  return db;
}

/**
 * F-WH fix — ADDITIVE, NON-DESTRUCTIVE migration for the withholding asset.
 *
 *  1. Ensures the dedicated asset account 1114 exists (it is added, never moved).
 *  2. Points the `withholding_tax_receivable` mapping at it ONLY when the mapping
 *     is absent or still the old shared default (1105). A mapping deliberately
 *     configured to another account is respected.
 *
 * It NEVER reclassifies or rewrites an existing balance or journal entry: the
 * historical amounts already posted to 1105 stay exactly where they were posted.
 */
export function applyWithholdingAccountMigration(db: ERPDatabaseSchema): ERPDatabaseSchema {
  const accounts = Array.isArray(db.accounts) ? db.accounts : [];
  if (!accounts.some(a => a.id === 'acc-1114')) {
    accounts.push({
      id: 'acc-1114',
      code: '1114',
      nameAr: 'أصل ضريبة الخصم والتحصيل من المنبع',
      nameEn: 'Withholding Tax Receivable',
      category: 'Assets',
      isHeader: false,
      parentId: 'acc-11',
      level: 3,
      currentBalance: 0,
    });
  }
  db.accounts = accounts;

  const mappings = db.accountMappings || {};
  const current = mappings.withholding_tax_receivable;
  if (!current || current === 'acc-1105') {
    mappings.withholding_tax_receivable = 'acc-1114';
  }
  db.accountMappings = mappings;
  return db;
}

/**
 * Supplier master records. NAMES ONLY — no tax numbers, addresses, phone
 * numbers, balances, credit limits or opening balances are invented. The
 * administrator supplies the real business facts later.
 */
const REAL_INITIAL_SUPPLIERS: Supplier[] = (
  [
    ['sup-maraa', 'المراعي الخضراء'],
    ['sup-shorouq', 'مطبعه الشروق'],
    ['sup-dumiaty', 'الدمياطي'],
    ['sup-khaleejia', 'الخليجية'],
    ['sup-salam', 'السلام'],
    ['sup-hilal', 'الهلال'],
    ['sup-blanco', 'بلانكو'],
    ['sup-royal-carton', 'رويال كرتون'],
    ['sup-mansour', 'المنصور'],
  ] as Array<[string, string]>
).map(([id, name]): Supplier => ({
  id,
  code: id.toUpperCase().replace(/-/g, ''),
  name,
  taxNumber: '',
  contactPerson: '',
  phone: '',
  address: '',
  paymentTerms: '',
  currency: 'EGP',
  openingBalance: 0,
  currentBalance: 0,
  active: true,
}));

// Neutral supplier names in a --mode demo build (see data/demoCatalog.ts).
export const INITIAL_SUPPLIERS: Supplier[] = DEMO_BUILD ? DEMO_SUPPLIERS : REAL_INITIAL_SUPPLIERS;

/** A single sales-representative master record — no custody, no transactions. */
const REAL_INITIAL_SALES_REPS: SalesRepresentative[] = [
  {
    id: 'rep-hamza-hamad',
    code: 'REP-HAMZA-01',
    name: 'حمزه حماد',
    phone: '',
    active: true,
    targetMonthlySales: 0,
  },
];

// A placeholder rep in a --mode demo build: the shipped record names a person.
export const INITIAL_SALES_REPS: SalesRepresentative[] = DEMO_BUILD
  ? [{ id: 'rep-demo-1', code: 'REP-001', name: 'مندوب مبيعات ١', phone: '', active: true, targetMonthlySales: 0 }]
  : REAL_INITIAL_SALES_REPS;

/**
 * ADDITIVE, IDEMPOTENT, BACKWARD-COMPATIBLE migration (master data completion).
 *
 * Guarantees:
 *  - NEVER deletes or recreates an existing item, BOM, supplier or document.
 *  - NEVER changes an existing id, and NEVER alters stock, batches, journals
 *    or any posted quantity.
 *  - Only ADDS missing master records, applies the canonical product display
 *    names and EXTENDS the existing 11 BOMs with the real packaging recipe.
 */
/**
 * Marker id recorded in `appliedMigrations` once the snack-catalogue migration
 * has run on a database. Bump the suffix only if it should deliberately re-apply.
 */
export const MASTER_DATA_MIGRATION_ID = 'master-data-catalog-v1';

export function applyMasterDataMigration(db: ERPDatabaseSchema): ERPDatabaseSchema {
  // RUN ONCE PER DATABASE. Everything below is written for one specific real
  // business: it re-adds the snack catalogue, RENAMES the 11 finished products
  // and the film roll, and rebuilds their BOM lines. Called on every page load
  // it kept resetting names the company had changed and kept resurrecting items
  // the company had deleted, so the marker below is what makes it a one-off.
  const applied = Array.isArray(db.appliedMigrations) ? db.appliedMigrations : [];
  if (applied.includes(MASTER_DATA_MIGRATION_ID)) return db;
  // Anything below that REWRITES an existing record (product names, BOM lines,
  // supplier names, customer channels) is a one-time catalogue fix, not a
  // standing rule: it may only run on a database that has no business activity
  // yet. A company that already works in the system keeps every name and every
  // recipe quantity it set — this migration may only ADD what is missing.
  const pristine =
    !(Array.isArray(db.inventoryTransactions) && db.inventoryTransactions.length) &&
    !(Array.isArray(db.salesInvoices) && db.salesInvoices.length) &&
    !(Array.isArray(db.purchaseInvoices) && db.purchaseInvoices.length) &&
    !(Array.isArray(db.productionOrders) && db.productionOrders.length);
  // 1) units + conversions needed for decimal PCS/KG/ROLL recipes
  const units = Array.isArray(db.units) && db.units.length ? db.units : [...INITIAL_UNITS];
  for (const u of INITIAL_UNITS) if (!units.some(x => x.id === u.id)) units.push(u);
  const conversions = Array.isArray(db.unitConversions) ? db.unitConversions : [];
  for (const c of INITIAL_UNIT_CONVERSIONS) {
    if (!conversions.some(x => x.fromUnitId === c.fromUnitId && x.toUnitId === c.toUnitId)) conversions.push(c);
  }
  db.units = units;
  db.unitConversions = conversions;

  // 2) ADD missing material master records (never touch existing ones)
  const items = Array.isArray(db.items) ? db.items : [];
  const haveItem = new Set(items.map(i => i.id));
  for (const it of [...CONTAINER_AND_PACKAGING_ITEMS, ...CHIP_AND_FRYING_ITEMS, ...SHIPPING_CARTON_ITEMS]) {
    if (!haveItem.has(it.id)) { items.push(it); haveItem.add(it.id); }
  }

  // ISSUE 2 FIX — the chip / fire-finger is a raw material, not packaging.
  // Only `itemType` is corrected: id, code, Arabic name, KG unit, BOM
  // references, quantities, stock, costs and warehouse behaviour are all
  // preserved. Idempotent, and safe for existing databases.
  const chip = items.find(i => i.id === 'item-raw-chip');
  if (chip) { chip.itemType = 'raw_material'; }

  // Sauces are supplied by the PIECE (not by weight). Switch the unit only while the
  // sauce has no stock movements, so existing history is never reinterpreted.
  const usedItemIds = new Set((Array.isArray(db.inventoryTransactions) ? db.inventoryTransactions : []).map((t: { itemId: string }) => t.itemId));
  for (const sid of ['item-raw-flavor-sweet-chili', 'item-raw-flavor-spicy-grilled', 'item-raw-flavor-honey-mustard', 'item-raw-flavor-smokey-burger', 'item-raw-flavor-honey-bbq']) {
    const sauce = items.find(i => i.id === sid);
    if (sauce && sauce.baseUnitId === 'unit-kg' && !usedItemIds.has(sid)) { sauce.baseUnitId = 'unit-piece'; sauce.purchaseUnitId = 'unit-piece'; }
  }

  if (pristine) {
  // 3) canonical recipe display names for the 11 finished products (ids intact)
  for (const [id, recipe] of Object.entries(CANONICAL_FINISHED_PRODUCTS)) {
    const fp = items.find(i => i.id === id);
    if (!fp) continue;
    fp.nameAr = recipe.nameAr;
    fp.nameEn = recipe.nameEn;
    fp.productFamily = recipe.family;
    fp.flavor = recipe.sauceItemIds.length === 1 ? recipe.sauceItemIds[0] : recipe.sauceItemIds.join(' + ');
  }
  db.items = items;

  // 4) EXTEND the existing 11 BOMs with the real packaging recipe.
  //    Existing headers keep their id/version/effective date; BOM lines are
  //    rebuilt from the recipe because the generic "one carton per piece" line
  //    was itself the defect being corrected (1 carton per 15 / per 8 pieces).
  const seeded = INITIAL_PRODUCTION_BOMS;
  const boms = Array.isArray(db.boms) ? db.boms : [];
  const bomLines = Array.isArray(db.bomLines) ? db.bomLines : [];
  for (const bom of seeded.boms) {
    const existing = boms.find(b => b.id === bom.id);
    if (!existing) {
      boms.push(bom);
    } else {
      existing.finishedItemId = bom.finishedItemId;
      existing.unitId = bom.unitId;
      if (!existing.baseQuantity || existing.baseQuantity <= 0) existing.baseQuantity = bom.baseQuantity;
      if (!existing.effectiveDate) existing.effectiveDate = bom.effectiveDate;
      if (existing.active === undefined) existing.active = true;
    }
  }
  const finishedIds = new Set(items.filter(i => i.itemType === 'finished_product').map(i => i.id));
  for (const bom of boms) {
    const finishedItemId = bom.finishedItemId || (bom as unknown as { productId?: string }).productId;
    if (!finishedItemId || !finishedIds.has(finishedItemId)) continue;
    bom.unitId = 'unit-piece';
    const seededLines = seeded.bomLines.filter(l => l.bomId === bom.id);
    if (seededLines.length === 0) continue;
    const wanted = new Set(seededLines.map(l => l.materialItemId));
    for (let i = bomLines.length - 1; i >= 0; i--) {
      if (bomLines[i].bomId === bom.id && !wanted.has(bomLines[i].materialItemId)) bomLines.splice(i, 1);
    }
    for (const sl of seededLines) {
      const existing = bomLines.find(l => l.bomId === bom.id && l.materialItemId === sl.materialItemId);
      if (existing) {
        existing.quantityRequired = sl.quantityRequired;
        existing.unitId = sl.unitId;
      } else {
        bomLines.push({ ...sl, id: `bline-${bom.id}-${sl.materialItemId}` });
      }
    }
  }
  db.boms = boms;
  db.bomLines = bomLines;

  // 5) suppliers + representative (names only, no financial facts)
  const suppliers = Array.isArray(db.suppliers) ? db.suppliers : [];
  for (const s of INITIAL_SUPPLIERS) {
    if (!suppliers.some(x => x.id === s.id)) suppliers.push(s);
  }
  db.suppliers = suppliers;

  const reps = Array.isArray(db.salesReps) ? db.salesReps : [];
  for (const r of INITIAL_SALES_REPS) {
    if (!reps.some(x => x.id === r.id)) reps.push(r);
  }
  db.salesReps = reps;

  // 6) QA-26 — customer channel must agree with the customer master type.
  //    Additive/idempotent: only the mismatched `channel` field is corrected,
  //    every other customer field (including manual UAT data) is untouched.
  const customers = Array.isArray(db.customers) ? db.customers : [];
  for (const c of customers) {
    const expected = c.customerType === 'export' ? 'export' : c.customerType === 'wholesale' ? 'wholesale' : 'retail';
    if (c.channel !== expected) c.channel = expected;
  }
  db.customers = customers;

  }
  // 7) QA-16 — the seeded standard conversion rates shipped with a window that
  //    has already elapsed, so every cost breakdown silently reported a ZERO
  //    standard conversion cost. Open-ended them (additive, values unchanged);
  //    rate SELECTION is still strictly date-scoped in getActiveRate.
  const rates = Array.isArray(db.standardCostRates) ? db.standardCostRates : [];
  for (const seeded of INITIAL_STANDARD_COST_RATES) {
    const existing = rates.find(r => r.id === seeded.id);
    if (!existing) { rates.push({ ...seeded }); continue; }
    if (existing.effectiveTo && existing.effectiveTo < seeded.effectiveTo) {
      existing.effectiveTo = seeded.effectiveTo;
    }
    if (existing.effectiveFrom && existing.effectiveFrom > seeded.effectiveFrom) {
      existing.effectiveFrom = seeded.effectiveFrom;
    }
  }
  db.standardCostRates = rates;

  db.appliedMigrations = [...applied, MASTER_DATA_MIGRATION_ID];
  return db;
}

/**
 * ADDITIVE, IDEMPOTENT, BACKWARD-COMPATIBLE migration (master UAT — UOM change).
 *
 * Business rule: finished products are measured in PCS / قطعة (never CTN).
 * This migration therefore:
 *   1. ensures the PCS unit exists (and the GRAM unit + conversions used by
 *      decimal raw-material requirements such as 0.075 KG per piece),
 *   2. re-points finished-product `baseUnitId` from carton to piece,
 *   3. re-points the BOM base unit of finished products from carton to piece.
 *
 * It NEVER deletes, recreates or renumbers records: the 11 seeded BOMs, their
 * lines, all stock, batches and documents keep their existing ids, quantities,
 * costs and history. Only the *unit of measure label* changes. BOM line
 * quantities are intentionally left untouched — a BOM line states the amount of
 * raw material needed for the BOM's BASE quantity (1000 PCS), which is exactly
 * how `calculateBomRequirements` scales it, so 800 KG per 1000 PCS stays
 * 800 KG and equals 0.8 KG per piece.
 */
export function applyUomMigration(db: ERPDatabaseSchema): ERPDatabaseSchema {
  const units = Array.isArray(db.units) && db.units.length ? db.units : [...INITIAL_UNITS];
  const hasUnit = (id: string) => units.some(u => u.id === id);
  for (const u of INITIAL_UNITS) {
    if (!hasUnit(u.id)) units.push(u);
  }

  const conversions = Array.isArray(db.unitConversions) ? db.unitConversions : [];
  for (const c of INITIAL_UNIT_CONVERSIONS) {
    if (!conversions.some(x => x.fromUnitId === c.fromUnitId && x.toUnitId === c.toUnitId)) {
      conversions.push(c);
    }
  }

  const items = Array.isArray(db.items) ? db.items : [];
  const finishedIds = new Set(
    items.filter(i => i.itemType === 'finished_product').map(i => i.id)
  );
  db.items = items.map(i => (
    finishedIds.has(i.id) && i.baseUnitId === 'unit-carton'
      ? { ...i, baseUnitId: 'unit-piece' }
      : i
  ));

  const boms = Array.isArray(db.boms) ? db.boms : [];
  db.boms = boms.map(b => {
    const finishedItemId = b.finishedItemId || b.productId;
    if (finishedItemId && finishedIds.has(finishedItemId) && b.unitId === 'unit-carton') {
      return { ...b, unitId: 'unit-piece' };
    }
    return b;
  });

  db.units = units;
  db.unitConversions = conversions;
  return db;
}

/**
 * Turns whatever was stored (an old save, a backup file, a cloud snapshot) into a
 * complete, migrated database. Pure: it never touches storage. This is the exact
 * normalisation the app has always applied when it loads its saved data.
 */
/**
 * YZ-62 fix — the generic part of the chart, applied to ANY database that came
 * from outside this browser: the cloud company records, the offline cache, or a
 * restored backup. Those paths replace the database record-by-record and used
 * to skip the additive chart migrations entirely, so a live company never got
 * the newer generic accounts (1115/1116/1117/1118, withholding 1114, the full
 * chart's depreciation/provision accounts). Idempotent and additive: it only
 * ever ADDS a missing account, never touches an existing one or a balance.
 */
export function applyGenericChartAccounts(db: ERPDatabaseSchema): ERPDatabaseSchema {
  return applyFullChartMigration(
    applyEmployeeCipLoanAccountsMigration(applyWithholdingAccountMigration(db)),
    { includeBusinessSpecific: false }
  );
}

export function normalizeStoredDatabase(parsed: any): ERPDatabaseSchema {
  
  // Clean and prepare users: ensure a single 'admin' account always exists,
  // always Super Admin and always active.
  //
  // YZ-05 fix: this used to force adminUser.password = '12345' on EVERY load
  // (every app open, cloud sync, backup restore) — silently undoing any
  // password the admin had actually set, every single time. Now the
  // password is only ever defaulted when the admin account doesn't already
  // have one (a brand-new user object with no password field at all); an
  // existing password, whatever it is, is left untouched.
  //
  // YZ-06 fix: the previous filter below dropped ANY user named exactly
  // 'accountant', 'production' or 'warehouse' on every load, even real
  // accounts the company created with those usernames — so they'd vanish
  // the moment the app reloaded. Real users are never deleted here; only
  // true demo/seed rows (isTest / [بيانات تجريبية] marked) are dropped.
  let loadedUsers: User[] = Array.isArray(parsed.users) ? parsed.users : [];
  let adminUser = loadedUsers.find(u => u.username?.toLowerCase() === 'admin');

  if (adminUser) {
    if (!adminUser.password) adminUser.password = '12345';
    adminUser.role = 'Super Admin';
    adminUser.name = 'المشرف العام (Admin)';
    adminUser.active = true;
    loadedUsers = [adminUser, ...loadedUsers.filter(u => u.id !== adminUser!.id && !(u as any).isTest)];
  } else {
    loadedUsers = [...INITIAL_USERS, ...loadedUsers.filter(u => !(u as any).isTest)];
  }

  // Clean items: if loaded items are empty or contain old fake product names, migrate to exact SnakDip products
  const hasOldPlaceholderItems = Array.isArray(parsed.items) && parsed.items.some((i: Item) => 
    i.nameAr.includes('سناكس سِنجل') || i.nameAr.includes('سناكس ديو') || i.nameAr.includes('[بيانات تجريبية]')
  );

  let loadedItems: Item[] = INITIAL_PRODUCTION_ITEMS;
  if (Array.isArray(parsed.items) && parsed.items.length > 0 && !hasOldPlaceholderItems) {
    loadedItems = parsed.items.map((i: Item) => ({
      ...i,
      nameAr: i.nameAr.replace(/\s*\[بيانات تجريبية\]/g, '').replace(/\s*\[TEST DATA\]/g, ''),
      nameEn: i.nameEn.replace(/\s*\[بيانات تجريبية\]/g, '').replace(/\s*\[TEST DATA\]/g, ''),
    }));
  }

  // Clean boms
  let loadedBoms = hasOldPlaceholderItems ? [] : (Array.isArray(parsed.boms) ? parsed.boms : []);
  let loadedBomLines = hasOldPlaceholderItems ? [] : (Array.isArray(parsed.bomLines) ? parsed.bomLines : []);

  const merged: ERPDatabaseSchema = {
    ...createEmptyDatabase(),
    ...parsed,
    // New collections/settings stay backward compatible with older saves.
    payrollDistributions: Array.isArray(parsed.payrollDistributions) ? parsed.payrollDistributions : [],
    voucherApprovals: Array.isArray(parsed.voucherApprovals) ? parsed.voucherApprovals : [],
    scrapSales: Array.isArray(parsed.scrapSales) ? parsed.scrapSales : [],
    fxRates: Array.isArray(parsed.fxRates) ? parsed.fxRates : [],
    settings: {
      ...INITIAL_SETTINGS,
      ...(parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {}),
      // Nested template is merged field-by-field so an older/partial save
      // never loses the shipped defaults.
      invoiceTemplate: {
        ...DEFAULT_INVOICE_TEMPLATE,
        ...(parsed.settings && typeof parsed.settings === 'object' && parsed.settings.invoiceTemplate
          ? parsed.settings.invoiceTemplate
          : {}),
      },
    },
    company: parsed.company || INITIAL_COMPANY,
    warehouses: parsed.warehouses?.length ? parsed.warehouses : INITIAL_WAREHOUSES,
    branches: Array.isArray(parsed.branches) ? parsed.branches : [],
    items: loadedItems,
    boms: loadedBoms,
    bomLines: loadedBomLines,
    units: parsed.units?.length ? parsed.units : INITIAL_UNITS,
    accounts: parsed.accounts?.length ? parsed.accounts : INITIAL_ACCOUNTS,
    costCenters: parsed.costCenters?.length ? parsed.costCenters : INITIAL_COST_CENTERS,
    accountMappings: { ...INITIAL_ACCOUNT_MAPPINGS, ...(parsed.accountMappings || {}) },
    users: loadedUsers,
  };

  // Generic chart accounts for every stored database (idempotent, additive); the
  // demo business's named loan/partner accounts are never injected into a real
  // company's chart on load.
  const migrated = applyFullChartMigration(
    // The demo database is generated complete and deliberately neutral by
    // demoSeed.ts. applyMasterDataMigration re-adds the shipped catalog and
    // restores the canonical product names by id, which would put the factory's
    // real products back on a public demo screen — so it is skipped there.
    applyEmployeeCipLoanAccountsMigration(
      applyWithholdingAccountMigration(applyUomMigration(DEMO_MODE ? merged : applyMasterDataMigration(merged))),
    ),
    { includeBusinessSpecific: false }
  );
  return migrated;
}

/** The database saved in THIS browser by the offline version of the app, normalised; null if none. */
export function readLegacyLocalDatabase(): ERPDatabaseSchema | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const saved = localStorage.getItem(STORAGE_KEY);
    if (!saved) return null;
    return normalizeStoredDatabase(JSON.parse(saved));
  } catch (e) {
    console.error('Could not read the local ERP database:', e);
    return null;
  }
}

class ERPDatabaseService {
  private db: ERPDatabaseSchema;
  private listeners: Set<() => void> = new Set();
  /** set once a cloud store is attached; from then on edits go there, not to localStorage */
  private cloud: CloudSync | null = null;
  /**
   * Monotonically increasing counter, bumped on every notify()/emit() (i.e.
   * every local mutation and every applied remote cloud change). `this.db`
   * itself is mutated in place and its reference never changes, so this
   * counter is the only reliable "has the data changed" signal callers can
   * use to invalidate a derived-data cache (see InventoryEngine's per-
   * snapshot stock index, Fix 2 of the speed-fix list).
   */
  private version = 0;

  /** Current data version. Bumps on every mutation/remote-applied change. */
  public getVersion(): number {
    return this.version;
  }

  constructor() {
    this.db = this.load();
  }

  private load(): ERPDatabaseSchema {
    // Cloud build: always start blank and untouched here — the real data
    // arrives from the server a moment later, OR (Fix 6, speed-fix list)
    // from hydrateFromOfflineCache() below, called from CloudGate's async
    // connect() flow before the sync engine starts. The offline cache now
    // lives in IndexedDB, which has no synchronous read API, so it can no
    // longer be read inside this constructor — the app already shows a
    // loading skeleton (Fix 5) for the brief moment until hydration (cached
    // or live) completes, exactly as it did before while waiting on the
    // network.
    if (CLOUD_STORAGE_MODE) {
      return createEmptyDatabase();
    }
    try {
      if (typeof localStorage !== 'undefined') {
        const saved = localStorage.getItem(STORAGE_KEY);
        if (saved) {
        const migrated = normalizeStoredDatabase(JSON.parse(saved));
        this.saveToStorage(migrated);
        return migrated;
      }
      }
    } catch (e) {
      console.error('Error loading ERP database from localStorage:', e);
    }
    const fresh = createEmptyDatabase();
    this.saveToStorage(fresh);
    return fresh;
  }

  // YZ-08 fix: a failed localStorage write (quota exceeded, private-browsing
  // restrictions, etc.) used to be logged to the console only — nothing told
  // the user their changes weren't actually persisted, so a reload could
  // silently discard real work with zero warning. lastSaveError now holds a
  // user-facing Arabic message whenever the MOST RECENT save attempt failed,
  // and is cleared the moment a save succeeds again; notify() (already
  // called on every mutation) makes the existing erpDb.subscribe() listeners
  // re-render, so the UI can show a persistent warning banner from this flag
  // without any new plumbing.
  private _lastSaveError: string | null = null;

  public getLastSaveError(): string | null {
    return this._lastSaveError;
  }

  // notify() is what CALLS saveToStorage(); calling notify() again from
  // inside saveToStorage() would recurse forever, so a save-status change
  // tells the already-subscribed listeners directly instead.
  private notifyListenersOnly() {
    this.listeners.forEach((listener) => {
      try { listener(); } catch (err) { console.error('Error in database subscriber:', err); }
    });
  }

  private saveToStorage(data: ERPDatabaseSchema) {
    if (CLOUD_STORAGE_MODE || this.cloud) return; // the cloud store is the only copy
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
        if (this._lastSaveError) {
          this._lastSaveError = null;
          this.notifyListenersOnly();
        }
      }
    } catch (e) {
      console.error('Failed to save to localStorage:', e);
      this._lastSaveError = 'فشل حفظ البيانات محلياً (قد تكون مساحة التخزين ممتلئة أو المتصفح في وضع التصفح الخاص). آخر تعديلاتك قد لا تكون محفوظة — نزّل نسخة احتياطية فوراً من إعدادات النظام.';
      this.notifyListenersOnly();
    }
  }

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify() {
    this.version++;
    if (this.cloud) this.cloud.markDirty();
    else this.saveToStorage(this.db);
    this.listeners.forEach((listener) => {
      try {
        listener();
      } catch (err) {
        console.error('Error in database subscriber:', err);
      }
    });
  }

  public getSnapshot(): ERPDatabaseSchema {
    return this.db;
  }

  /**
   * Switch this device to a shared cloud store. Call connect() on the returned
   * engine to load the data. Local (browser) saving stops from here on.
   */
  public attachCloud(store: ConstructorParameters<typeof CloudSync>[0], opts?: ConstructorParameters<typeof CloudSync>[2]): CloudSync {
    if (this.cloud) this.cloud.stop();
    const host: SyncHost = {
      getDb: () => this.db as unknown as Record<string, any>,
      createEmpty: () => createEmptyDatabase() as unknown as Record<string, any>,
      onRemoteApplied: () => this.emit(),
    };
    this.cloud = new CloudSync(store, host, opts);
    return this.cloud;
  }

  public detachCloud() {
    if (this.cloud) this.cloud.stop();
    this.cloud = null;
  }

  public getCloud(): CloudSync | null {
    return this.cloud;
  }

  /** true when edits are going to the shared cloud store */
  public isCloud(): boolean {
    return this.cloud !== null;
  }

  /** Tell subscribers the data changed without saving it (used for server-driven updates). */
  private emit() {
    this.version++;
    this.listeners.forEach((listener) => {
      try {
        listener();
      } catch (err) {
        console.error('Error in database subscriber:', err);
      }
    });
  }

  // Atomic state update
  public mutate(updater: (draft: ERPDatabaseSchema) => void) {
    updater(this.db);
    this.notify();
  }

  // Reset to initial clean state
  public resetToClean() {
    if (this.cloud) {
      // In the shared cloud store this would erase the company's data for every device.
      throw new Error('إعادة الضبط الكامل غير متاحة في النسخة السحابية لأنها تمسح بيانات كل الأجهزة. تواصل مع المسؤول.');
    }
    this.db = createEmptyDatabase();
    this.notify();
  }

  // Clear ONLY test transactions, strictly preserving users, products, chart of accounts, warehouses, system config
  public clearTestDataOnly() {
    this.mutate(draft => {
      draft.salesInvoices = draft.salesInvoices.filter(i => !i.isTest);
      draft.salesInvoiceLines = draft.salesInvoiceLines.filter(l => {
        return draft.salesInvoices.some(i => i.id === l.invoiceId);
      });
      draft.salesReturns = draft.salesReturns.filter(r => !r.isTest);
      draft.salesReturnLines = draft.salesReturnLines.filter(l => {
        return draft.salesReturns.some(r => r.id === l.returnId);
      });
      draft.purchaseInvoices = draft.purchaseInvoices.filter(i => !i.isTest);
      draft.purchaseInvoiceLines = draft.purchaseInvoiceLines.filter(l => {
        return draft.purchaseInvoices.some(i => i.id === l.purchaseInvoiceId);
      });
      draft.purchaseReturns = draft.purchaseReturns.filter(r => !r.isTest);
      draft.productionOrders = draft.productionOrders.filter(p => !p.isTest);
      // These two carry no isTest flag of their own — they are always 1:1
      // children of a production order, so once the test order above is
      // removed, any of its leftover consumption/waste rows are orphaned
      // test rows too. Cascading on the parent's survival (same pattern as
      // salesInvoiceLines/bomLines below) actually removes them, instead of
      // checking a flag that was never set on these rows in the first place.
      draft.productionConsumptions = draft.productionConsumptions.filter(c => draft.productionOrders.some(o => o.id === c.productionOrderId));
      draft.productionWastes = draft.productionWastes.filter(w => draft.productionOrders.some(o => o.id === w.productionOrderId));
      draft.inventoryTransactions = draft.inventoryTransactions.filter(t => !t.isTest);
      draft.payments = draft.payments.filter(p => !p.isTest);
      draft.cheques = draft.cheques.filter(c => !c.isTest);
      draft.journalEntries = draft.journalEntries.filter(j => !j.isTest);
      draft.treasuryTransactions = draft.treasuryTransactions.filter(t => !t.isTest);
      draft.bankTransactions = draft.bankTransactions.filter(t => !t.isTest);
      draft.expenses = draft.expenses.filter(e => !e.isTest);
      draft.customers = draft.customers.filter(c => !c.isTest);
      draft.suppliers = draft.suppliers.filter(s => !s.isTest);
      draft.salesReps = draft.salesReps.filter(r => !r.isTest);
      // YZ open-items #7: representativeCustodies/custodyMovements carry no
      // isTest flag of their own — they belong to a sales rep (repId ->
      // custodyId), so once a test rep is removed above, cascade on survival
      // exactly like productionConsumptions/bomLines above. Previously these
      // two collections were never touched at all, so a test scenario's
      // custody and every "loaded/sold/returned" movement under it survived
      // "clear test data" forever.
      draft.representativeCustodies = draft.representativeCustodies.filter(c => draft.salesReps.some(r => r.id === c.repId));
      draft.custodyMovements = draft.custodyMovements.filter(m => draft.representativeCustodies.some(c => c.id === m.custodyId));
      draft.items = draft.items.filter(i => !i.isTest);
      draft.boms = draft.boms.filter(b => !b.isTest);
      draft.bomLines = draft.bomLines.filter(l => draft.boms.some(b => b.id === l.bomId));
      draft.users = draft.users.filter(u => !u.isTest && u.username !== 'inactive_test');
      draft.batches = draft.batches.filter(b => !(b as any).isTest);
      draft.exportShipments = draft.exportShipments.filter(e => !(e as any).isTest);
      draft.exportAdvances = (draft.exportAdvances || []).filter(a => !(a as any).isTest);
      draft.exportQuotations = (draft.exportQuotations || []).filter(q => !(q as any).isTest);
      draft.auditLogs = draft.auditLogs.filter(a => !(a as any).isTest);
      draft.payrollDistributions = draft.payrollDistributions.filter(d => !(d as any).isTest);
      draft.scrapSales = draft.scrapSales.filter(s => !(s as any).isTest);
      // Previously missing entirely: a test inventory count or a test
      // withholding-tax adjustment carries isTest, but nothing here ever
      // checked it, so it survived "clear test data" forever.
      draft.inventoryCounts = draft.inventoryCounts.filter(c => !c.isTest);
      draft.inventoryCountLines = draft.inventoryCountLines.filter(l => draft.inventoryCounts.some(c => c.id === l.countId));
      draft.withholdingAdjustments = draft.withholdingAdjustments.filter(w => !w.isTest);
      // YZ open-items #7: forecasts carries isTest (types/erp.ts) but was never
      // checked here — a test scenario's forecast row (see seedTestData.ts)
      // survived "clear test data" forever.
      draft.forecasts = draft.forecasts.filter(f => !f.isTest);
      // PaymentAllocation carries no isTest of its own — it's always a child
      // of a payment, so once a test payment above is removed, cascade its
      // allocations away too (same reasoning as productionConsumptions).
      draft.paymentAllocations = draft.paymentAllocations.filter(a => draft.payments.some(p => p.id === a.paymentId));
      draft.qualityInspections = draft.qualityInspections.filter(q => !q.isTest);
      draft.voucherApprovals = (draft.voucherApprovals || []).filter(v => !v.isTest);

      // Recalculate account balances based on remaining posted journal entries
      draft.accounts.forEach(acc => {
        acc.currentBalance = 0;
      });
      draft.journalEntries.forEach(jv => {
        if (jv.isPosted && !jv.isReversed) {
          jv.lines.forEach(line => {
            const acc = draft.accounts.find(a => a.id === line.accountId);
            if (acc) {
              const isDebitNormal = isDebitNatureCategory(acc.category);
              if (isDebitNormal) {
                acc.currentBalance += (line.debit - line.credit);
              } else {
                acc.currentBalance += (line.credit - line.debit);
              }
            }
          });
        }
      });

      // Recalculate customer balances
      draft.customers.forEach(c => {
        c.currentBalance = c.openingBalance || 0;
      });
      draft.salesInvoices.filter(i => i.status === 'posted').forEach(inv => {
        const c = draft.customers.find(x => x.id === inv.customerId);
        if (c) c.currentBalance += (c.currency === 'USD' ? inv.totalAmount : inv.totalAmountEGP);
      });
      draft.payments.filter(p => p.paymentType === 'customer_receipt' && p.status !== 'cancelled').forEach(pmt => {
        const c = draft.customers.find(x => x.id === pmt.partyId);
        if (c) c.currentBalance -= (c.currency === 'USD' ? pmt.amount : pmt.amountEGP);
      });

      // Recalculate supplier balances
      draft.suppliers.forEach(s => {
        s.currentBalance = s.openingBalance || 0;
      });
      draft.purchaseInvoices.filter(i => i.status === 'posted').forEach(inv => {
        const s = draft.suppliers.find(x => x.id === inv.supplierId);
        if (s) s.currentBalance += (s.currency === 'USD' ? inv.totalAmount : inv.totalAmountEGP);
      });
      draft.payments.filter(p => p.paymentType === 'supplier_payment' && p.status !== 'cancelled').forEach(pmt => {
        const s = draft.suppliers.find(x => x.id === pmt.partyId);
        if (s) s.currentBalance -= (s.currency === 'USD' ? pmt.amount : pmt.amountEGP);
      });
    });
  }

  // Overwrite entire database (e.g. For backup restore or test data loading)
  public restore(newData: ERPDatabaseSchema) {
    this.db = newData;
    this.notify();
  }

  /**
   * YZ-62 fix — make sure the company's chart has the generic accounts this
   * build needs, whatever path the data arrived by (cloud, offline cache,
   * backup restore). Returns how many accounts were added; a no-op when the
   * chart is already complete. Additive only: no existing account, mapping or
   * balance is ever changed, and the added rows save to the cloud like any
   * other chart edit.
   */
  public ensureGenericChartAccounts(): { added: string[] } {
    const before = new Set((this.db.accounts || []).map(a => a.id));
    const after = applyGenericChartAccounts(this.db);
    const added = (after.accounts || []).filter(a => !before.has(a.id));
    if (added.length === 0) return { added: [] };
    this.mutate(draft => {
      const existing = new Set((draft.accounts || []).map(a => a.id));
      for (const acc of added) if (!existing.has(acc.id)) draft.accounts.push(acc);
    });
    return { added: added.map(a => a.code) };
  }

  /** Fix 6 (speed-fix list): cloud build only. Reads the IndexedDB offline
   * cache (async — see services/cloud/offlineCache.ts) and, if this device
   * has one, replaces the current (empty) database with it so the app can
   * render real data immediately even with no network. Must be called
   * before the sync engine starts (CloudGate's connect(), before
   * rt.sync.connect()) so the cached data and the sync engine's resume
   * position are primed together. Returns the cache (so the caller can
   * also prime CloudSync's position) or null if there was none / it
   * couldn't be read. Any collection the cache predates still gets its
   * normal empty seed from createEmptyDatabase() underneath it — identical
   * merge to the old synchronous constructor-time behavior. */
  public async hydrateFromOfflineCache(): Promise<OfflineCache | null> {
    try {
      const cached = await readOfflineCache();
      if (!cached) return null;
      this.restore({ ...createEmptyDatabase(), ...cached.db } as ERPDatabaseSchema);
      return cached;
    } catch (e) {
      console.error('Could not use the offline cloud cache, starting blank:', e);
      return null;
    }
  }
}

export const erpDb = new ERPDatabaseService();
