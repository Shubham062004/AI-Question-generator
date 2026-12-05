import { useCallback, useEffect, useState } from "react";
import CheckerPage from "./CheckerPage.jsx";
import GeneratorPage from "./GeneratorPage.jsx";
import LlmPanel from "./LlmPanel.jsx";

const TABS = [
  ["generate", "Paper generator"],
  ["check", "Answer checker"],
];

const HEADINGS = {
  generate: {
    title: "Question paper generator",
    sub: "Upload study material, choose the question types and marks, and the local model writes a paper you can copy or download as JSON.",
  },
  check: {
    title: "Theory answer checker",
    sub: "Upload up to 10 JSON files. The local model compares each student answer with the expected answer and gives marks and feedback.",
  },
};

const LLM_KEY = "qgen.llm.v2";
const KEY_KEY = "qgen.geminiKey";

function loadLlm() {
  const base = { provider: "local", geminiModel: "gemini-3.8-flash", geminiKey: "", remember: false };
  try {
    const saved = JSON.parse(localStorage.getItem(LLM_KEY) || "null") || {};
    const remember = !!saved.remember;
    return {
      provider: saved.provider === "gemini" ? "gemini" : "local",
      geminiModel: saved.geminiModel || base.geminiModel,
      remember,
      geminiKey: remember ? localStorage.getItem(KEY_KEY) || "" : "",
    };
  } catch {
    return base;
  }
}

export default function App() {
  const [tab, setTab] = useState(() => {
    try {
      return localStorage.getItem("qgen.tab") === "check" ? "check" : "generate";
    } catch {
      return "generate";
    }
  });
  const [llm, setLlm] = useState(loadLlm);
  const [health, setHealth] = useState(null);
  const [busy, setBusy] = useState(null); // "start" | "stop" while the API server is changing state
  const [controlError, setControlError] = useState("");
  const [working, setWorking] = useState({ check: false, generate: false });

  const setCheckWorking = useCallback((v) => setWorking((w) => (w.check === v ? w : { ...w, check: v })), []);
  const setGenerateWorking = useCallback((v) => setWorking((w) => (w.generate === v ? w : { ...w, generate: v })), []);
  const anyWorking = working.check || working.generate;

  function chooseTab(id) {
    setTab(id);
    try {
      localStorage.setItem("qgen.tab", id);
    } catch {
      /* ignore */
    }
  }

  // Remember the choice. The key is only stored when "Remember" is ticked.
  useEffect(() => {
    try {
      localStorage.setItem(LLM_KEY, JSON.stringify({ provider: llm.provider, geminiModel: llm.geminiModel, remember: llm.remember }));
      if (llm.remember) localStorage.setItem(KEY_KEY, llm.geminiKey);
      else localStorage.removeItem(KEY_KEY);
    } catch {
      /* ignore */
    }
  }, [llm]);

  // Poll backend + Ollama status
  const refresh = useCallback(async () => {
    try {
      const r = await fetch("/api/health");
      setHealth(await r.json());
    } catch {
      setHealth({ server: false });
    }
  }, []);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 5000);
    return () => clearInterval(t);
  }, [refresh]);

  async function control(action) {
    setBusy(action);
    setControlError("");
    try {
      const res = await fetch(`/control/${action}?provider=${llm.provider}`, { method: "POST" });
      let data = {};
      try {
        data = await res.json();
      } catch {
        /* not JSON */
      }
      if (!res.ok) throw new Error(data.error || "Start and stop only work while the website runs with `npm run dev` in the client folder.");
      if (action === "stop" && data.model === "failed") {
        setControlError(`The server stopped, but ${data.modelName} could not be unloaded from memory. Run: ollama stop ${data.modelName}`);
      }
    } catch (e) {
      setControlError(e.message);
    }
    await refresh();
    setBusy(null);
  }

  const h = HEADINGS[tab];
  const gemini = llm.provider === "gemini";
  const hasKey = !!(llm.geminiKey.trim() || health?.geminiKeyInEnv);
  let notReady = "";
  if (!health) notReady = "Connecting to the server…";
  else if (health.server === false) notReady = "Start the server first (top right).";
  else if (!gemini && !health.ollama) notReady = "Ollama isn't running. Open the Ollama app.";
  else if (!gemini && !health.modelReady) notReady = `The model isn't installed. Run: ollama pull ${health.model}`;
  else if (gemini && !hasKey) notReady = "Add your Gemini API key above.";
  const ready = !notReady;

  return (
    <div className="page">
      <header className="top">
        <div>
          <h1>{h.title}</h1>
          <p className="sub">{h.sub}</p>
        </div>
        <div className="top-right">
          <StatusPill health={health} llm={llm} hasKey={hasKey} />
          {health && (
            <button
              className={`small ${health.server === false ? "solid" : "danger"}`}
              disabled={!!busy || anyWorking}
              onClick={() => control(health.server === false ? "start" : "stop")}
              title={
                anyWorking
                  ? "Wait for the current job to finish"
                  : health.server === false
                  ? gemini
                    ? "Starts the API server"
                    : `Starts the API and loads ${health.model || "the model"} into memory`
                  : gemini
                  ? "Stops the API server (and unloads the local model if it is loaded)"
                  : `Stops the API and unloads ${health.model} from memory`
              }
            >
              {busy === "start"
                ? "Starting…"
                : busy === "stop"
                ? "Stopping…"
                : `${health.server === false ? "Start" : "Stop"} server${gemini ? "" : " & model"}`}
            </button>
          )}
        </div>
      </header>

      <div className="tabs main-tabs" role="tablist">
        {TABS.map(([id, label]) => (
          <button key={id} role="tab" aria-selected={tab === id} className={`tab ${tab === id ? "active" : ""}`} onClick={() => chooseTab(id)}>
            {label}
          </button>
        ))}
      </div>

      <LlmPanel llm={llm} setLlm={setLlm} health={health} disabled={anyWorking} />

      {!gemini && health && health.server !== false && health.ollama === false && (
        <div className="banner warn">Ollama isn't running. Open the Ollama app from the Start menu or system tray.</div>
      )}
      {!gemini && health && health.ollama && !health.modelReady && (
        <div className="banner warn">
          Model <code>{health.model}</code> isn't installed. Run <code>ollama pull {health.model}</code>.
        </div>
      )}
      {health && health.server === false && (
        <div className="banner warn">
          The API server is stopped. Click <strong>{gemini ? "Start server" : "Start server & model"}</strong> to run it{gemini ? "" : " and load the model"}.
        </div>
      )}
      {controlError && <div className="banner warn" style={{ whiteSpace: "pre-line" }}>{controlError}</div>}

      {/* Both pages stay mounted so nothing is lost when you switch tabs */}
      <div hidden={tab !== "generate"}>
        <GeneratorPage health={health} llm={llm} ready={ready} notReady={notReady} onBusyChange={setGenerateWorking} />
      </div>
      <div hidden={tab !== "check"}>
        <CheckerPage health={health} llm={llm} ready={ready} notReady={notReady} onBusyChange={setCheckWorking} />
      </div>
    </div>
  );
}

function StatusPill({ health, llm, hasKey }) {
  let label = "Connecting…";
  let cls = "idle";
  if (health) {
    if (health.server === false) [label, cls] = ["API offline", "bad"];
    else if (llm.provider === "gemini") [label, cls] = hasKey ? [`Gemini · ${llm.geminiModel}`, "ok"] : ["Gemini · add API key", "bad"];
    else if (!health.ollama) [label, cls] = ["Ollama offline", "bad"];
    else if (!health.modelReady) [label, cls] = ["Model missing", "bad"];
    else if (health.modelLoaded) [label, cls] = [`${health.model} loaded`, "ok"];
    else [label, cls] = [`${health.model} idle (loads on first use)`, "idle"];
  }
  return (
    <span className={`pill ${cls}`}>
      <i /> {label}
    </span>
  );
}
