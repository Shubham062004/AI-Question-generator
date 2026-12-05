// Question paper generator: reads uploaded study material, plans the paper, and asks the local
// model for one question at a time (so every question is checked before it is accepted).
import multer from "multer";
import mammoth from "mammoth";
import { extractText as extractPdfText, getDocumentProxy } from "unpdf";
import path from "node:path";
import crypto from "node:crypto";
import { llmFromRequest, friendlyError } from "./llm.js";

const MAX_FILES = 10;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_QUESTIONS_TOTAL = 60;
const CHUNK_CHARS = 3000;
const MIN_MATERIAL_CHARS = 200;
const MAX_ATTEMPTS = 3; // tries per question before giving up on it
const SIMILARITY_LIMIT = 0.6; // questions more alike than this count as duplicates
const GROUNDING_MIN = 0.45; // share of an answer's words that must appear in the material (strict mode)

// ---------- Small helpers ----------
const clip = (s, n) => {
  s = String(s ?? "");
  return s.length > n ? s.slice(0, n) + " …" : s;
};
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
const str = (v, max = 500) => String(v ?? "").trim().slice(0, max);
const num = (v, d = 0) => (Number.isFinite(Number(v)) && v !== "" && v !== null ? Number(v) : d);
const newId = () => crypto.randomBytes(6).toString("hex");

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const STOP = new Set(
  "that this with from have been were their there which would could should about into than then them they what when where while also these those other more most such only some very will your each does done make made like over under between because being after before again just".split(" ")
);
const contentWords = (s) => (String(s ?? "").toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || []).filter((w) => !STOP.has(w));

function similarity(a, b) {
  const A = new Set(contentWords(a));
  const B = new Set(contentWords(b));
  if (!A.size || !B.size) return 0;
  let shared = 0;
  for (const w of A) if (B.has(w)) shared++;
  return shared / (A.size + B.size - shared);
}

// ---------- Reading uploaded files ----------
const TEXT_EXT = new Set([
  ".md", ".markdown", ".txt", ".csv", ".tsv", ".log", ".rst", ".xml", ".yml", ".yaml", ".toml", ".ini",
  ".js", ".mjs", ".ts", ".jsx", ".tsx", ".py", ".java", ".c", ".h", ".cpp", ".cs", ".go", ".rb", ".php", ".sql", ".sh", ".css",
]);

function flattenJson(v, key = "", out = []) {
  if (out.length > 8000) return out;
  const label = key && !/^\d+$/.test(key) ? key : "";
  if (typeof v === "string") {
    if (v.trim()) out.push(label ? `${label}: ${v.trim()}` : v.trim());
  } else if (typeof v === "number" || typeof v === "boolean") {
    if (label) out.push(`${label}: ${v}`);
  } else if (Array.isArray(v)) {
    v.forEach((x) => flattenJson(x, key, out));
  } else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) flattenJson(x, k, out);
  }
  return out;
}

function stripHtml(html) {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/(p|div|h[1-6]|li|tr|section|article)>|<br\s*\/?>/gi, "\n\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

async function extractText(file) {
  const ext = path.extname(file.originalname).toLowerCase();
  const buf = file.buffer;

  if (ext === ".docx") return (await mammoth.extractRawText({ buffer: buf })).value;
  if (ext === ".pdf") {
    const pdf = await getDocumentProxy(new Uint8Array(buf));
    return (await extractPdfText(pdf, { mergePages: true })).text;
  }
  if (ext === ".doc") throw new Error("Old .doc files are not supported. Save it as .docx and upload again.");
  if ([".pptx", ".xlsx", ".xls", ".ppt", ".zip", ".png", ".jpg", ".jpeg", ".gif"].includes(ext))
    throw new Error(`${ext} files are not supported. Use .docx, .pdf, .md, .txt or .json.`);

  if (ext === ".json") {
    try {
      return flattenJson(JSON.parse(buf.toString("utf8").replace(/^\uFEFF/, ""))).join("\n");
    } catch {
      return buf.toString("utf8"); // not valid JSON: read it as plain text
    }
  }
  if (ext === ".html" || ext === ".htm") return stripHtml(buf.toString("utf8"));
  if (TEXT_EXT.has(ext)) return buf.toString("utf8");

  // Unknown extension: accept it if it looks like text
  if (!buf.subarray(0, 2000).includes(0)) return buf.toString("utf8");
  throw new Error(`Can't read ${ext || "this"} file type.`);
}

const cleanText = (t) =>
  String(t ?? "")
    .replace(/\u0000/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

function chunkText(text) {
  const blocks = [];
  for (const para of text.split(/\n{2,}/)) {
    let p = para.trim();
    while (p.length > CHUNK_CHARS) {
      let cut = p.lastIndexOf("\n", CHUNK_CHARS);
      if (cut < CHUNK_CHARS * 0.5) cut = p.lastIndexOf(". ", CHUNK_CHARS);
      if (cut < CHUNK_CHARS * 0.5) cut = CHUNK_CHARS;
      blocks.push(p.slice(0, cut + 1).trim());
      p = p.slice(cut + 1).trim();
    }
    if (p) blocks.push(p);
  }
  const chunks = [];
  let cur = "";
  for (const b of blocks) {
    if (cur && cur.length + b.length + 2 > CHUNK_CHARS) {
      chunks.push(cur);
      cur = b;
    } else cur = cur ? `${cur}\n\n${b}` : b;
  }
  if (cur) chunks.push(cur);
  const useful = chunks.filter((c) => c.length >= 150);
  return useful.length ? useful : chunks;
}

const hasCode = (chunk) => /```|^\s*(function|def|class|const|let|var|import|public|#include)\b|=>/m.test(chunk);

// ---------- Settings validation ----------
const KINDS = ["mcq", "theory", "coding"];
const KIND_LABEL = { mcq: "MCQ", theory: "Theory", coding: "Coding" };

function normalizeConfig(raw, { checkTotals }) {
  const r = raw && typeof raw === "object" ? raw : {};
  const d = r.difficulty || {};
  let easy = Math.max(0, num(d.easy, 30));
  let medium = Math.max(0, num(d.medium, 50));
  let hard = Math.max(0, num(d.hard, 20));
  if (easy + medium + hard <= 0) [easy, medium, hard] = [30, 50, 20];

  const cfg = {
    title: str(r.title, 120),
    subject: str(r.subject, 120),
    level: ["beginner", "intermediate", "advanced"].includes(r.level) ? r.level : "intermediate",
    language: str(r.language, 40) || "English",
    topics: str(r.topics, 600),
    avoid: str(r.avoid, 600),
    extra: str(r.extra, 1000),
    durationMinutes: num(r.durationMinutes) > 0 ? Math.round(num(r.durationMinutes)) : null,
    negativeMarkingPercent: clamp(num(r.negativeMarkingPercent), 0, 100),
    strict: r.strict !== false,
    difficulty: { easy, medium, hard },
    totalMarks: num(r.totalMarks),
    mcq: {
      count: clamp(Math.round(num(r.mcq?.count)), 0, 40),
      marks: num(r.mcq?.marks),
      options: clamp(Math.round(num(r.mcq?.options, 4)), 3, 6),
    },
    theory: { count: clamp(Math.round(num(r.theory?.count)), 0, 40), marks: num(r.theory?.marks) },
    coding: {
      count: clamp(Math.round(num(r.coding?.count)), 0, 40),
      marks: num(r.coding?.marks),
      language: str(r.coding?.language, 30) || "JavaScript",
    },
  };

  if (!checkTotals) return { cfg };

  const count = KINDS.reduce((s, k) => s + cfg[k].count, 0);
  if (count < 1) return { error: "Choose at least one question." };
  if (count > MAX_QUESTIONS_TOTAL) return { error: `Too many questions (${count}). The limit is ${MAX_QUESTIONS_TOTAL} per paper.` };
  for (const k of KINDS) {
    if (cfg[k].count > 0 && !(cfg[k].marks > 0)) return { error: `Set the marks per question for ${KIND_LABEL[k]} questions.` };
  }
  const sum = KINDS.reduce((s, k) => s + cfg[k].count * cfg[k].marks, 0);
  if (!(cfg.totalMarks > 0)) return { error: "Enter the total marks." };
  if (Math.abs(sum - cfg.totalMarks) > 0.01) return { error: `The questions add up to ${sum} marks, but total marks is ${cfg.totalMarks}.` };
  return { cfg };
}

// ---------- Planning ----------
function spreadDifficulty(count, d) {
  const total = d.easy + d.medium + d.hard;
  const raw = [d.easy, d.medium, d.hard].map((p) => (p / total) * count);
  const base = raw.map(Math.floor);
  let left = count - base.reduce((a, b) => a + b, 0);
  raw
    .map((v, i) => [v - Math.floor(v), i])
    .sort((a, b) => b[0] - a[0])
    .forEach(([, i]) => {
      if (left > 0) {
        base[i]++;
        left--;
      }
    });
  const names = ["easy", "medium", "hard"];
  return shuffle(base.flatMap((n, i) => Array(n).fill(names[i])));
}

function buildSlots(cfg, chunks) {
  const slots = [];
  const codeChunks = chunks.map((c, i) => (hasCode(c) ? i : -1)).filter((i) => i >= 0);
  KINDS.forEach((kind, typeIdx) => {
    const t = cfg[kind];
    if (!t.count) return;
    const diffs = spreadDifficulty(t.count, cfg.difficulty);
    for (let j = 0; j < t.count; j++) {
      const chunkIndex =
        kind === "coding" && codeChunks.length
          ? codeChunks[j % codeChunks.length]
          : (Math.floor((j * chunks.length) / t.count) + typeIdx) % chunks.length;
      slots.push({ id: newId(), kind, points: t.marks, difficulty: diffs[j], chunkIndex });
    }
  });
  return slots;
}

// ---------- Prompts ----------
const DIFFICULTY_TEXT = {
  easy: "recall a definition, a fact or a simple example",
  medium: "explain or apply an idea",
  hard: "analyse, compare, predict an output, or justify a choice",
};

function systemPrompt(slot, cfg) {
  const base =
    `You write exam questions for teachers from study material. Students are ${cfg.level} level. Write in ${cfg.language}. ` +
    `Difficulty: ${slot.difficulty} (${DIFFICULTY_TEXT[slot.difficulty]}). ` +
    (cfg.strict
      ? "Use only facts that appear in the material. "
      : "Use the material as the main source; standard knowledge about the same topic is allowed. ") +
    `Never say "the material", "the text" or "the passage" inside a question.\n\n`;

  if (slot.kind === "mcq") {
    return (
      base +
      `Write ONE multiple-choice question.\n` +
      `- Exactly ${cfg.mcq.options} options and exactly one correct option. Put the correct option FIRST (it is shuffled later).\n` +
      `- Wrong options must be believable but clearly wrong according to the material, and similar in length and style to the correct one.\n` +
      `- Never use "all of the above" or "none of the above". Do not write letters (A, B, C) in front of options.\n` +
      `- If the question needs code, put it inside the question text in a fenced code block.\n` +
      `Reply ONLY with JSON: {"text": "...", "options": ["correct option", "wrong option", ...], "explanation": "one sentence on why the first option is correct"}`
    );
  }
  if (slot.kind === "theory") {
    const sentences = clamp(Math.round(slot.points) + 1, 2, 6);
    return (
      base +
      `Write ONE theory question that needs a short written answer (it is marked out of ${slot.points}).\n` +
      `- "expectedAnswer": exactly ${sentences} short sentences. Each sentence states ONE key idea that a good answer must contain (they become a marking checklist). Use facts from the material.\n` +
      `- "guidelines": one sentence telling the marker how to award marks.\n` +
      `Reply ONLY with JSON: {"text": "...", "expectedAnswer": "...", "guidelines": "..."}`
    );
  }
  return (
    base +
    `Write ONE programming question in ${cfg.coding.language}, based on the concepts in the material. The solution must be short (under 30 lines) and correct.\n` +
    `- "text": the problem statement, including what the input is and what must be returned or printed.\n` +
    `- "starterCode": a function signature or stub with a comment where the student writes code.\n` +
    `- "solution": a complete correct solution.\n` +
    `- "examples": 1-2 items. "visibleTestCases": 2 items. "hiddenTestCases": 2-3 items. Each test case has "input" and "output" as plain strings exactly as typed and printed.\n` +
    `Reply ONLY with JSON: {"text": "...", "starterCode": "...", "solution": "...", "examples": [{"input": "", "output": "", "explanation": ""}], "visibleTestCases": [{"input": "", "output": ""}], "hiddenTestCases": [{"input": "", "output": ""}]}`
  );
}

function userPrompt(chunk, cfg, previous, hint) {
  let p = `Study material:\n"""\n${chunk}\n"""\n`;
  if (cfg.subject) p += `\nSubject: ${cfg.subject}`;
  if (cfg.topics) p += `\nFocus on: ${cfg.topics}`;
  if (cfg.avoid) p += `\nDo not ask about: ${cfg.avoid}`;
  if (cfg.extra) p += `\nExtra instructions from the teacher: ${cfg.extra}`;
  if (previous.length) {
    p += `\n\nQuestions already written (do not repeat them or write anything close to them):\n`;
    p += previous.slice(-12).map((t) => `- ${clip(t.replace(/\s+/g, " "), 140)}`).join("\n");
  }
  return p + (hint || "");
}

// ---------- Checking what the model wrote ----------
const asText = (v) => (Array.isArray(v) ? v.join(" ") : String(v ?? "")).trim();
const cleanStem = (t) => asText(t).replace(/^(question\s*\d*\s*[:.)-]\s*|\d+\s*[.)]\s+)/i, "");

function normalizeCases(list) {
  return (Array.isArray(list) ? list : [])
    .filter((c) => c && typeof c === "object")
    .map((c) => ({ input: String(c.input ?? "").trim(), output: String(c.output ?? c.expectedOutput ?? "").trim() }))
    .filter((c) => c.input !== "" || c.output !== "");
}

function grounded(text, source) {
  const words = contentWords(text);
  if (words.length < 4) return true; // too little to judge
  const have = source instanceof Set ? source : new Set(contentWords(source));
  return words.filter((w) => have.has(w)).length / words.length >= GROUNDING_MIN;
}

function buildQuestion(slot, raw, cfg, chunk, previous) {
  const text = cleanStem(raw.text);
  if (text.length < 10) return { reason: "The question text is missing or too short." };
  const twin = previous.find((p) => similarity(p, text) >= SIMILARITY_LIMIT);
  if (twin) return { reason: "It is too similar to an existing question." };

  if (slot.kind === "mcq") {
    const options = (Array.isArray(raw.options) ? raw.options : [])
      .map((o) => asText(o).replace(/^[A-Fa-f][).:]\s+/, ""))
      .filter(Boolean);
    if (options.length !== cfg.mcq.options) return { reason: `It must have exactly ${cfg.mcq.options} options, but had ${options.length}.` };
    if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) return { reason: "Two options were the same." };
    if (options.some((o) => /^(all|none) of the above\.?$/i.test(o))) return { reason: 'Options must not be "all/none of the above".' };
    const explanation = asText(raw.explanation);
    if (cfg.strict && !grounded(`${options[0]} ${explanation}`, chunk) && !grounded(text, chunk))
      return { reason: "The answer is not supported by the material." };
    return {
      question: {
        kind: "mcq",
        text,
        options: shuffle(options),
        answer: options[0],
        points: slot.points,
        ...(explanation ? { explanation } : {}),
        difficulty: slot.difficulty,
      },
    };
  }

  if (slot.kind === "theory") {
    const expectedAnswer = asText(raw.expectedAnswer);
    if (expectedAnswer.length < 40) return { reason: "The expected answer is missing or too short." };
    if (cfg.strict && !grounded(expectedAnswer, chunk)) return { reason: "The expected answer is not supported by the material." };
    return {
      question: {
        kind: "theory",
        text,
        expectedAnswer,
        guidelines: asText(raw.guidelines) || "Award marks in proportion to the key ideas covered. Deduct for incorrect statements.",
        points: slot.points,
        difficulty: slot.difficulty,
      },
    };
  }

  // coding
  if (text.length < 20) return { reason: "The problem statement is too short." };
  const solution = asText(raw.solution ?? raw.expectedAnswer);
  if (solution.length < 10) return { reason: "The solution is missing." };
  const examples = (Array.isArray(raw.examples) ? raw.examples : [])
    .filter((e) => e && typeof e === "object")
    .map((e) => ({ input: String(e.input ?? "").trim(), output: String(e.output ?? "").trim(), explanation: String(e.explanation ?? "").trim() }));
  const visibleTestCases = normalizeCases(raw.visibleTestCases);
  const hiddenTestCases = normalizeCases(raw.hiddenTestCases);
  if (visibleTestCases.length + hiddenTestCases.length < 2) return { reason: "It needs at least 2 test cases." };
  return {
    question: {
      kind: "coding",
      text,
      language: cfg.coding.language,
      starterCode: asText(raw.starterCode),
      expectedAnswer: solution,
      examples: examples.length ? examples : visibleTestCases.slice(0, 1).map((c) => ({ ...c, explanation: "" })),
      visibleTestCases,
      hiddenTestCases,
      points: slot.points,
      difficulty: slot.difficulty,
    },
  };
}

const MAX_TOKENS = { mcq: 450, theory: 550, coding: 1000 };

// Tries a few times; returns { question } or { error }.
async function makeQuestion(llm, slot, chunk, cfg, previous, onAttempt = () => {}) {
  let hint = "";
  let lastReason = "The model did not return a usable question.";
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    onAttempt(attempt);
    const rawText = await llm.chat(systemPrompt(slot, cfg), userPrompt(chunk, cfg, previous, hint), {
      maxTokens: MAX_TOKENS[slot.kind],
      temperature: 0.6,
    });
    let raw = null;
    try {
      raw = JSON.parse(rawText);
    } catch {
      /* handled below */
    }
    if (!raw || typeof raw !== "object") {
      lastReason = "The model's reply was not valid JSON.";
      hint = "\n\nYour previous reply was not valid JSON. Reply with the JSON object only.";
      continue;
    }
    const r = buildQuestion(slot, raw, cfg, chunk, previous);
    if (r.question) return { question: r.question };
    lastReason = r.reason;
    hint = `\n\nYour previous attempt was rejected: ${r.reason} Write a different question that follows all the rules.`;
  }
  return { error: `Gave up after ${MAX_ATTEMPTS} tries. Last problem: ${lastReason}` };
}

// ---------- Gemini: the whole paper in one request ----------
// A strong cloud model can write many questions in one reply, so the whole paper (up to 25 questions)
// costs ONE request. Questions that fail the checks are sent back in a repair request.
const GEMINI_SLOTS_PER_REQUEST = 25;
const GEMINI_MATERIAL_CHARS = 300000;
const GEMINI_REPAIR_ROUNDS = 2;

const CASE_SCHEMA = {
  type: "OBJECT",
  properties: { input: { type: "STRING" }, output: { type: "STRING" }, explanation: { type: "STRING" } },
  required: ["input", "output"],
};
const GEMINI_PAPER_SCHEMA = {
  type: "OBJECT",
  properties: {
    questions: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          slot: { type: "INTEGER" },
          text: { type: "STRING" },
          options: { type: "ARRAY", items: { type: "STRING" } },
          explanation: { type: "STRING" },
          expectedAnswer: { type: "STRING" },
          guidelines: { type: "STRING" },
          starterCode: { type: "STRING" },
          solution: { type: "STRING" },
          examples: { type: "ARRAY", items: CASE_SCHEMA },
          visibleTestCases: { type: "ARRAY", items: CASE_SCHEMA },
          hiddenTestCases: { type: "ARRAY", items: CASE_SCHEMA },
        },
        required: ["slot", "text"],
      },
    },
  },
  required: ["questions"],
};

function geminiSystem(cfg) {
  return (
    `You write exam papers for teachers from study material. Students are ${cfg.level} level. Write in ${cfg.language}. ` +
    (cfg.strict
      ? "Use only facts that appear in the material. "
      : "Use the material as the main source; standard knowledge about the same topic is allowed. ") +
    `Never say "the material", "the text" or "the passage" inside a question.\n\n` +
    `You receive the study material and a numbered list of question slots. Write exactly one question for every slot, matching its type, marks and difficulty ` +
    `(easy = ${DIFFICULTY_TEXT.easy}; medium = ${DIFFICULTY_TEXT.medium}; hard = ${DIFFICULTY_TEXT.hard}). ` +
    `Every question must be different, and together they should cover different parts of the material.\n\n` +
    `Rules by type:\n` +
    `- mcq: exactly ${cfg.mcq.options} options and exactly one correct option. Put the correct option FIRST (it is shuffled later). Wrong options are believable but clearly wrong according to the material, and similar in length and style to the correct one. Never use "all of the above" or "none of the above". Do not write letters in front of options. If the question needs code, put it in the question text in a fenced code block. Also give "explanation": one sentence on why the first option is correct.\n` +
    `- theory: "expectedAnswer" has the number of short sentences given for the slot. Each sentence states ONE key idea that a good answer must contain (they become a marking checklist). "guidelines": one sentence telling the marker how to award marks.\n` +
    `- coding: a short ${cfg.coding.language} problem whose solution is under 30 lines. "text" is the problem statement including the input and what must be returned or printed. Also give "starterCode" (a stub), "solution", "examples" (1-2), "visibleTestCases" (2) and "hiddenTestCases" (2-3). Test case input and output are plain strings exactly as typed and printed.\n\n` +
    `Reply ONLY with JSON: {"questions": [{"slot": 1, "text": "...", ...}]} with one object per slot, using the slot numbers you were given.`
  );
}

function geminiUser(material, cfg, slots, previous, hint) {
  const list = slots
    .map((s) => {
      const extra =
        s.kind === "theory"
          ? `, expectedAnswer: ${clamp(Math.round(s.points) + 1, 2, 6)} sentences`
          : s.kind === "coding"
          ? `, language: ${cfg.coding.language}`
          : "";
      return `${s.n}. ${s.kind}, ${s.points} mark${Number(s.points) === 1 ? "" : "s"}, ${s.difficulty}${extra}`;
    })
    .join("\n");
  let p = `Study material:\n"""\n${material}\n"""\n`;
  if (cfg.subject) p += `\nSubject: ${cfg.subject}`;
  if (cfg.topics) p += `\nFocus on: ${cfg.topics}`;
  if (cfg.avoid) p += `\nDo not ask about: ${cfg.avoid}`;
  if (cfg.extra) p += `\nExtra instructions from the teacher: ${cfg.extra}`;
  if (previous.length) {
    p += `\n\nQuestions already written (do not repeat them or write anything close to them):\n`;
    p += previous.slice(-40).map((t) => `- ${clip(t.replace(/\s+/g, " "), 140)}`).join("\n");
  }
  return `${p}\n\nQuestion slots to write:\n${list}${hint || ""}`;
}

// Returns Map(slot.id -> { question } | { error }).
async function generateWithGemini(llm, cfg, slots, material, { previous = [], onStage = () => {}, isAborted = () => false } = {}) {
  const source = material.length > GEMINI_MATERIAL_CHARS ? material.slice(0, GEMINI_MATERIAL_CHARS) : material;
  const have = new Set(contentWords(source)); // for the "stay within the material" check
  const accepted = [...previous];
  const results = new Map();
  const reasons = new Map();
  let pending = slots.map((s, i) => ({ ...s, n: i + 1 }));

  for (let round = 0; round <= GEMINI_REPAIR_ROUNDS && pending.length; round++) {
    const queue = [];
    for (let i = 0; i < pending.length; i += GEMINI_SLOTS_PER_REQUEST) queue.push(pending.slice(i, i + GEMINI_SLOTS_PER_REQUEST));
    const next = [];
    const total = queue.length;
    let done = 0;

    while (queue.length) {
      if (isAborted()) return results;
      const batch = queue.shift();
      const nq = `${batch.length} question${batch.length === 1 ? "" : "s"}`;
      onStage(
        round === 0
          ? `asking Gemini to write ${nq}${total > 1 ? ` (request ${done + 1} of ${total})` : ""}`
          : `asking Gemini to replace ${nq} that failed the checks`
      );
      const hint =
        round === 0 ? "" : "\n\nThese slots were rejected earlier. Write different, valid questions for them:\n" + batch.map((s) => `- slot ${s.n}: ${reasons.get(s.id)}`).join("\n");

      let text;
      try {
        text = await llm.chat(geminiSystem(cfg), geminiUser(source, cfg, batch, accepted, hint), {
          maxTokens: 32768,
          temperature: 0.7,
          schema: GEMINI_PAPER_SCHEMA,
        });
      } catch (e) {
        if (e.truncated && batch.length > 1) {
          // The reply would not fit in one answer: split the batch in two.
          const mid = Math.ceil(batch.length / 2);
          queue.unshift(batch.slice(0, mid), batch.slice(mid));
          continue;
        }
        throw e;
      }
      done++;

      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        /* every slot is treated as missing below */
      }
      const bySlot = new Map((Array.isArray(parsed?.questions) ? parsed.questions : []).map((q) => [Number(q?.slot), q]));
      for (const s of batch) {
        const raw = bySlot.get(s.n);
        if (!raw || typeof raw !== "object") {
          reasons.set(s.id, "No question was returned for this slot.");
          next.push(s);
          continue;
        }
        const r = buildQuestion(s, raw, cfg, have, accepted);
        if (r.question) {
          results.set(s.id, { question: r.question });
          accepted.push(r.question.text);
        } else {
          reasons.set(s.id, r.reason);
          next.push(s);
        }
      }
    }
    pending = next;
  }
  for (const s of pending) {
    results.set(s.id, { error: `Gave up after ${GEMINI_REPAIR_ROUNDS + 1} tries. Last problem: ${reasons.get(s.id)}` });
  }
  return results;
}

// ---------- Uploaded material is kept briefly so single questions can be regenerated ----------
const materials = new Map();
function rememberMaterial(chunks) {
  const id = newId();
  materials.set(id, { chunks, createdAt: Date.now() });
  const cutoff = Date.now() - 3 * 60 * 60 * 1000;
  for (const [k, v] of materials) if (v.createdAt < cutoff) materials.delete(k);
  while (materials.size > 20) materials.delete(materials.keys().next().value);
  return id;
}


// ---------- Routes ----------
export function registerGenerator(app) {
  const uploadMany = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_FILE_BYTES, files: MAX_FILES },
  }).array("files", MAX_FILES);

  app.post("/api/generate", (req, res) => {
    uploadMany(req, res, async (uploadError) => {
      if (uploadError) {
        const msg =
          uploadError.code === "LIMIT_FILE_SIZE"
            ? `A file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`
            : uploadError.code === "LIMIT_UNEXPECTED_FILE"
            ? `You can upload up to ${MAX_FILES} files.`
            : uploadError.message;
        return res.status(400).json({ error: msg });
      }

      // 0. Which model writes the paper
      const llm = llmFromRequest(req);
      const llmProblem = llm.problem();
      if (llmProblem) return res.status(400).json({ error: llmProblem });

      // 1. Settings
      let rawConfig;
      try {
        rawConfig = JSON.parse(req.body?.config || "{}");
      } catch {
        return res.status(400).json({ error: "The settings could not be read." });
      }
      const checked = normalizeConfig(rawConfig, { checkTotals: true });
      if (checked.error) return res.status(400).json({ error: checked.error });
      const cfg = checked.cfg;

      // 2. Read the files
      const files = req.files || [];
      if (!files.length) return res.status(400).json({ error: "Upload at least one file." });

      const fileInfo = [];
      const parts = [];
      for (const f of files) {
        try {
          const text = cleanText(await extractText(f));
          if (!text) throw new Error("No readable text found in this file.");
          parts.push(`# File: ${f.originalname}\n\n${text}`);
          fileInfo.push({ name: f.originalname, chars: text.length });
        } catch (e) {
          fileInfo.push({ name: f.originalname, error: e.message });
        }
      }
      const material = parts.join("\n\n");
      if (material.length < MIN_MATERIAL_CHARS) {
        return res.status(400).json({
          error: parts.length
            ? "There isn't enough text in the uploaded files to write questions from."
            : "None of the uploaded files could be read.",
          files: fileInfo,
        });
      }

      const chunks = chunkText(material);
      const slots = buildSlots(cfg, chunks);
      const materialId = rememberMaterial(chunks);

      // 3. Generate, streaming each question as soon as it is ready
      res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders?.();
      const send = (obj) => {
        if (!res.writableEnded) res.write(JSON.stringify(obj) + "\n");
      };
      let aborted = false;
      res.on("close", () => {
        if (!res.writableEnded) aborted = true;
      });

      const started = Date.now();
      send({ type: "start", materialId, total: slots.length, files: fileInfo, sections: chunks.length, provider: llm.provider, model: llm.model });

      try {
        if (llm.provider === "gemini") {
          // The whole paper in (usually) one request
          send({ type: "progress", done: 0, total: slots.length, stage: "sending the material to Gemini" });
          const results = await generateWithGemini(llm, cfg, slots, material, {
            onStage: (stage) => send({ type: "progress", done: 0, total: slots.length, stage }),
            isAborted: () => aborted,
          });
          if (aborted) return;
          for (const s of slots) {
            const r = results.get(s.id) || { error: "No question was returned for this slot." };
            send({ type: "slot", slot: { id: s.id, kind: s.kind, points: s.points, difficulty: s.difficulty, question: r.question || null, error: r.error } });
          }
          send({ type: "done", ms: Date.now() - started, requests: llm.requests, provider: llm.provider, model: llm.model });
          res.end();
          return;
        }

        const previous = [];
        const seenOfKind = { mcq: 0, theory: 0, coding: 0 };
        for (let n = 0; n < slots.length; n++) {
          if (aborted) return;
          const s = slots[n];
          seenOfKind[s.kind]++;
          const label = `${KIND_LABEL[s.kind]} ${seenOfKind[s.kind]} of ${cfg[s.kind].count}`;
          send({ type: "progress", done: n, total: slots.length, stage: label });

          const r = await makeQuestion(llm, s, chunks[s.chunkIndex], cfg, previous, (attempt) => {
            if (attempt > 1) send({ type: "progress", done: n, total: slots.length, stage: `${label} (try ${attempt})` });
          });
          if (r.question) previous.push(r.question.text);
          send({
            type: "slot",
            slot: { id: s.id, kind: s.kind, points: s.points, difficulty: s.difficulty, question: r.question || null, error: r.error },
          });
        }
        send({ type: "done", ms: Date.now() - started, requests: llm.requests, provider: llm.provider, model: llm.model });
      } catch (e) {
        send({ type: "error", error: friendlyError(e) });
      }
      res.end();
    });
  });

  // Write one replacement question (used by the Regenerate button)
  app.post("/api/generate/regenerate", async (req, res) => {
    const { materialId, kind, points, difficulty, config, avoid } = req.body || {};
    const llm = llmFromRequest(req);
    const llmProblem = llm.problem();
    if (llmProblem) return res.status(400).json({ error: llmProblem });
    const material = materials.get(materialId);
    if (!material) {
      return res.status(410).json({ error: "The uploaded files are no longer stored (the server was restarted). Generate the paper again." });
    }
    if (!KINDS.includes(kind)) return res.status(400).json({ error: "Unknown question type." });

    const { cfg } = normalizeConfig(config, { checkTotals: false });
    const slot = {
      id: newId(),
      kind,
      points: num(points) > 0 ? num(points) : cfg[kind].marks || 1,
      difficulty: ["easy", "medium", "hard"].includes(difficulty) ? difficulty : "medium",
    };
    const pool = kind === "coding" ? material.chunks.filter(hasCode) : [];
    const chunks = pool.length ? pool : material.chunks;
    const chunk = chunks[Math.floor(Math.random() * chunks.length)];
    const previous = Array.isArray(avoid) ? avoid.map((t) => String(t)).slice(-40) : [];

    try {
      let r;
      if (llm.provider === "gemini") {
        const results = await generateWithGemini(llm, cfg, [slot], material.chunks.join("\n\n"), { previous });
        r = results.get(slot.id) || { error: "No question was returned." };
      } else {
        r = await makeQuestion(llm, slot, chunk, cfg, previous);
      }
      res.json({ slot: { ...slot, question: r.question || null, error: r.error }, requests: llm.requests });
    } catch (e) {
      res.status(502).json({ error: friendlyError(e) });
    }
  });
}
