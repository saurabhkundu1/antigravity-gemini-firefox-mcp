#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { WebSocketServer } from "ws";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import {
  buildAgentSystemPrompt,
  parseToolCalls,
  executeToolCall,
  formatToolResults,
} from "./tools.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const logPath = path.join(__dirname, "server.log");
const MAX_LOG_BYTES = 5 * 1024 * 1024;
const STATE_DIR = process.env.BRIDGE_STATE_DIR || path.join(os.homedir(), ".antigravity-gemini-mcp");
const TOKEN_FILE = process.env.BRIDGE_TOKEN_FILE || path.join(STATE_DIR, "token");
const JOBS_FILE = process.env.BRIDGE_JOBS_FILE || path.join(STATE_DIR, "jobs.json");
const JOB_TTL_MS = 24 * 60 * 60 * 1000;
const WS_PORT = Number(process.env.BRIDGE_PORT) || 8085;
const WS_HOST = process.env.BRIDGE_HOST || "127.0.0.1";
const ALLOW_NON_EXT = process.env.BRIDGE_ALLOW_NON_EXT === "1";
const TURN_PACING_MS = 2_500;
const REQUEST_TIMEOUT_MS = 1_200_000; // 20 min
const RECONNECT_WAIT_SEC = 40;

function logToFile(msg) {
  try {
    try {
      if (fs.existsSync(logPath) && fs.statSync(logPath).size > MAX_LOG_BYTES) {
        fs.writeFileSync(logPath, `[${new Date().toISOString()}] [log rotated] previous log truncated\n`);
      }
    } catch {}
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${msg}\n`);
  } catch {}
}

function ensureStateDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
}

function loadOrCreateToken() {
  ensureStateDir();
  if (fs.existsSync(TOKEN_FILE)) {
    const existing = fs.readFileSync(TOKEN_FILE, "utf8").trim();
    if (existing.length >= 32) return existing;
  }
  const token = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(TOKEN_FILE, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  return token;
}

function tokensEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const AUTH_TOKEN = loadOrCreateToken();
logToFile(`Server v1.4.0 starting (port=${WS_PORT}, host=${WS_HOST}, tokenFile=${TOKEN_FILE})`);

let crashing = false;
process.on("uncaughtException", (err) => {
  if (crashing) return;
  crashing = true;
  logToFile(`Uncaught exception: ${err?.stack || err}`);
  try { console.error("[Bridge] Uncaught exception:", err); } catch {}
  if (err?.code === "EPIPE" || /EPIPE/i.test(err?.message || "")) {
    process.exit(0);
  }
});
process.on("unhandledRejection", (err) => {
  logToFile(`Unhandled rejection: ${err?.stack || err}`);
});

const exitOnStdinClose = () => {
  logToFile("stdin closed — parent MCP client disconnected, exiting");
  process.exit(0);
};
process.stdin.on("end", exitOnStdinClose);
process.stdin.on("close", exitOnStdinClose);

// ── Provider helper & single-flight locks ───────────────────────
function normalizeProvider(val) {
  return String(val || "").toLowerCase() === "deepseek" ? "deepseek" : "gemini";
}
const inflightByProvider = { gemini: null, deepseek: null };

// ── Disk-backed job store ───────────────────────────────────────
const jobs = new Map();
let jobCounter = 0;

function serializeJob(job) {
  return {
    id: job.id,
    provider: job.provider || "gemini",
    status: job.status,
    result: job.result,
    trace: job.trace,
    filesModified: [...(job.filesModified || [])],
    turn: job.turn,
    maxSteps: job.maxSteps,
    createdAt: job.createdAt,
    updatedAt: Date.now(),
    activeReqId: job.activeReqId || null,
  };
}

function saveJobs() {
  try {
    ensureStateDir();
    const cutoff = Date.now() - JOB_TTL_MS;
    const out = {};
    for (const [id, job] of jobs.entries()) {
      if ((job.createdAt || 0) < cutoff) {
        jobs.delete(id);
        continue;
      }
      out[id] = serializeJob(job);
    }
    const tmpPath = `${JOBS_FILE}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(out, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, JOBS_FILE);
  } catch (e) {
    logToFile(`saveJobs error: ${e?.message}`);
  }
}

function loadJobs() {
  try {
    if (!fs.existsSync(JOBS_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(JOBS_FILE, "utf8"));
    const cutoff = Date.now() - JOB_TTL_MS;
    let restored = 0;
    for (const [id, data] of Object.entries(raw || {})) {
      if (!data || (data.createdAt || 0) < cutoff) continue;
      jobs.set(id, {
        ...data,
        filesModified: new Set(data.filesModified || []),
        donePromise: null,
      });
      restored++;
    }
    if (restored) logToFile(`Loaded ${restored} persisted job(s) from ${JOBS_FILE}`);
  } catch (e) {
    logToFile(`loadJobs error: ${e?.message}`);
  }
}

loadJobs();

// ── WebSocket server ────────────────────────────────────────────
let wss = null;
let bindAttempts = 0;
let chromeClient = null;
const pendingRequests = new Map();       // reqId -> { resolve, timeout }
const pendingHealthChecks = new Map();   // reqId -> { resolve, timeout }
const directRequests = new Map();        // reqId -> ws
let requestIdCounter = 0;

function isAllowedOrigin(origin) {
  if (!origin) return ALLOW_NON_EXT;
  return origin.startsWith("moz-extension://") || origin.startsWith("chrome-extension://");
}

function startWebSocketServer() {
  bindAttempts++;
  wss = new WebSocketServer({
    port: WS_PORT,
    host: WS_HOST,
    verifyClient: ({ origin }, done) => {
      if (isAllowedOrigin(origin)) {
        done(true);
      } else {
        logToFile(`Rejected WebSocket origin: ${origin || "(empty)"}`);
        done(false, 403, "Forbidden origin");
      }
    },
  });
  wss.on("error", (err) => {
    if (err?.code === "EADDRINUSE") {
      if (bindAttempts < 30) {
        logToFile(`Port ${WS_PORT} busy (attempt ${bindAttempts}/30), retrying in 2s...`);
        setTimeout(startWebSocketServer, 2000);
      } else {
        logToFile(`Port ${WS_PORT} still busy after 30 retries.`);
        console.error(`[Bridge] WARNING: port ${WS_PORT} is busy.`);
      }
    } else {
      logToFile(`WebSocket server error: ${err?.stack || err}`);
      console.error("[Bridge] WebSocket server error:", err);
    }
  });
  wss.on("connection", attachConnectionHandlers);
}

setInterval(() => {
  if (chromeClient && chromeClient.readyState === 1) {
    chromeClient.ping();
  }
}, 15_000);

function sendAck(ws, requestId) {
  if (!requestId || !ws || ws.readyState !== 1) return;
  try {
    ws.send(JSON.stringify({ action: "ack", requestId }));
  } catch {}
}

function attachConnectionHandlers(ws) {
  ws.__authed = false;
  logToFile("New WebSocket client connected (awaiting identify/auth)");

  const authTimer = setTimeout(() => {
    if (!ws.__authed) {
      logToFile("Closing unauthenticated WebSocket client after 10s");
      try { ws.close(4001, "Auth timeout"); } catch {}
    }
  }, 10_000);

  ws.on("message", (data) => {
    try {
      const msg = JSON.parse(data.toString());

      if (msg.action === "ping") return;

      if (msg.action === "identify") {
        if (!tokensEqual(String(msg.token || "").trim(), AUTH_TOKEN)) {
          logToFile("Auth failed for WebSocket client (invalid or missing token)");
          try {
            ws.send(JSON.stringify({
              action: "auth_error",
              error: `Invalid auth token. Copy token from ${TOKEN_FILE}`,
            }));
            ws.close(4001, "Invalid auth token");
          } catch {}
          return;
        }
        clearTimeout(authTimer);
        ws.__authed = true;
        if (msg.role === "extension") {
          chromeClient = ws;
          logToFile("Authenticated and promoted extension socket as chromeClient");
          console.error("[Bridge] Extension connected & authenticated");
        }
        try { ws.send(JSON.stringify({ action: "auth_ok" })); } catch {}
        return;
      }

      if (!ws.__authed) {
        logToFile(`Ignored message from unauthenticated client: action=${msg.action}`);
        try {
          ws.send(JSON.stringify({ action: "auth_error", error: "Authentication required" }));
          ws.close(4001, "Authentication required");
        } catch {}
        return;
      }

      if (msg.action === "health_result") {
        const reqId = msg.requestId;
        const pending = reqId ? pendingHealthChecks.get(reqId) : null;
        if (pending) {
          clearTimeout(pending.timeout);
          pendingHealthChecks.delete(reqId);
          pending.resolve(msg.health || {});
        }
        return;
      }

      if (msg.action === "ask") {
        if (chromeClient && chromeClient.readyState === 1) {
          if (ws !== chromeClient) directRequests.set(msg.requestId, ws);
          logToFile(`Forwarding ask to extension (req: ${msg.requestId})`);
          chromeClient.send(JSON.stringify(msg), (err) => {
            if (err) logToFile(`Error forwarding: ${err.message}`);
          });
        } else {
          logToFile("Cannot forward ask: extension not connected");
        }
        return;
      }

      if (typeof msg.text !== "string") {
        logToFile(`Ignoring non-text message: action=${msg.action} reqId=${msg.requestId}`);
        return;
      }

      let reqId = msg.requestId;

      if (reqId && directRequests.has(reqId)) {
        logToFile(`Direct response (${msg.text.length} chars) for req ${reqId}`);
        const wsTarget = directRequests.get(reqId);
        directRequests.delete(reqId);
        if (wsTarget && wsTarget.readyState === 1) {
          wsTarget.send(JSON.stringify({ text: msg.text, requestId: reqId }));
        }
        sendAck(ws, reqId);
        return;
      }

      let req = null;
      if (reqId) {
        req = pendingRequests.get(reqId);
      } else if (pendingRequests.size > 0) {
        reqId = pendingRequests.keys().next().value;
        req = pendingRequests.get(reqId);
        logToFile(`Warning: No requestId, fallback to req ${reqId}`);
      }

      if (req) {
        logToFile(`MCP response (${msg.text.length} chars) for req ${reqId}`);
        clearTimeout(req.timeout);
        pendingRequests.delete(reqId);
        sendAck(ws, reqId);
        req.resolve({ content: [{ type: "text", text: msg.text }] });
        return;
      }

      // Replay recovery: match response against persisted jobs (survives server restarts!)
      if (reqId) {
        for (const job of jobs.values()) {
          if (job.activeReqId === reqId && job.status === "running") {
            logToFile(`Recovered replayed response (${msg.text.length} chars) for persisted job ${job.id} (req ${reqId})`);
            job.status = "done";
            job.result = msg.text;
            job.activeReqId = null;
            saveJobs();
            sendAck(ws, reqId);
            return;
          }
        }
      }

      logToFile(`No matching pending request or job (reqId: ${reqId})`);
      sendAck(ws, reqId);
    } catch (e) {
      logToFile(`Parse error: ${e?.message}`);
    }
  });

  ws.on("close", () => {
    clearTimeout(authTimer);
    logToFile("WebSocket client disconnected");
    if (chromeClient === ws) {
      chromeClient = null;
      logToFile("chromeClient set to null");
    }
  });

  ws.on("error", (err) => {
    logToFile(`WebSocket error: ${err?.message}`);
    if (chromeClient === ws) chromeClient = null;
  });
}

startWebSocketServer();

// ── MCP server ──────────────────────────────────────────────────
const server = new Server(
  { name: "gemini-web-bridge", version: "1.4.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  logToFile("ListToolsRequest called by MCP client");
  return {
    tools: [
      {
        name: "ask_gemini_web",
        description:
          "Send a prompt to Gemini or DeepSeek in Firefox and return the response. Recommended: omit 'workspace' (Planner/Reviewer mode, 1-2 calls; Antigravity executes). Optional: pass 'provider': 'gemini' | 'deepseek' (default 'gemini'), 'new_chat': true, or 'workspace' for jailed autonomous mode (paced, max_steps default 10, max 25).",
        inputSchema: {
          type: "object",
          properties: {
            prompt: {
              type: "string",
              description: "The prompt/task to send",
            },
            provider: {
              type: "string",
              enum: ["gemini", "deepseek"],
              description: "Target browser AI provider tab (default 'gemini').",
            },
            new_chat: {
              type: "boolean",
              description: "Optional: start a fresh chat before sending the prompt (default false).",
            },
            workspace: {
              type: "string",
              description: "Optional absolute path to a local workspace folder. Enables autonomous mode where the model reads/edits files and runs commands directly inside this folder until done.",
            },
            autonomous: {
              type: "boolean",
              description: "Optional toggle (defaults to true when workspace is set, false otherwise).",
            },
            max_steps: {
              type: "number",
              description: "Max tool-loop iterations in autonomous mode (default 10, max 25).",
            },
            wait_seconds: {
              type: "number",
              description: "Soft wait limit before returning a resumable job_id (default 140, max 150; stays under MCP 3m timeout).",
            },
          },
          required: ["prompt"],
        },
      },
      {
        name: "wait_gemini_job",
        description:
          "Continue waiting for a running Gemini/DeepSeek-in-Firefox job returned as STILL_RUNNING by ask_gemini_web (also recovers persisted jobs across restarts).",
        inputSchema: {
          type: "object",
          properties: {
            job_id: {
              type: "string",
              description: "The job_id returned by ask_gemini_web",
            },
            wait_seconds: {
              type: "number",
              description: "Soft wait limit in seconds (default 140, max 150).",
            },
          },
          required: ["job_id"],
        },
      },
      {
        name: "gemini_health_check",
        description:
          "Check Firefox extension connectivity, auth status, active model, and DOM selector match counts for 'gemini' or 'deepseek' without sending a prompt.",
        inputSchema: {
          type: "object",
          properties: {
            provider: {
              type: "string",
              enum: ["gemini", "deepseek"],
              description: "Provider tab to inspect (default 'gemini').",
            },
          },
        },
      },
    ],
  };
});

async function waitForExtension() {
  if (chromeClient && chromeClient.readyState === 1) return true;
  logToFile(`Warning: Extension not connected, waiting up to ${RECONNECT_WAIT_SEC}s...`);
  for (let i = 0; i < RECONNECT_WAIT_SEC; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    if (chromeClient && chromeClient.readyState === 1) {
      logToFile("Extension reconnected during wait time");
      return true;
    }
  }
  return false;
}

async function sendPromptToExtension(prompt, { provider = "gemini", newChat = false, job = null } = {}) {
  const ready = await waitForExtension();
  if (!ready) {
    throw new Error(`Extension not connected/authenticated. Check Firefox popup (token file: ${TOKEN_FILE}).`);
  }

  const p = normalizeProvider(provider);
  const requestId = `req_${Date.now()}_${++requestIdCounter}`;
  if (job) {
    job.activeReqId = requestId;
    saveJobs();
  }
  logToFile(`Sending prompt (${prompt.length} chars, provider=${p}, newChat=${newChat}) to extension (req: ${requestId})...`);
  console.error(`[Bridge] Sending prompt (${prompt.length} chars, provider=${p}, req: ${requestId})...`);

  const res = await new Promise((resolve) => {
    const timeout = setTimeout(() => {
      logToFile(`Error: Request ${requestId} timed out after ${REQUEST_TIMEOUT_MS / 1000}s`);
      pendingRequests.delete(requestId);
      resolve({
        content: [{ type: "text", text: `Error: Request timed out after ${REQUEST_TIMEOUT_MS / 1000}s (req: ${requestId}).` }],
      });
    }, REQUEST_TIMEOUT_MS);

    pendingRequests.set(requestId, { resolve, timeout });

    chromeClient.send(JSON.stringify({ action: "ask", provider: p, prompt, requestId, newChat: Boolean(newChat) }), (err) => {
      if (err) {
        logToFile(`Error sending to extension via WS for req ${requestId}: ${err.message}`);
        clearTimeout(timeout);
        pendingRequests.delete(requestId);
        resolve({
          content: [{ type: "text", text: `Error sending to extension: ${err.message}` }],
        });
      }
    });
  });

  if (job) {
    job.activeReqId = null;
    saveJobs();
  }
  return String(res?.content?.[0]?.text ?? "");
}

function runAgentJob(job, absRoot, userPrompt, newChat) {
  const p = normalizeProvider(job.provider);
  job.donePromise = (async () => {
    let currentPrompt = `${buildAgentSystemPrompt(absRoot)}\n\nTASK:\n${userPrompt}`;
    try {
      for (let step = 1; step <= job.maxSteps; step++) {
        if (step > 1) await new Promise((r) => setTimeout(r, TURN_PACING_MS));
        job.turn = step;
        saveJobs();
        logToFile(`[Agent ${job.id}:${p}] Step ${step}/${job.maxSteps} sending...`);
        const reply = await sendPromptToExtension(currentPrompt, { provider: p, newChat: step === 1 && newChat, job });
        if (reply.startsWith("Error: Request timed out") || reply.startsWith("Error sending to extension")) {
          job.status = "error";
          job.result = `${reply}\n\n[Agent trace before failure — job ${job.id}]\n${job.trace.join("\n")}`;
          saveJobs();
          return job.result;
        }

        const calls = parseToolCalls(reply);
        if (calls.length === 0) {
          const touched = job.filesModified.size ? `Files modified: ${[...job.filesModified].join(", ")}\n` : "";
          const header = job.trace.length
            ? `[Agent completed (${job.id}) in ${step} turn(s), ${job.trace.length} tool call(s)]\n${touched}${job.trace.join("\n")}\n\n`
            : `[Agent completed (${job.id}) in 1 turn, 0 tool calls]\n\n`;
          job.status = "done";
          job.result = `${header}${reply}`;
          saveJobs();
          return job.result;
        }

        const results = [];
        for (const call of calls) {
          const r = await executeToolCall(call, absRoot);
          if (r.ok && (r.tool === "write_file" || r.tool === "replace_text") && call.path) {
            job.filesModified.add(String(call.path));
          }
          const label = call.path || call.command || call.query || "";
          job.trace.push(`- turn ${step}: ${r.tool}${label ? ` (${String(label).slice(0, 60)})` : ""} -> ${r.ok ? "ok" : "error"}`);
          logToFile(`[Agent ${job.id}] Executed ${r.tool} ok=${r.ok}`);
          results.push(r);
        }
        saveJobs();
        currentPrompt = formatToolResults(results);
      }

      const touched = job.filesModified.size ? `Files modified: ${[...job.filesModified].join(", ")}\n` : "";
      job.status = "done";
      job.result = `[Agent hit max_steps=${job.maxSteps} (${job.id}) before final summary]\n${touched}${job.trace.join("\n")}`;
      saveJobs();
      return job.result;
    } catch (err) {
      logToFile(`[Agent ${job.id}] Error: ${err?.message}`);
      job.status = "error";
      job.result = `Internal error in ${job.id}: ${err.message}\n\n${job.trace.join("\n")}`;
      saveJobs();
      return job.result;
    } finally {
      if (inflightByProvider[p] === job.id) inflightByProvider[p] = null;
    }
  })();
  return job.donePromise;
}

async function waitForJob(job, waitMs) {
  if (job.status !== "running") {
    return { content: [{ type: "text", text: job.result }] };
  }
  if (!job.donePromise) {
    // Reloaded from jobs.json after a server restart; wait for extension replay up to waitMs
    const start = Date.now();
    while (job.status === "running" && Date.now() - start < waitMs) {
      await new Promise((r) => setTimeout(r, 500));
    }
    if (job.status !== "running") {
      return { content: [{ type: "text", text: job.result }] };
    }
    return {
      content: [{
        type: "text",
        text: `[STILL_RUNNING job_id=${job.id} turn=${job.turn}/${job.maxSteps} awaiting_replay=true]\nActive requestId=${job.activeReqId || "none"}\nCall wait_gemini_job with {"job_id":"${job.id}"} to keep waiting for replay.`,
      }],
    };
  }
  const raced = await Promise.race([
    job.donePromise.then(() => "finished"),
    new Promise((r) => setTimeout(() => r("timeout"), waitMs)),
  ]);
  if (raced === "finished" || job.status !== "running") {
    return { content: [{ type: "text", text: job.result }] };
  }
  const touched = job.filesModified.size ? `Files modified so far: ${[...job.filesModified].join(", ")}\n` : "";
  return {
    content: [{
      type: "text",
      text: `[STILL_RUNNING job_id=${job.id} turn=${job.turn}/${job.maxSteps}]\n${touched}${job.trace.join("\n") || "(waiting for first turn)"}\n\nCall wait_gemini_job with {"job_id":"${job.id}"} to keep waiting without losing progress.`,
    }],
  };
}

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  logToFile(`CallToolRequest: ${request.params.name}`);
  const args = request.params.arguments || {};
  const waitSec = Math.max(1, Math.min(150, Number(args.wait_seconds) || 140));
  const waitMs = waitSec * 1000;

  if (request.params.name === "gemini_health_check") {
    const provider = normalizeProvider(args.provider);
    if (!chromeClient || chromeClient.readyState !== 1) {
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            connected: false,
            authenticated: false,
            provider,
            wsEndpoint: `ws://${WS_HOST}:${WS_PORT}`,
            tokenFile: TOKEN_FILE,
            jobsFile: JOBS_FILE,
            persistedJobs: jobs.size,
            inflightByProvider,
          }, null, 2),
        }],
      };
    }
    const requestId = `hc_${Date.now()}_${++requestIdCounter}`;
    const health = await new Promise((resolve) => {
      const timeout = setTimeout(() => {
        pendingHealthChecks.delete(requestId);
        resolve({ error: "health_check timed out after 10s" });
      }, 10_000);
      pendingHealthChecks.set(requestId, { resolve, timeout });
      chromeClient.send(JSON.stringify({ action: "health_check", provider, requestId }));
    });
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          connected: true,
          authenticated: true,
          wsEndpoint: `ws://${WS_HOST}:${WS_PORT}`,
          tokenFile: TOKEN_FILE,
          persistedJobs: jobs.size,
          inflightByProvider,
          ...health,
        }, null, 2),
      }],
    };
  }

  if (request.params.name === "wait_gemini_job") {
    const jobId = String(args.job_id || "");
    const job = jobs.get(jobId);
    if (!job) {
      return { content: [{ type: "text", text: `Error: Unknown job_id '${jobId}'.` }] };
    }
    return await waitForJob(job, waitMs);
  }

  if (request.params.name !== "ask_gemini_web") {
    logToFile(`Error: Unknown tool ${request.params.name}`);
    throw new Error(`Unknown tool: ${request.params.name}`);
  }

  const userPrompt = String(args.prompt ?? "");
  const provider = normalizeProvider(args.provider);
  const newChat = Boolean(args.new_chat);
  const workspace = args.workspace ? String(args.workspace) : "";
  const autonomous = typeof args.autonomous === "boolean" ? args.autonomous : Boolean(workspace);
  const maxSteps = Math.max(1, Math.min(25, Number(args.max_steps) || 10));

  if (inflightByProvider[provider]) {
    return {
      content: [{
        type: "text",
        text: `Error: Provider '${provider}' is busy with ${inflightByProvider[provider]}. Call wait_gemini_job({"job_id":"${inflightByProvider[provider]}"}) first.`,
      }],
    };
  }

  try {
    if (!autonomous) {
      const jobId = `job_${Date.now()}_${++jobCounter}`;
      const job = {
        id: jobId,
        provider,
        status: "running",
        result: "",
        trace: [],
        filesModified: new Set(),
        turn: 1,
        maxSteps: 1,
        createdAt: Date.now(),
        activeReqId: null,
        donePromise: null,
      };
      jobs.set(jobId, job);
      inflightByProvider[provider] = jobId;
      saveJobs();
      job.donePromise = (async () => {
        try {
          const reply = await sendPromptToExtension(userPrompt, { provider, newChat, job });
          job.status = "done";
          job.result = reply;
          saveJobs();
          return reply;
        } catch (err) {
          job.status = "error";
          job.result = `Error: ${err.message}`;
          saveJobs();
          return job.result;
        } finally {
          if (inflightByProvider[provider] === jobId) inflightByProvider[provider] = null;
        }
      })();
      return await waitForJob(job, waitMs);
    }

    if (!workspace || !fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
      return {
        content: [{ type: "text", text: `Error: autonomous mode requires an existing 'workspace' directory (got: ${workspace || "(empty)"}).` }],
      };
    }

    const absRoot = path.resolve(workspace);
    const jobId = `job_${Date.now()}_${++jobCounter}`;
    const job = {
      id: jobId,
      provider,
      status: "running",
      result: "",
      trace: [],
      filesModified: new Set(),
      turn: 0,
      maxSteps,
      createdAt: Date.now(),
      activeReqId: null,
      donePromise: null,
    };
    jobs.set(jobId, job);
    inflightByProvider[provider] = jobId;
    saveJobs();
    runAgentJob(job, absRoot, userPrompt, newChat);
    return await waitForJob(job, waitMs);
  } catch (err) {
    logToFile(`Request error wrapper: ${err?.message}`);
    console.error("[Bridge] Request error:", err);
    return {
      content: [{ type: "text", text: `Internal error: ${err.message}` }],
    };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
logToFile("MCP server v1.4.0 ready on stdio");
console.error("[Bridge] MCP server v1.4.0 ready on stdio");
