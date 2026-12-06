// Visit counting for the public demo link (/demo).
//
// Counts three things, all of them aggregate: an open, a started session, and a
// coarse traffic source. Nothing on screen, no cookies, no identifiers, no
// personal data — the server stores one counter row per day/kind/source.
// Every call is fire-and-forget: if the endpoint is missing (local dev) or
// fails, the demo carries on untouched.

import { DEMO_MODE } from './demoMode';

const HIT_ENDPOINT = '/demo/api/hit';

export type DemoEventKind = 'open' | 'start';

export const DEMO_SOURCES = ['facebook', 'whatsapp', 'youtube', 'tiktok', 'direct', 'other'] as const;
export type DemoSource = (typeof DEMO_SOURCES)[number];

function fromUtm(value: string): DemoSource | null {
  const v = value.trim().toLowerCase();
  if (!v) return null;
  if (['fb', 'facebook', 'meta', 'ig', 'instagram'].includes(v)) return 'facebook';
  if (['wa', 'whatsapp', 'whats_app'].includes(v)) return 'whatsapp';
  if (['yt', 'youtube'].includes(v)) return 'youtube';
  if (['tt', 'tiktok'].includes(v)) return 'tiktok';
  return null;
}

function fromReferrer(referrer: string): DemoSource {
  if (!referrer) return 'direct';
  let host = '';
  try {
    host = new URL(referrer).hostname.toLowerCase();
  } catch {
    return 'other';
  }
  if (!host) return 'direct';
  if (host === window.location.hostname) return 'direct';
  if (/(^|\.)(facebook\.com|fb\.com|fb\.me|instagram\.com)$/.test(host)) return 'facebook';
  if (/(^|\.)(whatsapp\.com|wa\.me)$/.test(host)) return 'whatsapp';
  if (/(^|\.)(youtube\.com|youtu\.be)$/.test(host)) return 'youtube';
  if (/(^|\.)(tiktok\.com)$/.test(host)) return 'tiktok';
  return 'other';
}

/** Where this visit came from, judged only from the URL and the referrer. */
export function detectDemoSource(): DemoSource {
  try {
    const utm = fromUtm(new URLSearchParams(window.location.search).get('utm_source') || '');
    if (utm) return utm;
    return fromReferrer(document.referrer || '');
  } catch {
    return 'other';
  }
}

/** Count one demo event. Never throws, never blocks the page. */
export function trackDemoEvent(kind: DemoEventKind): void {
  if (!DEMO_MODE) return;
  try {
    const body = JSON.stringify({ kind, source: detectDemoSource() });
    void fetch(HIT_ENDPOINT, {
      method: 'POST',
      body,
      keepalive: true,
      credentials: 'omit',
      headers: { 'content-type': 'application/json' },
    }).catch(() => undefined);
  } catch {
    // Counting must never disturb the demo.
  }
}
