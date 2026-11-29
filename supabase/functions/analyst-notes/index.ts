// analyst-notes — "المحلل الذكي" (Smart Analyst) AI-explanation layer.
//
// This function NEVER sees the ERP's raw data. The client (src/services/
// analystChecks.ts, pure TypeScript, read-only on erpDb.getSnapshot()) does
// every calculation itself and sends only the finished list of indicators —
// {check, severity, facts, text} — already in ready-made Egyptian Arabic.
// This function asks an OpenRouter model to (a) write one short overview
// paragraph tying the most important indicators together, and (b) optionally
// polish the phrasing of individual notes — using ONLY the numbers already
// given, never inventing a number, a cause, or a verdict of its own. The
// model never writes, posts, or changes any ERP record; it is a reviewer's
// assistant, nothing more (see the project's "دليل إضافة المحلل الذكي").
//
// Configuration (Supabase Edge Function secrets, never in code):
//   OPENROUTER_API_KEY — required. Without it this returns
//     { ok:false, reason:'not_configured' } (200, not an error) so the
//     client falls back to the code-generated text, which is ALWAYS
//     complete on its own (see analystChecks.ts) — the AI layer is a polish
//     step, never a dependency.
//   OPENROUTER_MODEL — required too, e.g. 'nvidia/nemotron-...'. Left
//     unset deliberately rather than guessing a model id here: OpenRouter's
//     free-tier catalog changes, and a wrong hardcoded slug would fail
//     silently in a worse way than just not being configured yet.
//
// Rate-limit discipline (per the project's own test notes: OpenRouter's free
// tier is ~50 requests/day and free models return 429 often, and a working
// free model can take ~30-40s to answer): the CLIENT is responsible for
// calling this at most once per explicit "حلل دلوقتي" click or once a day
// (see analystExplain.ts) — this function itself does not rate-limit, it
// only executes one already-deliberate call.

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

interface InputNote {
  check: string;
  severity: 'high' | 'warn' | 'info' | 'limit';
  facts: Record<string, unknown>;
  text: string;
}

interface OutputItem {
  index: number;
  text: string;
}

const MAX_NOTES = 25;
const REQUEST_TIMEOUT_MS = 55_000; // the project's own test saw a working free model take ~38s

const SYSTEM_PROMPT = `انت مساعد مراجعة داخلي لنظام ERP مصري. هتستلم قائمة مؤشرات جاهزة (كل واحد فيه check وseverity وfacts وtext بالعامية المصرية من كود حسابي أصلاً). مهمتك بس:
1) اكتب فقرة قصيرة (٢-٤ جمل) بالعامية المصرية تلخّص أهم المؤشرات (اللي severity بتاعها high الأول).
2) لو حابب، حسّن صياغة أي ملاحظة بالعامية المصرية بس من غير ما تغيّر أي رقم أو تضيف رقم جديد.
ممنوع تمامًا: تخترع رقم مش موجود في facts، تقول حاجة مؤكدة إن فيها غلط (كل ملاحظة هي مؤشر للمراجعة بس)، تقترح إجراء أو تعديل في النظام. رجّع JSON فقط بالشكل: {"summary": "...", "items": [{"index": 0, "text": "..."}]}. متكتبش غير الـ JSON.`;

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return reply({ ok: false, reason: 'bad_request' }, 400);

  const apiKey = Deno.env.get('OPENROUTER_API_KEY');
  const model = Deno.env.get('OPENROUTER_MODEL');
  if (!apiKey || !model) {
    return reply({ ok: false, reason: 'not_configured' });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return reply({ ok: false, reason: 'bad_request' }, 400);
  }
  const notes = (body as { notes?: unknown })?.notes;
  if (!Array.isArray(notes) || notes.length === 0) {
    return reply({ ok: false, reason: 'bad_request' }, 400);
  }
  const trimmed: InputNote[] = notes.slice(0, MAX_NOTES).map((n, i) => ({
    check: String((n as InputNote)?.check || ''),
    severity: (['high', 'warn', 'info', 'limit'] as const).includes((n as InputNote)?.severity)
      ? (n as InputNote).severity : 'info',
    facts: (n as InputNote)?.facts && typeof (n as InputNote).facts === 'object' ? (n as InputNote).facts : {},
    text: String((n as InputNote)?.text || '').slice(0, 500),
  }));

  const userContent = JSON.stringify(trimmed.map((n, i) => ({ index: i, ...n })));

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userContent },
        ],
        temperature: 0.3,
      }),
    });
    clearTimeout(timeout);

    if (res.status === 429) {
      return reply({ ok: false, reason: 'rate_limited' });
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      console.error('[analyst-notes] openrouter_http_error', res.status, text.slice(0, 300));
      return reply({ ok: false, reason: 'model_error' });
    }

    const data = await res.json().catch(() => null);
    const content: string | undefined = data?.choices?.[0]?.message?.content;
    if (!content || !content.trim()) {
      // Seen in testing: some free models return a technically-ok response
      // with an empty message. Never treat empty as success.
      return reply({ ok: false, reason: 'model_empty' });
    }

    let parsed: { summary?: unknown; items?: unknown } | null = null;
    try {
      // Models sometimes wrap JSON in a code fence despite instructions — strip it defensively.
      const cleaned = content.trim().replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```\s*$/i, '');
      parsed = JSON.parse(cleaned);
    } catch {
      return reply({ ok: false, reason: 'model_empty' });
    }

    const summary = typeof parsed?.summary === 'string' ? parsed.summary.trim() : '';
    const items: OutputItem[] = Array.isArray(parsed?.items)
      ? (parsed!.items as unknown[])
          .map((it) => ({
            index: Number((it as OutputItem)?.index),
            text: String((it as OutputItem)?.text || '').trim(),
          }))
          .filter((it) => Number.isInteger(it.index) && it.index >= 0 && it.index < trimmed.length && it.text)
      : [];

    if (!summary && items.length === 0) {
      return reply({ ok: false, reason: 'model_empty' });
    }

    return reply({ ok: true, summary, items });
  } catch (e) {
    clearTimeout(timeout);
    const aborted = e instanceof Error && e.name === 'AbortError';
    console.error('[analyst-notes]', aborted ? 'timeout' : (e instanceof Error ? e.message : String(e)));
    return reply({ ok: false, reason: aborted ? 'timeout' : 'network_error' });
  }
});
