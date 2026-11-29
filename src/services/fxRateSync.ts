// fxRateSync — pulls the server-managed public.fx_rates table into the
// local snapshot's fxRates array, for use by FxRateCheckService.
//
// This is a read-only mirror, not part of the generic change-feed sync
// (CloudSync explicitly ignores 'fxRates' — see services/cloud/syncEngine.ts,
// NEVER_SYNCED_COLLECTIONS): fx_rates lives in its own real Postgres table,
// written only by the fetch-fx-rate Edge Function's service-role key, and
// read here directly via PostgREST with the project's public anon key —
// exactly the same mechanism services/license.ts already uses for license
// checks (see readSupabaseConfigFromEnv in services/cloud/supabaseHttpStore.ts),
// so this works identically for both the desktop/Electron build and the
// cloud/PWA build, regardless of CLOUD_STORAGE_MODE.
//
// Best-effort only: a failed or offline fetch leaves whatever was already
// cached locally untouched (never clears it, never fabricates a reading) —
// FxRateCheckService.getOfficialRate() simply reports 'not_available' for
// any date this device hasn't got a row for yet.

import { erpDb } from './db';
import { readSupabaseConfigFromEnv } from './cloud/supabaseHttpStore';
import { FxRate } from '../types/erp';

interface RawFxRateRow {
  rate_date: string;
  rate: number | string;
  source: string;
  fetched_at: string;
}

function isValidRow(row: unknown): row is RawFxRateRow {
  if (!row || typeof row !== 'object') return false;
  const r = row as Record<string, unknown>;
  return typeof r.rate_date === 'string'
    && (typeof r.rate === 'number' || typeof r.rate === 'string')
    && Number.isFinite(Number(r.rate))
    && Number(r.rate) > 0;
}

/**
 * Fetches every row currently in public.fx_rates and merges them into
 * erpDb's local fxRates cache (upsert by date; never removes a date this
 * fetch didn't return, since a short/partial response should never erase
 * previously-known rates). Safe to call repeatedly (e.g. once per app
 * launch, or periodically while online) — it never throws.
 */
export async function syncFxRatesFromServer(): Promise<{ ok: boolean; count: number }> {
  const cfg = readSupabaseConfigFromEnv();
  if (!cfg) return { ok: false, count: 0 };

  try {
    const res = await fetch(
      `${cfg.url}/rest/v1/fx_rates?select=rate_date,rate,source,fetched_at&order=rate_date.desc&limit=400`,
      {
        headers: {
          Authorization: `Bearer ${cfg.anonKey}`,
          apikey: cfg.anonKey,
        },
      },
    );
    if (!res.ok) return { ok: false, count: 0 };
    const data = await res.json().catch(() => null);
    if (!Array.isArray(data)) return { ok: false, count: 0 };

    const rows: FxRate[] = data.filter(isValidRow).map((r: RawFxRateRow) => ({
      id: r.rate_date,
      date: r.rate_date,
      rate: Number(r.rate),
      source: r.source === 'manual' ? 'manual' : 'frankfurter_cbe',
      fetchedAt: r.fetched_at,
    }));
    if (rows.length === 0) return { ok: true, count: 0 };

    erpDb.mutate(draft => {
      const byDate = new Map(draft.fxRates.map(r => [r.date, r]));
      for (const row of rows) byDate.set(row.date, row);
      draft.fxRates = Array.from(byDate.values()).sort((a, b) => b.date.localeCompare(a.date));
    });

    return { ok: true, count: rows.length };
  } catch {
    return { ok: false, count: 0 };
  }
}
