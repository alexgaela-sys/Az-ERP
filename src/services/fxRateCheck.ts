// FxRateCheckService — smart-analyst exchange-rate addendum.
//
// Pure, read-only functions: given a USD document's recorded exchangeRate
// and date, compare it against the official CBE rate for that exact date
// (erpDb.getSnapshot().fxRates, populated by fxRateSync.ts from the
// server-managed public.fx_rates table — see services/cloud/offlineCache.ts
// for the same "server is the only writer" pattern applied elsewhere).
// Nothing here writes, posts, or changes anything; this only classifies
// what is already recorded, the same way the smart-analyst checks described
// in the master guide are meant to: an indicator worth a human's review,
// never a verdict that something is wrong.
//
// Rules (explicitly set by the business owner, not a judgment call made
// here):
//  - Frankfurter's CBE series is a single published rate — effectively the
//    buy/sell midpoint, not literal separate buy/sell quotes — so a
//    document's rate sitting a little off it is completely normal and
//    expected, not a sign of anything.
//  - Deviations under a small floor (default 1%, adjustable from Settings —
//    SettingsService.get/setFxNeverFlagBelowPercent) are NEVER flagged
//    regardless of the main threshold: that is normal buy/sell spread
//    noise, not something worth a human's time.
//  - The flagging threshold itself (default 3%) is adjustable from Settings
//    (SettingsService.get/setFxDeviationThresholdPercent).
//  - CBE doesn't publish a rate on weekends/holidays. A document dated on
//    such a day is compared against the LAST AVAILABLE rate on or before
//    its date ("سعر آخر يوم عمل") rather than being reported unresolved —
//    this is reported back as `isCarriedForward` + `officialRateDate` so
//    the caller can say so. Only when NO rate exists on or before the
//    document's date at all is the result 'not_available' — this is NEVER
//    silently treated as 'ok'. Conflating "we don't know" with "it's fine"
//    is exactly the kind of false confidence this feature exists to avoid.

import { erpDb } from './db';
import { SettingsService } from './settings';
import {
  Cheque, FxRate, Payment, PurchaseInvoice, SalesInvoice,
} from '../types/erp';

export type FxDeviationStatus = 'ok' | 'flagged' | 'not_available' | 'not_applicable';

export interface FxDeviationResult {
  status: FxDeviationStatus;
  /** The document's own recorded rate (EGP per 1 USD). */
  recordedRate: number;
  /** The official CBE rate used for the comparison, or null if status is
   *  'not_available' (no row in fxRates on or before the document's date)
   *  or 'not_applicable' (not a USD document / no recorded rate to compare). */
  officialRate: number | null;
  /** The date the officialRate actually applies to. Equal to the document's
   *  own date unless `isCarriedForward` is true. Null alongside officialRate. */
  officialRateDate: string | null;
  /** True when officialRateDate is EARLIER than the document's date — i.e.
   *  CBE published nothing for the document's own date (weekend/holiday)
   *  and this is the last available business-day rate instead. */
  isCarriedForward: boolean;
  /** Signed % deviation of recordedRate from officialRate — positive means
   *  the document's rate is ABOVE the official rate. Null when there is
   *  nothing to compare (see officialRate). */
  deviationPercent: number | null;
  /** The main flagging threshold actually used for this check (so callers /
   *  the analyst explanation layer can state it without a second lookup). */
  thresholdPercent: number;
}

interface SortedRateIndex {
  /** The exact fxRates array reference this index was built from — rebuilt
   *  only when the snapshot's array identity changes (speed-rules.md: build
   *  once per snapshot, never per document). */
  sourceRef: FxRate[];
  datesAscending: string[];
  byDate: Map<string, FxRate>;
}

export class FxRateCheckService {
  private static cachedIndex: SortedRateIndex | null = null;

  private static getIndex(): SortedRateIndex {
    const db = erpDb.getSnapshot();
    if (this.cachedIndex && this.cachedIndex.sourceRef === db.fxRates) return this.cachedIndex;
    const byDate = new Map(db.fxRates.map(r => [r.date, r]));
    const datesAscending = Array.from(byDate.keys()).sort();
    const index: SortedRateIndex = { sourceRef: db.fxRates, datesAscending, byDate };
    this.cachedIndex = index;
    return index;
  }

  /**
   * The official CBE rate to use for a given calendar date: an exact match
   * if one is cached, otherwise the latest date ON OR BEFORE it (binary
   * search over the sorted date index) — never a date AFTER it. Returns
   * null only when no rate at all is cached on or before that date.
   */
  public static getOfficialRateForDate(date: string): { rate: number; asOfDate: string; isCarriedForward: boolean } | null {
    const { datesAscending, byDate } = this.getIndex();
    const exact = byDate.get(date);
    if (exact) return { rate: exact.rate, asOfDate: exact.date, isCarriedForward: false };

    // Binary search for the largest date <= target.
    let lo = 0; let hi = datesAscending.length - 1; let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (datesAscending[mid] <= date) { found = mid; lo = mid + 1; } else { hi = mid - 1; }
    }
    if (found === -1) return null;
    const asOfDate = datesAscending[found];
    return { rate: byDate.get(asOfDate)!.rate, asOfDate, isCarriedForward: true };
  }

  /** @deprecated kept only as a thin wrapper in case anything still calls it
   *  by its old name — prefer getOfficialRateForDate, which also reports the
   *  carried-forward business day. */
  public static getOfficialRate(date: string): number | null {
    return this.getOfficialRateForDate(date)?.rate ?? null;
  }

  /**
   * YZ-52 (تقرير الاختبار 2026-12-06): السعر الافتراضي للمستند الدولاري.
   * إعداد الشركة هو الافتراضي، لكن لو كان بعيد جدًا عن الرسمي (أو خارج النطاق
   * المنطقي 5-500 لما مفيش سعر رسمي) نستخدم الرسمي بتاريخ المستند بدل ما
   * الحفظ يقع بصمت. المستخدم يفضل يقدر يعدّل الرقم في المستند.
   */
  public static defaultUsdRateForDate(date: string, companyRate: number): {
    rate: number; officialRate: number | null; officialRateDate: string | null; usedOfficial: boolean;
  } {
    const official = FxRateCheckService.getOfficialRateForDate(date);
    const officialRate = official ? official.rate : null;
    const company = Number(companyRate);
    const outOfBand = (r: number) => {
      if (!Number.isFinite(r) || r <= 0) return true;
      if (officialRate) return Math.abs((r - officialRate) / officialRate) * 100 > 50;
      return r < 5 || r > 500;
    };
    if (!outOfBand(company)) {
      return { rate: company, officialRate, officialRateDate: official?.asOfDate ?? null, usedOfficial: false };
    }
    if (officialRate) {
      return { rate: officialRate, officialRate, officialRateDate: official!.asOfDate, usedOfficial: true };
    }
    return { rate: company > 0 ? company : 0, officialRate, officialRateDate: null, usedOfficial: false };
  }

  /**
   * Classifies one USD document's recorded rate against the official rate
   * for its date. `currency` and `exchangeRate` are passed explicitly
   * (rather than a whole document) so this works uniformly across every
   * document shape (Cheque's exchangeRate is optional and keyed on
   * issueDate rather than date, for instance) without this function needing
   * to know about any of them.
   */
  public static checkDocument(params: {
    currency: 'EGP' | 'USD';
    exchangeRate: number | undefined;
    date: string;
  }): FxDeviationResult {
    const thresholdPercent = SettingsService.getFxDeviationThresholdPercent();

    if (params.currency !== 'USD' || !Number.isFinite(params.exchangeRate) || !params.exchangeRate) {
      return {
        status: 'not_applicable', recordedRate: params.exchangeRate || 0,
        officialRate: null, officialRateDate: null, isCarriedForward: false,
        deviationPercent: null, thresholdPercent,
      };
    }

    const recordedRate = params.exchangeRate;
    const lookup = this.getOfficialRateForDate(params.date);
    if (!lookup) {
      return {
        status: 'not_available', recordedRate,
        officialRate: null, officialRateDate: null, isCarriedForward: false,
        deviationPercent: null, thresholdPercent,
      };
    }

    const neverFlagBelowPercent = SettingsService.getFxNeverFlagBelowPercent();
    const deviationPercent = ((recordedRate - lookup.rate) / lookup.rate) * 100;
    const status: FxDeviationStatus =
      Math.abs(deviationPercent) < neverFlagBelowPercent ? 'ok'
      : Math.abs(deviationPercent) >= thresholdPercent ? 'flagged'
      : 'ok';

    return {
      status, recordedRate,
      officialRate: lookup.rate, officialRateDate: lookup.asOfDate, isCarriedForward: lookup.isCarriedForward,
      deviationPercent, thresholdPercent,
    };
  }
}

/** One USD document (of any of the four kinds this addendum covers) flagged
 *  or unresolvable, ready for a later review list / analyst card to render. */
export interface FxFlaggedDocument {
  docType: 'sales_invoice' | 'purchase_invoice' | 'payment' | 'cheque';
  id: string;
  /** Human-facing document number (invoiceNumber / paymentNumber / chequeNumber). */
  docNumber: string;
  date: string;
  result: FxDeviationResult;
}

/**
 * Scans every (non-test, posted-where-applicable) USD sales invoice,
 * purchase invoice, payment (receipt/payment voucher) and cheque in the
 * current snapshot and returns only the ones worth a look: 'flagged' (over
 * threshold) or 'not_available' (no official rate recorded on or before
 * that date — distinct from, and never conflated with, 'ok'). Read-only;
 * changes nothing. A cheque with no recorded exchangeRate at all (legacy
 * data — see Cheque.exchangeRate's own doc comment) is skipped entirely
 * rather than reported, since there is genuinely no rate to evaluate, not
 * an unresolved one.
 */
export function scanUsdDocumentsForFxDeviation(): FxFlaggedDocument[] {
  const db = erpDb.getSnapshot();
  const out: FxFlaggedDocument[] = [];

  const consider = (
    docType: FxFlaggedDocument['docType'],
    id: string,
    docNumber: string,
    currency: 'EGP' | 'USD',
    exchangeRate: number | undefined,
    date: string,
  ) => {
    if (currency !== 'USD' || exchangeRate === undefined) return;
    const result = FxRateCheckService.checkDocument({ currency, exchangeRate, date });
    if (result.status === 'flagged' || result.status === 'not_available') {
      out.push({ docType, id, docNumber, date, result });
    }
  };

  db.salesInvoices.forEach((inv: SalesInvoice) => {
    if (inv.status !== 'posted' || inv.isTest) return;
    consider('sales_invoice', inv.id, inv.invoiceNumber, inv.currency, inv.exchangeRate, inv.date);
  });
  db.purchaseInvoices.forEach((inv: PurchaseInvoice) => {
    if (inv.status !== 'posted' || inv.isTest) return;
    consider('purchase_invoice', inv.id, inv.invoiceNumber, inv.currency, inv.exchangeRate, inv.date);
  });
  db.payments.forEach((p: Payment) => {
    if (p.isTest) return;
    consider('payment', p.id, p.paymentNumber, p.currency, p.exchangeRate, p.date);
  });
  db.cheques.forEach((c: Cheque) => {
    if (c.isTest) return;
    consider('cheque', c.id, c.chequeNumber, c.currency, c.exchangeRate, c.issueDate);
  });

  return out;
}
