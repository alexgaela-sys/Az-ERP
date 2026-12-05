// SalesAnalysisReport.tsx — the two reports the Smart Analyst was missing
// (YZ-29 / YZ-31), plus the corrected revenue basis (YZ-30):
//   1) تقرير الانحراف الشهري: every month, month-over-month and vs the trailing
//      3-month average, with gap months shown as zeros and flags on every month
//      that breached a configured threshold (not only the last one).
//   2) تقرير العملاء المتوقفين: who used to buy and stopped, last purchase,
//      average monthly value and an estimated lost-sales figure.
//
// All numbers come from src/services/salesAnalysis.ts — the same functions the
// Smart Analyst and the dashboard chart use, so a month can never show one value
// here and another on the dashboard. Read-only: nothing on this screen posts,
// edits or deletes a document. The only writes are the two threshold settings,
// which go through the guarded SettingsService (audit-logged).
import React, { useMemo, useState } from 'react';
import { TrendingDown, TrendingUp, Users, FileSpreadsheet, Printer, AlertTriangle } from 'lucide-react';
import { erpDb } from '../../services/db';
import { SettingsService } from '../../services/settings';
import { AuthService } from '../../services/auth';
import { computeMonthlySales, computeCustomerActivity, monthLabelAr, type CustomerActivityRow } from '../../services/salesAnalysis';
import { printDocument } from '../printUtils';

const fmt = (n: number) => Math.round(n).toLocaleString('en-US');
const pct = (n: number | null) => (n === null ? '—' : `${n > 0 ? '+' : ''}${n.toFixed(1)}%`);

function exportSalesAnalysisExcel(htmlTables: string, filename: string) {
  const html = `<html dir="rtl" xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta charset="utf-8"/>
  <!--[if gte mso 9]><xml><x:ExcelWorkbook><x:ExcelWorksheets><x:ExcelWorksheet><x:Name>تحليل المبيعات</x:Name>
  <x:WorksheetOptions><x:DisplayRightToLeft/></x:WorksheetOptions></x:ExcelWorksheet></x:ExcelWorksheets></x:ExcelWorkbook></xml><![endif]-->
  </head><body>${htmlTables}</body></html>`;
  const blob = new Blob(['\ufeff', html], { type: 'application/vnd.ms-excel;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

const TH = 'border:1px solid #cbd5e1;background:#0f172a;color:#fff;font-weight:700;padding:4px 6px;font-size:12px';
const TD = 'border:1px solid #cbd5e1;padding:4px 6px;font-size:12px';

function monthlyTableHtml(rows: ReturnType<typeof computeMonthlySales>['rows'], revenueDrop: number, marginDrop: number): string {
  const head = `<tr>
    <td style="${TH}">الشهر</td><td style="${TH}">عدد الفواتير</td><td style="${TH}">صافي المبيعات (ج.م)</td>
    <td style="${TH}">المرتجعات (ج.م)</td><td style="${TH}">تكلفة البضاعة (ج.م)</td><td style="${TH}">الهامش %</td>
    <td style="${TH}">التغير عن الشهر السابق</td><td style="${TH}">التغير عن متوسط 3 شهور</td><td style="${TH}">ملاحظة</td></tr>`;
  const body = rows.map(r => `<tr>
    <td style="${TD}">${monthLabelAr(r.month)}</td><td style="${TD}">${r.invoiceCount}</td>
    <td style="${TD}">${fmt(r.revenueNet)}</td><td style="${TD}">${fmt(r.returnsNet)}</td>
    <td style="${TD}">${fmt(r.cogsNet)}</td><td style="${TD}">${r.marginPercent.toFixed(1)}%</td>
    <td style="${TD}">${pct(r.changePercent)}</td><td style="${TD}">${pct(r.changeVsAvg3Percent)}</td>
    <td style="${TD}">${r.flagReasons.join(' | ') || (r.noActivity ? 'شهر بدون حركة' : '')}</td></tr>`).join('');
  return `<h3>تقرير الانحراف الشهري (حد التنبيه: ${revenueDrop}% نزول مبيعات، ${marginDrop} نقطة نزول هامش)</h3>
    <table border="1" style="border-collapse:collapse">${head}${body}</table>`;
}

function customerTableHtml(rows: CustomerActivityRow[], refMonth: string): string {
  const head = `<tr><td style="${TH}">العميل</td><td style="${TH}">أول شراء</td><td style="${TH}">آخر شراء</td>
    <td style="${TH}">شهور من آخر شراء</td><td style="${TH}">متوسط الشهر (ج.م)</td><td style="${TH}">مبيعات مفقودة مقدّرة (ج.م)</td></tr>`;
  const body = rows.map(r => `<tr><td style="${TD}">${r.name}</td><td style="${TD}">${r.firstPurchase}</td>
    <td style="${TD}">${r.lastPurchase}</td><td style="${TD}">${r.monthsSinceLast}</td>
    <td style="${TD}">${fmt(r.avgMonthlySales)}</td><td style="${TD}">${fmt(r.lostSalesEstimate)}</td></tr>`).join('');
  return `<h3>العملاء اللي مشتروش في ${monthLabelAr(refMonth)}</h3><table border="1" style="border-collapse:collapse">${head}${body}</table>`;
}

export const SalesAnalysisReport: React.FC<{ fromDate?: string; toDate?: string }> = ({ fromDate, toDate }) => {
  const db = erpDb.getSnapshot();
  const [, setTick] = useState(0);
  const [window, setWindow] = useState<30 | 60 | 90 | 'month'>('month');
  const [thresholdEdit, setThresholdEdit] = useState(false);
  const [revInput, setRevInput] = useState(String(SettingsService.getSalesRevenueDropThresholdPercent()));
  const [marginInput, setMarginInput] = useState(String(SettingsService.getSalesMarginDropThresholdPoints()));
  const [message, setMessage] = useState<string | null>(null);

  const thresholds = SettingsService.readSalesThresholds(db);
  const monthly = useMemo(() => computeMonthlySales(db, {
    from: fromDate ? fromDate.slice(0, 7) : undefined,
    to: toDate ? toDate.slice(0, 7) : undefined,
    revenueDropThresholdPercent: thresholds.revenueDropPercent,
    marginDropThresholdPoints: thresholds.marginDropPoints,
  }), [db, fromDate, toDate, thresholds.revenueDropPercent, thresholds.marginDropPoints]);
  const activity = useMemo(() => computeCustomerActivity(db), [db]);

  const lapsedRows = window === 'month' ? activity.lapsedThisMonth
    : window === 30 ? activity.lapsed30
      : window === 60 ? activity.lapsed60
        : activity.lapsed90;
  const lapsedValue = lapsedRows.reduce((s, r) => s + r.lostSalesEstimate, 0);

  const saveThresholds = () => {
    const session = AuthService.getCurrentSession();
    const r1 = SettingsService.setSalesRevenueDropThresholdPercent({ percent: Number(revInput), userId: session?.user?.id, userName: session?.user?.name });
    if (!r1.success) { setMessage(r1.error || 'تعذّر الحفظ'); return; }
    const r2 = SettingsService.setSalesMarginDropThresholdPoints({ points: Number(marginInput), userId: session?.user?.id, userName: session?.user?.name });
    if (!r2.success) { setMessage(r2.error || 'تعذّر الحفظ'); return; }
    setMessage(`تم حفظ حدود التنبيه: ${r1.value}% نزول مبيعات، ${r2.value} نقطة نزول هامش`);
    setThresholdEdit(false);
    setTick(t => t + 1);
  };

  const exportExcel = () => {
    const html = monthlyTableHtml(monthly.rows, monthly.revenueDropThresholdPercent, monthly.marginDropThresholdPoints)
      + '<br/><br/>' + customerTableHtml(lapsedRows, activity.refMonth);
    exportSalesAnalysisExcel(html, `sales-analysis-${monthly.rows[0]?.month || ''}-${monthly.rows[monthly.rows.length - 1]?.month || ''}.xls`);
  };

  return (
    <div className="print-area space-y-5">
      {/* ---------- controls ---------- */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="font-bold text-sm text-slate-900">تحليل المبيعات الشهرية والعملاء</h3>
            <p className="text-[11px] text-slate-500 mt-0.5">
              أرقام صافية بعد ضريبة القيمة المضافة وبعد المرتجعات، ومن فواتير مرحلة غير تجريبية فقط. نفس الأرقام اللي المحلل الذكي والرسمة بيستخدموها.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button onClick={exportExcel} className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-800 font-bold text-xs border border-emerald-200">
              <FileSpreadsheet className="w-4 h-4" /> تصدير Excel
            </button>
            <button onClick={() => printDocument()} className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-xs border border-slate-300">
              <Printer className="w-4 h-4" /> طباعة / PDF
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-[11px]">
          <span className="font-bold text-slate-600">حد التنبيه:</span>
          {thresholdEdit ? (
            <>
              <label className="flex items-center gap-1 font-bold text-slate-700">
                نزول مبيعات
                <input value={revInput} onChange={e => setRevInput(e.target.value)} className="w-16 px-2 py-1 border border-slate-300 rounded-lg text-center" /> %
              </label>
              <label className="flex items-center gap-1 font-bold text-slate-700">
                نزول هامش
                <input value={marginInput} onChange={e => setMarginInput(e.target.value)} className="w-16 px-2 py-1 border border-slate-300 rounded-lg text-center" /> نقطة
              </label>
              <button onClick={saveThresholds} className="px-3 py-1 rounded-lg bg-slate-900 text-white font-bold">حفظ</button>
              <button onClick={() => setThresholdEdit(false)} className="px-2 py-1 rounded-lg border border-slate-300 font-bold text-slate-600">إلغاء</button>
            </>
          ) : (
            <>
              <span className="font-black text-slate-900">{monthly.revenueDropThresholdPercent}% مبيعات</span>
              <span className="text-slate-400">|</span>
              <span className="font-black text-slate-900">{monthly.marginDropThresholdPoints} نقطة هامش</span>
              <button onClick={() => { setRevInput(String(monthly.revenueDropThresholdPercent)); setMarginInput(String(monthly.marginDropThresholdPoints)); setThresholdEdit(true); }} className="px-2 py-1 rounded-lg border border-slate-300 font-bold text-slate-600 hover:bg-slate-100">تعديل</button>
            </>
          )}
          {message && <span className="text-emerald-700 font-bold">{message}</span>}
        </div>
      </div>

      {/* ---------- 1) monthly deviation ---------- */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-4">
        <div className="flex items-center gap-2 mb-3">
          <TrendingDown className="w-4 h-4 text-slate-700" />
          <h3 className="font-bold text-xs text-slate-800">الانحراف الشهري (شهر عن شهر)</h3>
        </div>
        {monthly.rows.length === 0 ? (
          <p className="text-xs text-slate-500 font-bold">مفيش فواتير مبيعات مرحلة في الفترة المحددة.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[11px]">
              <thead>
                <tr className="bg-slate-900 text-white">
                  <th className="px-2 py-1.5 text-right font-bold">الشهر</th>
                  <th className="px-2 py-1.5 font-bold">فواتير</th>
                  <th className="px-2 py-1.5 font-bold">صافي المبيعات</th>
                  <th className="px-2 py-1.5 font-bold">المرتجعات</th>
                  <th className="px-2 py-1.5 font-bold">تكلفة البضاعة</th>
                  <th className="px-2 py-1.5 font-bold">الهامش %</th>
                  <th className="px-2 py-1.5 font-bold">التغير عن السابق</th>
                  <th className="px-2 py-1.5 font-bold">عن متوسط 3 شهور</th>
                  <th className="px-2 py-1.5 text-right font-bold">ملاحظة</th>
                </tr>
              </thead>
              <tbody>
                {monthly.rows.map(r => (
                  <tr key={r.month} className={`border-b border-slate-100 ${r.flagged ? 'bg-rose-50/70' : r.noActivity ? 'bg-slate-50' : ''}`}>
                    <td className="px-2 py-1.5 text-right font-bold text-slate-800">
                      {monthLabelAr(r.month)}
                      {r.partialMonth && <span className="text-[10px] text-slate-500 font-bold"> (شهر جاري)</span>}
                    </td>
                    <td className="px-2 py-1.5 text-center">{r.invoiceCount}</td>
                    <td className="px-2 py-1.5 text-center font-bold">{fmt(r.revenueNet)}</td>
                    <td className="px-2 py-1.5 text-center text-rose-700">{r.returnsNet ? fmt(r.returnsNet) : '—'}</td>
                    <td className="px-2 py-1.5 text-center">{fmt(r.cogsNet)}</td>
                    <td className="px-2 py-1.5 text-center font-bold">{r.marginPercent.toFixed(1)}%</td>
                    <td className={`px-2 py-1.5 text-center font-bold ${r.changePercent === null ? 'text-slate-400' : r.changePercent >= 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
                      {r.changePercent === null ? <span title={r.changeUnavailableReason}>{pct(null)}</span> : pct(r.changePercent)}
                    </td>
                    <td className={`px-2 py-1.5 text-center font-bold ${r.changeVsAvg3Percent === null ? 'text-slate-400' : r.changeVsAvg3Percent >= 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
                      {pct(r.changeVsAvg3Percent)}
                    </td>
                    <td className="px-2 py-1.5 text-right text-[10px] font-bold">
                      {r.flagReasons.length > 0
                        ? <span className="text-rose-700 flex items-center gap-1 justify-end"><AlertTriangle className="w-3 h-3" />{r.flagReasons.join(' — ')}</span>
                        : r.noActivity ? <span className="text-slate-500">شهر بدون حركة</span> : <span className="text-slate-400">—</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {monthly.monthsWithData > 0 && monthly.monthsWithData < 3 && (
          <p className="text-[11px] font-bold text-amber-700 mt-2">
            البيانات مش كفاية لاتجاه موثوق: فيه {monthly.monthsWithData} شهر فيه حركة بس (الحد الأدنى 3).
          </p>
        )}
      </div>

      {/* ---------- 2) lapsed customers ---------- */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div className="flex items-center gap-2">
            <Users className="w-4 h-4 text-slate-700" />
            <h3 className="font-bold text-xs text-slate-800">العملاء اللي وقفوا الشراء</h3>
          </div>
          <div className="flex items-center gap-1">
            {([['month', 'مشتراش الشهر ده'], [30, 'آخر 30 يوم'], [60, 'آخر 60 يوم'], [90, 'آخر 90 يوم']] as Array<[30 | 60 | 90 | 'month', string]>).map(([k, label]) => (
              <button key={String(k)} onClick={() => setWindow(k)}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border ${window === k ? 'bg-slate-900 text-white border-slate-900' : 'border-slate-300 text-slate-600 hover:bg-slate-100'}`}>
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-3 text-[11px]">
          <div className="rounded-xl border border-slate-200 p-2">
            <div className="text-slate-500 font-bold">متوقفين ({window === 'month' ? 'هذا الشهر' : `${window} يوم`})</div>
            <div className="font-black text-rose-700 text-base">{lapsedRows.length}</div>
          </div>
          <div className="rounded-xl border border-slate-200 p-2">
            <div className="text-slate-500 font-bold">مبيعات مفقودة مقدّرة</div>
            <div className="font-black text-slate-900 text-base">{fmt(lapsedValue)}</div>
          </div>
          <div className="rounded-xl border border-slate-200 p-2">
            <div className="text-slate-500 font-bold">عملاء جداد في {monthLabelAr(activity.refMonth)}</div>
            <div className="font-black text-emerald-700 text-base">{activity.newThisMonth.length}</div>
          </div>
          <div className="rounded-xl border border-slate-200 p-2">
            <div className="text-slate-500 font-bold">مسجلين ومشتروش أبدًا</div>
            <div className="font-black text-slate-700 text-base">{activity.neverBought}</div>
          </div>
        </div>

        {lapsedRows.length === 0 ? (
          <p className="text-xs text-slate-500 font-bold">مفيش عملاء متوقفين في الفترة دي.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[11px]">
              <thead>
                <tr className="bg-slate-900 text-white">
                  <th className="px-2 py-1.5 text-right font-bold">العميل</th>
                  <th className="px-2 py-1.5 font-bold">آخر شراء</th>
                  <th className="px-2 py-1.5 font-bold">شهور من آخر شراء</th>
                  <th className="px-2 py-1.5 font-bold">عدد شهور النشاط</th>
                  <th className="px-2 py-1.5 font-bold">متوسط الشهر</th>
                  <th className="px-2 py-1.5 font-bold">مبيعات مفقودة مقدّرة</th>
                </tr>
              </thead>
              <tbody>
                {lapsedRows.map(r => (
                  <tr key={r.customerId} className="border-b border-slate-100">
                    <td className="px-2 py-1.5 text-right font-bold text-slate-800">{r.name}</td>
                    <td className="px-2 py-1.5 text-center">{r.lastPurchase}</td>
                    <td className="px-2 py-1.5 text-center font-bold text-rose-700">{r.monthsSinceLast}</td>
                    <td className="px-2 py-1.5 text-center">{r.activeMonths}</td>
                    <td className="px-2 py-1.5 text-center">{fmt(r.avgMonthlySales)}</td>
                    <td className="px-2 py-1.5 text-center font-bold">{fmt(r.lostSalesEstimate)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="text-[10px] text-slate-500 mt-2 font-bold">
          المبيعات المفقودة رقم تقديري: متوسط مشترياته الشهرية × عدد الشهور الكاملة من آخر شراء. العميل اللي أول شراء ليه الشهر ده بيتحسب "جديد" ومش بيتحسب متوقف.
        </p>
      </div>
    </div>
  );
};
