// Cloudflare Worker in front of the demo: serves the built SPA and counts visits.
//
// Storage is Workers KV on the same free Cloudflare account: one key per
// day/kind/source holding a plain number (`d:2026-12-06:open:facebook`). Only
// aggregate counters are stored — no cookie, no IP, no user agent, no visitor id
// — so there is nothing personal in the store to leak.
//
// Routes:
//   POST /demo/api/hit    { kind: 'open'|'start', source } -> 204
//   GET  /demo/api/stats?key=...  -> totals + sources + days (needs the secret)
//   everything else       -> the SPA assets
//
// Deploy: wrangler deploy --config wrangler.demo.jsonc
// Secrets: DEMO_STATS_KEY (long random key the owner types on /demo/stats)

interface Env {
  ASSETS: { fetch: (request: Request) => Promise<Response> };
  DEMO_KV: {
    get: (key: string) => Promise<string | null>;
    put: (key: string, value: string) => Promise<void>;
    list: (opts: { prefix: string }) => Promise<{ keys: Array<{ name: string }> }>;
  };
  DEMO_STATS_KEY?: string;
}

const KINDS = ['open', 'start'];
const SOURCES = ['facebook', 'whatsapp', 'youtube', 'tiktok', 'direct', 'other'];

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function dayKey(now: Date): string {
  // Africa/Cairo is the owner's day boundary; UTC would roll the day over three
  // hours late for him.
  const cairo = new Date(now.getTime() + 2 * 60 * 60 * 1000);
  return cairo.toISOString().slice(0, 10);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/demo/api/hit' && request.method === 'POST') {
      // Same-origin only: a page on another site cannot inflate the counter.
      const origin = request.headers.get('origin');
      if (origin && origin !== url.origin) return json({ error: 'bad origin' }, 403);
      let body: { kind?: string; source?: string };
      try {
        body = (await request.json()) as { kind?: string; source?: string };
      } catch {
        return json({ error: 'bad body' }, 400);
      }
      const kind = String(body.kind || '');
      const source = String(body.source || 'other');
      if (!KINDS.includes(kind)) return json({ error: 'bad kind' }, 400);
      const safeSource = SOURCES.includes(source) ? source : 'other';
      const key = `d:${dayKey(new Date())}:${kind}:${safeSource}`;
      // Read-modify-write: KV has no atomic increment. Demo traffic is a handful
      // of visits a day, and a lost increment now and then changes nothing here.
      const current = Number(await env.DEMO_KV.get(key)) || 0;
      await env.DEMO_KV.put(key, String(current + 1));
      return new Response(null, { status: 204 });
    }

    if (url.pathname === '/demo/api/stats' && request.method === 'GET') {
      const key = url.searchParams.get('key') || request.headers.get('x-demo-key') || '';
      if (!env.DEMO_STATS_KEY || key !== env.DEMO_STATS_KEY) return json({ error: 'unauthorized' }, 401);
      const { keys } = await env.DEMO_KV.list({ prefix: 'd:' });
      const totals = { open: 0, start: 0 };
      const bySource = new Map<string, number>();
      const byDay = new Map<string, { open: number; start: number }>();
      for (const entry of keys) {
        const [, day, kind, source] = entry.name.split(':');
        const hits = Number(await env.DEMO_KV.get(entry.name)) || 0;
        if (kind === 'open') totals.open += hits;
        if (kind === 'start') totals.start += hits;
        bySource.set(source, (bySource.get(source) || 0) + hits);
        const row = byDay.get(day) || { open: 0, start: 0 };
        if (kind === 'open') row.open += hits;
        if (kind === 'start') row.start += hits;
        byDay.set(day, row);
      }
      return json({
        open: totals.open,
        start: totals.start,
        sources: [...bySource.entries()]
          .map(([source, hits]) => ({ source, hits }))
          .sort((a, b) => b.hits - a.hits),
        days: [...byDay.entries()]
          .map(([day, v]) => ({ day, open: v.open, start: v.start }))
          .sort((a, b) => (a.day < b.day ? 1 : -1))
          .slice(0, 30),
      });
    }

    // /demo is the page customers land on from ads and shares: serve the
    // landing document (SEO head + loading shell) instead of the app shell.
    if (url.pathname === '/demo' || url.pathname === '/demo/') {
      const landing = new URL('/demo.html', url.origin);
      return env.ASSETS.fetch(new Request(landing.toString(), request));
    }

    return env.ASSETS.fetch(request);
  },
};
