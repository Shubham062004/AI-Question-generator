import "dotenv/config";
import express from "express";
import cors from "cors";
import multer from "multer";
import mongoose from "mongoose";
import { registerGenerator } from "./generator.js";
import { llmFromRequest, friendlyError, ollamaSettings, GEMINI_DEFAULT_MODEL } from "./llm.js";

const PORT = process.env.PORT || 5000;
const MAX_TEXT = 3000; // max characters of one text sent to the model
const MAX_QUESTIONS = 100; // per file

const app = express();
// Only pages served from this computer may use the API. Otherwise any website you visit could
// send requests to localhost:5000 and spend your Gemini key.
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
app.use(cors({ origin: (origin, cb) => cb(null, !origin || LOCAL_ORIGIN.test(origin)) }));
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && !LOCAL_ORIGIN.test(origin)) return res.status(403).json({ error: "Not allowed." });
  next();
});
app.use(express.json());

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 }, // 5 MB per file
});

// ---------- Optional MongoDB ----------
const checkSchema = new mongoose.Schema({
  fileName: String,
  size: Number,
  result: Object,
  createdAt: { type: Date, default: Date.now },
});
const Check = mongoose.model("Check", checkSchema);

if (process.env.MONGO_URI) {
  mongoose
    .connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 })
    .then(() => console.log("MongoDB connected"))
    .catch((e) => console.warn("MongoDB not connected (continuing without it):", e.message));
}

// ---------- Helpers ----------
const clip = (s, n = MAX_TEXT) => {
  s = String(s ?? "");
  return s.length > n ? s.slice(0, n) + " …" : s;
};
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
const roundHalf = (n) => Math.round(n * 2) / 2;
const round2 = (n) => Math.round(n * 100) / 100;

// Accepts either [ {...}, {...} ] or { "questions": [ {...} ] }
function extractItems(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed?.questions)) return parsed.questions;
  return null;
}

// Field names accepted in the input file (first match wins)
const FIELDS = {
  question: ["question"],
  student: ["studentAnswer", "student_answer"],
  expected: ["expectedAnswer", "expected_answer"],
  marks: ["totalMarks", "total_marks"],
};
const field = (it, names) => {
  for (const n of names) if (n in it) return it[n];
  return undefined;
};

function validateItems(items) {
  const problems = [];
  items.forEach((it, i) => {
    const n = i + 1;
    if (!it || typeof it !== "object" || Array.isArray(it)) {
      problems.push(`Item ${n} is not an object.`);
      return;
    }
    const q = field(it, FIELDS.question);
    const stu = field(it, FIELDS.student);
    const exp = field(it, FIELDS.expected);
    const marks = field(it, FIELDS.marks);
    if (typeof q !== "string" || !q.trim()) problems.push(`Item ${n}: "question" is missing.`);
    if (stu === undefined || (stu !== null && typeof stu !== "string"))
      problems.push(`Item ${n}: "student_answer" must be text (use "" if the student left it blank).`);
    if (typeof exp !== "string" || !exp.trim()) problems.push(`Item ${n}: "expectedAnswer" is missing.`);
    if (!(Number(marks) > 0)) problems.push(`Item ${n}: "totalMarks" must be a number greater than 0.`);
  });
  return problems;
}

// ======================= Grading =======================
// How marks are worked out (the arithmetic is done in code, so it is predictable):
//  1. The expected answer is split into sentences. Each sentence is a key point.
//     Example sentences and "commonly used for..." sentences count half.
//  2. For every key point the model says covered / partial / missing / contradicted and must
//     quote the student's own words as proof. A quote that is not really in the student's
//     answer is rejected, so nobody gets credit for something they did not write.
//  3. The model lists wrong statements. Each one is double-checked before it counts.
//  4. percentage = key-point coverage - PENALTY_PER_ERROR for every confirmed wrong statement.
const PARTIAL_VALUE = 0.5; // share of a key point's marks for a partly covered point
const PENALTY_PER_ERROR = 0.2; // 20% of the question's marks per confirmed wrong statement
const MAX_CLAIMS_TO_VERIFY = 5;
const SHORT_ANSWER_WORDS = 2; // answers this short (to a long expected answer) score 0 without asking the model
const MINOR_POINT = /^for (example|instance)\b|\b(commonly used|useful for|are useful|is preferred|generally preferred|common ways?)\b/i;
const VERDICT_VALUE = { covered: 1, partial: PARTIAL_VALUE, missing: 0, contradicted: 0 };

const tokens = (str) =>
  String(str ?? "").toLowerCase().replace(/[`'"“”‘’.,;:!?(){}\[\]]/g, " ").split(/\s+/).filter(Boolean);

// Is (most of) this quote really in the text?
function quoteInText(quote, text, minShare = 0.6) {
  const q = tokens(quote);
  if (!q.length) return false;
  const have = new Set(tokens(text));
  return q.filter((t) => have.has(t)).length / q.length >= minShare;
}

function sameClaim(a, b) {
  const ta = new Set(tokens(a));
  const tb = tokens(b);
  if (!ta.size || !tb.length) return false;
  return tb.filter((t) => ta.has(t)).length / Math.min(ta.size, tb.length) >= 0.6;
}

function splitReference(text) {
  const safe = text.replace(/\b(e\.g|i\.e|etc|vs)\./gi, (m) => m.replace(".", "§"));
  return safe
    .split(/(?<=[.!?])\s+/)
    .map((x) => x.replace(/§/g, ".").trim())
    .filter(Boolean)
    .map((t) => ({ text: t, weight: MINOR_POINT.test(t) ? 0.5 : 1 }));
}

async function askJson(llm, system, user, maxTokens, isValid, extra = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const raw = await llm.chat(system, user, { maxTokens, temperature: 0, ...extra });
    try {
      const p = JSON.parse(raw);
      if (!isValid || isValid(p)) return p;
    } catch {
      /* retry once */
    }
  }
  return null;
}

const POINTS_SYSTEM = `You check a student's answer against numbered reference statements. For EACH statement decide:
- "covered": the student clearly states the same idea correctly (the wording may differ).
- "partial": the student states only part of the idea, or states it vaguely.
- "missing": the student does not mention the idea at all.
- "contradicted": the student says something that conflicts with the reference statement.
Rules: judge only from the student's own words. Never give credit for an idea the student did not write. For "covered", "partial" and "contradicted" you must copy the student's exact words (at most 15 words) into "evidence". For "missing" use an empty string.
Reply ONLY with JSON: {"results":[{"id":1,"verdict":"covered","evidence":"..."}]} with one entry per statement, in order.

Example (different topic):
Reference statements:
1. A Python list is ordered.
2. A list can be changed after it is created.
3. A list can hold items of different types.
Student answer:
Lists keep their order. Once a list is created it can never be changed.
Reply:
{"results":[{"id":1,"verdict":"covered","evidence":"Lists keep their order"},{"id":2,"verdict":"contradicted","evidence":"it can never be changed"},{"id":3,"verdict":"missing","evidence":""}]}`;

const SCAN_SYSTEM = `You look for mistakes in a student's answer. List only statements the student wrote that are factually WRONG: they are false, or they contradict the reference answer. Use the reference answer as the source of truth where it covers the topic; otherwise use well-established programming knowledge.
A statement is NOT wrong just because it is incomplete, vague, or less detailed than the reference. Do not list ideas the student left out. Do not list statements that agree with the reference.
Copy each wrong statement exactly as the student wrote it (at most 20 words) into "quote" and give a short reason in "why".
Reply ONLY with JSON: {"wrongStatements":[{"quote":"...","why":"..."}]}. Use an empty array if the student wrote nothing wrong.

Example (different topic):
Reference: A Python list is ordered and can be changed.
Student: Lists keep their order, and they are immutable.
Reply: {"wrongStatements":[{"quote":"they are immutable","why":"Lists can be changed, they are mutable."}]}

Reference: A Python list is ordered and can be changed.
Student: A list keeps its order.
Reply: {"wrongStatements":[]}`;

const VERIFY_SYSTEM = `You check ONE statement written by a student. Decide whether it is wrong: false, or in conflict with the reference answer. A statement that is correct but incomplete is NOT wrong. A statement that matches the reference answer in meaning is NOT wrong.
Reply ONLY with JSON: {"wrong": true or false, "why": "one short sentence"}.`;

const FEEDBACK_SYSTEM = `You write short feedback for a student about their answer. Use ONLY the facts you are given. Do not add other facts. Do not mention marks or scores.
Write 2-3 sentences addressed to the student ("you"): say briefly what they got right, correct each wrong statement, and say what to review from the missing list.
Reply ONLY with JSON: {"feedback": "..."}.`;

async function judgePoints(llm, points, student) {
  const list = points.map((p, i) => `${i + 1}. ${p.text}`).join("\n");
  const p = await askJson(llm, 
    POINTS_SYSTEM,
    `Reference statements:\n${list}\n\nStudent answer:\n${clip(student)}`,
    150 + points.length * 80,
    (x) => Array.isArray(x?.results)
  );
  if (!p) return null;

  const byId = new Map();
  for (const r of p.results) byId.set(Number(r?.id), r || {});

  return points.map((pt, i) => {
    const r = byId.get(i + 1) || {};
    let verdict = String(r.verdict ?? "").toLowerCase();
    if (!(verdict in VERDICT_VALUE)) verdict = "missing";
    const evidence = String(r.evidence ?? "").trim();
    let note;
    if (verdict !== "missing" && !quoteInText(evidence, student)) {
      verdict = "missing";
      note = "The model's quote was not found in the student's answer, so no credit was given.";
    }
    return { ...pt, verdict, evidence: verdict === "missing" ? "" : evidence, note };
  });
}

async function scanMistakes(llm, question, reference, student) {
  const p = await askJson(llm, 
    SCAN_SYSTEM,
    `Question:\n${clip(question, 800)}\n\nReference answer:\n${clip(reference)}\n\nStudent answer:\n${clip(student)}`,
    300,
    (x) => Array.isArray(x?.wrongStatements)
  );
  return (p?.wrongStatements ?? [])
    .filter((w) => w && typeof w.quote === "string" && quoteInText(w.quote, student))
    .slice(0, MAX_CLAIMS_TO_VERIFY)
    .map((w) => ({ quote: w.quote.trim(), why: String(w.why ?? "").trim() }));
}

async function verifyClaim(llm, question, reference, quote) {
  const p = await askJson(llm, 
    VERIFY_SYSTEM,
    `Question:\n${clip(question, 800)}\n\nReference answer:\n${clip(reference)}\n\nStudent statement:\n"${quote}"`,
    120,
    (x) => typeof x?.wrong === "boolean"
  );
  return p ? { wrong: p.wrong, why: String(p.why ?? "").trim() } : { wrong: false, why: "" };
}

async function writeFeedback(llm, question, judged, errors) {
  const right = judged.filter((p) => p.verdict === "covered").map((p) => p.text);
  const partly = judged.filter((p) => p.verdict === "partial").map((p) => p.text);
  const missing = judged.filter((p) => p.verdict === "missing" || p.verdict === "contradicted").map((p) => p.text);

  if (!errors.length && !partly.length && !missing.length) return "Correct and complete. You covered all the key points.";

  const bullets = (arr) => (arr.length ? arr.map((x) => `- ${x}`).join("\n") : "- (none)");
  const facts =
    `Question: ${clip(question, 500)}\n\n` +
    `RIGHT (the student stated these correctly):\n${bullets(right)}\n\n` +
    `PARTLY RIGHT (incomplete):\n${bullets(partly)}\n\n` +
    `MISSING (the student did not mention these):\n${bullets(missing)}\n\n` +
    `WRONG (statements by the student that are incorrect):\n${bullets(errors.map((e) => `"${e.quote}"${e.why ? ` - ${e.why}` : ""}`))}`;

  try {
    const p = await askJson(llm, FEEDBACK_SYSTEM, facts, 250, (x) => typeof x?.feedback === "string" && x.feedback.trim());
    if (p) return p.feedback.trim().slice(0, 800);
  } catch {
    /* use the fallback below */
  }

  // Fallback if the model's reply was unusable
  const bits = [];
  if (right.length) bits.push(`You covered ${right.length} of ${judged.length} key points correctly.`);
  for (const e of errors) bits.push(`"${e.quote}" is wrong${e.why ? `: ${e.why}` : "."}`);
  if (missing.length) bits.push(`Review: ${missing.slice(0, 2).join(" ")}`);
  return bits.join(" ");
}

const emptyDetails = (points) => ({
  points: points.map((p) => ({ ...p, verdict: "missing", evidence: "" })),
  errors: [],
  coverage: 0,
  penalty: 0,
  percent: 0,
});

// Returns { percent, feedback, details } or null if the model's replies could not be read.
async function gradeOne(llm, item, onStage = () => {}) {
  const question = String(field(item, FIELDS.question) ?? "");
  const reference = String(field(item, FIELDS.expected) ?? "");
  const student = String(field(item, FIELDS.student) ?? "").trim();
  const points = splitReference(reference);

  if (!student) {
    return { percent: 0, feedback: "No answer was submitted for this question.", details: emptyDetails(points) };
  }
  if (tokens(student).length <= SHORT_ANSWER_WORDS && tokens(reference).length >= 15) {
    return {
      percent: 0,
      feedback: "Your answer is too short to show that you understand the question. Write a full explanation that covers the key ideas.",
      details: emptyDetails(points),
    };
  }

  // 1. Key points
  onStage("checking key points");
  const judged = await judgePoints(llm, points, student);
  if (!judged) return null;

  // 2. Wrong statements (from the scan and from "contradicted" points), each double-checked
  onStage("looking for mistakes");
  const scanned = await scanMistakes(llm, question, reference, student);

  const claims = [];
  const addClaim = (quote, why, pointIndex) => {
    const dup = claims.find((c) => sameClaim(c.quote, quote));
    if (dup) {
      if (dup.pointIndex === null && pointIndex !== null) dup.pointIndex = pointIndex;
      if (!dup.why) dup.why = why;
      return;
    }
    claims.push({ quote, why, pointIndex });
  };
  judged.forEach((p, i) => p.verdict === "contradicted" && addClaim(p.evidence, "", i));
  scanned.forEach((w) => addClaim(w.quote, w.why, null));

  const errors = [];
  for (let k = 0; k < claims.length; k++) {
    const c = claims[k];
    let confirmed = false;
    let why = c.why;
    if (k < MAX_CLAIMS_TO_VERIFY) {
      onStage("double-checking a mistake");
      const v = await verifyClaim(llm, question, reference, c.quote);
      confirmed = v.wrong;
      why = v.why || c.why;
    }
    if (confirmed) errors.push({ quote: c.quote, why });
    else if (c.pointIndex !== null) {
      judged[c.pointIndex].verdict = "partial";
      judged[c.pointIndex].note = "A suspected mistake was checked and not confirmed.";
    }
  }

  // 3. Marks
  const totalWeight = judged.reduce((sum, p) => sum + p.weight, 0);
  const coverage = judged.reduce((sum, p) => sum + p.weight * VERDICT_VALUE[p.verdict], 0) / totalWeight;
  const penalty = errors.length * PENALTY_PER_ERROR;
  const credited = judged.some((p) => p.verdict === "covered" || p.verdict === "partial");
  const percent = credited ? clamp(Math.round((coverage - penalty) * 100), 0, 100) : 0;

  // 4. Feedback written from the verified facts only
  onStage("writing feedback");
  const feedback = await writeFeedback(llm, question, judged, errors);

  return { percent, feedback, details: { points: judged, errors, coverage, penalty, percent } };
}

// ======================= Gemini batch marking =======================
// A strong cloud model can mark many answers in one go, so every question from every file travels in
// ONE request. (The small local model is more reliable with short, separate steps, see above.)
const GEMINI_BATCH_QUESTIONS = 100; // questions per request; bigger bundles are split automatically

const GEMINI_GRADER_SYSTEM = `You are a fair, careful examiner marking short written answers. You receive a JSON list of items. Each item has an "id", the "question", the "expectedAnswer" (the reference), the student's "studentAnswer" and the "totalMarks".

For every item:
- Compare the student's answer with the expected answer and judge by meaning, not by exact wording.
- Give marks between 0 and totalMarks in steps of 0.5, in proportion to how many of the key ideas in the expected answer the student stated correctly.
- A wrong statement lowers the mark. An answer that is unrelated, only repeats the question, or only names the topic gets 0. Do not reward length.
- Mark consistently: answers of the same quality get the same share of the marks in every item.
- Write feedback of 1 to 3 sentences addressed to the student ("you"): say what was right, correct anything that was wrong, and say what to review. Only mention things that are really in the student's answer or the expected answer. Do not mention the marks.
Return every item exactly once, using the same "id".`;

const GEMINI_GRADER_SCHEMA = {
  type: "OBJECT",
  properties: {
    results: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          id: { type: "STRING" },
          allotedMarks: { type: "NUMBER" },
          feedback: { type: "STRING" },
        },
        required: ["id", "allotedMarks", "feedback"],
      },
    },
  },
  required: ["results"],
};

async function markChunkWithGemini(llm, batch, out, onStage, canRetry = true) {
  onStage(`asking Gemini to mark ${batch.length} answer${batch.length === 1 ? "" : "s"}`);
  const payload = JSON.stringify(
    batch.map((e) => ({
      id: e.id,
      question: clip(e.question, 1500),
      expectedAnswer: clip(e.expectedAnswer, 3000),
      studentAnswer: clip(e.studentAnswer, 3000),
      totalMarks: e.totalMarks,
    }))
  );

  let parsed;
  try {
    parsed = await askJson(llm, GEMINI_GRADER_SYSTEM, `Items to mark:\n${payload}`, 32768, (x) => Array.isArray(x?.results), {
      schema: GEMINI_GRADER_SCHEMA,
    });
  } catch (e) {
    if (e.truncated && batch.length > 1) {
      // The reply would not fit in one answer: split the batch in two.
      const mid = Math.ceil(batch.length / 2);
      await markChunkWithGemini(llm, batch.slice(0, mid), out, onStage, canRetry);
      await markChunkWithGemini(llm, batch.slice(mid), out, onStage, canRetry);
      return;
    }
    throw e;
  }

  const byId = new Map((parsed?.results ?? []).map((r) => [String(r?.id), r]));
  const missing = [];
  for (const e of batch) {
    const r = byId.get(e.id);
    const marks = Number(r?.allotedMarks);
    if (!r || !Number.isFinite(marks)) {
      missing.push(e);
      continue;
    }
    out.set(e.id, { allotedMarks: clamp(roundHalf(marks), 0, e.totalMarks), feedback: String(r.feedback ?? "").trim() });
  }
  if (missing.length && canRetry) await markChunkWithGemini(llm, missing, out, onStage, false);
}

async function markWithGemini(llm, entries, out, onStage, isAborted) {
  for (let i = 0; i < entries.length; i += GEMINI_BATCH_QUESTIONS) {
    if (isAborted()) return;
    await markChunkWithGemini(llm, entries.slice(i, i + GEMINI_BATCH_QUESTIONS), out, onStage);
  }
}

// ======================= Reading and checking uploaded files =======================
// Returns { fail } for a file that can't be used, or { ok, fileName, size, items }.
function prepareFile(file) {
  const fileName = file.originalname;
  const text = file.buffer.toString("utf8").replace(/^\uFEFF/, "");

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { fail: { fileName, validJson: false, parseError: e.message } };
  }

  const bad = (formatError, problems = []) => ({ fail: { fileName, validJson: true, formatError, problems } });
  const items = extractItems(parsed);
  if (!items) return bad('Expected a "questions" array (or a top-level array) of question objects.');
  if (!items.length) return bad("The questions list is empty.");
  if (items.length > MAX_QUESTIONS) return bad(`Too many questions (${items.length}). The limit is ${MAX_QUESTIONS} per file.`);

  const problems = validateItems(items);
  if (problems.length) {
    const shown = problems.slice(0, 6);
    if (problems.length > shown.length) shown.push(`…and ${problems.length - shown.length} more.`);
    return bad('Each question needs "question", "student_answer", "expectedAnswer" and "totalMarks".', shown);
  }
  return { ok: true, fileName, size: file.size, items };
}

// graded[i] = { allotedMarks: number | null, feedback, details? }
function buildFileResult(items, graded) {
  const questions = [];
  const details = [];
  let alloted = 0;
  let total = 0;
  let blank = 0;
  let failed = 0;
  items.forEach((it, i) => {
    const g = graded[i];
    total += Number(field(it, FIELDS.marks));
    if (!String(field(it, FIELDS.student) ?? "").trim()) blank++;
    if (!g || g.allotedMarks === null || g.allotedMarks === undefined) {
      failed++;
      questions.push({ ...it, allotedMarks: null, feedback: "Could not be graded. Run the check again." });
      details.push(null);
      return;
    }
    alloted += g.allotedMarks;
    questions.push({ ...it, allotedMarks: g.allotedMarks, feedback: g.feedback });
    details.push(g.details ?? null);
  });
  return {
    result: {
      totalMarks: round2(total),
      allotedMarks: round2(alloted),
      percentage: total ? Math.round((alloted / total) * 100) : 0,
      questions,
    },
    details,
    stats: { count: items.length, blank, failed },
  };
}

// mode "single": one file, answered as { type: "result" }.
// mode "bundle": many files in one request, answered file by file and closed with { type: "done" }.
async function runCheck(req, res, files, mode) {
  const llm = llmFromRequest(req);
  const problem = llm.problem();
  if (problem) return res.status(400).json({ error: problem });
  if (!files.length) return res.status(400).json({ error: "No file received." });

  const started = Date.now();
  const prepared = files.map(prepareFile);
  if (mode === "single" && prepared[0].fail) return res.json({ ...prepared[0].fail, ms: Date.now() - started });

  // Grading takes a while, so progress is streamed to the page (one JSON object per line).
  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  const send = (obj) => {
    if (!res.writableEnded) res.write(JSON.stringify(obj) + "\n");
  };
  let aborted = false;
  res.on("close", () => {
    if (!res.writableEnded) aborted = true; // the page was closed or the server is stopping
  });

  const meta = { provider: llm.provider, model: llm.model };
  const finish = (index, p, built) => {
    const payload = { fileName: p.fileName, size: p.size, validJson: true, ...built, ...meta, ms: Date.now() - started };
    if (mongoose.connection.readyState === 1) {
      Check.create({ fileName: p.fileName, size: p.size, result: built.result }).catch(() => {});
    }
    if (mode === "single") send({ type: "result", ...payload, requests: llm.requests });
    else send({ type: "file", index, payload });
  };

  try {
    if (mode === "bundle") {
      prepared.forEach((p, i) => p.fail && send({ type: "file", index: i, payload: { ...p.fail, ms: Date.now() - started } }));
    }
    const good = prepared.map((p, i) => ({ p, i })).filter((x) => x.p.ok);

    if (llm.provider === "gemini") {
      // Every answer from every file goes to Gemini together.
      const entries = [];
      const ready = new Map(); // answers that need no model (blank answers)
      for (const { p, i } of good) {
        p.items.forEach((it, n) => {
          const id = `f${i}q${n}`;
          const student = String(field(it, FIELDS.student) ?? "").trim();
          if (!student) ready.set(id, { allotedMarks: 0, feedback: "No answer was submitted for this question." });
          else {
            entries.push({
              id,
              question: String(field(it, FIELDS.question)),
              expectedAnswer: String(field(it, FIELDS.expected)),
              studentAnswer: student,
              totalMarks: Number(field(it, FIELDS.marks)),
            });
          }
        });
      }
      const marked = new Map();
      if (entries.length) {
        await markWithGemini(llm, entries, marked, (stage) => send({ type: "progress", question: 0, total: entries.length, stage }), () => aborted);
      }
      for (const { p, i } of good) {
        if (aborted) return;
        const graded = p.items.map((_, n) => ready.get(`f${i}q${n}`) || marked.get(`f${i}q${n}`) || { allotedMarks: null });
        finish(i, p, buildFileResult(p.items, graded));
      }
    } else {
      // Local model: careful step-by-step marking, one question at a time.
      for (let gi = 0; gi < good.length; gi++) {
        const { p, i } = good[gi];
        const graded = [];
        for (let n = 0; n < p.items.length; n++) {
          if (aborted) return;
          const it = p.items[n];
          const total = Number(field(it, FIELDS.marks));
          const progress = (stage) =>
            send({ type: "progress", file: gi + 1, files: good.length, fileName: p.fileName, question: n + 1, total: p.items.length, stage });
          progress("starting");
          const g = await gradeOne(llm, it, progress);
          graded.push(g ? { allotedMarks: roundHalf((g.percent / 100) * total), feedback: g.feedback, details: g.details } : { allotedMarks: null });
        }
        finish(i, p, buildFileResult(p.items, graded));
      }
    }

    if (mode === "bundle") send({ type: "done", requests: llm.requests, files: files.length, ms: Date.now() - started, ...meta });
    res.end();
  } catch (e) {
    send({ type: "error", error: friendlyError(e) });
    res.end();
  }
}

// ---------- Routes ----------
app.get("/api/health", async (_req, res) => {
  const o = ollamaSettings();
  const base = {
    model: o.model,
    database: mongoose.connection.readyState === 1,
    geminiKeyInEnv: Boolean(process.env.GEMINI_API_KEY),
    geminiModel: process.env.GEMINI_MODEL || GEMINI_DEFAULT_MODEL,
  };
  try {
    const r = await fetch(`${o.url}/api/tags`, { signal: AbortSignal.timeout(2500) });
    const data = await r.json();
    const installed = (data.models || []).map((m) => m.name);
    const matches = (n) => n === o.model || n.startsWith(o.model + ":") || n === o.model + ":latest";
    const modelReady = installed.some(matches);

    // Is the model currently loaded in memory?
    let modelLoaded = false;
    try {
      const ps = await (await fetch(`${o.url}/api/ps`, { signal: AbortSignal.timeout(2000) })).json();
      modelLoaded = (ps.models || []).some((m) => matches(m.name || m.model || ""));
    } catch {
      /* leave false */
    }
    res.json({ ...base, ollama: true, modelReady, modelLoaded });
  } catch {
    res.json({ ...base, ollama: false, modelReady: false });
  }
});

// "Test" button next to the API key: one tiny request with the chosen provider.
app.post("/api/llm/test", async (req, res) => {
  const llm = llmFromRequest(req);
  const problem = llm.problem();
  if (problem) return res.status(400).json({ error: problem });
  const t = Date.now();
  try {
    await llm.chat("Reply with a JSON object only.", 'Return {"ok": true}', { maxTokens: 1024 });
    res.json({ ok: true, provider: llm.provider, model: llm.model, ms: Date.now() - t });
  } catch (e) {
    res.status(502).json({ error: friendlyError(e) });
  }
});

app.post("/api/check", upload.single("file"), (req, res) => runCheck(req, res, req.file ? [req.file] : [], "single"));

const uploadBundle = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 10 } }).array("files", 10);
app.post("/api/check-bundle", (req, res) => {
  uploadBundle(req, res, (err) => {
    if (err) {
      const msg =
        err.code === "LIMIT_FILE_SIZE" ? "A file is larger than 5 MB." : err.code === "LIMIT_UNEXPECTED_FILE" ? "You can check up to 10 files at a time." : err.message;
      return res.status(400).json({ error: msg });
    }
    runCheck(req, res, req.files || [], "bundle");
  });
});

// Question paper generator (/api/generate)
registerGenerator(app);

// Lets the website's Stop button shut the server down (local requests only, never in production).
app.post("/api/shutdown", (req, res) => {
  const ip = req.socket.remoteAddress || "";
  const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(ip);
  if (!local || process.env.NODE_ENV === "production") return res.status(403).json({ error: "Not allowed." });
  res.json({ ok: true });
  setTimeout(() => process.exit(0), 100);
});

app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) {
    const msg = err.code === "LIMIT_FILE_SIZE" ? "File is larger than 5 MB." : err.message;
    return res.status(400).json({ error: msg });
  }
  res.status(500).json({ error: err.message || "Server error" });
});

app.listen(PORT, () => console.log(`API running on http://localhost:${PORT}  (model: ${ollamaSettings().model})`));
