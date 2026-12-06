// Demo mode (/demo): a self-contained, time-limited copy of the ERP for the
// public demo link. Imported by db.ts and auth.ts, so it must not import them.
//
// What "demo mode" changes:
//   * the app boots straight into a demo company — no license key, no sign-in,
//     no Supabase connection at all (main.tsx skips both gates);
//   * every read and write goes to its OWN localStorage keys, so the demo can
//     never touch the real company's data on the same browser;
//   * the session lasts 60 minutes from the first open, then the demo shell
//     shows the "trial ended" screen.

export const DEMO_PATH = '/demo';
export const DEMO_DURATION_MS = 60 * 60 * 1000;

/** True for /demo and anything under it (e.g. /demo/sales). */
export function isDemoPath(pathname: string): boolean {
  const p = (pathname || '').replace(/\/+$/, '').toLowerCase();
  return p === DEMO_PATH || p.startsWith(`${DEMO_PATH}/`);
}

/** Fixed for the lifetime of the page load — the storage keys depend on it. */
export const DEMO_MODE: boolean = (() => {
  try {
    if (typeof window === 'undefined') return false;
    return isDemoPath(window.location.pathname);
  } catch {
    return false;
  }
})();

/** Separate storage namespace, so demo data can never mix with real data. */
export const DEMO_STORAGE_KEYS = {
  database: 'yz_erp_demo_db_v1',
  session: 'yz_erp_demo_session_v1',
  loginAttempts: 'yz_erp_demo_login_attempts',
  clock: 'yz_erp_demo_clock_v1',
} as const;

export interface DemoClock {
  startedAt: number;
  expiresAt: number;
}

export function readDemoClock(): DemoClock | null {
  try {
    const raw = localStorage.getItem(DEMO_STORAGE_KEYS.clock);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as DemoClock;
    if (typeof parsed?.expiresAt !== 'number' || typeof parsed?.startedAt !== 'number') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeDemoClock(clock: DemoClock): void {
  try {
    localStorage.setItem(DEMO_STORAGE_KEYS.clock, JSON.stringify(clock));
  } catch {
    /* the demo still runs for this page load; it just won't survive a reload */
  }
}

/** Wipe every demo key (database, session, clock) — used by "start a new session". */
export function clearDemoStorage(): void {
  try {
    Object.values(DEMO_STORAGE_KEYS).forEach(key => localStorage.removeItem(key));
  } catch {
    /* nothing else to do */
  }
}

/** mm:ss for the banner countdown. */
export function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}
