import { useEffect, useMemo, useRef, useState } from "react";
import { copyText, downloadJson, fmtSize, fmtTime, llmHeaders, newId, pretty, readEvents } from "./shared.js";

const MAX_FILES = 10;
const ALLOWED = [
  ".md", ".markdown", ".txt", ".json", ".csv", ".tsv", ".html", ".htm", ".docx", ".pdf", ".rst", ".xml", ".yml", ".yaml",
  ".js", ".ts", ".py", ".java", ".c", ".cpp", ".cs", ".go", ".rb", ".php", ".sql",
];
const STORAGE_KEY = "qgen.paper-settings.v1";
const KINDS = [
  ["mcq", "MCQ"],
  ["theory", "Theory"],
  ["coding", "Coding"],
];
const LEVELS = [
  ["beginner", "Beginner"],
  ["intermediate", "Intermediate"],
  ["advanced", "Advanced"],
];
const CODE_LANGS = ["JavaScript", "Python", "Java", "C++", "C", "C#", "TypeScript", "Go", "SQL"];

const DEFAULTS = {
  title: "",
  subject: "",
  level: "intermediate",
  language: "English",
  durationMinutes: "",
  negativeMarkingPercent: 0,
  totalMarks: 50,
  mcq: { count: 10, marks: 1, options: 4 },
  theory: { count: 5, marks: 4 },
  coding: { count: 2, marks: 10, language: "JavaScript" },
  difficulty: { easy: 30, medium: 50, hard: 20 },
  topics: "",
  avoid: "",
  extra: "",
  strict: true,
};

const n = (v) => Number(v) || 0;
const extOf = (name) => (name.includes(".") ? "." + name.split(".").pop().toLowerCase() : "");

function loadSettings() {
  try {
    const p = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
    if (!p) return DEFAULTS;
    return {
      ...DEFAULTS,
      ...p,
      mcq: { ...DEFAULTS.mcq, ...p.mcq },
      theory: { ...DEFAULTS.theory, ...p.theory },
      coding: { ...DEFAULTS.coding, ...p.coding },
      difficulty: { ...DEFAULTS.difficulty, ...p.difficulty },
    };
  } catch {
    return DEFAULTS;
  }
}

// What is sent to the server
function toConfig(c) {
  return {
    title: c.title,
    subject: c.subject,
    level: c.level,
    language: c.language,
    topics: c.topics,
    avoid: c.avoid,
    extra: c.extra,
    strict: c.strict,
    durationMinutes: n(c.durationMinutes) || null,
    negativeMarkingPercent: n(c.negativeMarkingPercent),
    totalMarks: n(c.totalMarks),
    difficulty: { easy: n(c.difficulty.easy), medium: n(c.difficulty.medium), hard: n(c.difficulty.hard) },
    mcq: { count: n(c.mcq.count), marks: n(c.mcq.marks), options: n(c.mcq.options) || 4 },
    theory: { count: n(c.theory.count), marks: n(c.theory.marks) },
    coding: { count: n(c.coding.count), marks: n(c.coding.marks), language: c.coding.language },
  };
}

// The JSON the teacher copies or downloads
function buildPaper(cfg, slots, { details, extras }) {
  const questions = slots
    .filter((s) => s.question)
    .map((s) => {
      const q = { ...s.question };
      if (!extras) {
        delete q.difficulty;
        delete q.explanation;
      }
      return q;
    });
  if (!details) return { questions };
  const head = {};
  if (cfg.title.trim()) head.title = cfg.title.trim();
  if (cfg.subject.trim()) head.subject = cfg.subject.trim();
  if (n(cfg.durationMinutes) > 0) head.durationMinutes = n(cfg.durationMinutes);
  head.totalMarks = Math.round(questions.reduce((a, q) => a + n(q.points), 0) * 100) / 100;
  head.negativeMarkingPercent = n(cfg.negativeMarkingPercent);
  return { ...head, questions };
}

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50);

export default function GeneratorPage({ health, llm, ready, notReady, onBusyChange }) {
  const [cfg, setCfg] = useState(loadSettings);
  const [files, setFiles] = useState([]);
  const [phase, setPhase] = useState("idle"); // idle | generating | done
  const [slots, setSlots] = useState([]);
  const [progress, setProgress] = useState(null);
  const [meta, setMeta] = useState(null);
  const [materialId, setMaterialId] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [view, setView] = useState("summary");
  const [details, setDetails] = useState(true);
  const [extras, setExtras] = useState(true);
  const [copied, setCopied] = useState(false);
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef(null);
  const abortRef = useRef(null);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
    } catch {
      /* ignore */
    }
  }, [cfg]);

  const generating = phase === "generating";
  const anySlotBusy = slots.some((s) => s.busy);
  useEffect(() => {
    onBusyChange?.(generating || anySlotBusy);
  }, [generating, anySlotBusy, onBusyChange]);

  const set = (patch) => setCfg((c) => ({ ...c, ...patch }));
  const setType = (k, patch) => setCfg((c) => ({ ...c, [k]: { ...c[k], ...patch } }));
  const setDiff = (k, v) => setCfg((c) => ({ ...c, difficulty: { ...c.difficulty, [k]: v } }));

  // ----- Files -----
  function addFiles(list) {
    const incoming = Array.from(list);
    const notes = [];
    const allowed = incoming.filter((f) => ALLOWED.includes(extOf(f.name)));
    const rejected = incoming.filter((f) => !ALLOWED.includes(extOf(f.name)));
    if (rejected.length) notes.push(`Not supported: ${rejected.map((f) => f.name).join(", ")}. Use .docx, .pdf, .md, .txt or .json.`);
    const known = new Set(files.map((x) => `${x.file.name}|${x.file.size}|${x.file.lastModified}`));
    const fresh = allowed.filter((f) => !known.has(`${f.name}|${f.size}|${f.lastModified}`));
    const room = Math.max(MAX_FILES - files.length, 0);
    if (fresh.length > room) notes.push(`You can upload up to ${MAX_FILES} files.`);
    setFiles((prev) => [...prev, ...fresh.slice(0, room).map((file) => ({ id: newId(), file }))]);
    setNotice(notes.join(" "));
  }

  // ----- Numbers -----
  const sum = KINDS.reduce((s, [k]) => s + n(cfg[k].count) * n(cfg[k].marks), 0);
  const questionCount = KINDS.reduce((s, [k]) => s + n(cfg[k].count), 0);
  const totalOk = Math.abs(sum - n(cfg.totalMarks)) < 0.01;
  const diffSum = n(cfg.difficulty.easy) + n(cfg.difficulty.medium) + n(cfg.difficulty.hard);

  const problems = [];
  if (!files.length) problems.push("Add at least one file.");
  if (questionCount < 1) problems.push("Choose at least one question.");
  else {
    for (const [k, label] of KINDS) if (n(cfg[k].count) > 0 && n(cfg[k].marks) <= 0) problems.push(`Set the marks for each ${label} question.`);
    if (!totalOk) problems.push(`Marks add up to ${sum}, but total marks is ${n(cfg.totalMarks)}.`);
  }
  const canGenerate = ready && !problems.length && !generating;

  // ----- Generate -----
  async function generate() {
    setError("");
    setNotice("");
    const controller = new AbortController();
    abortRef.current = controller;
    setPhase("generating");
    setSlots([]);
    setMeta(null);
    setMaterialId(null);
    setView("summary");
    setProgress({ done: 0, total: questionCount, stage: "reading files" });
    let finished = false;
    try {
      const form = new FormData();
      files.forEach((f) => form.append("files", f.file));
      form.append("config", JSON.stringify(toConfig(cfg)));
      const res = await fetch("/api/generate", { method: "POST", body: form, signal: controller.signal, headers: llmHeaders(llm) });
      if (!(res.headers.get("content-type") || "").includes("ndjson")) {
        const d = await res.json().catch(() => ({}));
        const detail = (d.files || []).filter((f) => f.error).map((f) => `${f.name}: ${f.error}`).join("\n");
        throw new Error([d.error || "Generation failed.", detail].filter(Boolean).join("\n"));
      }
      await readEvents(res, (msg) => {
        if (msg.type === "start") {
          setMaterialId(msg.materialId);
          setMeta({ files: msg.files, sections: msg.sections, total: msg.total, provider: msg.provider, model: msg.model });
          setProgress({ done: 0, total: msg.total, stage: "starting" });
        } else if (msg.type === "progress") {
          setProgress({ done: msg.done, total: msg.total, stage: msg.stage });
        } else if (msg.type === "slot") {
          setSlots((prev) => [...prev, msg.slot]);
        } else if (msg.type === "done") {
          finished = true;
          setMeta((m) => ({ ...m, ms: msg.ms, requests: msg.requests }));
        } else if (msg.type === "error") {
          throw new Error(msg.error);
        }
      });
      if (!finished) throw new Error("The server stopped before the paper was finished. Check that Ollama is running.");
    } catch (e) {
      if (e.name === "AbortError") setNotice("Stopped. The questions written so far are kept below.");
      else setError(e.message);
    }
    setPhase("done");
    setProgress(null);
  }

  const stop = () => abortRef.current?.abort();

  async function regenerate(slot) {
    setError("");
    setSlots((prev) => prev.map((s) => (s.id === slot.id ? { ...s, busy: true } : s)));
    try {
      const avoid = slots.filter((s) => s.question && s.id !== slot.id).map((s) => s.question.text);
      const res = await fetch("/api/generate/regenerate", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...llmHeaders(llm) },
        body: JSON.stringify({ materialId, kind: slot.kind, points: slot.points, difficulty: slot.difficulty, config: toConfig(cfg), avoid }),
      });
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || "Could not write a new question.");
      if (d.slot.question) {
        setSlots((prev) => prev.map((s) => (s.id === slot.id ? { ...d.slot, id: slot.id } : s)));
      } else {
        setSlots((prev) => prev.map((s) => (s.id === slot.id ? { ...s, busy: false, ...(s.question ? {} : { error: d.slot.error }) } : s)));
        setError(`Could not write a new question: ${d.slot.error}`);
      }
    } catch (e) {
      setSlots((prev) => prev.map((s) => (s.id === slot.id ? { ...s, busy: false } : s)));
      setError(e.message);
    }
  }

  const removeSlot = (id) => setSlots((prev) => prev.filter((s) => s.id !== id));
  const clearPaper = () => {
    setSlots([]);
    setMeta(null);
    setMaterialId(null);
    setError("");
    setNotice("");
    setPhase("idle");
  };

  // ----- Output -----
  const paper = useMemo(() => buildPaper(cfg, slots, { details, extras }), [cfg, slots, details, extras]);
  const paperText = useMemo(() => pretty(paper), [paper]);
  const made = slots.filter((s) => s.question).length;
  const failed = slots.filter((s) => !s.question).length;
  const paperTotal = Math.round(slots.filter((s) => s.question).reduce((a, s) => a + n(s.points), 0) * 100) / 100;
  const fileName = (slug(cfg.title) || "question-paper") + ".json";

  const skipped = (meta?.files || []).filter((f) => f.error);
  const charsRead = (meta?.files || []).reduce((a, f) => a + (f.chars || 0), 0);

  return (
    <>
      {/* 1. Files */}
      <section className="panel">
        <h2>1. Study material</h2>
        <div
          className={`drop ${dragging ? "over" : ""}`}
          style={{ marginTop: 8 }}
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
          <strong>Drop notes, chapters or slides text here</strong>
          <span>
            .docx, .pdf, .md, .txt, .json and more ({files.length}/{MAX_FILES} added)
          </span>
          <input
            ref={inputRef}
            type="file"
            multiple
            hidden
            accept={ALLOWED.join(",")}
            onChange={(e) => {
              addFiles(e.target.files);
              e.target.value = "";
            }}
          />
        </div>
        {notice && <p className="notice">{notice}</p>}
        {files.length > 0 && (
          <ul className="filelist">
            {files.map((f) => (
              <li key={f.id}>
                <span className="fname">{f.file.name}</span>
                <span className="meta">{fmtSize(f.file.size)}</span>
                <button className="x" disabled={generating} onClick={() => setFiles((prev) => prev.filter((x) => x.id !== f.id))} aria-label={`Remove ${f.file.name}`}>
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* 2. Paper details */}
      <section className="panel">
        <h2>2. Paper details</h2>
        <div className="form-grid">
          <Field label="Title">
            <input type="text" value={cfg.title} placeholder="e.g. JavaScript Basics - Unit Test 1" onChange={(e) => set({ title: e.target.value })} />
          </Field>
          <Field label="Subject">
            <input type="text" value={cfg.subject} placeholder="e.g. Web Development" onChange={(e) => set({ subject: e.target.value })} />
          </Field>
          <Field label="Student level">
            <select value={cfg.level} onChange={(e) => set({ level: e.target.value })}>
              {LEVELS.map(([v, l]) => (
                <option key={v} value={v}>{l}</option>
              ))}
            </select>
          </Field>
          <Field label="Language of the paper">
            <input type="text" value={cfg.language} onChange={(e) => set({ language: e.target.value })} />
          </Field>
          <Field label="Duration (minutes)" hint="Optional">
            <input type="number" min="0" value={cfg.durationMinutes} onChange={(e) => set({ durationMinutes: e.target.value })} />
          </Field>
          <Field label="Negative marking (%)">
            <input type="number" min="0" max="100" value={cfg.negativeMarkingPercent} onChange={(e) => set({ negativeMarkingPercent: e.target.value })} />
          </Field>
        </div>
      </section>

      {/* 3. Questions and marks */}
      <section className="panel">
        <h2>3. Questions and marks</h2>
        <div className="form-grid">
          <Field label="Total marks">
            <input type="number" min="1" step="0.5" value={cfg.totalMarks} onChange={(e) => set({ totalMarks: e.target.value })} />
          </Field>
        </div>

        <div className="tablewrap">
          <table className="types">
            <thead>
              <tr>
                <th>Type</th>
                <th>Questions</th>
                <th>Marks each</th>
                <th>Subtotal</th>
              </tr>
            </thead>
            <tbody>
              {KINDS.map(([k, label]) => (
                <tr key={k}>
                  <td>{label}</td>
                  <td>
                    <input type="number" min="0" max="40" value={cfg[k].count} onChange={(e) => setType(k, { count: e.target.value })} />
                  </td>
                  <td>
                    <input type="number" min="0" step="0.5" value={cfg[k].marks} onChange={(e) => setType(k, { marks: e.target.value })} />
                  </td>
                  <td className="sub">{n(cfg[k].count) * n(cfg[k].marks)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td>Total</td>
                <td>{questionCount}</td>
                <td />
                <td className={totalOk ? "okc" : "badc"}>
                  {sum} {totalOk ? "✓" : `≠ ${n(cfg.totalMarks)}`}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>

        <div className="form-grid" style={{ marginTop: 14 }}>
          <Field label="MCQ options per question">
            <select value={cfg.mcq.options} onChange={(e) => setType("mcq", { options: Number(e.target.value) })}>
              {[3, 4, 5, 6].map((v) => (
                <option key={v} value={v}>{v}</option>
              ))}
            </select>
          </Field>
          <Field label="Programming language (coding questions)">
            <input type="text" list="code-langs" value={cfg.coding.language} onChange={(e) => setType("coding", { language: e.target.value })} />
            <datalist id="code-langs">
              {CODE_LANGS.map((l) => (
                <option key={l} value={l} />
              ))}
            </datalist>
          </Field>
        </div>

        <h3>Difficulty mix (%)</h3>
        <div className="form-grid three">
          {["easy", "medium", "hard"].map((k) => (
            <Field key={k} label={k[0].toUpperCase() + k.slice(1)}>
              <input type="number" min="0" max="100" value={cfg.difficulty[k]} onChange={(e) => setDiff(k, e.target.value)} />
            </Field>
          ))}
        </div>
        {diffSum !== 100 && <p className="notice">The mix adds up to {diffSum}%. It will be scaled to 100%.</p>}
      </section>

      {/* 4. Guidance */}
      <section className="panel">
        <h2>4. Guidance for the model (optional)</h2>
        <div className="form-grid">
          <Field label="Focus on these topics">
            <textarea rows="2" value={cfg.topics} placeholder="e.g. closures, promises, array methods" onChange={(e) => set({ topics: e.target.value })} />
          </Field>
          <Field label="Do not ask about">
            <textarea rows="2" value={cfg.avoid} placeholder="e.g. DOM, browser APIs" onChange={(e) => set({ avoid: e.target.value })} />
          </Field>
        </div>
        <Field label="Other instructions">
          <textarea rows="2" value={cfg.extra} placeholder="e.g. Prefer questions that ask students to predict the output of code." onChange={(e) => set({ extra: e.target.value })} />
        </Field>
        <label className="check">
          <input type="checkbox" checked={cfg.strict} onChange={(e) => set({ strict: e.target.checked })} />
          <span>
            Stay strictly within the uploaded material
            <small>Questions whose answers can't be found in the files are rejected. Turn this off if the files are only an outline of topics.</small>
          </span>
        </label>
      </section>

      {/* Generate */}
      <div className="actions">
        <button className="primary" disabled={!canGenerate} onClick={generate}>
          {generating ? "Generating…" : `Generate ${questionCount || ""} question${questionCount === 1 ? "" : "s"}`}
        </button>
        {generating && (
          <button className="ghost" onClick={stop}>
            Stop
          </button>
        )}
        {!generating && slots.length > 0 && (
          <button className="ghost" onClick={clearPaper}>
            Clear paper
          </button>
        )}
      </div>
      {!canGenerate && !generating && (
        <p className="meta">{!ready ? notReady : problems[0]}</p>
      )}

      {generating && progress && (
        <div className="progresspanel">
          <div className="meter">
            <div style={{ width: `${progress.total ? Math.round((progress.done / progress.total) * 100) : 0}%` }} />
          </div>
          <p className="meta">
            {progress.done} of {progress.total} done · now writing: {progress.stage}…
          </p>
        </div>
      )}

      {error && (
        <div className="banner warn" style={{ whiteSpace: "pre-line" }}>
          {error}
        </div>
      )}

      {skipped.length > 0 && (
        <div className="banner warn" style={{ whiteSpace: "pre-line" }}>
          {"Some files were skipped:\n" + skipped.map((f) => `${f.name}: ${f.error}`).join("\n")}
        </div>
      )}

      {/* Results */}
      {slots.length > 0 && (
        <section className="panel results">
          <div className="score">
            <span className="big">
              {paperTotal}
              <small> marks</small>
            </span>
            <span className="meta">
              {made} question{made === 1 ? "" : "s"}
              {failed > 0 && ` · ${failed} could not be written`}
              {meta?.sections ? ` · from ${meta.sections} section${meta.sections === 1 ? "" : "s"} (${charsRead.toLocaleString()} characters)` : ""}
              {meta?.ms ? ` · ${fmtTime(meta.ms)}` : ""}
              {meta?.requests ? ` · ${meta.requests} ${meta.provider === "gemini" ? "Gemini request" : "model call"}${meta.requests === 1 ? "" : "s"}` : ""}
            </span>
          </div>

          {phase === "done" && made > 0 && Math.abs(paperTotal - n(cfg.totalMarks)) > 0.01 && (
            <p className="notice">
              The paper has {paperTotal} marks, but you asked for {n(cfg.totalMarks)}. {failed > 0 ? "Use Try again on the missing questions." : "Some questions were removed."}
            </p>
          )}

          <div className="tabs view-tabs" role="tablist">
            {[
              ["summary", "Questions"],
              ["json", "JSON"],
            ].map(([id, name]) => (
              <button key={id} role="tab" aria-selected={view === id} className={`tab ${view === id ? "active" : ""}`} onClick={() => setView(id)}>
                {name}
              </button>
            ))}
          </div>

          {view === "summary" ? (
            <ol className="gqlist">
              {slots.map((s, i) => (
                <QuestionCard
                  key={s.id}
                  number={i + 1}
                  slot={s}
                  locked={generating}
                  canRegenerate={!!materialId && ready}
                  onRegenerate={() => regenerate(s)}
                  onRemove={() => removeSlot(s.id)}
                />
              ))}
            </ol>
          ) : (
            <pre className="code" style={{ maxHeight: 520 }}>
              <code>{paperText}</code>
            </pre>
          )}

          <div className="exportbar">
            <label className="check inline">
              <input type="checkbox" checked={details} onChange={(e) => setDetails(e.target.checked)} />
              <span>Include paper details (title, total marks, duration)</span>
            </label>
            <label className="check inline">
              <input type="checkbox" checked={extras} onChange={(e) => setExtras(e.target.checked)} />
              <span>Include difficulty and explanations</span>
            </label>
          </div>

          <div className="actions-row">
            <button className="small solid" disabled={generating || made === 0} onClick={() => downloadJson(fileName, paper)}>
              Download JSON
            </button>
            <button
              className="small"
              disabled={generating || made === 0}
              onClick={async () => {
                await copyText(paperText);
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              }}
            >
              {copied ? "Copied" : "Copy JSON"}
            </button>
          </div>
        </section>
      )}
    </>
  );
}

function Field({ label, hint, children }) {
  return (
    <label className="field">
      <span>
        {label}
        {hint && <em> · {hint}</em>}
      </span>
      {children}
    </label>
  );
}

// Shows ```code blocks``` and `inline code` inside question text
function RichText({ text }) {
  const parts = String(text ?? "").split(/```(?:[\w+#-]*)\n?([\s\S]*?)```/g);
  const inline = (t) =>
    t.split(/(`[^`\n]+`)/g).map((seg, i) => (seg.length > 2 && seg.startsWith("`") && seg.endsWith("`") ? <code key={i}>{seg.slice(1, -1)}</code> : seg));
  return (
    <div className="rich">
      {parts.map((p, i) =>
        i % 2 === 1 ? (
          <pre className="code snippet" key={i}>
            <code>{p.replace(/\n$/, "")}</code>
          </pre>
        ) : p.trim() ? (
          <p key={i}>{inline(p.trim())}</p>
        ) : null
      )}
    </div>
  );
}

function Cases({ title, list }) {
  if (!list?.length) return null;
  return (
    <>
      <h5>{title}</h5>
      <ul className="cases">
        {list.map((c, i) => (
          <li key={i}>
            <code>{c.input}</code> → <code>{c.output}</code>
            {c.explanation ? <em> {c.explanation}</em> : null}
          </li>
        ))}
      </ul>
    </>
  );
}

function QuestionCard({ number, slot, locked, canRegenerate, onRegenerate, onRemove }) {
  const q = slot.question;
  const kindLabel = { mcq: "MCQ", theory: "Theory", coding: "Coding" }[slot.kind];

  return (
    <li className={`gq ${q ? "" : "failed"}`}>
      <div className="gq-head">
        <span className="gnum">Q{number}</span>
        <span className={`chip kind-${slot.kind}`}>{kindLabel}</span>
        <span className={`chip diff-${slot.difficulty}`}>{slot.difficulty}</span>
        <span className="marks">
          {slot.points} mark{Number(slot.points) === 1 ? "" : "s"}
        </span>
        <span className="spacer" />
        <button className="small" disabled={locked || slot.busy || !canRegenerate} onClick={onRegenerate}>
          {slot.busy ? "Writing…" : q ? "Regenerate" : "Try again"}
        </button>
        <button className="small danger" disabled={locked || slot.busy} onClick={onRemove}>
          Remove
        </button>
      </div>

      {slot.busy && <div className="bar" />}
      {!q && <p className="err">{slot.error || "This question could not be written."}</p>}

      {q && (
        <div className="gq-body">
          <RichText text={q.text} />

          {q.kind === "mcq" && (
            <>
              <ol className="opts">
                {q.options.map((o, i) => (
                  <li key={i} className={o === q.answer ? "correct" : ""}>
                    {o}
                    {o === q.answer && <span className="tick"> ✓ correct</span>}
                  </li>
                ))}
              </ol>
              {q.explanation && <p className="meta">Why: {q.explanation}</p>}
            </>
          )}

          {q.kind === "theory" && (
            <>
              <details className="ref" open>
                <summary>Expected answer</summary>
                <p>{q.expectedAnswer}</p>
              </details>
              {q.guidelines && <p className="meta">Marking: {q.guidelines}</p>}
            </>
          )}

          {q.kind === "coding" && (
            <>
              {q.starterCode && (
                <details className="ref">
                  <summary>Starter code ({q.language})</summary>
                  <pre className="code snippet">
                    <code>{q.starterCode}</code>
                  </pre>
                </details>
              )}
              <details className="ref">
                <summary>Reference solution</summary>
                <pre className="code snippet">
                  <code>{q.expectedAnswer}</code>
                </pre>
              </details>
              <details className="ref">
                <summary>Examples and test cases</summary>
                <Cases title="Examples" list={q.examples} />
                <Cases title="Visible test cases" list={q.visibleTestCases} />
                <Cases title="Hidden test cases" list={q.hiddenTestCases} />
                <p className="meta">Check the test cases before using the paper. They are written by the model and are not run.</p>
              </details>
            </>
          )}
        </div>
      )}
    </li>
  );
}
