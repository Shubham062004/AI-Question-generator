// One place that talks to a language model. Everything else calls llm.chat(...) and does not care
// whether the answer comes from the local model (Ollama) or from the Gemini API.

export const GEMINI_DEFAULT_MODEL = "gemini-3.8-flash";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const geminiBase = () => (process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com").replace(/\/$/, "");
const retryBaseMs = () => Number(process.env.LLM_RETRY_MS) || 2000;

export const ollamaSettings = () => {
  const ka = process.env.OLLAMA_KEEP_ALIVE || "30m";
  return {
    url: (process.env.OLLAMA_URL || "http://localhost:11434").replace(/\/$/, ""),
    model: process.env.OLLAMA_MODEL || "qwen2.5:7b",
    keepAlive: /^-?\d+$/.test(ka) ? Number(ka) : ka,
  };
};

// An error whose message is safe and useful to show to the teacher.
export class LlmError extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.name = "LlmError";
    Object.assign(this, extra);
  }
}

export function friendlyError(e) {
  if (e instanceof LlmError) return e.message;
  if (e?.cause?.code === "ECONNREFUSED" || /fetch failed/i.test(e?.message || "")) {
    return "Can't reach Ollama. Open the Ollama app and try again.";
  }
  return e?.message || "Something went wrong.";
}

// ---------- Local model (Ollama) ----------
async function ollamaChat(llm, system, user, { maxTokens = 400, temperature = 0 } = {}) {
  const o = ollamaSettings();
  llm.requests++;
  let res;
  try {
    res = await fetch(`${o.url}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: o.model,
        stream: false,
        format: "json",
        keep_alive: o.keepAlive,
        options: { temperature, top_p: temperature > 0 ? 0.9 : undefined, num_ctx: 4096, num_predict: maxTokens },
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
    });
  } catch {
    throw new LlmError("Can't reach Ollama. Open the Ollama app and try again.", { offline: true });
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new LlmError(`Ollama returned ${res.status}. ${body.slice(0, 200)}`);
  }
  return (await res.json()).message.content;
}

// ---------- Gemini API ----------
function explainGemini(status, message, model, key) {
  const msg = String(message || "").split(key).join("***");
  if (status === 400 && /api key not valid|api_key_invalid/i.test(msg)) {
    return "Gemini says this API key isn't valid. Copy it again from Google AI Studio.";
  }
  if (status === 400) return `Gemini rejected the request: ${msg}`;
  if (status === 401 || status === 403) {
    return `Gemini refused the request. Check that the API key is correct and allowed to use the Gemini API. (${msg})`;
  }
  if (status === 404) return `Gemini can't find the model "${model}". Check the model name.`;
  if (status === 429) {
    return "Gemini's rate limit was reached. Wait a minute and try again. Sending all files as one bundle uses fewer requests.";
  }
  return "Gemini is busy or unavailable right now. Try again in a moment.";
}

// Google says how long to wait in error.details (RetryInfo.retryDelay, e.g. "34s").
function retryDelayMs(err, attempt) {
  const info = (err?.error?.details || []).find((d) => String(d?.["@type"] || "").includes("RetryInfo"));
  const sec = parseFloat(info?.retryDelay);
  if (Number.isFinite(sec)) return Math.ceil(sec * 1000) + 250;
  return Math.min(30000, retryBaseMs() * 2 ** (attempt - 1));
}

function readGemini(data) {
  const cand = data?.candidates?.[0];
  if (!cand) {
    const why = data?.promptFeedback?.blockReason;
    throw new LlmError(why ? `Gemini blocked this request (${why}).` : "Gemini returned an empty answer.");
  }
  if (cand.finishReason === "MAX_TOKENS") {
    throw new LlmError("Gemini's answer was cut off because it was too long.", { truncated: true });
  }
  const text = (cand.content?.parts || [])
    .filter((p) => typeof p?.text === "string" && !p.thought)
    .map((p) => p.text)
    .join("");
  if (!text.trim()) throw new LlmError(`Gemini returned no text${cand.finishReason ? ` (${cand.finishReason})` : ""}.`);
  return text;
}

async function geminiChat(llm, key, system, user, { maxTokens = 8192, temperature = 0, schema } = {}) {
  const url = `${geminiBase()}/v1beta/models/${encodeURIComponent(llm.model)}:generateContent`;
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: "user", parts: [{ text: user }] }],
    generationConfig: {
      temperature,
      maxOutputTokens: maxTokens,
      responseMimeType: "application/json",
      ...(schema ? { responseSchema: schema } : {}),
    },
  };

  for (let attempt = 1; ; attempt++) {
    llm.requests++;
    let res;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(240000),
      });
    } catch {
      if (attempt < 3) {
        await sleep(Math.min(5000, retryBaseMs() * attempt));
        continue;
      }
      throw new LlmError("Can't reach Google's servers. Check your internet connection.", { offline: true });
    }

    if (res.ok) return readGemini(await res.json());

    const err = await res.json().catch(() => ({}));
    const retryable = res.status === 429 || res.status >= 500;
    if (retryable && attempt < 4) {
      const wait = retryDelayMs(err, attempt);
      if (wait <= 60000) {
        await sleep(wait);
        continue;
      }
    }
    throw new LlmError(explainGemini(res.status, err?.error?.message || `HTTP ${res.status}`, llm.model, key));
  }
}

// ---------- Choosing the provider ----------
export function createLlm({ provider, geminiKey = "", geminiModel = "" }) {
  const llm = { provider: provider === "gemini" ? "gemini" : "local", requests: 0 };

  if (llm.provider === "gemini") {
    llm.model = String(geminiModel || process.env.GEMINI_MODEL || GEMINI_DEFAULT_MODEL).replace(/^models\//, "").trim();
    llm.label = `Gemini (${llm.model})`;
    llm.problem = () => (geminiKey ? null : "Add your Gemini API key first, or set GEMINI_API_KEY in server/.env.");
    // The key stays inside this closure so it can never end up in a log or a JSON reply by accident.
    llm.chat = (system, user, opts) => geminiChat(llm, geminiKey, system, user, opts);
  } else {
    llm.model = ollamaSettings().model;
    llm.label = `${llm.model} (local)`;
    llm.problem = () => null;
    llm.chat = (system, user, opts) => ollamaChat(llm, system, user, opts);
  }
  return llm;
}

// The page sends its choice in headers so it works for JSON and file uploads alike.
export function llmFromRequest(req) {
  const h = (name) => String(req.headers?.[name] ?? "").trim();
  return createLlm({
    provider: h("x-llm-provider"),
    geminiKey: h("x-gemini-key") || process.env.GEMINI_API_KEY || "",
    geminiModel: h("x-gemini-model"),
  });
}
