// Open export payments (تقرير الدفعات المفتوحة) — YZ-68، بند 14/هـ.
//
// After the advances (2106) and the collections, the export screen could show
// each shipment on its own but never the whole picture for a customer: how much
// of the invoice is still uncollected, how much advance money is still sitting
// in 2106, and how old the open balance is. That is exactly what a follow-up
// call to the buyer needs, and it was being rebuilt by hand from three screens.
//
// The report reads only what is already posted — posted export invoices, the
// collections recorded against their shipments, and the advance applications —
// so it can never disagree with 1106 / 2106. It never writes anything.
import { erpDb } from './db';
import type { ExportAdvance } from '../types/erp';

export interface ExportOpenInvoiceRow {
  invoiceId: string;
  invoiceNumber: string;
  date: string;
  daysOpen: number;
  totalUsd: number;
  collectedUsd: number;
  advancesUsd: number;
  remainingUsd: number;
  remainingEgp: number;
  exchangeRate: number;
}

export interface ExportOpenCustomerRow {
  customerId: string;
  customerName: string;
  invoicesUsd: number;
  advancesUsd: number;
  /** المديونية الصافية: المتبقي على الفواتير ناقص الدفعات المقدمة المفتوحة. */
  netUsd: number;
  netEgp: number;
  age0to30: number;
  age31to60: number;
  age61to90: number;
  ageOver90: number;
  invoiceCount: number;
  advanceCount: number;
}

export interface ExportOpenPaymentsReport {
  asOf: string;
  customers: ExportOpenCustomerRow[];
  invoices: ExportOpenInvoiceRow[];
  advances: ExportAdvance[];
  totals: {
    invoicesUsd: number;
    advancesUsd: number;
    netUsd: number;
    netEgp: number;
    age0to30: number;
    age31to60: number;
    age61to90: number;
    ageOver90: number;
  };
}

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const DAY = 86400000;

export class ExportOpenPaymentsService {
  /** التقرير من المستندات المرحّلة بس — مفيش أي كتابة. */
  public static build(asOf?: string): ExportOpenPaymentsReport {
    const db = erpDb.getSnapshot();
    const today = asOf || new Date().toISOString().split('T')[0];
    const todayMs = new Date(`${today}T00:00:00`).getTime();

    // التحصيلات مسجلة على الشحنة، والدفعات المقدمة على تطبيقاتها.
    const collectedByInvoice = new Map<string, number>();
    for (const s of db.exportShipments || []) {
      if (!s.salesInvoiceId) continue;
      collectedByInvoice.set(s.salesInvoiceId, r2((collectedByInvoice.get(s.salesInvoiceId) || 0) + (Number(s.collectedUsd) || 0)));
    }
    const advancesByInvoice = new Map<string, number>();
    for (const a of db.exportAdvances || []) {
      for (const ap of a.applications || []) {
        advancesByInvoice.set(ap.invoiceId, r2((advancesByInvoice.get(ap.invoiceId) || 0) + (Number(ap.amountUsd) || 0)));
      }
    }

    const invoices: ExportOpenInvoiceRow[] = [];
    for (const inv of db.salesInvoices || []) {
      if (inv.channel !== 'export') continue;
      if (inv.status !== 'posted') continue;
      const totalUsd = r2(Number(inv.totalAmount) || 0);
      const collectedUsd = collectedByInvoice.get(inv.id) || 0;
      const advancesUsd = advancesByInvoice.get(inv.id) || 0;
      const remainingUsd = r2(totalUsd - collectedUsd - advancesUsd);
      if (remainingUsd <= 0.004) continue;
      const rate = Number(inv.exchangeRate) || 1;
      const daysOpen = Math.max(0, Math.floor((todayMs - new Date(`${inv.date}T00:00:00`).getTime()) / DAY));
      invoices.push({
        invoiceId: inv.id,
        invoiceNumber: inv.invoiceNumber,
        date: inv.date,
        daysOpen,
        totalUsd,
        collectedUsd,
        advancesUsd,
        remainingUsd,
        remainingEgp: r2(remainingUsd * rate),
        exchangeRate: rate,
      });
    }
    invoices.sort((a, b) => b.daysOpen - a.daysOpen);

    const advances = (db.exportAdvances || []).filter(a => (Number(a.remainingUsd) || 0) > 0.004);

    const customerIds = new Set<string>([...invoices.map(i => (db.salesInvoices.find(s => s.id === i.invoiceId)?.customerId) || ''), ...advances.map(a => a.customerId)]);
    customerIds.delete('');

    const customers: ExportOpenCustomerRow[] = [];
    for (const customerId of customerIds) {
      const customer = (db.customers || []).find(c => c.id === customerId);
      const myInvoices = invoices.filter(i => db.salesInvoices.find(s => s.id === i.invoiceId)?.customerId === customerId);
      const myAdvances = advances.filter(a => a.customerId === customerId);
      const bucket = (lo: number, hi: number) => r2(myInvoices.filter(i => i.daysOpen >= lo && i.daysOpen <= hi).reduce((s, i) => s + i.remainingUsd, 0));
      const invoicesUsd = r2(myInvoices.reduce((s, i) => s + i.remainingUsd, 0));
      const advancesUsd = r2(myAdvances.reduce((s, a) => s + (Number(a.remainingUsd) || 0), 0));
      // الجنيه على السعر المرحّل لكل مستند (نفس أسلوب 1106 و2106).
      const invoicesEgp = r2(myInvoices.reduce((s, i) => s + i.remainingEgp, 0));
      const advancesEgp = r2(myAdvances.reduce((s, a) => s + (Number(a.remainingUsd) || 0) * (Number(a.exchangeRate) || 1), 0));
      customers.push({
        customerId,
        customerName: customer?.name || myAdvances[0]?.customerName || myInvoices[0]?.invoiceNumber || customerId,
        invoicesUsd,
        advancesUsd,
        netUsd: r2(invoicesUsd - advancesUsd),
        netEgp: r2(invoicesEgp - advancesEgp),
        age0to30: bucket(0, 30),
        age31to60: bucket(31, 60),
        age61to90: bucket(61, 90),
        ageOver90: bucket(91, 100000),
        invoiceCount: myInvoices.length,
        advanceCount: myAdvances.length,
      });
    }
    customers.sort((a, b) => b.netUsd - a.netUsd);

    const sum = (pick: (c: ExportOpenCustomerRow) => number) => r2(customers.reduce((s, c) => s + pick(c), 0));
    return {
      asOf: today,
      customers,
      invoices,
      advances,
      totals: {
        invoicesUsd: sum(c => c.invoicesUsd),
        advancesUsd: sum(c => c.advancesUsd),
        netUsd: sum(c => c.netUsd),
        netEgp: sum(c => c.netEgp),
        age0to30: sum(c => c.age0to30),
        age31to60: sum(c => c.age31to60),
        age61to90: sum(c => c.age61to90),
        ageOver90: sum(c => c.ageOver90),
      },
    };
  }
}
