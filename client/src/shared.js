export const fmtSize = (b) =>
  b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`;
export const fmtTime = (ms) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
export const newId = () => Math.random().toString(36).slice(2) + Date.now().toString(36);
export const pretty = (obj) => JSON.stringify(obj, null, 2);


export function downloadJson(fileName, obj) {
  const blob = new Blob([pretty(obj)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
}

// The server streams progress lines, then one final result line.
export async function readStream(res, onProgress) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let result = null;
  const handle = (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.type === "progress") onProgress(msg);
    else if (msg.type === "error") throw new Error(msg.error);
    else if (msg.type === "result") result = msg;
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop();
    lines.forEach(handle);
  }
  if (buf) handle(buf);
  if (!result) throw new Error("The server stopped before finishing. Check that Ollama is running, then try again.");
  return result;
}


// Reads a stream of JSON lines and calls onEvent for each one.
export async function readEvents(res, onEvent) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const handle = (line) => {
    if (line.trim()) onEvent(JSON.parse(line));
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop();
    lines.forEach(handle);
  }
  if (buf) handle(buf);
}

// Tells the server which model to use. The key travels in a header, never in the URL.
export function llmHeaders(llm) {
  const h = { "X-LLM-Provider": llm.provider };
  if (llm.provider === "gemini") {
    if (llm.geminiKey?.trim()) h["X-Gemini-Key"] = llm.geminiKey.trim();
    if (llm.geminiModel?.trim()) h["X-Gemini-Model"] = llm.geminiModel.trim();
  }
  return h;
}
