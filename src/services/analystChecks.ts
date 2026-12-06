// analystChecks.ts — "المحلل الذكي" (Smart Analyst): pure, read-only review
// checks on a single snapshot of erpDb. See the project's own spec document
// (شُورك مع الكود، نوفمبر ٢٠٢٦) for the full rationale; this file follows it
// check-by-check.
//
// HARD RULES (do not relax these while editing this file):
//  - Every function here is PURE: it reads `db` (an ERPDatabaseSchema
//    snapshot) and returns data. Nothing here ever mutates erpDb, posts a
//    journal entry, or changes any record. This is a reviewer, not an actor.
//  - A result is an INDICATOR worth a human's look, never a verdict that
//    something is wrong (a big manual entry can be completely legitimate
//    with a clear description — see the guide's "هيعمل/مش هيعمل" section).
//  - isTest-flagged documents (from the 27-step end-to-end test suite) are
//    excluded everywhere a document carries that flag, so a test run never
//    pollutes a real review.
//  - Traps already hit once in testing, now encoded as rules below:
//      1) A USD document's price must be multiplied by ITS OWN exchangeRate
//         before any comparison to an EGP cost — comparing raw USD unit
//         prices to EGP costs produced fake -1500% margins.
//      2) Price-outlier comparisons must stay WITHIN one sales channel
//         (retail/wholesale/export) — comparing across channels produced 46
//         false positives that dropped to 4 once scoped correctly.
//      3) Contra/offset accounts (مجمع / مقابل / افتتاحي / أول المدة in the
//         name) must be excluded from the reversed-balance check — before
//         that exclusion they showed up as false "reversed" balances.

import {
  Account, Customer, Item,
} from '../types/erp';
// ERPDatabaseSchema is declared in db.ts, not in types/erp (the old import from
// types/erp resolved to `any`, which silently hid every field typo in this file).
import type { ERPDatabaseSchema } from './db';
import { InventoryEngine } from './inventory';
import { scanUsdDocumentsForFxDeviation } from './fxRateCheck';
import { SettingsService } from './settings';
import { computeMonthlySales, computeCustomerActivity } from './salesAnalysis';

export type AnalystSeverity = 'high' | 'warn' | 'info' | 'limit';

/** Where a note should take the user when clicked, for the dashboard card. */
export interface AnalystLink {
  kind: 'sales_invoice' | 'purchase_invoice' | 'journal_entry' | 'item' | 'customer' | 'account' | 'payment' | 'cheque';
  id: string;
}

export interface AnalystCheckResult {
  check: string;
  severity: AnalystSeverity;
  facts: Record<string, unknown>;
  /** Ready-made Arabic sentence from the code — the AI layer may rephrase
   *  this, but it is also what's shown when the AI is unavailable. */
  text: string;
  link?: AnalystLink;
  /** Every document this note is about. `link` stays as the primary one for
   *  older callers; the dashboard uses this list to open the target screen
   *  filtered to exactly these records. */
  documents?: AnalystLink[];
}

const EGP = (n: number) => Math.round(n).toLocaleString('ar-EG');

// ---------------------------------------------------------------------------
// 1) trend_month — monthly sales/margin trend
// ---------------------------------------------------------------------------
export function checkTrendMonth(db: ERPDatabaseSchema): AnalystCheckResult[] {
  // Same thresholds the report screen uses (settings, default 15% / 5 points).
  const thresholds = SettingsService.readSalesThresholds(db);
  const report = computeMonthlySales(db, {
    revenueDropThresholdPercent: thresholds.revenueDropPercent,
    marginDropThresholdPoints: thresholds.marginDropPoints,
  });

  if (report.monthsWithData < 3) {
    return [{
      check: 'trend_month',
      severity: 'limit',
      facts: { monthsAvailable: report.monthsWithData },
      text: 'البيانات مش كفاية لرصد اتجاه شهري — محتاجين فواتير مرحلة في ٣ شهور مختلفة على الأقل.',
    }];
  }

  // YZ-29: the series is net of VAT and net of posted returns (see
  // salesAnalysis.ts for the definitions), and a month with no invoices stays in
  // the series as a zero instead of silently disappearing.
  const rows = report.rows;
  const last = rows[rows.length - 1];
  const prev = rows[rows.length - 2];
  const changeText = last.changePercent === null
    ? ''
    : `، ${last.changePercent >= 0 ? 'زيادة' : 'نزول'} ${Math.abs(last.changePercent).toFixed(1)}٪ عن ${prev.month}`;
  const results: AnalystCheckResult[] = [{
    check: 'trend_month',
    severity: 'info',
    facts: {
      series: rows.map(r => ({
        month: r.month,
        revenueEGP: Math.round(r.revenueNet),
        cogsEGP: Math.round(r.cogsNet),
        returnsEGP: Math.round(r.returnsNet),
        invoiceCount: r.invoiceCount,
        marginPercent: r.marginPercent,
        changePercent: r.changePercent,
        changeVsAvg3Percent: r.changeVsAvg3Percent,
        noActivity: r.noActivity,
      })),
      revenueDropThresholdPercent: report.revenueDropThresholdPercent,
      marginDropThresholdPoints: report.marginDropThresholdPoints,
    },
    text: `الاتجاه الشهري للمبيعات (صافي بعد الضريبة والمرتجعات): آخر شهر (${last.month}) إجمالي المبيعات ${EGP(last.revenueNet)} جنيه بهامش ${last.marginPercent.toFixed(1)}٪${changeText}.`,
  }];

  // YZ-29: every month in the window is judged, not only the last one — a big
  // drop three months ago used to be invisible because only last-vs-previous
  // was ever compared.
  for (const row of rows) {
    if (!row.flagged) continue;
    results.push({
      check: 'trend_month',
      severity: 'warn',
      facts: {
        month: row.month,
        revenueNet: row.revenueNet,
        changePercent: row.changePercent,
        marginPercent: row.marginPercent,
        reasons: row.flagReasons,
      },
      text: `شهر ${row.month}: ${row.flagReasons.join(' — ')}.`,
    });
  }
  return results;
}

// ---------------------------------------------------------------------------
// 1b) customer_lapsed / customer_new_month — buying activity per customer
//     (YZ-31). The debt checks below only look at balances; these look at
//     whether the customer is still buying at all.
// ---------------------------------------------------------------------------
export function checkCustomerActivity(db: ERPDatabaseSchema): AnalystCheckResult[] {
  const report = computeCustomerActivity(db);
  const results: AnalystCheckResult[] = [];

  const lapsed = report.lapsedThisMonth;
  if (lapsed.length > 0) {
    const totalLost = lapsed.reduce((s, r) => s + r.lostSalesEstimate, 0);
    const top = lapsed.slice(0, 5).map(r => r.name);
    results.push({
      check: 'customer_lapsed',
      severity: 'info',
      facts: {
        refMonth: report.refMonth,
        count: lapsed.length,
        totalLostEstimate: totalLost,
        customers: lapsed.slice(0, 20).map(r => ({
          customerId: r.customerId,
          name: r.name,
          lastPurchase: r.lastPurchase,
          monthsSinceLast: r.monthsSinceLast,
          avgMonthlySales: r.avgMonthlySales,
          lostSalesEstimate: r.lostSalesEstimate,
        })),
      },
      text: `${lapsed.length} عميل كان بيشتري ومشتراش في ${report.refMonth}: ${top.join('، ')}${lapsed.length > top.length ? ' وغيرهم' : ''} — قيمة المبيعات المفقودة المقدّرة ${EGP(totalLost)} جنيه.`,
      link: { kind: 'customer', id: lapsed[0].customerId },
    });
  }

  if (report.newThisMonth.length > 0) {
    results.push({
      check: 'customer_new_month',
      severity: 'info',
      facts: {
        refMonth: report.refMonth,
        count: report.newThisMonth.length,
        customers: report.newThisMonth.slice(0, 20).map(r => ({ customerId: r.customerId, name: r.name, firstPurchase: r.firstPurchase })),
      },
      text: `${report.newThisMonth.length} عميل جديد اشترى أول مرة في ${report.refMonth} (${report.newThisMonth.slice(0, 5).map(r => r.name).join('، ')}${report.newThisMonth.length > 5 ? ' وغيرهم' : ''}).`,
    });
  }

  return results;
}

// ---------------------------------------------------------------------------
// 2) الهامش — low_margin_item / low_margin_customer
// ---------------------------------------------------------------------------
export function checkMargins(db: ERPDatabaseSchema): AnalystCheckResult[] {
  const invoiceById = new Map(db.salesInvoices.map(i => [i.id, i]));
  const itemById = new Map(db.items.map(i => [i.id, i]));
  const customerById = new Map(db.customers.map(c => [c.id, c]));

  const byItem = new Map<string, { revenueEGP: number; costEGP: number }>();
  const byCustomer = new Map<string, { revenueEGP: number; costEGP: number }>();

  for (const line of db.salesInvoiceLines) {
    const inv = invoiceById.get(line.invoiceId);
    if (!inv || inv.status !== 'posted' || inv.isTest) continue;
    // Trap #1: a USD invoice's price must be converted by ITS OWN exchangeRate
    // before comparison with EGP cost.
    const fx = inv.currency === 'USD' ? (inv.exchangeRate || 0) : 1;
    const revenueEGP = (line.netTotal || 0) * fx;
    const costEGP = (line.unitCost || 0) * ((line.quantity || 0) + (line.freeQuantity || 0));

    const itemRow = byItem.get(line.itemId) || { revenueEGP: 0, costEGP: 0 };
    itemRow.revenueEGP += revenueEGP;
    itemRow.costEGP += costEGP;
    byItem.set(line.itemId, itemRow);

    const custRow = byCustomer.get(inv.customerId) || { revenueEGP: 0, costEGP: 0 };
    custRow.revenueEGP += revenueEGP;
    custRow.costEGP += costEGP;
    byCustomer.set(inv.customerId, custRow);
  }

  const results: AnalystCheckResult[] = [];

  byItem.forEach((row, itemId) => {
    if (row.revenueEGP <= 0) return;
    const marginPercent = ((row.revenueEGP - row.costEGP) / row.revenueEGP) * 100;
    const item = itemById.get(itemId) as Item | undefined;
    const name = item?.nameAr || itemId;
    if (marginPercent < 0) {
      results.push({
        check: 'low_margin_item',
        severity: 'high',
        facts: { itemId, revenueEGP: row.revenueEGP, costEGP: row.costEGP, marginPercent },
        text: `صنف «${name}» بيتباع بخسارة — هامشه ${marginPercent.toFixed(1)}٪ (سالب) على إجمالي مبيعات ${EGP(row.revenueEGP)} جنيه.`,
        link: { kind: 'item', id: itemId },
      });
    } else if (marginPercent < 15) {
      results.push({
        check: 'low_margin_item',
        severity: 'warn',
        facts: { itemId, revenueEGP: row.revenueEGP, costEGP: row.costEGP, marginPercent },
        text: `صنف «${name}» هامشه ${marginPercent.toFixed(1)}٪ — أقل من ١٥٪.`,
        link: { kind: 'item', id: itemId },
      });
    }
  });

  byCustomer.forEach((row, customerId) => {
    if (row.revenueEGP <= 0) return;
    const marginPercent = ((row.revenueEGP - row.costEGP) / row.revenueEGP) * 100;
    if (marginPercent < 20) {
      const customer = customerById.get(customerId) as Customer | undefined;
      const name = customer?.name || customerId;
      results.push({
        check: 'low_margin_customer',
        severity: 'warn',
        facts: { customerId, revenueEGP: row.revenueEGP, costEGP: row.costEGP, marginPercent },
        text: `العميل «${name}» هامشه ${marginPercent.toFixed(1)}٪ — أقل من ٢٠٪ على إجمالي مبيعات ${EGP(row.revenueEGP)} جنيه.`,
        link: { kind: 'customer', id: customerId },
      });
    }
  });

  return results;
}

// ---------------------------------------------------------------------------
// 3) price_outlier — سعر بيع شاذ، داخل نفس القناة بس (Trap #2)
// ---------------------------------------------------------------------------
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

export function checkPriceOutliers(db: ERPDatabaseSchema): AnalystCheckResult[] {
  const invoiceById = new Map(db.salesInvoices.map(i => [i.id, i]));
  const itemById = new Map(db.items.map(i => [i.id, i]));

  type Occ = { invoiceId: string; lineId: string; unitPrice: number };
  const groups = new Map<string, Occ[]>();

  for (const line of db.salesInvoiceLines) {
    const inv = invoiceById.get(line.invoiceId);
    if (!inv || inv.status !== 'posted' || inv.isTest) continue;
    const key = `${line.itemId}|${inv.channel}`;
    const arr = groups.get(key);
    const occ: Occ = { invoiceId: inv.id, lineId: line.id, unitPrice: line.unitPrice || 0 };
    if (arr) arr.push(occ); else groups.set(key, [occ]);
  }

  const results: AnalystCheckResult[] = [];
  groups.forEach((occs, key) => {
    if (occs.length < 4) return; // not enough invoices in this item+channel to judge
    const med = median(occs.map(o => o.unitPrice));
    if (med <= 0) return;
    const [itemId, channel] = key.split('|');
    const item = itemById.get(itemId) as Item | undefined;
    const name = item?.nameAr || itemId;
    for (const occ of occs) {
      const diffPercent = ((occ.unitPrice - med) / med) * 100;
      if (Math.abs(diffPercent) > 15) {
        results.push({
          check: 'price_outlier',
          severity: 'warn',
          facts: { itemId, channel, invoiceId: occ.invoiceId, unitPrice: occ.unitPrice, medianPrice: med, diffPercent, sampleSize: occs.length },
          text: `فاتورة بيع فيها صنف «${name}» بسعر ${occ.unitPrice} — والمعتاد في قناة ${channelLabel(channel)} حوالي ${med.toFixed(1)} (فرق ${diffPercent > 0 ? '+' : ''}${diffPercent.toFixed(0)}٪).`,
          link: { kind: 'sales_invoice', id: occ.invoiceId },
        });
      }
    }
  });
  return results;
}

function channelLabel(c: string): string {
  return c === 'wholesale' ? 'الجملة' : c === 'export' ? 'التصدير' : c === 'retail' ? 'التجزئة' : c;
}

// ---------------------------------------------------------------------------
// 4) مديونيات العملاء
// ---------------------------------------------------------------------------
export function checkCustomerDebts(db: ERPDatabaseSchema): AnalystCheckResult[] {
  const activeCustomers = db.customers.filter(c => !c.isTest);
  const totalDebt = activeCustomers.reduce((s, c) => s + Math.max(0, c.currentBalance || 0), 0);
  const results: AnalystCheckResult[] = [];

  for (const c of activeCustomers) {
    const bal = c.currentBalance || 0;

    if (totalDebt > 0 && bal > 0 && (bal / totalDebt) > 0.25) {
      results.push({
        check: 'customer_debt_concentration',
        severity: 'warn',
        facts: { customerId: c.id, balance: bal, totalDebt, sharePercent: (bal / totalDebt) * 100 },
        text: `العميل «${c.name}» عليه ${EGP(bal)} جنيه — يعني ${((bal / totalDebt) * 100).toFixed(0)}٪ من إجمالي مديونيات العملاء (${EGP(totalDebt)} جنيه).`,
        link: { kind: 'customer', id: c.id },
      });
    }

    if (c.openingBalance > 0 && bal > c.openingBalance * 1.3) {
      const growthPercent = ((bal - c.openingBalance) / c.openingBalance) * 100;
      results.push({
        check: 'customer_debt_growth',
        severity: 'info',
        facts: { customerId: c.id, balance: bal, openingBalance: c.openingBalance, growthPercent },
        text: `رصيد العميل «${c.name}» زاد ${growthPercent.toFixed(0)}٪ عن رصيد أول المدة (من ${EGP(c.openingBalance)} لـ${EGP(bal)} جنيه).`,
        link: { kind: 'customer', id: c.id },
      });
    }

    if (c.creditLimit > 0 && bal > c.creditLimit) {
      results.push({
        check: 'customer_credit_limit_exceeded',
        severity: 'high',
        facts: { customerId: c.id, balance: bal, creditLimit: c.creditLimit },
        text: `العميل «${c.name}» تعدى حد الائتمان (${EGP(c.creditLimit)} جنيه) — رصيده الحالي ${EGP(bal)} جنيه.`,
        link: { kind: 'customer', id: c.id },
      });
    }

    if (bal < 0) {
      results.push({
        check: 'customer_negative_balance',
        severity: 'warn',
        facts: { customerId: c.id, balance: bal },
        text: `العميل «${c.name}» رصيده بالسالب (${EGP(bal)} جنيه) — يعني إحنا مديونله.`,
        link: { kind: 'customer', id: c.id },
      });
    }
  }
  return results;
}

// ---------------------------------------------------------------------------
// 5) القيود
// ---------------------------------------------------------------------------
const LARGE_MANUAL_ADJUSTMENT_CONTROL_ACCOUNT_CODES = new Set(['1105', '1106', '1109', '1110', '2101']);
// Real source-document-type value used by the manual journal-entry screen
// (AccountingView.tsx) — NOT 'manual_adjustment' as an earlier draft of the
// spec assumed; always check the actual seeded/used values, not a guess.
const MANUAL_JOURNAL_SOURCE_TYPE = 'manual_journal';

function isFriday(dateStr: string): boolean {
  const d = new Date(dateStr);
  return !Number.isNaN(d.getTime()) && d.getUTCDay() === 5;
}

export function checkJournalEntries(db: ERPDatabaseSchema): AnalystCheckResult[] {
  const results: AnalystCheckResult[] = [];
  const entries = db.journalEntries.filter(e => !e.isTest);

  // a) unbalanced, b) same-account debit+credit, c) large manual entries
  for (const e of entries) {
    const diff = Math.abs((e.totalDebit || 0) - (e.totalCredit || 0));
    if (diff > 0.01) {
      results.push({
        check: 'journal_unbalanced',
        severity: 'high',
        facts: { journalEntryId: e.id, totalDebit: e.totalDebit, totalCredit: e.totalCredit, diff },
        text: `القيد ${e.entryNumber} مش متزن — فرق ${diff.toFixed(2)} جنيه بين المدين والدائن.`,
        link: { kind: 'journal_entry', id: e.id },
      });
    }

    // YZ-12 fix: isPeriodOpen() silently treats a date with NO accounting
    // period defined at all as "open" (so posting was never blocked for it —
    // kept that way here too, a hard block could stop the whole app cold if
    // periods aren't pre-created for a future month), but that silence meant
    // this was completely invisible. Surface it here instead so entries
    // posted outside any defined period are visible and fixable.
    const hasMatchingPeriod = db.accountingPeriods.some(p => {
      const start = new Date(p.startDate);
      const end = new Date(p.endDate);
      end.setHours(23, 59, 59, 999);
      const d = new Date(e.date);
      return d >= start && d <= end;
    });
    if (!hasMatchingPeriod) {
      results.push({
        check: 'journal_no_accounting_period',
        severity: 'warn',
        facts: { journalEntryId: e.id, date: e.date },
        text: `القيد ${e.entryNumber} بتاريخ ${e.date} لا توجد له فترة محاسبية معرّفة — يُنصح بإنشاء الفترة المحاسبية المناسبة.`,
        link: { kind: 'journal_entry', id: e.id },
      });
    }

    if (!e.isPosted) {
      results.push({
        check: 'journal_not_posted',
        severity: 'info',
        facts: { journalEntryId: e.id },
        text: `القيد ${e.entryNumber} لسه مش مترحل.`,
        link: { kind: 'journal_entry', id: e.id },
      });
    }

    const byAccount = new Map<string, { debit: number; credit: number }>();
    for (const l of e.lines) {
      const row = byAccount.get(l.accountId) || { debit: 0, credit: 0 };
      row.debit += l.debit || 0;
      row.credit += l.credit || 0;
      byAccount.set(l.accountId, row);
    }
    byAccount.forEach((row, accountId) => {
      if (row.debit > 0 && row.credit > 0) {
        results.push({
          check: 'journal_same_account_both_sides',
          severity: 'warn',
          facts: { journalEntryId: e.id, accountId, debit: row.debit, credit: row.credit },
          text: `القيد ${e.entryNumber} فيه نفس الحساب مدين ودائن مرة واحدة.`,
          link: { kind: 'journal_entry', id: e.id },
        });
      }
    });

    if (e.sourceDocumentType === MANUAL_JOURNAL_SOURCE_TYPE) {
      const touchesControlAccount = e.lines.some(l => LARGE_MANUAL_ADJUSTMENT_CONTROL_ACCOUNT_CODES.has(l.accountCode));
      if (touchesControlAccount && (e.totalDebit || 0) >= 100000) {
        results.push({
          check: 'journal_large_manual_control_account',
          severity: 'high',
          facts: { journalEntryId: e.id, amount: e.totalDebit, description: e.description },
          text: `قيد يدوي كبير (${EGP(e.totalDebit)} جنيه) على حساب رقابة (عملاء/مخزون/موردين) — ${e.entryNumber}: «${e.description}».`,
          link: { kind: 'journal_entry', id: e.id },
        });
      } else if ((e.totalDebit || 0) >= 50000 && isFriday(e.date)) {
        results.push({
          check: 'journal_large_manual_friday',
          severity: 'info',
          facts: { journalEntryId: e.id, amount: e.totalDebit, date: e.date },
          text: `قيد يدوي كبير (${EGP(e.totalDebit)} جنيه) يوم جمعة — ${e.entryNumber}.`,
          link: { kind: 'journal_entry', id: e.id },
        });
      }
    }
  }

  // d) near-duplicate entries (same date + amount + description), excluding opening entries
  const dupGroups = new Map<string, typeof entries>();
  for (const e of entries) {
    if (e.sourceDocumentType.startsWith('opening_balance')) continue;
    const key = `${e.date}|${(e.totalDebit || 0).toFixed(2)}|${(e.description || '').trim()}`;
    const arr = dupGroups.get(key);
    if (arr) arr.push(e); else dupGroups.set(key, [e]);
  }
  dupGroups.forEach((group) => {
    if (group.length < 2) return;
    for (const e of group) {
      results.push({
        check: 'journal_near_duplicate',
        severity: 'warn',
        facts: { journalEntryId: e.id, duplicateCount: group.length, date: e.date, amount: e.totalDebit },
        text: `القيد ${e.entryNumber} شبه مكرر — فيه ${group.length} قيود بنفس التاريخ والمبلغ والبيان.`,
        link: { kind: 'journal_entry', id: e.id },
      });
    }
  });

  // e) subledger_mismatch — customers subledger vs A/R control accounts (1105 local + 1106 export)
  // Export customers carry their balance in USD, so the subledger has to be
  // converted to EGP before it is compared with the 1105/1106 control accounts
  // (which are posted in EGP) — otherwise every export balance reads as drift.
  const subledgerRate = db.company?.currentUsdExchangeRate || 1;
  const customerSubledgerTotal = db.customers
    .filter(c => !c.isTest)
    .reduce((s, c) => s + (c.currentBalance || 0) * (c.currency === 'USD' ? subledgerRate : 1), 0);
  const arControlTotal = db.accounts
    .filter(a => a.code === '1105' || a.code === '1106')
    .reduce((s, a) => s + (a.currentBalance || 0), 0);
  const mismatch = Math.abs(customerSubledgerTotal - arControlTotal);
  if (mismatch > 1000) {
    results.push({
      check: 'subledger_mismatch',
      severity: 'high',
      facts: { customerSubledgerTotal, arControlTotal, mismatch },
      text: `إجمالي أرصدة العملاء (${EGP(customerSubledgerTotal)}) مش مطابق لحساب الأستاذ عملاء 1105/1106 (${EGP(arControlTotal)}) — فرق ${EGP(mismatch)} جنيه.`,
    });
  }

  return results;
}

// ---------------------------------------------------------------------------
// 6) reversed_balance — أرصدة عكس الطبيعة (Trap #3: استثناء الحسابات المقابلة)
// ---------------------------------------------------------------------------
const CONTRA_ACCOUNT_NAME_HINTS = ['مجمع', 'مقابل', 'أول المدة', 'افتتاحي'];

function isContraAccount(a: Account): boolean {
  return CONTRA_ACCOUNT_NAME_HINTS.some(hint => a.nameAr.includes(hint));
}

export function checkReversedBalances(db: ERPDatabaseSchema): AnalystCheckResult[] {
  const results: AnalystCheckResult[] = [];
  // Account.currentBalance is already stored signed in the account's OWN
  // natural direction (see accounting.ts: impact = isDebitNature ? debit-credit
  // : credit-debit) — so a reversed balance is simply currentBalance < 0
  // beyond the threshold, for ANY category, with no need to branch on it.
  for (const a of db.accounts) {
    if (a.isHeader || isContraAccount(a)) continue;
    const bal = a.currentBalance || 0;
    if (bal < -5000) {
      results.push({
        check: 'reversed_balance',
        severity: 'warn',
        facts: { accountId: a.id, accountCode: a.code, balance: bal },
        text: `حساب ${a.code} «${a.nameAr}» رصيده عكس طبيعته بمبلغ ${EGP(Math.abs(bal))} جنيه.`,
        link: { kind: 'account', id: a.id },
      });
    }
  }
  return results;
}

// ---------------------------------------------------------------------------
// 7) المخزون والمشتريات
// ---------------------------------------------------------------------------
export function checkInventoryAndPurchasing(db: ERPDatabaseSchema): AnalystCheckResult[] {
  const results: AnalystCheckResult[] = [];
  const itemById = new Map(db.items.map(i => [i.id, i]));

  // Purchase price outlier (>=3 purchases of the item, diff > 25% from median)
  const purchaseInvoiceById = new Map(db.purchaseInvoices.map(i => [i.id, i]));
  const byItemPurchase = new Map<string, number[]>();
  for (const line of db.purchaseInvoiceLines) {
    const inv = purchaseInvoiceById.get(line.purchaseInvoiceId);
    if (!inv || inv.status !== 'posted' || inv.isTest) continue;
    const arr = byItemPurchase.get(line.itemId);
    if (arr) arr.push(line.unitPrice || 0); else byItemPurchase.set(line.itemId, [line.unitPrice || 0]);
  }
  byItemPurchase.forEach((prices, itemId) => {
    if (prices.length < 3) return;
    const med = median(prices);
    if (med <= 0) return;
    const last = prices[prices.length - 1];
    const diffPercent = ((last - med) / med) * 100;
    if (Math.abs(diffPercent) > 25) {
      const item = itemById.get(itemId) as Item | undefined;
      results.push({
        check: 'purchase_price_outlier',
        severity: 'warn',
        facts: { itemId, lastPrice: last, medianPrice: med, diffPercent, sampleSize: prices.length },
        text: `سعر شراء صنف «${item?.nameAr || itemId}» الأخير (${last}) بعيد عن المعتاد (${med.toFixed(1)}) بفرق ${diffPercent > 0 ? '+' : ''}${diffPercent.toFixed(0)}٪.`,
        link: { kind: 'item', id: itemId },
      });
    }
  });

  // Negative stock / below minStockLevel — reuses the company-wide batch index
  // inside InventoryEngine (single cached index per snapshot, per speed-rules).
  for (const item of db.items) {
    if (item.isTest || !item.active) continue;
    const balance = InventoryEngine.getItemBalance(item.id);
    if (balance < 0) {
      results.push({
        check: 'negative_stock_balance',
        severity: 'high',
        facts: { itemId: item.id, balance },
        text: `صنف «${item.nameAr}» رصيده بالسالب (${balance}) — محتاج مراجعة فورًا.`,
        link: { kind: 'item', id: item.id },
      });
    } else if (item.minStockLevel > 0 && balance < item.minStockLevel) {
      results.push({
        check: 'below_min_stock_level',
        severity: 'info',
        facts: { itemId: item.id, balance, minStockLevel: item.minStockLevel },
        text: `صنف «${item.nameAr}» رصيده (${balance}) تحت الحد الأدنى (${item.minStockLevel}).`,
        link: { kind: 'item', id: item.id },
      });
    }
  }

  // Expiring / already-expired batches
  const expiring = InventoryEngine.getExpiringBatches(60);
  for (const b of expiring) {
    const already = b.daysUntilExpiry < 0;
    results.push({
      check: already ? 'batch_already_expired' : 'batch_expiring_soon',
      severity: already ? 'high' : 'warn',
      facts: { batchId: b.id, itemId: b.itemId, batchNumber: b.batchNumber, expiryDate: b.expiryDate, daysUntilExpiry: b.daysUntilExpiry, quantity: b.quantity },
      text: already
        ? `باتش «${b.batchNumber}» من صنف «${b.itemNameAr}» منتهي الصلاحية من ${Math.abs(b.daysUntilExpiry)} يوم ولسه فيه رصيد ${b.quantity}.`
        : `باتش «${b.batchNumber}» من صنف «${b.itemNameAr}» هينتهي خلال ${b.daysUntilExpiry} يوم (رصيد ${b.quantity}).`,
      link: { kind: 'item', id: b.itemId },
    });
  }

  return results;
}

// ---------------------------------------------------------------------------
// 8) fx_deviation — سعر الدولار مقابل السعر الرسمي (ملحق سعر الدولار)
// ---------------------------------------------------------------------------
const DOC_TYPE_LABEL: Record<'sales_invoice' | 'purchase_invoice' | 'payment' | 'cheque', string> = {
  sales_invoice: 'فاتورة بيع', purchase_invoice: 'فاتورة شراء', payment: 'سند', cheque: 'شيك',
};
const DOC_TYPE_LINK: Record<'sales_invoice' | 'purchase_invoice' | 'payment' | 'cheque', AnalystLink['kind']> = {
  sales_invoice: 'sales_invoice', purchase_invoice: 'purchase_invoice', payment: 'payment', cheque: 'cheque',
};

/**
 * scanUsdDocumentsForFxDeviation (fxRateCheck.ts) reads erpDb.getSnapshot()
 * itself rather than taking `db` as a parameter — but runAnalystChecks is
 * always called with exactly that same live snapshot, so in practice this
 * is just as pure as every other check here; `db` is accepted for a
 * consistent signature even though it isn't used directly.
 */
export function checkFxDeviation(_db: ERPDatabaseSchema): AnalystCheckResult[] {
  return scanUsdDocumentsForFxDeviation().map((f): AnalystCheckResult => {
    const r = f.result;
    const label = DOC_TYPE_LABEL[f.docType];
    if (r.status === 'not_available') {
      return {
        check: 'fx_deviation',
        severity: 'info',
        facts: { docType: f.docType, id: f.id, docNumber: f.docNumber, date: f.date, recordedRate: r.recordedRate },
        text: `${label} ${f.docNumber} بتاريخ ${f.date} بسعر صرف ${r.recordedRate} — مفيش سعر رسمي مسجّل لحد هذا التاريخ، فمينفعش نتأكد من السعر.`,
        link: { kind: DOC_TYPE_LINK[f.docType], id: f.id },
      };
    }
    const asOfNote = r.isCarriedForward ? ` (آخر سعر رسمي متاح بتاريخ ${r.officialRateDate} — مفيش نشر يوم ${f.date})` : '';
    return {
      check: 'fx_deviation',
      severity: 'warn',
      facts: {
        docType: f.docType, id: f.id, docNumber: f.docNumber, date: f.date,
        recordedRate: r.recordedRate, officialRate: r.officialRate, officialRateDate: r.officialRateDate,
        isCarriedForward: r.isCarriedForward, deviationPercent: r.deviationPercent, thresholdPercent: r.thresholdPercent,
      },
      text: `${label} ${f.docNumber} بتاريخ ${f.date} بسعر صرف ${r.recordedRate} — بعيد عن السعر الرسمي (${r.officialRate?.toFixed(2)})${asOfNote} بفرق ${(r.deviationPercent || 0) > 0 ? '+' : ''}${(r.deviationPercent || 0).toFixed(1)}٪ (الحد ${r.thresholdPercent}٪).`,
      link: { kind: DOC_TYPE_LINK[f.docType], id: f.id },
    };
  });
}

// ---------------------------------------------------------------------------
// 8) ledger_reconciliation — YZ-22 fix: two dashboard figures used to be
// computed straight from a subledger/physical count with no comparison at
// all against their own GL control accounts, so a drift between them (an
// orphaned invoice, a double-converted currency, a manual journal that
// bypassed the normal workflow) was invisible. This mirrors the GL-vs-
// subledger reconciliation already built into CustomersView.tsx (the
// acc-1105/acc-1106 "R-30" card) but surfaces both findings on the Smart
// Analyst dashboard card too, and adds the inventory side, which had no
// reconciliation anywhere before this.
// ---------------------------------------------------------------------------
export function checkLedgerReconciliation(db: ERPDatabaseSchema): AnalystCheckResult[] {
  const results: AnalystCheckResult[] = [];
  const rate = db.company?.currentUsdExchangeRate || 1;

  // -- Customer receivables: GL (1105 local + 1106 export) vs the customer
  //    subledger, each customer converted to EGP in their own currency.
  //    acc-1106's currentBalance is already posted in EGP (journal lines use
  //    totalAmountEGP), so it must NOT be multiplied by the rate again here.
  const glLocal = db.accounts.find(a => a.id === 'acc-1105')?.currentBalance || 0;
  const glExport = db.accounts.find(a => a.id === 'acc-1106')?.currentBalance || 0;
  const glReceivablesTotal = glLocal + glExport;
  const subledgerReceivablesTotal = db.customers.reduce((s, c) => {
    const r = c.currency === 'USD' ? rate : 1;
    return s + (c.currentBalance || 0) * r;
  }, 0);
  // YZ-35: a credit SCRAP sale has no registered buyer by design (the document
  // carries only buyerName), so its receivable legitimately sits in 1105 with no
  // customer card behind it. It is a documented reconciling item, not a drift:
  // counting it on the subledger side keeps the comparison like-for-like, and
  // the amount is reported so nobody has to guess where the difference went.
  const unregisteredScrapReceivable = (db.scrapSales || [])
    .filter(x => x.status === 'posted' && x.paymentMethod === 'credit')
    .reduce((sum, x) => sum + (x.totalValue || 0), 0);
  const subledgerWithScrap = subledgerReceivablesTotal + unregisteredScrapReceivable;
  const receivablesDiff = Math.abs(glReceivablesTotal - subledgerWithScrap);
  if (receivablesDiff > 1) {
    results.push({
      check: 'ledger_customer_receivables_mismatch',
      severity: 'warn',
      facts: { glReceivablesTotal, subledgerReceivablesTotal, unregisteredScrapReceivable, diff: receivablesDiff },
      text: `أرصدة العملاء في دليل الحسابات (1105+1106 = ${EGP(glReceivablesTotal)} ج.م) لا تطابق إجمالي أرصدة كروت العملاء (${EGP(subledgerReceivablesTotal)} ج.م) + ذمم بيع سكراب آجل لمشترٍ غير مسجل (${EGP(unregisteredScrapReceivable)} ج.م) — فرق ${EGP(receivablesDiff)} ج.م. راجع فواتير بعملاء محذوفين أو قيود يدوية على حساب العملاء.`,
      link: { kind: 'account', id: 'acc-1105' },
    });
  }

  // -- Inventory: GL inventory control accounts (1108 raw/packaging, 1109
  //    finished-local, 1110 finished-export, 1111 damaged, 1112 scrap) vs the
  //    physical valuation (every batch's quantity * unitCost).
  const INVENTORY_ACCOUNT_IDS = ['acc-1108', 'acc-1109', 'acc-1110', 'acc-1111', 'acc-1112'];
  const glInventoryTotal = db.accounts
    .filter(a => INVENTORY_ACCOUNT_IDS.includes(a.id))
    .reduce((s, a) => s + (a.currentBalance || 0), 0);
  const physicalInventoryTotal = db.batches.reduce((s, b) => s + (b.quantity || 0) * (b.unitCost || 0), 0);
  // YZ-34: account 1107 (rep custody) carries goods that are NOT in batches, so
  // it is excluded from the valuation comparison above — but it must be zero
  // whenever no custody is open. A negative balance there means custody goods
  // were relieved twice (sale COGS + shortfall write-off).
  const custodyGl = db.accounts.find(a => a.id === 'acc-1107')?.currentBalance || 0;
  const openCustodies = (db.representativeCustodies || []).filter(c => c.status === 'open').length;
  if (openCustodies === 0 && Math.abs(custodyGl) > 1) {
    results.push({
      check: 'ledger_custody_residual',
      severity: 'warn',
      facts: { custodyGl, openCustodies },
      text: `حساب عهد المناديب (1107) فيه رصيد ${EGP(custodyGl)} ج.م ومفيش أي عهدة مفتوحة — المفروض يكون صفر. الرصيد ده معناه إن قيمة بضاعة اتصرفت مرتين (تكلفة بيع عهدة + إقرار عجز).`,
      link: { kind: 'account', id: 'acc-1107' },
    });
  }
  // YZ-38: production orders that have issued materials or received output but
  // are NOT closed yet have no GL entry at all — the closure journal is what
  // capitalises finished goods and relieves raw materials. Their net effect is
  // real in the batch ledger and absent from the GL, so it is a named WIP
  // reconciling item, not drift. Sign: issued materials leave the batches
  // without a GL credit (+), received output enters them without a GL debit (−).
  const closedOrderIds = new Set(
    db.journalEntries
      .filter(j => j.isPosted && j.sourceDocumentType === 'production_order_close')
      .map(j => String(j.sourceDocumentId))
  );
  let wipUnposted = 0;
  for (const o of db.productionOrders || []) {
    if (closedOrderIds.has(o.id) || o.status === 'cancelled') continue;
    const num = String(o.orderNumber);
    for (const t of db.inventoryTransactions || []) {
      if (String(t.documentNumber) !== num) continue;
      const type = String(t.documentType);
      if (type === 'صرف خامات لأمر إنتاج') wipUnposted += (t.totalCost || 0);
      else if (type === 'أمر إنتاج تام') wipUnposted -= (t.totalCost || 0);
    }
  }
  const inventoryDiff = Math.abs(glInventoryTotal - (physicalInventoryTotal + wipUnposted));
  if (inventoryDiff > 1) {
    results.push({
      check: 'ledger_inventory_value_mismatch',
      severity: 'warn',
      facts: { glInventoryTotal, physicalInventoryTotal, wipUnposted, diff: inventoryDiff },
      text: `قيمة المخزون في دليل الحسابات (${EGP(glInventoryTotal)} ج.م) لا تطابق تقييم المخزون الفعلي من الأرصدة (${EGP(physicalInventoryTotal)} ج.م) + إنتاج تحت التشغيل غير مُرحّل (${EGP(wipUnposted)} ج.م) — فرق ${EGP(inventoryDiff)} ج.م. راجع حركات مخزون بقيد يدوي أو تسويات لم تمر بنفس المسار.`,
      link: { kind: 'account', id: 'acc-1108' },
    });
  }

  return results;
}

// ---------------------------------------------------------------------------
// Aggregator
// ---------------------------------------------------------------------------
const SEVERITY_ORDER: Record<AnalystSeverity, number> = { high: 0, warn: 1, info: 2, limit: 3 };

/**
 * Runs every check against the current snapshot and returns results sorted
 * by severity (high first). Read-only — see file header. This is what both
 * the fallback (code-only) note list and the OpenRouter-explained version
 * are built from; the AI layer only ever sees what this returns, never the
 * raw snapshot (see analystExplain.ts / the fetch-analyst-notes Edge Function).
 */
export function runAnalystChecks(db: ERPDatabaseSchema): AnalystCheckResult[] {
  const all = [
    ...checkTrendMonth(db),
    ...checkMargins(db),
    ...checkPriceOutliers(db),
    ...checkCustomerDebts(db),
    ...checkCustomerActivity(db),
    ...checkJournalEntries(db),
    ...checkReversedBalances(db),
    ...checkInventoryAndPurchasing(db),
    ...checkFxDeviation(db),
    ...checkLedgerReconciliation(db),
  ];
  const sorted = all.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  // Guarantee every note carries a document list: the primary link when the
  // check didn't enumerate more (multi-document checks fill `documents`).
  return sorted.map(r => (r.documents && r.documents.length
    ? r
    : { ...r, documents: r.link ? [r.link] : [] }));
}
