// FX deviation-check thresholds (smart-analyst exchange-rate addendum).
// Both numbers are read/written through SettingsService, never inline here
// — see src/services/fxRateCheck.ts for how they're actually used.
import React, { useState } from 'react';
import { DollarSign } from 'lucide-react';
import { SettingsService } from '../../../services/settings';
import { SectionCard } from '../../ui';

export const FxDeviationSettingsSection: React.FC = () => {
  const [thresholdPercent, setThresholdPercent] = useState(String(SettingsService.getFxDeviationThresholdPercent()));
  const [neverFlagBelowPercent, setNeverFlagBelowPercent] = useState(String(SettingsService.getFxNeverFlagBelowPercent()));
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  const input = 'w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-bold focus:outline-none focus:ring-2 focus:ring-slate-300';

  const handleSave = () => {
    const a = SettingsService.setFxDeviationThresholdPercent({ percent: Number(thresholdPercent) });
    if (!a.success) { setMessage({ tone: 'error', text: a.error || 'تعذر الحفظ' }); return; }
    const b = SettingsService.setFxNeverFlagBelowPercent({ percent: Number(neverFlagBelowPercent) });
    if (!b.success) { setMessage({ tone: 'error', text: b.error || 'تعذر الحفظ' }); return; }
    setMessage({ tone: 'ok', text: 'تم حفظ إعدادات فحص سعر الدولار.' });
  };

  return (
    <SectionCard
      title="فحص سعر الدولار"
      hint="مقارنة سعر المستندات الدولارية بالسعر الرسمي من البنك المركزي (المحلل الذكي)"
      icon={DollarSign}
    >
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="block text-[11px] font-black text-slate-600 mb-1">
            حد التنبيه (٪) — انحراف أعلى منه يُعتبر يستاهل مراجعة
          </label>
          <input className={input} type="number" step="0.1" min="0" value={thresholdPercent} onChange={e => setThresholdPercent(e.target.value)} />
        </div>
        <div>
          <label className="block text-[11px] font-black text-slate-600 mb-1">
            حد التجاهل (٪) — أي انحراف أقل منه ما يتفحصش خالص
          </label>
          <input className={input} type="number" step="0.1" min="0" value={neverFlagBelowPercent} onChange={e => setNeverFlagBelowPercent(e.target.value)} />
        </div>
      </div>
      <p className="text-[11px] text-slate-500 font-semibold mt-2">
        السعر الرسمي من البنك المركزي متوسط شراء/بيع، فانحراف بسيط عنه طبيعي — ده سبب وجود حد التجاهل.
        الافتراضي: ٣٪ للتنبيه، ١٪ للتجاهل.
      </p>
      {message && (
        <div className={`mt-3 text-xs font-bold p-2 rounded-lg ${message.tone === 'ok' ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>
          {message.text}
        </div>
      )}
      <button onClick={handleSave} className="btn-primary btn-sm mt-3">حفظ</button>
    </SectionCard>
  );
};
