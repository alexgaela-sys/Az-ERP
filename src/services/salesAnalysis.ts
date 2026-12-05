// salesAnalysis.ts — the two sales reports the Smart Analyst was missing:
//   1) monthly deviation (month vs month), and
//   2) customer activity / lapsed customers (who used to buy and stopped).
//
// HARD RULES (same discipline as analystChecks.ts):
//  - PURE and read-only. Every function takes an ERPDatabaseSchema snapshot and
//    returns data. Nothing here mutates erpDb, posts a journal entry or edits a
//    document. These are reports, not actors.
//  - Numbers must be auditable against the documents. Every definition below is
//    written down once and applied everywhere the number is shown (report screen,
//    analyst notes, dashboard chart) so the same month can never show two values.
//  - isTest documents (the 27-step end-to-end suite) are excluded everywhere, so
//    a test run never distorts a real report.
//
// DEFINITIONS (do not change one of these without changing all of them):
//  • Net revenue = invoice value WITHOUT VAT. totalAmountEGP INCLUDES VAT, so
//    net = totalAmountEGP − vatAmount × exchangeRate (vatAmount is in the
//    invoice's own currency; exchangeRate converts it to EGP). Discounts are
//    already deducted inside totalAmountEGP.
//  • A posted sales return reduces ITS OWN month's net revenue by
//    (totalAmount − totalVat) converted at the linked invoice's exchangeRate
//    (1 when the return has no linked invoice), and reduces that month's COGS by
//    the restock cost the posting itself recorded on the inventory movement
//    (documentType 'مرتجع مبيعات', matched by documentNumber = returnNumber).
//    An unknown cost is 0, never an assumed percentage.
//  • COGS = the invoice's own cogsTotal (actual FIFO cost at posting), never a
//    recomputed standard cost.
//  • A month with no documents still appears in the series with zeros: a gap
//    month must never silently disappear and make a later month compare against
//    an older one while calling it "the previous month".
//  • Customer activity uses posted, non-test invoices only. "Active month" = a
//    calendar month with at least one posted invoice. Average monthly sales =
//    total net sales ÷ active months (never ÷ calendar months, so a customer who
//    bought twice is not diluted to zero).
//  • A customer whose FIRST purchase is in the reference month is "new this
//    month" and is never counted as lapsed.
//  • Estimated lost sales = average monthly sales × full months since the last
//    purchase. It is an estimate and is labelled as one in the UI.

import type { SalesInvoice, SalesReturn } from '../types/erp';
import type { ERPDatabaseSchema } from './db';

const SALES_RETURN_MOVEMENT_TYPE = 'مرتجع مبيعات';

/** 'YYYY-MM' of a date string, or '' when the date is unusable. */
export function monthOf(date: string | undefined): string {
  const s = String(date || '');
  return /^\d{4}-\d{2}/.test(s) ? s.slice(0, 7) : '';
}

/** Shift a 'YYYY-MM' key by `delta` months. */
export function monthAdd(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number);
  if (!Number.isFinite(y) || !Number.isFinite(m)) return month;
  const idx = y * 12 + (m - 1) + delta;
  return `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, '0')}`;
}

/** Every month from `from` to `to` inclusive. */
export function monthRange(from: string, to: string): string[] {
  if (!from || !to || from > to) return [];
  const out: string[] = [];
  let cur = from;
  // Defensive cap: a bad date pair can never produce an unbounded loop.
  for (let guard = 0; guard < 600 && cur <= to; guard++) {
    out.push(cur);
    cur = monthAdd(cur, 1);
  }
  return out;
}

/** Net revenue in EGP of one invoice (VAT removed, discount already applied). */
export function invoiceNetRevenueEGP(inv: SalesInvoice): number {
  const gross = Number(inv.totalAmountEGP) || 0;
  const vatEgp = (Number(inv.vatAmount) || 0) * (Number(inv.exchangeRate) || 1);
  return gross - vatEgp;
}

/** Net revenue in EGP of one sales return (VAT removed), at the linked invoice's rate. */
export function returnNetRevenueEGP(db: ERPDatabaseSchema, ret: SalesReturn): number {
  const net = (Number(ret.totalAmount) || 0) - (Number(ret.totalVat) || 0);
  const linked = ret.invoiceId ? db.salesInvoices.find(i => i.id === ret.invoiceId) : undefined;
  const rate = Number(linked?.exchangeRate) || 1;
  return net * rate;
}

export interface MonthlySalesRow {
  month: string;                 // 'YYYY-MM'
  invoiceCount: number;
  returnCount: number;
  /** Net revenue after VAT and after posted returns (EGP). */
  revenueNet: number;
  /** Gross net revenue before returns (EGP) — the invoices' own net. */
  revenueGross: number;
  /** Net value of posted returns in this month (EGP, positive). */
  returnsNet: number;
  /** COGS net of the cost of goods that came back (EGP). */
  cogsNet: number;
  /** Returned goods' cost (EGP, positive). */
  returnsCost: number;
  marginPercent: number;
  /** % change vs the previous calendar month (null when it cannot be computed). */
  changePercent: number | null;
  /** Why changePercent is null, in Arabic, when it is. */
  changeUnavailableReason?: string;
  /** % change vs the average of the previous up-to-3 calendar months (null when unavailable). */
  changeVsAvg3Percent: number | null;
  /** True when the month has no documents at all (shown as zero, never hidden). */
  noActivity: boolean;
  /** True for the month that is still running today (partial data by definition). */
  partialMonth: boolean;
  /** True when a configured threshold was breached in this month. */
  flagged: boolean;
  /** One short Arabic reason per breach. */
  flagReasons: string[];
}

export interface MonthlySalesReport {
  rows: MonthlySalesRow[];
  revenueDropThresholdPercent: number;
  marginDropThresholdPoints: number;
  /** Months that actually carry documents (the only ones a trend can be judged on). */
  monthsWithData: number;
}

export interface MonthlySalesOptions {
  /** First month to include ('YYYY-MM'). Default: the first month with a document. */
  from?: string;
  /** Last month to include ('YYYY-MM'). Default: the last month with a document. */
  to?: string;
  /** Reference "today" (used to mark the running month). */
  refDate?: Date;
  /** Months newer than this are the only ones allowed to raise a flag (default 12). */
  flagWindowMonths?: number;
  revenueDropThresholdPercent?: number;
  marginDropThresholdPoints?: number;
}

/**
 * The monthly sales series: one row per calendar month across the requested
 * range, zeros included, with month-over-month and vs-3-month-average deviation.
 */
export function computeMonthlySales(db: ERPDatabaseSchema, opts: MonthlySalesOptions = {}): MonthlySalesReport {
  const revenueDropThresholdPercent = opts.revenueDropThresholdPercent ?? 15;
  const marginDropThresholdPoints = opts.marginDropThresholdPoints ?? 5;
  const flagWindowMonths = opts.flagWindowMonths ?? 12;

  interface Bucket { revenueGross: number; returnsNet: number; cogsGross: number; returnsCost: number; invoiceCount: number; returnCount: number }
  const buckets = new Map<string, Bucket>();
  const bucketOf = (m: string): Bucket => {
    let b = buckets.get(m);
    if (!b) { b = { revenueGross: 0, returnsNet: 0, cogsGross: 0, returnsCost: 0, invoiceCount: 0, returnCount: 0 }; buckets.set(m, b); }
    return b;
  };

  for (const inv of db.salesInvoices || []) {
    if (inv.status !== 'posted' || inv.isTest) continue;
    const m = monthOf(inv.date);
    if (!m) continue;
    const b = bucketOf(m);
    b.revenueGross += invoiceNetRevenueEGP(inv);
    b.cogsGross += Number(inv.cogsTotal) || 0;
    b.invoiceCount += 1;
  }

  // Restock cost per posted return, matched by the movement the posting recorded.
  const costByReturn = new Map<string, number>();
  for (const t of db.inventoryTransactions || []) {
    if (t.isTest || t.documentType !== SALES_RETURN_MOVEMENT_TYPE) continue;
    const key = String(t.documentNumber || '');
    if (!key) continue;
    costByReturn.set(key, (costByReturn.get(key) || 0) + (Number(t.totalCost) || 0));
  }

  for (const ret of db.salesReturns || []) {
    if (ret.status !== 'posted' || ret.isTest) continue;
    const m = monthOf(ret.date);
    if (!m) continue;
    const b = bucketOf(m);
    b.returnsNet += returnNetRevenueEGP(db, ret);
    b.returnsCost += costByReturn.get(String(ret.returnNumber || '')) || 0;
    b.returnCount += 1;
  }

  const dataMonths = Array.from(buckets.keys()).sort();
  const from = opts.from && monthOf(opts.from) ? monthOf(opts.from) : (dataMonths[0] || monthOf(new Date().toISOString()));
  const to = opts.to && monthOf(opts.to) ? monthOf(opts.to) : (dataMonths[dataMonths.length - 1] || from);
  const months = monthRange(from, to);

  const refMonth = monthOf((opts.refDate || new Date()).toISOString());

  const rows: MonthlySalesRow[] = months.map(m => {
    const b = buckets.get(m);
    const revenueGross = b?.revenueGross || 0;
    const returnsNet = b?.returnsNet || 0;
    const revenueNet = revenueGross - returnsNet;
    const returnsCost = b?.returnsCost || 0;
    const cogsNet = (b?.cogsGross || 0) - returnsCost;
    const marginPercent = revenueNet > 0 ? ((revenueNet - cogsNet) / revenueNet) * 100 : 0;
    return {
      month: m,
      invoiceCount: b?.invoiceCount || 0,
      returnCount: b?.returnCount || 0,
      revenueNet, revenueGross, returnsNet, cogsNet, returnsCost,
      marginPercent,
      changePercent: null,
      changeVsAvg3Percent: null,
      noActivity: !b,
      partialMonth: m === refMonth,
      flagged: false,
      flagReasons: [],
    };
  });

  // Deviation, computed on the filled series so a gap month is a real zero.
  rows.forEach((row, i) => {
    const prev = rows[i - 1];
    if (!prev) {
      row.changeUnavailableReason = 'أول شهر في السلسلة';
    } else if (prev.revenueNet === 0) {
      row.changeUnavailableReason = 'الشهر السابق بدون مبيعات';
    } else {
      row.changePercent = ((row.revenueNet - prev.revenueNet) / prev.revenueNet) * 100;
    }
    // The trailing window keeps months with no sales as real zeros: a month in
    // which nothing was sold must pull the average down, never be filtered out
    // of it (that would flatter a collapse). Leading months before the series
    // starts are not part of the range, so they cannot distort it either.
    const window = rows.slice(Math.max(0, i - 3), i);
    if (window.length > 0) {
      const avg = window.reduce((s, r) => s + r.revenueNet, 0) / window.length;
      row.changeVsAvg3Percent = avg > 0 ? ((row.revenueNet - avg) / avg) * 100 : null;
    }
  });

  // Flags: every month in the window, not only the last one.
  const flagFromIndex = Math.max(0, rows.length - 1 - flagWindowMonths);
  rows.forEach((row, i) => {
    if (i < flagFromIndex || row.noActivity) return;
    const prev = rows[i - 1];
    if (prev && prev.revenueNet > 0 && row.changePercent !== null && row.changePercent <= -revenueDropThresholdPercent) {
      row.flagReasons.push(`المبيعات نزلت ${Math.abs(row.changePercent).toFixed(0)}٪ عن ${prev.month} (الحد ${revenueDropThresholdPercent}٪)`);
    }
    if (prev && !prev.noActivity) {
      const drop = prev.marginPercent - row.marginPercent;
      if (drop >= marginDropThresholdPoints) {
        row.flagReasons.push(`الهامش نزل ${drop.toFixed(1)} نقطة عن ${prev.month} (الحد ${marginDropThresholdPoints} نقطة)`);
      }
    }
    row.flagged = row.flagReasons.length > 0;
  });

  return {
    rows,
    revenueDropThresholdPercent,
    marginDropThresholdPoints,
    monthsWithData: dataMonths.filter(m => m >= from && m <= to).length,
  };
}

export interface CustomerActivityRow {
  customerId: string;
  name: string;
  firstPurchase: string;       // 'YYYY-MM-DD'
  lastPurchase: string;        // 'YYYY-MM-DD'
  activeMonths: number;
  invoiceCount: number;
  /** Net sales over the whole history (EGP, after returns). */
  totalSales: number;
  /** Net sales inside the last 12 calendar months (EGP). */
  last12MonthsSales: number;
  /** Full calendar months since the last purchase month (0 = bought this month). */
  monthsSinceLast: number;
  daysSinceLast: number;
  avgMonthlySales: number;
  /** Estimate: average monthly sales × full months since the last purchase. */
  lostSalesEstimate: number;
  isNewThisMonth: boolean;
}

export interface CustomerActivityReport {
  refMonth: string;
  rows: CustomerActivityRow[];
  /** Bought before, nothing in the reference month, not new. Sorted by lostSalesEstimate desc. */
  lapsedThisMonth: CustomerActivityRow[];
  lapsed30: CustomerActivityRow[];
  lapsed60: CustomerActivityRow[];
  lapsed90: CustomerActivityRow[];
  newThisMonth: CustomerActivityRow[];
  /** Registered customers with no posted invoice at all. */
  neverBought: number;
  neverBoughtNames: string[];
}

/**
 * Per-customer buying activity and the lapsed-customer lists.
 * A customer is "lapsed this month" when their first purchase was before the
 * reference month and they have no posted invoice inside it.
 */
export function computeCustomerActivity(db: ERPDatabaseSchema, opts: { refDate?: Date } = {}): CustomerActivityReport {
  const refDate = opts.refDate || new Date();
  const refMonth = monthOf(refDate.toISOString());
  const refMonthStart = `${refMonth}-01`;
  const twelveMonthsAgo = `${monthAdd(refMonth, -11)}-01`;

  interface Acc { first: string; last: string; months: Set<string>; count: number; total: number; last12: number }
  const acc = new Map<string, Acc>();

  for (const inv of db.salesInvoices || []) {
    if (inv.status !== 'posted' || inv.isTest) continue;
    const date = String(inv.date || '');
    if (!date) continue;
    const net = invoiceNetRevenueEGP(inv);
    let a = acc.get(inv.customerId);
    if (!a) { a = { first: date, last: date, months: new Set(), count: 0, total: 0, last12: 0 }; acc.set(inv.customerId, a); }
    if (date < a.first) a.first = date;
    if (date > a.last) a.last = date;
    a.months.add(monthOf(date));
    a.count += 1;
    a.total += net;
    if (date >= twelveMonthsAgo) a.last12 += net;
  }
  // Returns reduce the customer's net sales in the same month they happened.
  for (const ret of db.salesReturns || []) {
    if (ret.status !== 'posted' || ret.isTest) continue;
    const a = acc.get(ret.customerId);
    if (!a) continue;
    const net = returnNetRevenueEGP(db, ret);
    a.total -= net;
    if (String(ret.date || '') >= twelveMonthsAgo) a.last12 -= net;
  }

  const rows: CustomerActivityRow[] = [];
  for (const [customerId, a] of acc) {
    const customer = db.customers.find(c => c.id === customerId);
    const lastMonth = monthOf(a.last);
    const monthsSinceLast = Math.max(0, monthIndex(refMonth) - monthIndex(lastMonth));
    const lastMs = new Date(`${a.last}T00:00:00`).getTime();
    const daysSinceLast = Number.isFinite(lastMs) ? Math.max(0, Math.floor((refDate.getTime() - lastMs) / 86400000)) : 0;
    const activeMonths = a.months.size;
    const avgMonthlySales = activeMonths > 0 ? a.total / activeMonths : 0;
    rows.push({
      customerId,
      name: customer?.name || customerId,
      firstPurchase: a.first,
      lastPurchase: a.last,
      activeMonths,
      invoiceCount: a.count,
      totalSales: a.total,
      last12MonthsSales: a.last12,
      monthsSinceLast,
      daysSinceLast,
      avgMonthlySales,
      lostSalesEstimate: avgMonthlySales * monthsSinceLast,
      isNewThisMonth: monthOf(a.first) === refMonth,
    });
  }

  const byLost = (x: CustomerActivityRow, y: CustomerActivityRow) => y.lostSalesEstimate - x.lostSalesEstimate;
  const notNew = rows.filter(r => !r.isNewThisMonth);
  const customersWithInvoice = new Set(rows.map(r => r.customerId));
  const neverBoughtRows = (db.customers || []).filter(c => !c.isTest && !customersWithInvoice.has(c.id));

  return {
    refMonth,
    rows: rows.sort(byLost),
    lapsedThisMonth: notNew.filter(r => r.lastPurchase < refMonthStart).sort(byLost),
    lapsed30: notNew.filter(r => r.daysSinceLast > 30).sort(byLost),
    lapsed60: notNew.filter(r => r.daysSinceLast > 60).sort(byLost),
    lapsed90: notNew.filter(r => r.daysSinceLast > 90).sort(byLost),
    newThisMonth: rows.filter(r => r.isNewThisMonth).sort(byLost),
    neverBought: neverBoughtRows.length,
    neverBoughtNames: neverBoughtRows.map(c => c.name),
  };
}

function monthIndex(month: string): number {
  const [y, m] = month.split('-').map(Number);
  if (!Number.isFinite(y) || !Number.isFinite(m)) return 0;
  return y * 12 + (m - 1);
}

/** Small helper shared by the report screens: Arabic month label from 'YYYY-MM'. */
export function monthLabelAr(month: string): string {
  const names = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
  const [y, m] = month.split('-').map(Number);
  if (!Number.isFinite(y) || !Number.isFinite(m) || m < 1 || m > 12) return month;
  return `${names[m - 1]} ${y}`;
}
