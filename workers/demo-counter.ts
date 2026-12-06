// Cloudflare Worker in front of the demo: serves the built SPA and counts visits.
//
// Storage is D1 (SQLite on the same free Cloudflare account): atomic upserts
// instead of KV's read-modify-write, and SQL grouping for the day/source tables.
// A row is (day, kind, source, hits) — aggregate counters only, so there is
// nothing personal to store: no cookie, no IP, no user agent, no visitor id.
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
  DEMO_COUNTER: any;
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
      await env.DEMO_COUNTER.prepare(
        `INSERT INTO demo_events (day, kind, source, hits) VALUES (?, ?, ?, 1)
         ON CONFLICT(day, kind, source) DO UPDATE SET hits = hits + 1`,
      )
        .bind(dayKey(new Date()), kind, safeSource)
        .run();
      return new Response(null, { status: 204 });
    }

    if (url.pathname === '/demo/api/stats' && request.method === 'GET') {
      const key = url.searchParams.get('key') || request.headers.get('x-demo-key') || '';
      if (!env.DEMO_STATS_KEY || key !== env.DEMO_STATS_KEY) return json({ error: 'unauthorized' }, 401);
      const { results } = await env.DEMO_COUNTER.prepare(
        `SELECT day, kind, source, hits FROM demo_events ORDER BY day DESC`,
      ).all();
      const rows = (results || []) as Array<{ day: string; kind: string; source: string; hits: number }>;
      const totals = { open: 0, start: 0 };
      const bySource = new Map<string, number>();
      const byDay = new Map<string, { open: number; start: number }>();
      for (const row of rows) {
        if (row.kind === 'open') totals.open += row.hits;
        if (row.kind === 'start') totals.start += row.hits;
        bySource.set(row.source, (bySource.get(row.source) || 0) + row.hits);
        const day = byDay.get(row.day) || { open: 0, start: 0 };
        if (row.kind === 'open') day.open += row.hits;
        if (row.kind === 'start') day.start += row.hits;
        byDay.set(row.day, day);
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

    return env.ASSETS.fetch(request);
  },
};
