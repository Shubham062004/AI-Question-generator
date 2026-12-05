import { useState } from "react";
import { llmHeaders } from "./shared.js";

const GEMINI_MODELS = ["gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite", "gemini-2.5-pro", "gemini-2.5-flash"];

// Choose between the local model and the Gemini API.
export default function LlmPanel({ llm, setLlm, health, disabled }) {
  const [show, setShow] = useState(false);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState(null); // { ok, text }

  const keyInEnv = !!health?.geminiKeyInEnv;
  const hasKey = !!(llm.geminiKey.trim() || keyInEnv);
  const set = (patch) => {
    setResult(null);
    setLlm((l) => ({ ...l, ...patch }));
  };

  async function test() {
    setTesting(true);
    setResult(null);
    try {
      const res = await fetch("/api/llm/test", { method: "POST", headers: llmHeaders(llm) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || "The test failed.");
      setResult({ ok: true, text: `Works. ${d.model} answered in ${d.ms < 1000 ? `${d.ms} ms` : `${(d.ms / 1000).toFixed(1)} s`}.` });
    } catch (e) {
      setResult({
        ok: false,
        text: health?.server === false ? "Start the server first (top right), then test again." : e.message,
      });
    }
    setTesting(false);
  }

  return (
    <section className="panel llm">
      <div className="llm-head">
        <strong>Model used for checking and writing</strong>
        <div className="tabs" role="radiogroup" aria-label="Model">
          {[
            ["local", "Local (Ollama)"],
            ["gemini", "Gemini API"],
          ].map(([id, label]) => (
            <button
              key={id}
              role="radio"
              aria-checked={llm.provider === id}
              disabled={disabled}
              className={`tab ${llm.provider === id ? "active" : ""}`}
              onClick={() => set({ provider: id })}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {llm.provider === "local" ? (
        <p className="meta" style={{ margin: "8px 0 0" }}>
          Runs on this computer with {health?.model || "your local model"}. Nothing leaves your PC.
        </p>
      ) : (
        <>
          <div className="form-grid">
            <label className="field">
              <span>
                Gemini API key {keyInEnv && <em> · optional, the server already has one</em>}
              </span>
              <div className="keyrow">
                <input
                  type={show ? "text" : "password"}
                  autoComplete="off"
                  spellCheck={false}
                  value={llm.geminiKey}
                  placeholder={keyInEnv ? "Using the key from server/.env" : "Paste your key here"}
                  onChange={(e) => set({ geminiKey: e.target.value })}
                />
                <button type="button" className="small" onClick={() => setShow((s) => !s)}>
                  {show ? "Hide" : "Show"}
                </button>
              </div>
            </label>
            <label className="field">
              <span>Model</span>
              <input type="text" list="gemini-models" value={llm.geminiModel} onChange={(e) => set({ geminiModel: e.target.value })} />
              <datalist id="gemini-models">
                {GEMINI_MODELS.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </label>
          </div>

          <label className="check inline" style={{ marginTop: 12 }}>
            <input type="checkbox" checked={llm.remember} onChange={(e) => set({ remember: e.target.checked })} />
            <span>
              Remember the key in this browser
              <small>It is saved on this computer only. Leave this off on a shared computer, or put the key in server/.env instead.</small>
            </span>
          </label>

          <div className="actions-row" style={{ alignItems: "center" }}>
            <button className="small" disabled={testing || !hasKey} onClick={test}>
              {testing ? "Testing…" : "Test key"}
            </button>
            {result && <span className={result.ok ? "okc" : "badc"}>{result.text}</span>}
          </div>

          <p className="notice privacy">
            Your files and the students' answers are sent to Google. On the free tier Google may use them to improve its products; paid usage is not used that way.
            Get a key at{" "}
            <a href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer">
              Google AI Studio
            </a>
            .
          </p>
        </>
      )}
    </section>
  );
}
