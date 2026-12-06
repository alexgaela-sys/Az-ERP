// analystExplain.ts — client side of the Smart Analyst's AI layer.
//
// Takes the finished, already-computed indicator list from
// src/services/analystChecks.ts (runAnalystChecks) and optionally asks the
// 'analyst-notes' Edge Function to add a short Egyptian-Arabic overview and
// polish individual notes' phrasing via OpenRouter.
//
// The code-generated `text` on every AnalystCheckResult (see analystChecks.ts)
// is ALWAYS a complete, correct Egyptian-Arabic sentence on its own — the AI
// call is a pure enhancement, never a dependency. Any failure here (not
// configured yet, rate-limited, timed out, empty model response, offline)
// falls back to exactly that code-generated text with no visible error,
// exactly per the project's own guide ("النص الاحتياطي من الكود إجباري").
//
// Rate-limit discipline: OpenRouter's free tier is small (~50 req/day) and
// free models return 429 often, so this is called at most once per explicit
// "حلل دلوقتي" click, or automatically once per rolling 24h — never on
// every render or every dashboard visit.

import { readSupabaseConfigFromEnv } from './cloud/supabaseHttpStore';
import { AnalystCheckResult } from './analystChecks';
import { DEMO_MODE } from './demoMode';

const LAST_AUTO_CALL_KEY = 'yz_erp_analyst_last_ai_call';
const AUTO_INTERVAL_MS = 24 * 60 * 60 * 1000; // once a day at most, automatically

export type AnalystExplainReason =
  | 'not_configured' | 'rate_limited' | 'model_error' | 'model_empty'
  | 'timeout' | 'network_error' | 'bad_request' | 'no_config' | 'no_notes';

export interface AnalystExplainResult {
  /** True only when the AI actually returned something usable. */
  ok: boolean;
  reason?: AnalystExplainReason;
  /** Short Egyptian-Arabic overview paragraph, or null when unavailable
   *  (the UI simply shows no overview line in that case — the per-note
   *  text below is already complete and correct without it). */
  summary: string | null;
  /** Every input note, with `text` replaced by the AI's polished phrasing
   *  wherever it supplied one for that index — otherwise left exactly as
   *  analystChecks.ts generated it. Order and content of `facts` are
   *  untouched either way. */
  notes: AnalystCheckResult[];
}

function readLastAutoCall(): number {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(LAST_AUTO_CALL_KEY) : null;
    return raw ? Number(raw) || 0 : 0;
  } catch {
    return 0;
  }
}

function writeLastAutoCall(ts: number) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(LAST_AUTO_CALL_KEY, String(ts));
  } catch {
    // best-effort only
  }
}

/** True once per rolling 24h — gates an automatic (non-button) AI call. A
 *  manual "حلل دلوقتي" click should ignore this and call explainAnalystNotes
 *  with force:true instead. */
export function canAutoRunAiExplain(): boolean {
  return Date.now() - readLastAutoCall() > AUTO_INTERVAL_MS;
}

/**
 * Sends the already-computed notes to the analyst-notes Edge Function and
 * returns them merged with the AI's polish/overview when available, or
 * unchanged (with ok:false and a reason) when it isn't. Never throws.
 */
export async function explainAnalystNotes(
  notes: AnalystCheckResult[],
  opts: { force?: boolean } = {},
): Promise<AnalystExplainResult> {
  if (notes.length === 0) {
    return { ok: false, reason: 'no_notes', summary: null, notes };
  }
  if (!opts.force && !canAutoRunAiExplain()) {
    return { ok: false, reason: 'rate_limited', summary: null, notes };
  }

  // /demo never calls the AI function: the demo link must not reach the
  // project's Supabase at all. The code-generated notes are complete on their
  // own (see the note at the top of this file).
  if (DEMO_MODE) {
    return { ok: false, reason: 'no_config', summary: null, notes };
  }

  const cfg = readSupabaseConfigFromEnv();
  if (!cfg) {
    return { ok: false, reason: 'no_config', summary: null, notes };
  }

  writeLastAutoCall(Date.now());

  try {
    const res = await fetch(`${cfg.url}/functions/v1/analyst-notes`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.anonKey}`,
        apikey: cfg.anonKey,
      },
      body: JSON.stringify({
        notes: notes.map(n => ({ check: n.check, severity: n.severity, facts: n.facts, text: n.text })),
      }),
    });
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== 'object' || data.ok !== true) {
      const reason: AnalystExplainReason = (data && typeof data.reason === 'string') ? data.reason : 'network_error';
      return { ok: false, reason, summary: null, notes };
    }

    const polishedByIndex = new Map<number, string>();
    if (Array.isArray(data.items)) {
      for (const it of data.items) {
        if (Number.isInteger(it?.index) && typeof it?.text === 'string' && it.text.trim()) {
          polishedByIndex.set(it.index, it.text.trim());
        }
      }
    }
    const merged = notes.map((n, i) => (polishedByIndex.has(i) ? { ...n, text: polishedByIndex.get(i)! } : n));

    return {
      ok: true,
      summary: typeof data.summary === 'string' && data.summary.trim() ? data.summary.trim() : null,
      notes: merged,
    };
  } catch {
    return { ok: false, reason: 'network_error', summary: null, notes };
  }
}
