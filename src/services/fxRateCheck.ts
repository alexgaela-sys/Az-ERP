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
//  - Deviations under 1% are NEVER flagged, regardless of the configured
//    threshold: that is normal buy/sell spread noise, not something worth a
//    human's time.
//  - The flagging threshold itself (default 3%) is adjustable from Settings
//    (SettingsService.get/setFxDeviationThresholdPercent).
//  - A document dated on a day with no recorded official rate (a gap before
//    this feature existed, a fetch failure, …) is reported explicitly as
//    'not_available' — it is NEVER silently treated as 'ok'. Conflating "we
//    don't know" with "it's fine" is exactly the kind of false confidence
//    this feature exists to avoid.

import { erpDb } from './db';
import { SettingsService } from './settings';
import {
  Cheque, Payment, PurchaseInvoice, SalesInvoice,
} from '../types/erp';

export type FxDeviationStatus = 'ok' | 'flagged' | 'not_available' | 'not_applicable';

export interface FxDeviationResult {
  status: FxDeviationStatus;
  /** The document's own recorded rate (EGP per 1 USD). */
  recordedRate: number;
  /** The official CBE rate for the document's date, or null if status is
   *  'not_available' (no row in fxRates for that exact date) or
   *  'not_applicable' (not a USD document / no recorded rate to compare). */
  officialRate: number | null;
  /** Signed % deviation of recordedRate from officialRate — positive means
   *  the document's rate is ABOVE the official rate. Null when there is
   *  nothing to compare (see officialRate). */
  deviationPercent: number | null;
  /** The threshold actually used for this check (so callers / the analyst
   *  explanation layer can state it without a second lookup). */
  thresholdPercent: number;
}

/** Deviations below this are never flagged, whatever the configured
 *  threshold is set to — ordinary buy/sell spread noise (see file header). */
const NEVER_FLAG_BELOW_PERCENT = 1;

export class FxRateCheckService {
  /** Official CBE rate for an exact calendar date ('YYYY-MM-DD'), or null if
   *  this device has no cached row for that day. */
  public static getOfficialRate(date: string): number | null {
    const db = erpDb.getSnapshot();
    const row = db.fxRates.find(r => r.date === date);
    return row ? row.rate : null;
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
      return { status: 'not_applicable', recordedRate: params.exchangeRate || 0, officialRate: null, deviationPercent: null, thresholdPercent };
    }

    const recordedRate = params.exchangeRate;
    const officialRate = this.getOfficialRate(params.date);
    if (officialRate === null) {
      return { status: 'not_available', recordedRate, officialRate: null, deviationPercent: null, thresholdPercent };
    }

    const deviationPercent = ((recordedRate - officialRate) / officialRate) * 100;
    const status: FxDeviationStatus =
      Math.abs(deviationPercent) < NEVER_FLAG_BELOW_PERCENT ? 'ok'
      : Math.abs(deviationPercent) >= thresholdPercent ? 'flagged'
      : 'ok';

    return { status, recordedRate, officialRate, deviationPercent, thresholdPercent };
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
 * Scans every USD sales invoice, purchase invoice, payment (receipt/payment
 * voucher) and cheque in the current snapshot and returns only the ones
 * worth a look: 'flagged' (over threshold) or 'not_available' (no official
 * rate recorded for that date — distinct from, and never conflated with,
 * 'ok'). Read-only; changes nothing. A cheque with no recorded exchangeRate
 * at all (legacy data — see Cheque.exchangeRate's own doc comment) is
 * skipped entirely rather than reported, since there is genuinely no rate
 * to evaluate, not an unresolved one.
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
    if (inv.status !== 'posted') return;
    consider('sales_invoice', inv.id, inv.invoiceNumber, inv.currency, inv.exchangeRate, inv.date);
  });
  db.purchaseInvoices.forEach((inv: PurchaseInvoice) => {
    if (inv.status !== 'posted') return;
    consider('purchase_invoice', inv.id, inv.invoiceNumber, inv.currency, inv.exchangeRate, inv.date);
  });
  db.payments.forEach((p: Payment) => {
    consider('payment', p.id, p.paymentNumber, p.currency, p.exchangeRate, p.date);
  });
  db.cheques.forEach((c: Cheque) => {
    consider('cheque', c.id, c.chequeNumber, c.currency, c.exchangeRate, c.issueDate);
  });

  return out;
}
