// The shell around the ERP on /demo.
//
// Responsibilities, in order:
//   1. On first open, build the demo company (demoSeed.ts) in the demo
//      storage namespace and sign the visitor in as its admin — no license
//      key, no Supabase, no login screen.
//   2. Keep a fixed banner on top: "demo, fake data" + the 60-minute
//      countdown, on every screen.
//   3. When the hour is up, replace the app with the "trial ended" screen and
//      offer a fresh session (new seed, new hour).

import React, { useEffect, useRef, useState } from 'react';
import { AuthService } from '../../services/auth';
import {
  DEMO_DURATION_MS,
  DEMO_PATH,
  clearDemoStorage,
  formatRemaining,
  readDemoClock,
  writeDemoClock,
} from '../../services/demoMode';
import { seedDemoDatabase, DemoSeedReport } from '../../services/demoSeed';
import { trackDemoEvent } from '../../services/demoAnalytics';
import { DemoStats } from './DemoStats';

type Phase = 'seeding' | 'ready' | 'expired' | 'failed';

interface Bootstrap {
  phase: Phase;
  /** True when this page load started a brand-new 60-minute session. */
  startedFresh?: boolean;
  clock: { startedAt: number; expiresAt: number } | null;
  report?: DemoSeedReport;
  error?: string;
}

// StrictMode double-invokes the state initializer; seeding twice would double
// the work for no reason, so the whole bootstrap runs once per page load.
let bootstrapped: Bootstrap | null = null;

function bootstrap(): Bootstrap {
  if (bootstrapped) return bootstrapped;
  try {
    const existing = readDemoClock();
    const now = Date.now();

    if (existing && existing.expiresAt > now && AuthService.getCurrentSession()) {
      // Still inside the same 60-minute window: keep the visitor's data and
      // their place in the app (a reload must not reset the demo).
      bootstrapped = { phase: 'ready', clock: existing };
      return bootstrapped;
    }

    if (existing && existing.expiresAt <= now) {
      bootstrapped = { phase: 'expired', clock: existing };
      return bootstrapped;
    }

    // First open (or a leftover half-built state): seed and start the clock.
    const report = seedDemoDatabase(new Date());
    const login = AuthService.login('admin', 'demo-2026');
    if (!login.success || !login.session) {
      bootstrapped = { phase: 'failed', clock: null, report, error: login.messageAr || 'تعذر بدء جلسة الديمو' };
      return bootstrapped;
    }
    const clock = { startedAt: now, expiresAt: now + DEMO_DURATION_MS };
    writeDemoClock(clock);
    bootstrapped = { phase: 'ready', clock, report, startedFresh: true };
    return bootstrapped;
  } catch (e) {
    bootstrapped = { phase: 'failed', clock: null, error: e instanceof Error ? e.message : String(e) };
    return bootstrapped;
  }
}

const BANNER_HEIGHT = 44;

const DemoBanner: React.FC<{ remainingMs: number; onRestart: () => void }> = ({ remainingMs, onRestart }) => {
  const low = remainingMs < 5 * 60 * 1000;
  return (
    <div
      className="fixed top-0 inset-x-0 z-[60] flex items-center justify-between gap-3 px-3 text-white text-xs sm:text-sm font-bold"
      style={{
        height: BANNER_HEIGHT,
        background: low
          ? 'linear-gradient(90deg,#b42318,#d92d20)'
          : 'linear-gradient(90deg,#0d366b,#256abf)',
        boxShadow: '0 1px 0 rgba(0,0,0,.15)',
      }}
      dir="rtl"
      role="status"
    >
      <div className="flex items-center gap-2 min-w-0">
        <span className="inline-flex items-center gap-1 rounded-full bg-white/20 px-2 py-0.5 whitespace-nowrap">
          نسخة تجريبية
        </span>
        <span className="truncate font-semibold">
          بيانات افتراضية لشركة تجريبية — كل التعديلات تُحفظ في متصفحك فقط ولا تمس أي بيانات حقيقية
        </span>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <span className="hidden sm:inline text-white/80 font-semibold">متبقي من التجربة</span>
        <span
          className="tabular-nums rounded-md bg-black/25 px-2 py-1 text-sm sm:text-base"
          aria-label="الوقت المتبقي"
        >
          {formatRemaining(remainingMs)}
        </span>
        <button
          type="button"
          onClick={onRestart}
          className="rounded-md bg-white/15 hover:bg-white/25 px-2 py-1 cursor-pointer whitespace-nowrap"
        >
          جلسة جديدة
        </button>
      </div>
    </div>
  );
};

const CenteredShell: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="min-h-screen bg-cream-100 flex items-center justify-center p-4 font-sans text-ink-900" dir="rtl">
    <div className="w-full max-w-md bg-white rounded-2xl border border-cream-300 shadow-lg p-6 space-y-4 text-right">
      {children}
    </div>
  </div>
);

const ExpiredScreen: React.FC<{ onRestart: () => void }> = ({ onRestart }) => (
  <div className="min-h-screen bg-cream-100 flex items-center justify-center p-4 font-sans text-ink-900" dir="rtl">
    <div className="w-full max-w-lg bg-white rounded-2xl border border-cream-300 shadow-lg p-8 space-y-5 text-center">
      <div className="mx-auto w-14 h-14 rounded-2xl bg-brand-500 flex items-center justify-center">
        <span className="font-black text-xl text-white">
          Y<span className="text-ink-950">Z</span>
        </span>
      </div>
      <div className="space-y-2">
        <h1 className="text-2xl font-black">انتهت مدة التجربة</h1>
        <p className="text-sm font-bold text-cream-800 leading-relaxed">
          جلسة الديمو مدتها 60 دقيقة. يمكنك بدء جلسة جديدة الآن — سيتم تجهيز شركة تجريبية جديدة
          بكل بياناتها (أصناف، مخزون، فواتير، قيود ورواتب) من أول وجديد.
        </p>
      </div>
      <button
        type="button"
        onClick={onRestart}
        className="w-full py-3 rounded-lg bg-brand-500 text-white font-bold text-sm cursor-pointer hover:bg-brand-600"
      >
        ابدأ جلسة جديدة
      </button>
      <p className="text-[11px] font-semibold text-cream-700">
        نسخة تجريبية ببيانات افتراضية — لا تُدخل أي بيانات حقيقية.
      </p>
    </div>
  </div>
);

export const DemoGate: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  // The owner's private numbers live on their own path, behind a key. Nothing in
  // the demo links here, and a visitor without the key sees only a prompt.
  const statsOnly = window.location.pathname.replace(/\/+$/, '').toLowerCase() === `${DEMO_PATH}/stats`;
  const [boot] = useState<Bootstrap>(() => (statsOnly ? { phase: 'ready', clock: null } : bootstrap()));
  const [phase, setPhase] = useState<Phase>(boot.phase);
  const [remainingMs, setRemainingMs] = useState<number>(() =>
    boot.clock ? Math.max(0, boot.clock.expiresAt - Date.now()) : DEMO_DURATION_MS,
  );
  const expiryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Tell the stylesheet we are on /demo so the sidebar and sticky header can
  // start below the fixed banner instead of under it.
  // Visit counting: one 'open' per page load, one 'start' when this load began a
  // new session. Fire-and-forget, and invisible in the UI.
  useEffect(() => {
    if (statsOnly) return;
    trackDemoEvent('open');
    if (boot.startedFresh) trackDemoEvent('start');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    document.documentElement.dataset.demoMode = 'true';
    return () => {
      delete document.documentElement.dataset.demoMode;
    };
  }, []);

  useEffect(() => {
    if (phase !== 'ready' || !boot.clock) return;
    const tick = () => {
      const left = boot.clock!.expiresAt - Date.now();
      setRemainingMs(Math.max(0, left));
      if (left <= 0) setPhase('expired');
    };
    tick();
    const interval = setInterval(tick, 1000);
    return () => clearInterval(interval);
  }, [phase, boot.clock]);

  useEffect(() => {
    if (phase !== 'expired') return;
    // The session must not survive the expiry screen: if the visitor reloads,
    // the demo shell answers "expired" again rather than signing them back in.
    AuthService.logout();
    if (expiryTimer.current) clearTimeout(expiryTimer.current);
  }, [phase]);

  const restart = () => {
    clearDemoStorage();
    bootstrapped = null;
    window.location.reload();
  };

  if (statsOnly) return <DemoStats />;

  if (phase === 'expired') return <ExpiredScreen onRestart={restart} />;

  if (phase === 'failed') {
    return (
      <CenteredShell>
        <h1 className="text-xl font-black">تعذر تجهيز النسخة التجريبية</h1>
        <p className="text-sm font-bold text-red-600">{boot.error}</p>
        <button
          type="button"
          onClick={restart}
          className="w-full py-2.5 rounded-lg bg-brand-500 text-white font-bold text-sm cursor-pointer"
        >
          إعادة المحاولة
        </button>
      </CenteredShell>
    );
  }

  if (phase === 'seeding') {
    return (
      <CenteredShell>
        <h1 className="text-xl font-black">جاري تجهيز النسخة التجريبية...</h1>
        <p className="text-sm font-bold text-cream-800">بنجهّز شركة تجريبية بكل شاشاتها، لحظات فقط.</p>
      </CenteredShell>
    );
  }

  return (
    <div className="demo-app-shell" style={{ paddingTop: BANNER_HEIGHT }}>
      <DemoBanner remainingMs={remainingMs} onRestart={restart} />
      {children}
    </div>
  );
};
