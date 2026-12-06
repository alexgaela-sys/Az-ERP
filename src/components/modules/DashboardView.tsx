import React from 'react';
import {
  TrendingUp, Boxes, Users, AlertTriangle,
  Wallet, Landmark, ShoppingCart, Truck, CreditCard,
  CheckCircle2, BarChart3, DollarSign, Factory, UserCheck, ArrowLeft, Package, PackageX, Sparkles
} from 'lucide-react';
import { erpDb } from '../../services/db';
import { InventoryEngine } from '../../services/inventory';
import { SettingsService } from '../../services/settings';
import { PageHeader, SectionCard, EmptyState, formatEGP, formatNum } from '../ui';
import { MonthlyRevenueChart } from '../charts/MonthlyRevenueChart';
import { runAnalystChecks, AnalystCheckResult, AnalystLink } from '../../services/analystChecks';
import type { Drilldown } from '../../services/drilldown';
import { computeMonthlySales, monthAdd, monthLabelAr } from '../../services/salesAnalysis';
import { explainAnalystNotes, canAutoRunAiExplain } from '../../services/analystExplain';
import { useDbVersion } from '../../hooks/useDbVersion';

/** Maps a note's document link to the existing (module-level, not
 *  per-document) navigation already used throughout this screen — there is
 *  no per-document deep-link route yet in the app, so this takes the user
 *  to the right SCREEN, where the note's own text already names the exact
 *  document number to look for. */
function linkTabFor(link?: AnalystLink): string | null {
  if (!link) return null;
  switch (link.kind) {
    case 'sales_invoice': return 'sales';
    case 'purchase_invoice': return 'purchasing';
    case 'journal_entry':
    case 'account': return 'accounting';
    case 'item': return 'items';
    case 'customer': return 'customers';
    case 'payment': return 'treasury';
    case 'cheque': return 'cheques';
    default: return null;
  }
}

/** How many documents this note points at (shown on the open button). */
function ids0(n: AnalystCheckResult): number {
  const docs = n.documents && n.documents.length ? n.documents : (n.link ? [n.link] : []);
  return docs.length;
}

const SEVERITY_TONE: Record<AnalystCheckResult['severity'], string> = {
  high: 'bg-rose-50/70 border-rose-200 text-rose-950',
  warn: 'bg-amber-50/70 border-amber-200 text-amber-950',
  info: 'bg-sky-50/70 border-sky-200 text-sky-950',
  limit: 'bg-cream-100 border-cream-200 text-cream-700',
};

interface DashboardViewProps {
  /** ITEM 18 — optional sub-target lets cards deep-link into a specific report. */
  onNavigateTab: (tab: string, sub?: string, drilldown?: Drilldown) => void;
  openTestRunner: () => void;
}

export const DashboardView: React.FC<DashboardViewProps> = ({ onNavigateTab }) => {
  const db = erpDb.getSnapshot();
  // erpDb mutates this same object in place, so memo dependencies on db arrays
  // never change on their own — the version is what makes them recompute.
  const dbVersion = useDbVersion();

  // "المحلل الذكي" — read-only indicators (speed-rules.md: build once in
  // useMemo per snapshot, never per-render). The AI polish/overview layer is
  // a separate, optional, rate-limited enhancement on top (see
  // services/analystExplain.ts) — these code-generated notes are already
  // complete Egyptian-Arabic sentences on their own and are what's shown
  // whenever the AI layer isn't configured, is rate-limited, or fails.
  // dbVersion: the snapshot object never changes identity, so a memo keyed on
  // [db] alone would freeze the indicators at whatever the system looked like
  // on first render.
  const analystBaseNotes = React.useMemo(() => runAnalystChecks(db), [db, dbVersion]);
  const [analystAi, setAnalystAi] = React.useState<{
    loading: boolean;
    summary: string | null;
    notes: AnalystCheckResult[];
  }>({ loading: false, summary: null, notes: analystBaseNotes });

  // A fresh snapshot invalidates any previous AI polish — never show AI text
  // explaining numbers that no longer match the current data.
  React.useEffect(() => {
    setAnalystAi(s => ({ ...s, notes: analystBaseNotes }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [analystBaseNotes]);

  // At most once per rolling 24h, and silently: if OpenRouter isn't
  // configured yet or the call fails for any reason, this changes nothing
  // and the code-generated notes above keep showing exactly as they are.
  React.useEffect(() => {
    if (analystBaseNotes.length === 0 || !canAutoRunAiExplain()) return;
    let cancelled = false;
    explainAnalystNotes(analystBaseNotes).then(result => {
      if (!cancelled && result.ok) {
        setAnalystAi({ loading: false, summary: result.summary, notes: result.notes });
      }
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [analystBaseNotes]);

  const runAnalystAiNow = React.useCallback(async () => {
    setAnalystAi(s => ({ ...s, loading: true }));
    const result = await explainAnalystNotes(analystBaseNotes, { force: true });
    setAnalystAi({ loading: false, summary: result.summary, notes: result.notes });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [analystBaseNotes]);

  const now = new Date();
  const thisMonthPrefix = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  // الداشبورد يعرض شهراً واحداً (الافتراضي الشهر الحالي) — '' = كل الفترات
  const [monthSel, setMonthSel] = React.useState<string>(thisMonthPrefix);
  const currentMonthPrefix = monthSel;

  // ---- KPIs (all computed from actual database data — no fabricated numbers) ----

  // 1. مبيعات الشهر
  const salesThisMonth = db.salesInvoices
    .filter(i => i.status === 'posted' && i.date.startsWith(currentMonthPrefix))
    .reduce((sum, i) => sum + i.totalAmountEGP, 0);

  // 2. إجمالي المبيعات
  const totalSalesAllTime = db.salesInvoices.filter(i => i.status === 'posted' && i.date.startsWith(currentMonthPrefix)).reduce((sum, i) => sum + i.totalAmountEGP, 0);

  // 3. المبيعات آجلة
  const creditSales = db.salesInvoices
    .filter(i => i.status === 'posted' && i.paymentMethod === 'credit' && i.date.startsWith(currentMonthPrefix))
    .reduce((sum, i) => sum + i.totalAmountEGP, 0);

  // 4. تحصيلات الشهر — محلية (سندات القبض على 1101/1102/1104) + تصدير (قيود 1106)
  const exportCollectionsEgp = db.journalEntries
    .filter(j => j.isPosted && !j.isReversed && j.sourceDocumentType === 'export_collection' && j.date.startsWith(currentMonthPrefix))
    .reduce((s, j) => s + j.lines.filter(l => l.accountId === 'acc-1106').reduce((t, l) => t + (l.credit || 0), 0), 0);
  const collectionsLocalThisMonth = db.payments
    .filter(p => p.paymentType === 'customer_receipt' && p.status !== 'cancelled' && p.date.startsWith(currentMonthPrefix))
    .reduce((sum, p) => sum + p.amountEGP, 0);
  const collectionsThisMonth = collectionsLocalThisMonth + exportCollectionsEgp;

  // 5. رصيد الخزينة
  const treasuryAccount = db.accounts.find(a => a.id === 'acc-1101');
  const treasuryBalance = treasuryAccount?.currentBalance || 0;

  // 6. أرصدة البنوك — 1102/1103 حسابات أستاذ بالجنيه المصري (قيد الإيداع/السحب
  //    يُرحَّل دومًا بقيمة الـ EGP)، فلا يُعاد ضربها بسعر الصرف. رصيد البنوك بالدولار
  //    يُعرض من بطاقة الحساب البنكي (bankAccount.currentBalance) بوحدته الأصلية.
  const bankEgpAccount = db.accounts.find(a => a.id === 'acc-1102');
  const bankUsdAccount = db.accounts.find(a => a.id === 'acc-1103');
  const bankBalancesTotal =
    (bankEgpAccount?.currentBalance || 0) + (bankUsdAccount?.currentBalance || 0);
  const usdBankCard = db.bankAccounts.find(b => b.currency === 'USD');
  const usdBankBalanceUsd = usdBankCard?.currentBalance || 0;

  // 6b. إيراد/تكلفة/ربح كل قناة على حدة (4101+4102 محلي · 4103 تصدير · 5101 محلي · 5102 تصدير)
  // رصيد حركة الشهر المختار فقط (من قيود اليومية) — وليس الرصيد التراكمي
  const movement = (accId: string, nature: 'credit' | 'debit') => db.journalEntries
    .filter(j => j.isPosted && !j.isReversed && j.date.startsWith(currentMonthPrefix))
    .reduce((t, j) => t + j.lines.filter(l => l.accountId === accId).reduce((u, l) => u + (nature === 'credit' ? (l.credit || 0) - (l.debit || 0) : (l.debit || 0) - (l.credit || 0)), 0), 0);
  const rev = (codes: string[]) => db.accounts
    .filter(a => codes.includes(a.code) && a.category === 'Revenue')
    .reduce((s, a) => s + movement(a.id, 'credit'), 0);
  const cogsOf = (codes: string[]) => db.accounts
    .filter(a => codes.includes(a.code) && a.category === 'COGS')
    .reduce((s, a) => s + movement(a.id, 'debit'), 0);
  const revenueLocal = rev(['4101', '4102']);
  const revenueExport = rev(['4103']);
  const cogsLocal = cogsOf(['5101']);
  const cogsExport = cogsOf(['5102']);
  const grossLocal = revenueLocal - cogsLocal;
  const grossExport = revenueExport - cogsExport;

  // 7. مديونية العملاء
  const customerReceivables = db.customers.reduce((sum, c) => {
    const rate = c.currency === 'USD' ? db.company.currentUsdExchangeRate : 1;
    return sum + (Math.max(0, c.currentBalance || 0) * rate);
  }, 0);

  // YZ-22 fix: this card is built from the customer subledger (correct, and
  // what "مديونيات مستحقة" should show), but it used to carry no signal at
  // all when that total drifted from its own GL control accounts (1105 local
  // + 1106 export — acc-1106 is already posted in EGP, so no second
  // conversion here). checkLedgerReconciliation in analystChecks.ts runs the
  // same comparison on every unfiltered (non-max(0,...)) balance for the
  // Smart Analyst card; this is only the hint shown directly on the tile.
  const glReceivablesTotal = (db.accounts.find(a => a.id === 'acc-1105')?.currentBalance || 0)
    + (db.accounts.find(a => a.id === 'acc-1106')?.currentBalance || 0);
  const receivablesMismatch = Math.abs(glReceivablesTotal - customerReceivables) > 1;

  // 8. مستحقات الموردين
  const supplierPayables = db.suppliers.reduce((sum, s) => {
    const rate = s.currency === 'USD' ? db.company.currentUsdExchangeRate : 1;
    return sum + (Math.max(0, s.currentBalance || 0) * rate);
  }, 0);

  // 9. قيمة المخزون
  const inventoryValue = db.batches.reduce((sum, b) => sum + (b.quantity || 0) * (b.unitCost || 0), 0);
  // YZ-22 fix: same idea for inventory — compare against the GL inventory
  // control accounts (1108 raw/packaging, 1109 finished-local, 1110
  // finished-export, 1111 damaged, 1112 scrap).
  const glInventoryTotal = ['acc-1108', 'acc-1109', 'acc-1110', 'acc-1111', 'acc-1112']
    .reduce((s, id) => s + (db.accounts.find(a => a.id === id)?.currentBalance || 0), 0);
  const inventoryMismatch = Math.abs(glInventoryTotal - inventoryValue) > 1;

  // 10. العهد القائمة
  const openCustodies = db.representativeCustodies.filter(c => c.status === 'open').length;

  // 11. صافي الربح (الإيرادات - COGS - المصروفات)
  const totalRevenue = db.accounts.filter(a => a.category === 'Revenue').reduce((sum, a) => sum + movement(a.id, 'credit'), 0);
  const totalCOGS = db.accounts.filter(a => a.category === 'COGS').reduce((sum, a) => sum + movement(a.id, 'debit'), 0);
  const totalExpenses = db.accounts
    .filter(a => a.category === 'Operating Expenses' || a.category === 'Other Expenses')
    .reduce((sum, a) => sum + movement(a.id, 'debit'), 0);
  const netProfit = totalRevenue - totalCOGS - totalExpenses;

  // ITEM 13 — the dashboard reads the CONFIGURED expiry threshold (settings),
  // so changing the setting updates the card, the count and the heading.
  const expiryThresholdDays = SettingsService.getExpiryWarningDays();
  const expiringBatches = InventoryEngine.getExpiringBatches(expiryThresholdDays);

  // Low-stock / reorder alerts: active items with a configured reorder point
  // (minStockLevel > 0) whose current balance (all warehouses) has reached
  // or dropped below it. Sorted worst-first (most negative margin, zero stock first).
  const lowStockItems = db.items
    .filter(i => i.active && (i.minStockLevel || 0) > 0)
    .map(i => ({ item: i, balance: InventoryEngine.getItemBalance(i.id) }))
    .filter(({ item, balance }) => balance <= (item.minStockLevel || 0))
    .sort((a, b) => a.balance - b.balance)
    .slice(0, 20);

  const isEmptySystem =
    db.salesInvoices.length === 0 && db.purchaseInvoices.length === 0 && db.batches.length === 0;

  // ---- Simple charts from real data ----

  // Revenue vs COGS vs Profit by month (last 6 months).
  // YZ-32: this chart used to sum every posted invoice — isTest documents
  // included — on VAT-inclusive totals, so it showed a different number than the
  // Smart Analyst on the same screen (October 795,218 vs 102,600 in testing).
  // Both now read the same pure service (salesAnalysis.ts): net of VAT, net of
  // posted returns, test invoices excluded, and a month with no invoices stays
  // in the series as a zero.
  const monthlySeries = React.useMemo(() => {
    const nowMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const report = computeMonthlySales(db, { from: monthAdd(nowMonth, -5), to: nowMonth });
    return report.rows.map(r => ({
      key: r.month,
      label: monthLabelAr(r.month).split(' ')[0],
      revenue: r.revenueNet,
      cogs: r.cogsNet,
    }));
  }, [db, now]);

  // Inventory value per warehouse (from perpetual batches)
  const warehouseSeries = React.useMemo(() => {
    const whMap = new Map(db.warehouses.map(w => [w.id, w.nameAr]));
    const byWh = new Map<string, number>();
    db.batches.forEach(b => {
      byWh.set(b.warehouseId, (byWh.get(b.warehouseId) || 0) + (b.quantity || 0) * (b.unitCost || 0));
    });
    return Array.from(byWh.entries())
      .map(([id, value]) => ({ name: whMap.get(id) || id, value }))
      .filter(x => x.value > 0)
      .sort((a, b) => b.value - a.value)
      .slice(0, 5);
  }, [db.batches, db.warehouses, dbVersion]);

  const whMax = Math.max(1, ...warehouseSeries.map(w => w.value));

  // Best-selling products from salesInvoiceLines
  const productSalesMap = new Map<string, { nameAr: string; qty: number; revenue: number; baseUnitId?: string }>();
  const itemsMap = new Map(db.items.map(i => [i.id, i]));
  db.salesInvoiceLines.forEach(line => {
    const item = itemsMap.get(line.itemId);
    const existing = productSalesMap.get(line.itemId) || {
      nameAr: item?.nameAr || line.itemId,
      qty: 0,
      revenue: 0,
      baseUnitId: item?.baseUnitId,
    };
    existing.qty += line.quantity;
    existing.revenue += line.netTotal;
    productSalesMap.set(line.itemId, existing);
  });
  const bestSelling = Array.from(productSalesMap.values())
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, 5);
  // ITEM 14: show the product's REAL selling unit (sales lines are booked in
  // the item's base unit) instead of a hardcoded "كرتونة".
  const unitNameMap = new Map(db.units.map(u => [u.id, u.nameAr]));

  // Production flow strip steps
  const flowSteps = [
    { label: 'الخامات', icon: Boxes, tab: 'inventory', count: db.batches.filter(b => db.items.find(i => i.id === b.itemId)?.itemType !== 'finished_product').length },
    { label: 'أمر الإنتاج', icon: Factory, tab: 'manufacturing', count: db.productionOrders.length },
    { label: 'صرف الخامات', icon: Truck, tab: 'manufacturing', count: db.productionConsumptions.length },
    { label: 'الإنتاج', icon: Package, tab: 'manufacturing', count: db.productionOrders.filter(o => o.status === 'in_progress').length },
    { label: 'الجودة', icon: CheckCircle2, tab: 'quality', count: db.qualityInspections.length },
    { label: 'المنتجات التامة', icon: Boxes, tab: 'inventory', count: db.batches.filter(b => db.items.find(i => i.id === b.itemId)?.itemType === 'finished_product').length },
  ];

  return (
    <div className="space-y-6 text-right">
      {/* Welcome banner */}
      <div className="relative overflow-hidden p-5 sm:p-6 bg-ink-900 text-white rounded-2xl shadow-card">
        {/* brand accents */}
        <div className="absolute top-0 left-0 w-64 h-64 bg-brand-500/20 rounded-full blur-3xl pointer-events-none" />
        <div className="absolute -bottom-16 right-1/3 w-72 h-72 bg-brand-500/10 rounded-full blur-3xl pointer-events-none" />

        <div className="relative flex flex-col lg:flex-row items-start lg:items-center justify-between gap-4">
          <div className="flex items-start sm:items-center gap-3.5">
            <div className="w-12 h-12 rounded-2xl bg-brand-500 flex items-center justify-center shrink-0 shadow-brand">
              <span className="font-black text-lg text-white tracking-tight">
                Y<span className="text-ink-950">Z</span>
              </span>
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-base font-black text-white">
                  لوحة التحكم — YZ ERP
                </h3>
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 font-bold">
                  بيانات فعلية دقيقة
                </span>
              </div>
              <p className="text-xs text-cream-300 mt-1 font-medium">
                مؤشرات فورية مباشرة من قيود اليومية والمستودعات والعملاء والموردين — بدون أي أرقام وهمية
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0 w-full sm:w-auto flex-wrap">
            <input type="month" value={monthSel} onChange={e => setMonthSel(e.target.value)} className="px-2 py-1.5 rounded-lg text-xs font-bold bg-white/10 text-white border border-white/20" title="الشهر المعروض" />
            <button onClick={() => setMonthSel(monthSel ? '' : thisMonthPrefix)} className="btn-secondary btn-sm !bg-white/10 !text-white !border-white/20">{monthSel ? 'عرض كل الفترات' : 'الشهر الحالي'}</button>
            <button onClick={() => onNavigateTab('purchasing')} className="btn-secondary btn-sm flex-1 sm:flex-none !bg-white/10 !text-white !border-white/20 hover:!bg-white/20">
              + توريد خامات
            </button>
            <button onClick={() => onNavigateTab('manufacturing')} className="btn-primary btn-sm flex-1 sm:flex-none">
              + أمر تشغيل إنتاج
            </button>
            <button onClick={() => onNavigateTab('sales')} className="btn-sm flex-1 sm:flex-none inline-flex items-center justify-center gap-2 px-3 py-1.5 rounded-lg font-bold cursor-pointer transition-all active:scale-[0.98] bg-emerald-600 hover:bg-emerald-700 text-white">
              + فاتورة مبيعات
            </button>
          </div>
        </div>
      </div>

      {/* KPI groups — all real data, organized by subject so the eye can
          scan one concern at a time instead of 15 undifferentiated tiles. */}
      <div className="space-y-5">
        <KpiGroup label="المبيعات والتحصيل" dot="bg-emerald-500">
          <KpiTile
            label="مبيعات الشهر"
            value={formatEGP(salesThisMonth)}
            hint="الفواتير المرحلة خلال الشهر الحالي"
            icon={TrendingUp}
            tone="bg-emerald-50 text-emerald-600"
            barTone="bg-emerald-500"
            onClick={() => onNavigateTab('sales')}
          />
          <KpiTile
            label="إجمالي المبيعات (الفترة)"
            value={formatEGP(totalSalesAllTime)}
            hint="كل الفواتير المرحلة"
            icon={DollarSign}
            tone="bg-brand-50 text-brand-600"
            barTone="bg-brand-500"
            onClick={() => onNavigateTab('sales')}
          />
          <KpiTile
            label="المبيعات آجلة (الفترة)"
            value={formatEGP(creditSales)}
            hint="مبيعات غير مسددة بالكامل"
            icon={CreditCard}
            tone="bg-indigo-50 text-indigo-600"
            barTone="bg-indigo-500"
            onClick={() => onNavigateTab('sales')}
          />
          <KpiTile
            label="تحصيلات الشهر"
            value={formatEGP(collectionsThisMonth)}
            hint={`محلي ${formatEGP(collectionsLocalThisMonth)} + تصدير ${formatEGP(exportCollectionsEgp)}`}
            icon={CheckCircle2}
            tone="bg-teal-50 text-teal-600"
            barTone="bg-teal-500"
            onClick={() => onNavigateTab('customers')}
          />
        </KpiGroup>

        <KpiGroup label="الربحية حسب القناة" dot="bg-cyan-500">
          <KpiTile
            label="إيرادات محلية"
            value={formatEGP(revenueLocal)}
            hint={`تكلفة ${formatEGP(cogsLocal)} · إجمالي الربح ${formatEGP(grossLocal)}`}
            icon={ShoppingCart}
            tone="bg-emerald-50 text-emerald-600"
            barTone="bg-emerald-500"
            onClick={() => onNavigateTab('reports')}
          />
          <KpiTile
            label="إيرادات تصدير"
            value={formatEGP(revenueExport)}
            hint={`تكلفة ${formatEGP(cogsExport)} · إجمالي الربح ${formatEGP(grossExport)}`}
            icon={Truck}
            tone="bg-cyan-50 text-cyan-700"
            barTone="bg-cyan-500"
            onClick={() => onNavigateTab('reports')}
          />
          <KpiTile
            label="صافي الربح (الفترة)"
            value={formatEGP(netProfit)}
            hint="الإيرادات − التكلفة المباشرة − المصروفات"
            icon={DollarSign}
            tone={netProfit >= 0 ? 'bg-emerald-50 text-emerald-600' : 'bg-rose-50 text-rose-600'}
            barTone={netProfit >= 0 ? 'bg-emerald-500' : 'bg-rose-500'}
            valueTone={netProfit >= 0 ? 'text-emerald-700' : 'text-rose-700'}
            onClick={() => onNavigateTab('accounting')}
          />
        </KpiGroup>

        <KpiGroup label="الأرصدة والسيولة" dot="bg-amber-500">
          <KpiTile
            label="الخزينة"
            value={formatEGP(treasuryBalance)}
            hint="الخزينة الرئيسية النقدية (1101)"
            icon={Wallet}
            tone="bg-amber-50 text-amber-600"
            barTone="bg-amber-500"
            onClick={() => onNavigateTab('treasury')}
          />
          <KpiTile
            label="البنوك"
            value={formatEGP(bankBalancesTotal)}
            hint={usdBankCard ? `بالجنيه (1102+1103) · حساب الدولار ${formatNum(usdBankBalanceUsd)} $` : 'حسابات البنوك بالجنيه (1102+1103)'}
            icon={Landmark}
            tone="bg-blue-50 text-blue-600"
            barTone="bg-blue-500"
            onClick={() => onNavigateTab('banks')}
          />
          <KpiTile
            label="أرصدة العملاء"
            value={formatEGP(customerReceivables)}
            hint={receivablesMismatch ? `⚠ لا تطابق الأستاذ (1105+1106 = ${formatEGP(glReceivablesTotal)})` : 'مديونيات مستحقة للشركة'}
            icon={Users}
            tone="bg-amber-50 text-amber-700"
            barTone="bg-amber-500"
            onClick={() => onNavigateTab('customers')}
          />
          <KpiTile
            label="مستحقات الموردين"
            value={formatEGP(supplierPayables)}
            hint="التزامات الخامات والتعبئة"
            icon={Truck}
            tone="bg-rose-50 text-rose-600"
            barTone="bg-rose-500"
            onClick={() => onNavigateTab('suppliers')}
          />
        </KpiGroup>

        <KpiGroup label="المخزون والتنبيهات" dot="bg-violet-500">
          <KpiTile
            label="قيمة المخزون"
            value={formatEGP(inventoryValue)}
            hint={inventoryMismatch ? `⚠ لا تطابق الأستاذ (1108-1112 = ${formatEGP(glInventoryTotal)})` : 'تقييم التشغيلات بالمستودعات'}
            icon={Boxes}
            tone="bg-violet-50 text-violet-600"
            barTone="bg-violet-500"
            onClick={() => onNavigateTab('inventory')}
          />
          <KpiTile
            label="العهد القائمة"
            value={formatNum(openCustodies)}
            hint="عهد مناديب لم تُسوَّ بعد"
            icon={UserCheck}
            tone="bg-sky-50 text-sky-600"
            barTone="bg-sky-500"
            onClick={() => onNavigateTab('representatives')}
          />
          <KpiTile
            label="أصناف قاربت الانتهاء"
            value={formatNum(expiringBatches.length)}
            hint="تشغيلات تنتهي خلال 10 أيام"
            icon={AlertTriangle}
            tone={expiringBatches.length > 0 ? 'bg-rose-50 text-rose-600' : 'bg-emerald-50 text-emerald-600'}
            barTone={expiringBatches.length > 0 ? 'bg-rose-500' : 'bg-emerald-500'}
            onClick={() => onNavigateTab('inventory')}
          />
          <KpiTile
            label="أصناف وصلت لحد إعادة الطلب"
            value={formatNum(lowStockItems.length)}
            hint="الرصيد وصل للحد الأدنى المُعرّف أو أقل"
            icon={PackageX}
            tone={lowStockItems.length > 0 ? 'bg-rose-50 text-rose-600' : 'bg-emerald-50 text-emerald-600'}
            barTone={lowStockItems.length > 0 ? 'bg-rose-500' : 'bg-emerald-500'}
            onClick={() => onNavigateTab('items')}
          />
        </KpiGroup>
      </div>

      {/* Production flow strip */}
      <SectionCard
        title="دورة الإنتاج والتشغيل"
        hint="الخامات ← أمر الإنتاج ← صرف الخامات ← الإنتاج ← الجودة ← المنتجات التامة"
        icon={Factory}
      >
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
          {flowSteps.map((step, idx) => {
            const Icon = step.icon;
            return (
              <button
                key={idx}
                onClick={() => onNavigateTab(step.tab)}
                className="group relative flex flex-col items-center gap-1.5 p-3 rounded-xl bg-cream-100 border border-cream-200 hover:border-brand-300 hover:bg-brand-50/50 transition cursor-pointer"
              >
                <span className="absolute top-1.5 left-2 text-[9px] font-black text-cream-400">
                  {idx + 1}
                </span>
                <Icon className="w-5 h-5 text-brand-600 group-hover:scale-110 transition-transform" />
                <span className="text-[11px] font-bold text-ink-800 text-center leading-tight">{step.label}</span>
                <span className="text-[10px] font-mono text-cream-600 font-bold">{step.count}</span>
              </button>
            );
          })}
        </div>
      </SectionCard>

      {/* Charts row */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Monthly revenue vs COGS bars */}
        <SectionCard money title="الإيرادات مقابل التكلفة" hint="آخر 6 أشهر — من فواتير المبيعات المرحلة" icon={BarChart3} className="lg:col-span-2">
          {monthlySeries.every(m => m.revenue === 0) ? (
            <EmptyState
              title="لا توجد مبيعات مرحّلة بعد"
              hint="سيظهر الرسم البياني تلقائياً عند ترحيل فواتير المبيعات"
              icon={BarChart3}
            />
          ) : (
            <MonthlyRevenueChart data={monthlySeries} />
          )}
          {!monthlySeries.every(m => m.revenue === 0) && (
            <div className="flex items-center gap-4 mt-3 text-[11px] font-bold text-cream-700 border-t border-cream-100 pt-3">
              <span className="flex items-center gap-1.5">
                <span className="w-3 h-0.5 rounded bg-brand-500 inline-block" /> الإيرادات
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-3 h-0.5 rounded bg-amber-500 inline-block" /> التكلفة المباشرة (COGS)
              </span>
            </div>
          )}
        </SectionCard>

        {/* Inventory by warehouse */}
        <SectionCard money title="قيمة المخزون بالمستودعات" hint="من سجل التشغيلات الفعلي" icon={Boxes}>
          {warehouseSeries.length === 0 ? (
            <EmptyState
              title="لا يوجد مخزون حالياً"
              hint="ستظهر قيمة المخزون لكل مستودع عند استلام الخامات أو إنتاج التام"
              icon={Boxes}
            />
          ) : (
            <div className="space-y-3">
              {warehouseSeries.map(w => (
                <div key={w.name}>
                  <div className="flex items-center justify-between text-[11px] font-bold text-ink-800 mb-1">
                    <span className="truncate">{w.name}</span>
                    <span className="font-mono text-cream-700 shrink-0">{formatEGP(w.value)}</span>
                  </div>
                  <div className="h-2.5 rounded-full bg-cream-100 overflow-hidden">
                    <div
                      className="h-full rounded-full bg-gradient-to-l from-brand-500 to-brand-400"
                      style={{ width: `${Math.max(3, (w.value / whMax) * 100)}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </SectionCard>
      </div>

      {/* Row: expiry alerts, low-stock alerts & top products */}
      <div className="grid grid-cols-1 lg:grid-cols-4 gap-6">
        {/* 10-day expiry alerts */}
        <div className="card p-5">
          <div className="flex items-center justify-between pb-3 border-b border-cream-200">
            <div className="flex items-center gap-2.5">
              <div className={`w-9 h-9 rounded-2xl flex items-center justify-center shrink-0 ${expiringBatches.length > 0 ? 'bg-rose-50 text-rose-600' : 'bg-emerald-50 text-emerald-600'}`}>
                <AlertTriangle className="w-4 h-4" />
              </div>
              <h3 className="font-black text-ink-900 text-sm">أصناف قاربت الصلاحية (خلال {expiryThresholdDays} أيام)</h3>
            </div>
            <div className="flex items-center gap-3">
              <button
                onClick={() => onNavigateTab('reports', 'expiry_status')}
                className="text-xs font-black text-brand-600 hover:text-brand-700 cursor-pointer flex items-center gap-1"
              >
                تقرير الصلاحية <ArrowLeft className="w-3.5 h-3.5" />
              </button>
              <span className="badge-brand">{expiringBatches.length} تشغيلات</span>
            </div>
          </div>

          <div className="mt-4 space-y-2.5 max-h-72 overflow-y-auto">
            {expiringBatches.length === 0 ? (
              <EmptyState
                title="المخزون سليم — لا توجد تشغيلات قاربت على الانتهاء"
                icon={CheckCircle2}
              />
            ) : (
              expiringBatches.map(b => (
                <div key={b.id} className="p-3 rounded-xl bg-rose-50/70 border border-rose-200 text-xs flex items-center justify-between">
                  <div>
                    <div className="font-black text-rose-950">{b.itemNameAr}</div>
                    <div className="text-[11px] text-rose-700 mt-0.5 font-semibold">
                      تشغيلة: <span className="font-mono">{b.batchNumber}</span> | المستودع: {b.warehouseNameAr}
                    </div>
                  </div>
                  <div className="text-left font-mono shrink-0">
                    <span className="text-brand-700 font-black text-sm block">باقي {b.daysUntilExpiry} أيام</span>
                    <span className="text-[11px] text-cream-700 font-bold">الكمية: {b.quantity}</span>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Low-stock / reorder alerts */}
        <div className="card p-5">
          <div className="flex items-center justify-between pb-3 border-b border-cream-200">
            <div className="flex items-center gap-2.5">
              <div className={`w-9 h-9 rounded-2xl flex items-center justify-center shrink-0 ${lowStockItems.length > 0 ? 'bg-rose-50 text-rose-600' : 'bg-emerald-50 text-emerald-600'}`}>
                <PackageX className="w-4 h-4" />
              </div>
              <h3 className="font-black text-ink-900 text-sm">أصناف قرب النفاد (إعادة الطلب)</h3>
            </div>
            <div className="flex items-center gap-3">
              <button
                onClick={() => onNavigateTab('items')}
                className="text-xs font-black text-brand-600 hover:text-brand-700 cursor-pointer flex items-center gap-1"
              >
                الأصناف <ArrowLeft className="w-3.5 h-3.5" />
              </button>
              <span className="badge-brand">{lowStockItems.length} صنف</span>
            </div>
          </div>

          <div className="mt-4 space-y-2.5 max-h-72 overflow-y-auto">
            {lowStockItems.length === 0 ? (
              <EmptyState
                title="لا توجد أصناف وصلت لحد إعادة الطلب"
                icon={CheckCircle2}
              />
            ) : (
              lowStockItems.map(({ item, balance }) => (
                <div key={item.id} className="p-3 rounded-xl bg-rose-50/70 border border-rose-200 text-xs flex items-center justify-between">
                  <div className="truncate ml-2">
                    <div className="font-black text-rose-950 truncate">{item.nameAr}</div>
                    <div className="text-[11px] text-rose-700 mt-0.5 font-semibold font-mono">{item.code}</div>
                  </div>
                  <div className="text-left font-mono shrink-0">
                    <span className={`font-black text-sm block ${balance <= 0 ? 'text-rose-700' : 'text-amber-700'}`}>
                      {balance <= 0 ? 'نفد المخزون' : `الرصيد ${formatNum(balance)}`}
                    </span>
                    <span className="text-[11px] text-cream-700 font-bold">حد الطلب: {formatNum(item.minStockLevel || 0)}</span>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Best-selling products */}
        <div className="card p-5 lg:col-span-2" data-price>
          <div className="flex items-center justify-between pb-3 border-b border-cream-200">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-2xl flex items-center justify-center shrink-0 bg-brand-50 text-brand-600">
                <ShoppingCart className="w-4 h-4" />
              </div>
              <h3 className="font-black text-ink-900 text-sm">أعلى المنتجات مبيعاً (Top 5)</h3>
            </div>
            <button
              onClick={() => onNavigateTab('items')}
              className="text-xs font-black text-brand-600 hover:text-brand-700 cursor-pointer flex items-center gap-1"
            >
              عرض سجل الأصناف <ArrowLeft className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="mt-4">
            {bestSelling.length === 0 ? (
              <EmptyState
                title="لا توجد مبيعات مسجلة حتى الآن"
                hint="ستظهر إحصائيات المنتجات فور ترحيل فواتير المبيعات"
                icon={Boxes}
              />
            ) : (
              <div className="space-y-3">
                {bestSelling.map((p, idx) => (
                  <div key={idx} className="p-3 rounded-xl bg-cream-100 border border-cream-200 flex items-center justify-between text-xs">
                    <div className="flex items-center gap-2.5">
                      <span className="w-6 h-6 rounded-lg bg-brand-500 text-white font-black flex items-center justify-center text-xs shadow-brand">
                        {idx + 1}
                      </span>
                      <span className="font-bold text-ink-900">{p.nameAr}</span>
                    </div>
                    <div className="flex items-center gap-4 font-mono">
                      <span className="text-cream-700 font-semibold">{p.qty} {unitNameMap.get(p.baseUnitId || '') || 'وحدة'}</span>
                      <span className="font-black text-emerald-700">{formatEGP(p.revenue)}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* المحلل الذكي — read-only review indicators, never a verdict */}
      <SectionCard
        title="ملاحظات المحلل الذكي"
        hint="مؤشرات للمراجعة من بيانات فعلية — مش حكم إن في غلط، وممكن يكون كله سليم وله تفسير واضح"
        icon={Sparkles}
      >
        <div className="flex items-center justify-between gap-3 mb-3">
          <span className="text-[11px] font-black text-cream-700">
            {analystAi.notes.length > 0 ? `${analystAi.notes.length} مؤشر` : 'لا توجد مؤشرات حالياً'}
          </span>
          <button
            onClick={runAnalystAiNow}
            disabled={analystAi.loading || analystBaseNotes.length === 0}
            className="text-xs font-black text-brand-600 hover:text-brand-700 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer flex items-center gap-1 shrink-0"
          >
            {analystAi.loading ? 'بيحلل دلوقتي…' : 'حلل دلوقتي بالذكاء الاصطناعي'}
          </button>
        </div>

        {analystAi.summary && (
          <div className="mb-3 p-3 rounded-xl bg-brand-50/60 border border-brand-200 text-[12px] font-bold text-ink-800 leading-relaxed">
            {analystAi.summary}
          </div>
        )}

        {analystAi.notes.length === 0 ? (
          <EmptyState title="مفيش مؤشرات تستاهل مراجعة دلوقتي" icon={CheckCircle2} />
        ) : (
          <div className="space-y-2 max-h-96 overflow-y-auto">
            {analystAi.notes.slice(0, 30).map((n, i) => {
              const tab = linkTabFor(n.link);
              return (
                <div
                  key={`${n.check}-${i}`}
                  className={`p-3 rounded-xl border text-xs font-semibold flex items-start justify-between gap-3 ${SEVERITY_TONE[n.severity]}`}
                >
                  <span className="leading-relaxed">{n.text}</span>
                  {tab && (
                    <button
                      onClick={() => {
                        const docs = (n.documents && n.documents.length ? n.documents : (n.link ? [n.link] : []));
                        const ids = docs.filter(d => d.kind === (n.link?.kind || docs[0]?.kind)).map(d => d.id);
                        onNavigateTab(tab, undefined, {
                          tab,
                          kind: n.link?.kind || docs[0]?.kind || '',
                          ids,
                          label: n.text.length > 90 ? `${n.text.slice(0, 90)}…` : n.text,
                        });
                      }}
                      className="shrink-0 font-black hover:underline flex items-center gap-1"
                    >
                      فتح {ids0(n) ? `(${ids0(n)})` : ''}<ArrowLeft className="w-3 h-3" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </SectionCard>

      {/* Empty-system helper */}
      {isEmptySystem && (
        <div className="card p-5 border-brand-200 bg-brand-50/40">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-brand-500 text-white flex items-center justify-center shrink-0 shadow-brand">
              <TrendingUp className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm font-black text-ink-900">ابدأ التشغيل الفعلي</h3>
              <p className="text-xs text-cream-700 mt-0.5 font-medium">
                لا توجد فواتير أو مخزون بعد — ابدأ بتوريد الخامات ثم إنشاء أمر إنتاج، وستتحدث كل المؤشرات تلقائياً من البيانات الفعلية.
              </p>
            </div>
            <button onClick={() => onNavigateTab('purchasing')} className="btn-primary btn-sm mr-auto shrink-0 hidden sm:inline-flex">
              توريد خامات
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

/* ---------- KPI group: a small eyebrow label + colored dot above a
   row of related tiles, so the dashboard reads as organized sections
   rather than one undifferentiated wall of numbers. ---------- */
const KpiGroup: React.FC<{ label: string; dot: string; children: React.ReactNode }> = ({ label, dot, children }) => (
  <div className="space-y-2.5">
    <div className="flex items-center gap-2 px-0.5">
      <span className={`w-1.5 h-1.5 rounded-full ${dot}`} />
      <h4 className="text-[11px] font-black text-cream-700 uppercase tracking-wider">{label}</h4>
    </div>
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">{children}</div>
  </div>
);

/* ---------- KPI tile ---------- */
const KpiTile: React.FC<{
  label: string;
  value: string;
  hint: string;
  icon: React.ComponentType<{ className?: string }>;
  tone: string;
  /** Thin top accent bar color (bg-*-500), echoing the tile's tone family. */
  barTone: string;
  valueTone?: string;
  onClick?: () => void;
}> = ({ label, value, hint, icon: Icon, tone, barTone, valueTone, onClick }) => (
  <div
    className="kpi-card relative overflow-hidden"
    onClick={onClick}
    {...(/ج\.م|\$/.test(value) || /ج\.م|\$/.test(hint) ? { 'data-price': true } : {})}
  >
    <span className={`absolute inset-x-0 top-0 h-1 ${barTone}`} />
    <div className="flex items-center justify-between">
      <span className="kpi-label">{label}</span>
      <div className={`w-9 h-9 rounded-2xl flex items-center justify-center shrink-0 ${tone}`}>
        <Icon className="w-4 h-4" />
      </div>
    </div>
    <div className={`kpi-value ${valueTone || ''}`}>{value}</div>
    <div className="kpi-hint">{hint}</div>
  </div>
);
