// fetch-fx-rate — daily job (triggered by pg_cron + pg_net, see
// supabase/cloud-store/004_fx_rates.sql) that fetches the official
// USD/EGP rate published by Egypt's central bank (CBE), via Frankfurter's
// CBE provider feed, and stores it in public.fx_rates.
//
// This is the ONLY writer of public.fx_rates: the table's RLS has no
// INSERT/UPDATE/DELETE policies at all, so this can only work through the
// service-role key used here. No ERP user, however privileged, can write or
// fabricate an exchange rate from the app itself.
//
// Never invents a value: if Frankfurter is unreachable, or its response
// doesn't parse into a real positive number, NOTHING is written — a missing
// day is exactly what FxRateCheckService.checkDocument() is built to report
// honestly as 'not_available', rather than silently treating it as fine.
//
// Callable manually at any time (e.g. to backfill today's rate on demand):
// POST with an empty body, Authorization: Bearer <anon-or-service-role key>.

import { createClient } from 'jsr:@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

/** Frankfurter's exact response shape for this endpoint isn't fully
 * documented publicly, so this pulls a positive finite number out of
 * whichever of these plausible shapes the live response actually uses,
 * rather than assuming one and failing silently on the others:
 *   { rate: 48.5 }
 *   { data: { rate: 48.5 } }
 *   { rates: { EGP: 48.5 } }  /  { rates: { egp: 48.5 } }
 */
function extractRate(body: unknown): number | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  const candidates: unknown[] = [
    b.rate,
    (b.data as Record<string, unknown> | undefined)?.rate,
    (b.rates as Record<string, unknown> | undefined)?.EGP,
    (b.rates as Record<string, unknown> | undefined)?.egp,
  ];
  for (const c of candidates) {
    const n = typeof c === 'number' ? c : typeof c === 'string' ? Number(c) : NaN;
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function extractDate(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  const d = (typeof b.date === 'string' && b.date)
    || (typeof (b.data as Record<string, unknown> | undefined)?.date === 'string' && (b.data as Record<string, unknown>).date as string);
  if (d && /^\d{4}-\d{2}-\d{2}$/.test(d as string)) return d as string;
  return null;
}

function todayUtcDateStr(): string {
  return new Date().toISOString().slice(0, 10);
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });

  const FRANKFURTER_URL = 'https://api.frankfurter.dev/v2/providers/cbe/rate/usd/egp';

  let rate: number | null = null;
  let rateDate: string | null = null;
  let fetchError: string | null = null;

  try {
    const res = await fetch(FRANKFURTER_URL, { headers: { Accept: 'application/json' } });
    const text = await res.text();
    let json: unknown = null;
    try { json = JSON.parse(text); } catch { /* handled below */ }

    if (!res.ok) {
      fetchError = `frankfurter_http_${res.status}: ${text.slice(0, 300)}`;
    } else {
      rate = extractRate(json);
      rateDate = extractDate(json);
      if (rate === null) {
        fetchError = `could_not_parse_rate: ${text.slice(0, 300)}`;
      }
    }
  } catch (e) {
    fetchError = `fetch_failed: ${e instanceof Error ? e.message : String(e)}`;
  }

  if (rate === null) {
    // Never write a fabricated/guessed rate. Logged (visible via Supabase's
    // Edge Function logs) so a persistent parsing mismatch can be fixed.
    console.error('[fetch-fx-rate]', fetchError);
    return reply({ ok: false, error: fetchError }, 502);
  }

  const effectiveDate = rateDate || todayUtcDateStr();

  const url = Deno.env.get('SUPABASE_URL')!;
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

  const { error: upsertError } = await admin.from('fx_rates').upsert(
    { rate_date: effectiveDate, rate, source: 'frankfurter_cbe', fetched_at: new Date().toISOString() },
    { onConflict: 'rate_date' }
  );

  if (upsertError) {
    console.error('[fetch-fx-rate] upsert failed:', upsertError.message);
    return reply({ ok: false, error: upsertError.message }, 500);
  }

  return reply({ ok: true, date: effectiveDate, rate });
});
