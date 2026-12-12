// Talks to a language model that speaks the common "chat completions" format.
// Works with Google's Gemini today, and later with a model running on the Pi or a PC
// (llama.cpp, Ollama and LM Studio all speak this same format), by changing `baseUrl` and `model`.
//
//   const ask = makeAsk({ model: 'gemini-3.5-flash-lite', backups: ['gemini-flash-lite-latest'], key });
//   const { json, ms } = await ask({ system, text, image, schema });

export const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';

export function makeAsk({ baseUrl = GEMINI_URL, model, backups = [], key = '', reasoning = 'low', timeoutMs = 12000 }) {
  const models = [model, ...backups];
  // Try the main model (twice if it says it's busy); if it's still busy, down or too slow, try the
  // backups in order. request.noBackup = true: only the main model.
  return async function ask(request) {
    let lastError;
    for (const m of request.noBackup ? [model] : models) {
      for (let attempt = 0; attempt < (m === model ? 2 : 1); attempt++) {
        try {
          return await askOne(m, request);
        } catch (e) {
          lastError = e;
          if (request.signal?.aborted) throw e;                     // the caller cancelled: stop
          const busy = [429, 500, 502, 503, 504].includes(e.status) || e.name === 'TimeoutError';
          if (!busy) throw e;
          if (e.status !== 503) break;                              // only "busy right now" is worth a quick retry
          await new Promise((r) => setTimeout(r, 700));
        }
      }
    }
    throw lastError;
  };

  async function askOne(m, { system, text, image = null, schema, maxTokens = 600, signal = null }) {
    const content = [{ type: 'text', text }];
    if (image) content.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image}` } });
    const body = {
      model: m,
      messages: [{ role: 'system', content: system }, { role: 'user', content }],
      max_tokens: maxTokens,
      response_format: { type: 'json_schema', json_schema: { name: 'plan', schema } },
    };
    if (reasoning && !/^gemma/.test(m)) body.reasoning_effort = reasoning;   // Gemma doesn't take this setting
    const headers = { 'Content-Type': 'application/json' };
    if (key) headers.Authorization = `Bearer ${key}`;
    const started = Date.now();
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST', headers, body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const err = new Error(`${m} said ${res.status}: ${(await res.text()).slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    const ms = Date.now() - started;
    const raw = data.choices?.[0]?.message?.content ?? '';
    return { json: parseJson(raw), raw, ms, usage: data.usage, model: m };
  }
}

// Models sometimes wrap JSON in ```json fences or add a sentence; take the outermost {...}.
function parseJson(raw) {
  try { return JSON.parse(raw); } catch { /* fall through */ }
  const a = raw.indexOf('{'), b = raw.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(raw.slice(a, b + 1)); } catch { /* fall through */ } }
  return null;
}
