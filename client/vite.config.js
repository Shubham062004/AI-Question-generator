import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.resolve(__dirname, "../server");
const API_PORT = 5000; // keep in sync with PORT in server/.env and the proxy below

// ----- Local LLM (Ollama) helpers: settings come from server/.env -----
function readEnv() {
  const env = {};
  try {
    for (const line of fs.readFileSync(path.join(SERVER_DIR, ".env"), "utf8").split(/\r?\n/)) {
      if (line.trim().startsWith("#")) continue;
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {
    /* no .env, use defaults */
  }
  return env;
}

function llmSettings() {
  const e = readEnv();
  const ka = e.OLLAMA_KEEP_ALIVE || "30m";
  return {
    url: (e.OLLAMA_URL || "http://localhost:11434").replace(/\/$/, ""),
    model: e.OLLAMA_MODEL || "qwen2.5:7b",
    keepAlive: /^-?\d+$/.test(ka) ? Number(ka) : ka,
  };
}

// Same as the first request after `ollama run`: loads the model into RAM/VRAM and keeps it there.
async function loadModel() {
  const { url, model, keepAlive } = llmSettings();
  try {
    const r = await fetch(`${url}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, keep_alive: keepAlive }),
      signal: AbortSignal.timeout(180000),
    });
    console.log(`[llm] ${model} ${r.ok ? "loaded into memory" : `could not be loaded (HTTP ${r.status})`}`);
  } catch (e) {
    console.log(`[llm] could not reach Ollama to load ${model}: ${e.message}`);
  }
}

// Same as `ollama stop <model>`. Returns "unloaded", "unreachable" (Ollama is not running) or "failed".
async function unloadModel() {
  const { url, model } = llmSettings();
  try {
    const r = await fetch(`${url}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, keep_alive: 0 }),
      signal: AbortSignal.timeout(15000),
    });
    console.log(`[llm] ${model} ${r.ok ? "unloaded from memory" : `could not be unloaded (HTTP ${r.status})`}`);
    return r.ok ? "unloaded" : "failed";
  } catch (e) {
    console.log(`[llm] could not reach Ollama to unload ${model}: ${e.message}`);
    return e.name === "TimeoutError" ? "failed" : "unreachable";
  }
}

// Lets the website start and stop the API server and the model (development only).
function serverControl() {
  let child = null;
  let lastOutput = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const isUp = async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${API_PORT}/api/health`, { signal: AbortSignal.timeout(1500) });
      return r.ok;
    } catch {
      return false;
    }
  };

  async function start(provider) {
    if (await isUp()) {
      if (provider !== "gemini") loadModel(); // not awaited: loading a 7B model takes a few seconds
      return { running: true, note: "Already running." };
    }

    lastOutput = [];
    const c = spawn(process.execPath, ["index.js"], {
      cwd: SERVER_DIR,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child = c;

    const onData = (buf) => {
      for (const line of buf.toString().split(/\r?\n/).filter(Boolean)) {
        console.log(`[api] ${line}`);
        lastOutput.push(line);
      }
      lastOutput = lastOutput.slice(-15);
    };
    c.stdout.on("data", onData);
    c.stderr.on("data", onData);
    c.on("error", (e) => {
      lastOutput.push(e.message);
      if (child === c) child = null;
    });
    c.on("exit", (code) => {
      console.log(`[api] stopped (exit code ${code})`);
      if (child === c) child = null;
    });

    for (let i = 0; i < 40; i++) {
      await sleep(300);
      if (!child) throw new Error("The server stopped right after starting.\n" + lastOutput.slice(-4).join("\n"));
      if (await isUp()) {
        if (provider !== "gemini") loadModel(); // not awaited: loading a 7B model takes a few seconds
        return { running: true };
      }
    }
    throw new Error("The server did not respond in time. Check the terminal running the website.");
  }

  async function stop() {
    if (child) {
      const c = child;
      child = null;
      c.kill();
    } else if (await isUp()) {
      // It was started from a terminal, so ask it to shut itself down.
      try {
        await fetch(`http://127.0.0.1:${API_PORT}/api/shutdown`, { method: "POST", signal: AbortSignal.timeout(2000) });
      } catch {
        /* ignore */
      }
    }
    for (let i = 0; i < 20; i++) {
      if (!(await isUp())) return { running: false, model: await unloadModel(), modelName: llmSettings().model };
      await sleep(250);
    }
    throw new Error("The server did not stop. Close the terminal it is running in.");
  }

  return {
    name: "api-server-control",
    configureServer(server) {
      const killChild = () => child && child.kill();
      process.on("exit", killChild);
      server.httpServer?.on("close", killChild);

      server.middlewares.use("/control", async (req, res) => {
        const send = (code, obj) => {
          res.statusCode = code;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify(obj));
        };
        // Same-origin, local requests only
        const ip = req.socket.remoteAddress || "";
        const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(ip);
        let sameOrigin = true;
        try {
          if (req.headers.origin) sameOrigin = new URL(req.headers.origin).host === req.headers.host;
        } catch {
          sameOrigin = false;
        }
        if (!local || !sameOrigin) return send(403, { error: "Not allowed." });

        const action = (req.url || "").replace(/^\//, "").split("?")[0];
        try {
          if (action === "status" && req.method === "GET") return send(200, { running: await isUp(), managed: !!child });
          if (req.method !== "POST") return send(405, { error: "Use POST." });
          if (action === "start") return send(200, await start(new URL(req.url || "/", "http://local").searchParams.get("provider")));
          if (action === "stop") return send(200, await stop());
          return send(404, { error: "Unknown action." });
        } catch (e) {
          return send(500, { error: e.message });
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), serverControl()],
  server: {
    port: 5173,
    proxy: { "/api": `http://localhost:${API_PORT}` },
  },
});
