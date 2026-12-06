// Cash flow statement (قائمة التدفقات النقدية) — direct method, built from the
// posted journals themselves.
//
// The system could tell you the cash balance but not where the cash came from or
// where it went: there was no statement at all, and the treasury screens only
// show one account's running balance. So "الفترة دي دخل كام وطلع كام، ومنين"
// had to be rebuilt by hand from the ledger.
//
// How it is built:
//  - every posted journal that touches a cash or bank account in the period is
//    one cash movement: the cash delta of the entry is the amount;
//  - the movement is classified by its counterpart accounts (the non-cash lines):
//      · revenue / expense / current assets / current liabilities → operating
//        (تحصيلات وتوريدات النشاط)
//      · non-current assets (acc-12 and below: fixed assets, CIP) → investing
//      · equity, long-term liabilities, partners, retained earnings → financing
//    When an entry mixes classes the cash amount is split by the counterpart
//    amounts, so a payment that settles an asset and a payable lands in both
//    sections instead of being forced into one;
//  - the statement closes with the reconciliation the accountant checks first:
//    opening cash + net movement = closing cash, against the actual ledger
//    balance of the same accounts — and a visible difference if it does not tie.
//
// YZ-67 (تقرير الاختبار 2026-12-06): قائمة التدفقات النقدية.
import type { ERPDatabaseSchema } from './db';

export type CashFlowActivity = 'operating' | 'investing' | 'financing';

export interface CashFlowLine {
  activity: CashFlowActivity;
  /** اسم الطرف المقابل اللي الحركة اتصنفت عليه. */
  label: string;
  amount: number;
}

export interface CashFlowStatement {
  from: string;
  to: string;
  cashAccountIds: string[];
  openingCash: number;
  closingCash: number;
  netMovement: number;
  /** الرصيد الفعلي من الأستاذ — لو مختلف عن opening + netMovement يبقى فيه فرق. */
  actualClosingCash: number;
  difference: number;
  lines: CashFlowLine[];
  totals: Record<CashFlowActivity, number>;
  /** تفصيل كل حركة (للعرض والمراجعة). */
  movements: Array<{ date: string; entryNumber: string; description: string; amount: number; activity: CashFlowActivity; counterpart: string }>;
}

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

/** حسابات النقدية والبنوك والشيكات تحت التحصيل. */
export function cashAccountIds(db: ERPDatabaseSchema): string[] {
  const ids = new Set<string>();
  for (const a of db.accounts || []) {
    if (a.isHeader) continue;
    const isCashGroup = a.parentId === 'acc-11' && /^(1101|1102|1103|1104|1117)$/.test(a.code);
    if (isCashGroup) ids.add(a.id);
  }
  // أي حساب مربوط في الدليل كخزينة أو بنك يتضاف كمان (خرائط المستخدم).
  for (const key of ['cash_treasury', 'cash_usd_treasury', 'bank_egp', 'bank_usd', 'cheques_under_collection']) {
    const id = (db.accountMappings || {})[key];
    if (id && (db.accounts || []).some(a => a.id === id)) ids.add(id);
  }
  return Array.from(ids);
}

function activityOf(account: { category: string; parentId?: string; code: string }): CashFlowActivity {
  if (account.parentId === 'acc-12' || account.code.startsWith('12')) return 'investing';
  if (account.category === 'Equity' || account.category === 'Liabilities') return 'financing';
  return 'operating';
}

export function buildCashFlow(db: ERPDatabaseSchema, opts: { from: string; to: string }): CashFlowStatement {
  const cashIds = cashAccountIds(db);
  const cashSet = new Set(cashIds);
  const accById = new Map((db.accounts || []).map(a => [a.id, a]));
  const inRange = (d: string) => d >= opts.from && d <= opts.to;

  // الرصيد الافتتاحي والختامي من نفس الحسابات
  let openingCash = 0;
  let actualClosingCash = 0;
  for (const je of db.journalEntries || []) {
    if (!je.isPosted) continue;
    for (const l of je.lines) {
      if (!cashSet.has(l.accountId)) continue;
      const delta = (Number(l.debit) || 0) - (Number(l.credit) || 0);
      if (je.date < opts.from) openingCash += delta;
      if (je.date <= opts.to) actualClosingCash += delta;
    }
  }

  const lines: CashFlowLine[] = [];
  const movements: CashFlowStatement['movements'] = [];
  let netMovement = 0;

  for (const je of db.journalEntries || []) {
    if (!je.isPosted || !inRange(je.date)) continue;
    const cashLines = je.lines.filter(l => cashSet.has(l.accountId));
    if (cashLines.length === 0) continue;
    const cashDelta = r2(cashLines.reduce((s, l) => s + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0));
    if (Math.abs(cashDelta) < 0.005) continue;
    const counterparts = je.lines.filter(l => !cashSet.has(l.accountId));
    if (counterparts.length === 0) continue;

    // توزيع مبلغ الحركة على الأطراف المقابلة بنسبة مبالغها.
    const weights = counterparts.map(l => Math.abs((Number(l.debit) || 0) - (Number(l.credit) || 0)));
    const totalWeight = weights.reduce((s, w) => s + w, 0) || 1;

    for (let i = 0; i < counterparts.length; i++) {
      const acc = accById.get(counterparts[i].accountId);
      if (!acc) continue;
      const amount = r2(cashDelta * (weights[i] / totalWeight));
      if (Math.abs(amount) < 0.005) continue;
      const activity = activityOf(acc);
      const label = `${acc.code} — ${acc.nameAr}`;
      lines.push({ activity, label, amount });
      movements.push({
        date: je.date,
        entryNumber: je.entryNumber,
        description: je.description,
        amount,
        activity,
        counterpart: label,
      });
      netMovement = r2(netMovement + amount);
    }
  }

  const totals: Record<CashFlowActivity, number> = { operating: 0, investing: 0, financing: 0 };
  for (const l of lines) totals[l.activity] = r2(totals[l.activity] + l.amount);

  const closingCash = r2(openingCash + netMovement);

  return {
    from: opts.from,
    to: opts.to,
    cashAccountIds: cashIds,
    openingCash: r2(openingCash),
    closingCash,
    netMovement,
    actualClosingCash: r2(actualClosingCash),
    difference: r2(closingCash - actualClosingCash),
    lines,
    totals,
    movements,
  };
}

/** بنود مجمّعة لكل نشاط (لعرض القائمة). */
export function groupedLines(statement: CashFlowStatement, activity: CashFlowActivity): Array<{ label: string; amount: number }> {
  const map = new Map<string, number>();
  for (const l of statement.lines) {
    if (l.activity !== activity) continue;
    map.set(l.label, r2((map.get(l.label) || 0) + l.amount));
  }
  return Array.from(map.entries())
    .map(([label, amount]) => ({ label, amount }))
    .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
}
