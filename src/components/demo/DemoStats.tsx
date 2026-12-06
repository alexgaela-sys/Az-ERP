// The owner's private numbers for the demo link (/demo/stats).
//
// Reachable only with the long key that lives as a Worker secret; the page
// itself holds no link from the demo and shows nothing to a visitor who does not
// have the key. Mobile-first, because the owner reads it from his phone.

import React, { useEffect, useState } from 'react';

const KEY_STORAGE = 'yz_erp_demo_stats_key_v1'; // sessionStorage: this tab only

interface Totals {
  open: number;
  start: number;
  sources: Array<{ source: string; hits: number }>;
  days: Array<{ day: string; open: number; start: number }>;
}

const SOURCE_LABEL: Record<string, string> = {
  facebook: 'فيسبوك',
  whatsapp: 'واتساب',
  youtube: 'يوتيوب',
  tiktok: 'تيك توك',
  direct: 'مباشر',
  other: 'غير معروف',
};

export const DemoStats: React.FC = () => {
  const [key, setKey] = useState<string>(() => {
    try {
      return sessionStorage.getItem(KEY_STORAGE) || '';
    } catch {
      return '';
    }
  });
  const [draft, setDraft] = useState('');
  const [data, setData] = useState<Totals | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = async (value: string) => {
    if (!value) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`/demo/api/stats?key=${encodeURIComponent(value)}`, { credentials: 'omit' });
      if (res.status === 401) {
        setError('الكود غير صحيح');
        setData(null);
        try {
          sessionStorage.removeItem(KEY_STORAGE);
        } catch {
          /* ignore */
        }
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setData((await res.json()) as Totals);
      try {
        sessionStorage.setItem(KEY_STORAGE, value);
      } catch {
        /* ignore */
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذر تحميل الأرقام');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (key) void load(key);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const card = 'rounded-2xl bg-white border border-cream-300 shadow-sm p-4';

  return (
    <div className="min-h-screen bg-cream-100 p-4 font-sans text-ink-900" dir="rtl">
      <div className="mx-auto w-full max-w-2xl space-y-4">
        <header className="pt-2">
          <h1 className="text-xl font-black">أرقام الديمو</h1>
          <p className="text-xs font-semibold text-cream-700 mt-1">
            إجماليات مجمّعة فقط — بدون أي بيانات شخصية.
          </p>
        </header>

        {!data && (
          <form
            className={card + ' space-y-3'}
            onSubmit={e => {
              e.preventDefault();
              void load(draft.trim());
            }}
          >
            <label className="block text-xs font-bold text-cream-800">كود الدخول</label>
            <input
              value={draft}
              onChange={e => setDraft(e.target.value)}
              className="w-full rounded-lg border border-cream-400 px-3 py-2 text-sm font-mono"
              placeholder="الكود الطويل"
              autoComplete="off"
              dir="ltr"
            />
            <button
              type="submit"
              disabled={busy || !draft.trim()}
              className="w-full py-2.5 rounded-lg bg-brand-500 text-white font-bold text-sm disabled:opacity-40"
            >
              {busy ? 'جاري التحقق...' : 'عرض الأرقام'}
            </button>
            {error && <p className="text-xs font-bold text-red-600">{error}</p>}
          </form>
        )}

        {data && (
          <>
            <div className="grid grid-cols-2 gap-3">
              <div className={card}>
                <div className="text-[11px] font-bold text-cream-700">فتحوا الديمو</div>
                <div className="text-3xl font-black mt-1 font-mono">{data.open.toLocaleString('en-US')}</div>
              </div>
              <div className={card}>
                <div className="text-[11px] font-bold text-cream-700">بدأوا جلسة فعلية</div>
                <div className="text-3xl font-black mt-1 font-mono">{data.start.toLocaleString('en-US')}</div>
                <div className="text-[11px] font-bold text-cream-600 mt-1">
                  {data.open > 0 ? `${Math.round((data.start / data.open) * 100)}% من اللي فتحوا` : '—'}
                </div>
              </div>
            </div>

            <div className={card}>
              <h2 className="text-sm font-black mb-2">من فين جم</h2>
              <ul className="divide-y divide-cream-200">
                {data.sources.length === 0 && <li className="py-2 text-xs text-cream-600">مفيش زيارات لسه</li>}
                {data.sources.map(s => (
                  <li key={s.source} className="flex items-center justify-between py-2 text-sm">
                    <span className="font-bold">{SOURCE_LABEL[s.source] || s.source}</span>
                    <span className="font-mono">{s.hits.toLocaleString('en-US')}</span>
                  </li>
                ))}
              </ul>
            </div>

            <div className={card}>
              <h2 className="text-sm font-black mb-2">يوم بيوم</h2>
              <table className="w-full text-right text-sm">
                <thead className="text-[11px] text-cream-700 font-bold">
                  <tr>
                    <th className="py-1">اليوم</th>
                    <th className="py-1">فتحوا</th>
                    <th className="py-1">بدأوا</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-cream-200">
                  {data.days.length === 0 && (
                    <tr>
                      <td className="py-2 text-xs text-cream-600" colSpan={3}>
                        مفيش بيانات لسه
                      </td>
                    </tr>
                  )}
                  {data.days.map(d => (
                    <tr key={d.day}>
                      <td className="py-1.5 font-mono text-xs">{d.day}</td>
                      <td className="py-1.5 font-mono">{d.open.toLocaleString('en-US')}</td>
                      <td className="py-1.5 font-mono">{d.start.toLocaleString('en-US')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <button
              type="button"
              onClick={() => void load(key)}
              disabled={busy}
              className="w-full py-2 rounded-lg bg-white border border-cream-400 font-bold text-xs disabled:opacity-40"
            >
              {busy ? 'جاري التحديث...' : 'تحديث'}
            </button>
          </>
        )}
      </div>
    </div>
  );
};
