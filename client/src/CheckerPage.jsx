import { useEffect, useRef, useState } from "react";
import { SAMPLES } from "./samples.js";
import { copyText, downloadJson, fmtSize, fmtTime, llmHeaders, newId, pretty, readEvents, readStream } from "./shared.js";

const MAX_FILES = 10;

// The input may use studentAnswer or student_answer (same for the other fields)
const pickField = (q, ...names) => {
  for (const n of names) if (q[n] !== undefined && q[n] !== null) return q[n];
  return "";
};
const studentOf = (q) => String(pickField(q, "studentAnswer", "student_answer"));
const expectedOf = (q) => String(pickField(q, "expectedAnswer", "expected_answer"));
const totalOf = (q) => Number(pickField(q, "totalMarks", "total_marks")) || 0;

function verdictOf(q) {
  if (q.allotedMarks === null || q.allotedMarks === undefined) return { label: "Not graded", cls: "v-none" };
  if (!studentOf(q).trim()) return { label: "Not answered", cls: "v-none" };
  const p = totalOf(q) ? (q.allotedMarks / totalOf(q)) * 100 : 0;
  if (p >= 80) return { label: "Correct", cls: "v-correct" };
  if (p >= 40) return { label: "Partly correct", cls: "v-partial" };
  if (p > 0) return { label: "Mostly wrong", cls: "v-wrong" };
  return { label: "Incorrect", cls: "v-wrong" };
}

export default function CheckerPage({ health, llm, ready, notReady, onBusyChange }) {
  const [items, setItems] = useState([]);
  const [running, setRunning] = useState(false);
  const [notice, setNotice] = useState("");
  const [dragging, setDragging] = useState(false);
  const [bundle, setBundle] = useState(() => {
    try {
      return localStorage.getItem("qgen.bundle") !== "off";
    } catch {
      return true;
    }
  });
  const [lastRun, setLastRun] = useState(null);
  const inputRef = useRef(null);

  useEffect(() => {
    onBusyChange?.(running);
  }, [running, onBusyChange]);

  const patch = (id, changes) => setItems((prev) => prev.map((it) => (it.id === id ? { ...it, ...changes } : it)));

  function addFiles(fileList) {
    const incoming = Array.from(fileList);
    const notes = [];
    const jsonOnly = incoming.filter((f) => f.name.toLowerCase().endsWith(".json"));
    if (jsonOnly.length < incoming.length) notes.push("Only .json files are accepted.");

    const known = new Set(items.map((p) => `${p.file.name}|${p.file.size}|${p.file.lastModified}`));
    const fresh = jsonOnly.filter((f) => !known.has(`${f.name}|${f.size}|${f.lastModified}`));
    const room = Math.max(MAX_FILES - items.length, 0);
    if (fresh.length > room) notes.push(`You can check up to ${MAX_FILES} files at a time.`);

    const added = fresh.slice(0, room).map((file) => ({ id: newId(), file, status: "queued" }));
    setItems((prev) => [...prev, ...added]);
    setNotice(notes.join(" "));
  }

  function useSample(sample) {
    if (items.some((it) => it.file.name === sample.fileName)) {
      setNotice(`${sample.fileName} is already in the list.`);
      return;
    }
    if (items.length >= MAX_FILES) {
      setNotice(`You can check up to ${MAX_FILES} files at a time.`);
      return;
    }
    const file = new File([pretty(sample.data)], sample.fileName, { type: "application/json" });
    setItems((prev) => [...prev, { id: newId(), file, status: "queued" }]);
    setNotice("");
  }

  // All files in ONE request. With Gemini that is one API call for every answer in every file.
  async function runBundle(todo) {
    for (const it of todo) patch(it.id, { status: "checking", error: undefined, progress: undefined });
    try {
      const form = new FormData();
      todo.forEach((it) => form.append("files", it.file));
      const res = await fetch("/api/check-bundle", { method: "POST", body: form, headers: llmHeaders(llm) });
      if (!(res.headers.get("content-type") || "").includes("ndjson")) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error || "Check failed.");
      }
      let finished = false;
      await readEvents(res, (msg) => {
        if (msg.type === "progress") {
          todo.forEach((it) => patch(it.id, { progress: msg }));
        } else if (msg.type === "file") {
          const it = todo[msg.index];
          if (it) {
            const p = msg.payload;
            patch(it.id, { status: p.formatError ? "format" : p.validJson ? "done" : "invalid", data: p, progress: undefined });
          }
        } else if (msg.type === "done") {
          finished = true;
          setLastRun({ requests: msg.requests, files: msg.files, ms: msg.ms, provider: msg.provider, model: msg.model });
        } else if (msg.type === "error") {
          throw new Error(msg.error);
        }
      });
      if (!finished) throw new Error("The server stopped before finishing. Check the model and try again.");
    } catch (e) {
      // Files that did not get a result yet show the error
      const ids = new Set(todo.map((t) => t.id));
      setItems((prev) => prev.map((it) => (ids.has(it.id) && it.status === "checking" ? { ...it, status: "error", error: e.message, progress: undefined } : it)));
    }
  }

  async function runChecks() {
    const todo = items.filter((it) => it.status === "queued" || it.status === "error");
    if (!todo.length) return;
    setRunning(true);
    setNotice("");
    setLastRun(null);

    if (bundle) {
      await runBundle(todo);
    } else {
      const started = Date.now();
      let requests = 0;
      let files = 0;
      for (const it of todo) {
        patch(it.id, { status: "checking", error: undefined });
        try {
          const form = new FormData();
          form.append("file", it.file);
          const res = await fetch("/api/check", { method: "POST", body: form, headers: llmHeaders(llm) });
          let data;
          if ((res.headers.get("content-type") || "").includes("ndjson")) {
            data = await readStream(res, (progress) => patch(it.id, { progress }));
          } else {
            data = await res.json();
            if (!res.ok) throw new Error(data.error || "Check failed.");
          }
          requests += data.requests || 0;
          files++;
          patch(it.id, { status: data.formatError ? "format" : data.validJson ? "done" : "invalid", data, progress: undefined });
        } catch (e) {
          patch(it.id, { status: "error", error: e.message, progress: undefined });
        }
      }
      setLastRun({ requests, files, ms: Date.now() - started, provider: llm.provider, model: llm.model });
    }
    setRunning(false);
  }

  const removeItem = (id) => setItems((prev) => prev.filter((it) => it.id !== id));
  const clearAll = () => {
    setItems([]);
    setNotice("");
  };

  const pending = items.filter((i) => i.status === "queued" || i.status === "error").length;
  const done = items.filter((i) => i.status === "done");

  return (
    <>
      <div
        className={`drop ${dragging ? "over" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          addFiles(e.dataTransfer.files);
        }}
        onClick={() => inputRef.current?.click()}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && inputRef.current?.click()}
      >
        <strong>Drop JSON files here</strong>
        <span>or click to choose files ({items.length}/{MAX_FILES} added)</span>
        <input
          ref={inputRef}
          type="file"
          accept=".json,application/json"
          multiple
          hidden
          onChange={(e) => {
            addFiles(e.target.files);
            e.target.value = "";
          }}
        />
      </div>

      {notice && <p className="notice">{notice}</p>}

      <label className="check inline" style={{ margin: "14px 0 0" }}>
        <input
          type="checkbox"
          checked={bundle}
          disabled={running}
          onChange={(e) => {
            setBundle(e.target.checked);
            try {
              localStorage.setItem("qgen.bundle", e.target.checked ? "on" : "off");
            } catch {
              /* ignore */
            }
          }}
        />
        <span>
          Bundle all files into one request
          <small>
            {llm.provider === "gemini"
              ? "Every answer from every file goes to Gemini together: 1 API request instead of one per file."
              : "Sends every file in one upload. The local model still marks one question at a time."}
          </small>
        </span>
      </label>

      <div className="actions">
        <button className="primary" disabled={running || !pending || !ready} onClick={runChecks}>
          {running ? "Checking…" : pending ? `Check ${pending} file${pending > 1 ? "s" : ""}` : "Check files"}
        </button>
        <button className="ghost" disabled={running || !items.length} onClick={clearAll}>
          Clear all
        </button>
      </div>

      {!ready && pending > 0 && !running && <p className="meta">{notReady}</p>}
      {lastRun && !running && (
        <p className="meta">
          Last run: {lastRun.files} file{lastRun.files === 1 ? "" : "s"} · {lastRun.requests}{" "}
          {lastRun.provider === "gemini" ? `Gemini request${lastRun.requests === 1 ? "" : "s"}` : `model call${lastRun.requests === 1 ? "" : "s"}`} · {fmtTime(lastRun.ms)}
        </p>
      )}

      <SamplePanel onUse={useSample} disabled={running} />

      {done.length > 0 && <BundleBar done={done} model={llm.provider === "gemini" ? llm.geminiModel : health?.model} />}

      <ul className="list">
        {items.map((it) => (
          <ResultCard key={it.id} item={it} onRemove={() => removeItem(it.id)} locked={running} />
        ))}
      </ul>

      {!items.length && <p className="empty">No files yet. Add a JSON file, or open the sample above and click Use this.</p>}
    </>
  );
}

function BundleBar({ done, model }) {
  const [preview, setPreview] = useState(false);
  const [copied, setCopied] = useState(false);

  const bundle = {
    generatedAt: new Date().toISOString(),
    model: model || null,
    fileCount: done.length,
    files: done.map((d) => ({ fileName: d.file.name, ...d.data.result })),
  };
  const text = pretty(bundle);

  return (
    <section className="bundle">
      <div className="bundle-row">
        <div>
          <strong>Bundle</strong>
          <span className="meta"> · {done.length} graded file{done.length > 1 ? "s" : ""} in one JSON</span>
        </div>
        <div className="samples-actions">
          <button className="small" onClick={() => setPreview((p) => !p)}>{preview ? "Hide preview" : "Preview"}</button>
          <button className="small" onClick={async () => { await copyText(text); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>
            {copied ? "Copied" : "Copy"}
          </button>
          <button className="small solid" onClick={() => downloadJson("graded-bundle.json", bundle)}>Download bundle</button>
        </div>
      </div>
      {preview && <pre className="code"><code>{text}</code></pre>}
    </section>
  );
}

function ResultCard({ item, onRemove, locked }) {
  const { file, status, data, error, progress } = item;
  const r = data?.result;
  const label =
    status === "queued" ? "Waiting"
    : status === "checking" ? "Checking…"
    : status === "done" ? `${r.allotedMarks} / ${r.totalMarks}`
    : status === "invalid" ? "Invalid JSON"
    : status === "format" ? "Wrong format"
    : "Failed";

  return (
    <li className={`card ${status}`}>
      <div className="row">
        <div className="name">
          <strong>{file.name}</strong>
          <span>{fmtSize(file.size)}</span>
        </div>
        <div className="right">
          <span className={`tag ${status}`}>{label}</span>
          {!locked && (
            <button className="x" onClick={onRemove} aria-label={`Remove ${file.name}`}>
              ×
            </button>
          )}
        </div>
      </div>

      {status === "checking" && (
        <>
          <div className="bar" />
          {progress && (
            <p className="meta progress">
              {progress.files > 1 && `File ${progress.file} of ${progress.files} · `}
              {progress.question ? `Question ${progress.question} of ${progress.total} · ` : ""}
              {progress.stage}…
            </p>
          )}
        </>
      )}
      {status === "invalid" && <p className="err">{data.parseError}</p>}
      {status === "format" && (
        <div className="err">
          <div>{data.formatError}</div>
          {data.problems?.length > 0 && <ul>{data.problems.map((p, i) => <li key={i}>{p}</li>)}</ul>}
        </div>
      )}
      {status === "error" && <p className="err">{error}</p>}
      {status === "done" && <GradedView data={data} fileName={file.name} />}
    </li>
  );
}

function GradedView({ data, fileName }) {
  const { result, stats, details } = data;
  const [view, setView] = useState("summary");
  const [copied, setCopied] = useState(false);
  const text = pretty(result);

  return (
    <div className="body">
      <div className="score">
        <span className="big">
          {result.allotedMarks}
          <small> / {result.totalMarks}</small>
        </span>
        <span className="meta">
          {result.percentage}% · {stats.count} question{stats.count > 1 ? "s" : ""}
          {stats.blank > 0 && ` · ${stats.blank} blank`}
          {stats.failed > 0 && ` · ${stats.failed} not graded`}
          {` · checked in ${fmtTime(data.ms)}`}
          {data.provider === "gemini" ? ` · marked by ${data.model}` : ""}
        </span>
      </div>

      <div className="tabs view-tabs" role="tablist">
        {[["summary", "Summary"], ["json", "JSON preview"]].map(([id, name]) => (
          <button key={id} role="tab" aria-selected={view === id} className={`tab ${view === id ? "active" : ""}`} onClick={() => setView(id)}>
            {name}
          </button>
        ))}
      </div>

      {view === "summary" ? (
        <div className="qs">
          {result.questions.map((q, i) => {
            const v = verdictOf(q);
            const d = details?.[i];
            return (
              <details className="q" key={i} open>
                <summary>
                  <span className="qtext">Q{i + 1}. {q.question}</span>
                  <span className={`verdict ${v.cls}`}>{v.label}</span>
                  <span className="marks">{q.allotedMarks ?? "–"} / {totalOf(q)}</span>
                </summary>
                <div className="qbody">
                  <h5>Student answer</h5>
                  <p className="ans">{studentOf(q) ? studentOf(q) : <em>(blank)</em>}</p>
                  <h5>Feedback</h5>
                  <p>{q.feedback}</p>
                  <details className="ref">
                    <summary>Expected answer</summary>
                    <p>{expectedOf(q)}</p>
                  </details>
                  {d && (
                    <details className="ref">
                      <summary>
                        How this was marked ({Math.round(d.coverage * 100)}% of key points
                        {d.penalty > 0 ? `, −${Math.round(d.penalty * 100)}% for wrong statements` : ""})
                      </summary>
                      <ul className="points">
                        {d.points.map((p, k) => (
                          <li key={k}>
                            <span className={`vchip ${p.verdict}`}>{p.verdict}</span> {p.text}
                            {p.evidence && <em className="evid"> Student wrote: “{p.evidence}”</em>}
                            {p.note && <em className="evid"> ({p.note})</em>}
                          </li>
                        ))}
                      </ul>
                      {d.errors.length > 0 && (
                        <>
                          <h5>Wrong statements</h5>
                          <ul>
                            {d.errors.map((e, k) => (
                              <li key={k}>“{e.quote}”{e.why ? ` — ${e.why}` : ""}</li>
                            ))}
                          </ul>
                        </>
                      )}
                    </details>
                  )}
                </div>
              </details>
            );
          })}
        </div>
      ) : (
        <pre className="code"><code>{text}</code></pre>
      )}

      <div className="actions-row">
        <button className="small solid" onClick={() => downloadJson(fileName.replace(/\.json$/i, "") + "-graded.json", result)}>
          Download JSON
        </button>
        <button className="small" onClick={async () => { await copyText(text); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>
          {copied ? "Copied" : "Copy JSON"}
        </button>
      </div>
    </div>
  );
}

function SamplePanel({ onUse, disabled }) {
  const [open, setOpen] = useState(false);
  const [activeId, setActiveId] = useState(SAMPLES[0].id);
  const [copied, setCopied] = useState(false);
  const sample = SAMPLES.find((s) => s.id === activeId);
  const text = pretty(sample.data);

  return (
    <section className="samples">
      <button className="samples-head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className={`chev ${open ? "open" : ""}`} aria-hidden="true">▾</span>
        <strong>JSON format example</strong>
        <span className="hint">{open ? "Click to collapse" : "Click to expand"}</span>
      </button>

      {open && (
        <div className="samples-body">
          <p className="meta fields">
            Each question needs <code>question</code> <code>student_answer</code> <code>expectedAnswer</code> <code>totalMarks</code>. The model adds <code>allotedMarks</code> and <code>feedback</code>.
          </p>
          <div className="samples-bar">
            <div className="tabs" role="tablist">
              {SAMPLES.map((s) => (
                <button
                  key={s.id}
                  role="tab"
                  aria-selected={s.id === activeId}
                  className={`tab ${s.id === activeId ? "active" : ""}`}
                  onClick={() => setActiveId(s.id)}
                >
                  {s.label}
                </button>
              ))}
            </div>
            <div className="samples-actions">
              <button className="small" onClick={() => onUse(sample)} disabled={disabled}>
                Use this
              </button>
              <button
                className="small"
                onClick={async () => {
                  await copyText(text);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                }}
              >
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
          </div>
          <pre className="code"><code>{text}</code></pre>
        </div>
      )}
    </section>
  );
}
