// fetch-fx-rate — fetches the official USD/EGP rate published by Egypt's
// central bank (CBE), via Frankfurter's CBE provider feed, and stores it in
// public.fx_rates. Called two ways:
//   1) Daily by pg_cron + pg_net (see supabase/cloud-store/004_fx_rates.sql)
//      with an empty body — fetches just today's rate.
//   2) On demand by the client (src/services/fxRateSync.ts,
//      backfillFxRatesIfNeeded) with { from, to } — backfills a whole
//      historical range in ONE call, using Frankfurter's range endpoint
//      rather than looping day by day.
//
// This is the ONLY writer of public.fx_rates: the table's RLS has no
// INSERT/UPDATE/DELETE policies at all, so this can only work through the
// service-role key used here. No ERP user, however privileged, can write or
// fabricate an exchange rate from the app itself.
//
// Never invents a value: if Frankfurter is unreachable, or its response
// doesn't parse into real positive numbers, NOTHING is written — a missing
// day is exactly what FxRateCheckService.checkDocument() is built to report
// honestly (as 'not_available', or carried forward from the last available
// business day), rather than silently treating it as fine.
//
// Endpoint shape confirmed against Frankfurter's own OpenAPI spec
// (api.frankfurter.dev/v2/openapi.json): GET /v2/providers/{provider}/rates
// ?base=usd&quotes=egp&from=YYYY-MM-DD&to=YYYY-MM-DD returns a JSON array of
// { date, base, quote, rate } objects — no guessing needed.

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

function todayUtcDateStr(): string {
  return new Date().toISOString().slice(0, 10);
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

interface FrankfurterRateRow {
  date?: unknown;
  base?: unknown;
  quote?: unknown;
  rate?: unknown;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });

  let body: { from?: unknown; to?: unknown } = {};
  if (req.method === 'POST') {
    body = await req.json().catch(() => ({}));
  }

  const today = todayUtcDateStr();
  const from = typeof body.from === 'string' && DATE_RE.test(body.from) ? body.from : today;
  const to = typeof body.to === 'string' && DATE_RE.test(body.to) ? body.to : today;
  if (from > to) {
    return reply({ ok: false, error: 'invalid_range: from is after to' }, 400);
  }

  const FRANKFURTER_URL =
    `https://api.frankfurter.dev/v2/providers/cbe/rates?base=usd&quotes=egp&from=${from}&to=${to}`;

  let rows: Array<{ date: string; rate: number }> = [];
  let fetchError: string | null = null;

  try {
    const res = await fetch(FRANKFURTER_URL, { headers: { Accept: 'application/json' } });
    const text = await res.text();

    if (!res.ok) {
      // A 404 just means CBE published nothing anywhere in this range
      // (e.g. a range entirely on weekends) — not a real error, but we
      // still report it honestly rather than writing anything.
      fetchError = `frankfurter_http_${res.status}: ${text.slice(0, 300)}`;
    } else {
      let json: unknown = null;
      try { json = JSON.parse(text); } catch { /* handled below */ }
      if (!Array.isArray(json)) {
        fetchError = `unexpected_response_shape: ${text.slice(0, 300)}`;
      } else {
        rows = (json as FrankfurterRateRow[])
          .map(r => {
            const d = typeof r.date === 'string' ? r.date : '';
            const rate = typeof r.rate === 'number' ? r.rate : Number(r.rate);
            return { date: d, rate };
          })
          .filter(r => DATE_RE.test(r.date) && Number.isFinite(r.rate) && r.rate > 0);
        if (rows.length === 0) {
          fetchError = `no_usable_rows: ${text.slice(0, 300)}`;
        }
      }
    }
  } catch (e) {
    fetchError = `fetch_failed: ${e instanceof Error ? e.message : String(e)}`;
  }

  if (rows.length === 0) {
    // Never write a fabricated/guessed rate. Logged (visible via Supabase's
    // Edge Function logs) so a persistent parsing mismatch can be fixed.
    console.error('[fetch-fx-rate]', fetchError, { from, to });
    return reply({ ok: false, error: fetchError, from, to }, 502);
  }

  const url = Deno.env.get('SUPABASE_URL')!;
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

  const fetchedAt = new Date().toISOString();
  const { error: upsertError } = await admin.from('fx_rates').upsert(
    rows.map(r => ({ rate_date: r.date, rate: r.rate, source: 'frankfurter_cbe', fetched_at: fetchedAt })),
    { onConflict: 'rate_date' },
  );

  if (upsertError) {
    console.error('[fetch-fx-rate] upsert failed:', upsertError.message);
    return reply({ ok: false, error: upsertError.message }, 500);
  }

  return reply({ ok: true, from, to, count: rows.length });
});
