#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { WebSocketServer } from "ws";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  buildAgentSystemPrompt,
  parseToolCalls,
  executeToolCall,
  formatToolResults,
} from "./tools.js";

// File logger, kept in the module dir and rotated to avoid unbounded growth
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const logPath = path.join(__dirname, "server.log");
const MAX_LOG_BYTES = 5 * 1024 * 1024; // 5 MB
function logToFile(msg) {
  try {
    try {
      if (fs.existsSync(logPath) && fs.statSync(logPath).size > MAX_LOG_BYTES) {
        fs.writeFileSync(logPath, `[${new Date().toISOString()}] [log rotated] previous log truncated\n`);
      }
    } catch {}
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${msg}\n`);
  } catch (e) {}
}

logToFile("Server process starting...");

// Keep process alive on errors, but never let error reporting itself recurse.
// When the MCP client disconnects, stdio breaks and console.error throws EPIPE;
// an unguarded handler would re-trigger uncaughtException forever (this filled
// server.log with ~118GB once). On EPIPE the parent is gone, so we shut down.
let crashing = false;
process.on("uncaughtException", (err) => {
  if (crashing) return;
  crashing = true;
  logToFile(`Uncaught exception: ${err?.stack || err}`);
  try {
    console.error("[Bridge] Uncaught exception:", err);
  } catch {}
  if (err?.code === "EPIPE" || /EPIPE/i.test(err?.message || "")) {
    process.exit(0);
  }
});
process.on("unhandledRejection", (err) => {
  logToFile(`Unhandled rejection: ${err?.stack || err}`);
});

// When the MCP client (parent Claude Code session) closes its stdin, the session
// is over. Exit promptly so we don't linger as an orphan holding port 8085 and
// blocking future sessions from reaching the extension.
const exitOnStdinClose = () => {
  logToFile("stdin closed — parent MCP client disconnected, exiting");
  process.exit(0);
};
process.stdin.on("end", exitOnStdinClose);
process.stdin.on("close", exitOnStdinClose);

let wss = null;
let bindAttempts = 0;
const WS_PORT = Number(process.env.BRIDGE_PORT) || 8085;
function startWebSocketServer() {
  bindAttempts++;
  wss = new WebSocketServer({ port: WS_PORT });
  wss.on("error", (err) => {
    if (err?.code === "EADDRINUSE") {
      if (bindAttempts < 30) {
        logToFile(`Port ${WS_PORT} busy (attempt ${bindAttempts}/30) — another bridge instance owns it, retrying in 2s...`);
        setTimeout(startWebSocketServer, 2000);
      } else {
        logToFile(`Port ${WS_PORT} still busy after 30 retries — keeping MCP server alive, but the extension cannot be reached.`);
        console.error(`[Bridge] WARNING: port ${WS_PORT} is busy, another bridge instance is running.`);
      }
    } else {
      logToFile(`WebSocket server error: ${err?.stack || err}`);
      console.error("[Bridge] WebSocket server error:", err);
    }
  });
  wss.on("connection", attachConnectionHandlers);
}

let chromeClient = null;
const pendingRequests = new Map();   // MCP requests: reqId -> {resolve, timeout}
const directRequests = new Map();    // Direct WS requests: reqId -> ws (from ask.mjs etc)
let requestIdCounter = 0;

// Ping all connected clients every 15s to keep connections alive
const keepaliveInterval = setInterval(() => {
  if (chromeClient && chromeClient.readyState === 1) { // OPEN
    chromeClient.ping();
  }
}, 15_000);

function attachConnectionHandlers(ws) {
  logToFile("New WebSocket client connected");
  // First connection is assumed to be the chrome extension
  if (!chromeClient) {
    chromeClient = ws;
    logToFile("Set as chromeClient (extension)");
    console.error("[Bridge] Extension connected");
  }

  ws.on("message", (data) => {
    try {
      const msg = JSON.parse(data.toString());

      // Ignore keepalive pings; promote identified extension socket
      if (msg.action === "ping") return;
      if (msg.action === "identify") {
        if (msg.role === "extension" && chromeClient !== ws) {
          chromeClient = ws;
          logToFile("Promoted identified socket as chromeClient (extension)");
        }
        return;
      }

      // If it's an "ask" request (from ask.mjs or MCP), forward to extension
      if (msg.action === "ask") {
        if (chromeClient && chromeClient.readyState === 1) {
          // Register the requesting client so response routes back
          if (ws !== chromeClient) {
            directRequests.set(msg.requestId, ws);
          }
          logToFile(`Forwarding ask to extension (req: ${msg.requestId})`);
          chromeClient.send(JSON.stringify(msg), (err) => {
            if (err) logToFile(`Error forwarding: ${err.message}`);
          });
        } else {
          logToFile("Cannot forward ask: extension not connected");
        }
        return;
      }

      // Treat as a response to a pending request
      let reqId = msg.requestId;

      // First check: direct WS requests (from ask.mjs)
      if (reqId && directRequests.has(reqId)) {
        logToFile(`Direct response (${msg.text?.length ?? 0} chars) for req ${reqId}`);
        const wsTarget = directRequests.get(reqId);
        directRequests.delete(reqId);
        if (wsTarget && wsTarget.readyState === 1) {
          wsTarget.send(JSON.stringify({ text: msg.text, requestId: reqId }));
        }
        return;
      }

      // Ignore anything without a string text payload (prevents resolving with undefined)
      if (typeof msg.text !== "string") {
        logToFile(`Ignoring non-text message: action=${msg.action} reqId=${msg.requestId}`);
        return;
      }

      // Second check: MCP pending requests
      let req = null;
      if (reqId) {
        req = pendingRequests.get(reqId);
      } else if (pendingRequests.size > 0) {
        reqId = pendingRequests.keys().next().value;
        req = pendingRequests.get(reqId);
        logToFile(`Warning: No requestId, fallback to req ${reqId}`);
      }

      if (req) {
        logToFile(`MCP response (${msg.text?.length ?? 0} chars) for req ${reqId}`);
        clearTimeout(req.timeout);
        pendingRequests.delete(reqId);
        req.resolve({ content: [{ type: "text", text: msg.text }] });
      } else {
        logToFile(`No matching pending request (reqId: ${reqId})`);
      }
    } catch (e) {
      logToFile(`Parse error: ${e?.message}`);
    }
  });

  ws.on("close", () => {
    logToFile("WebSocket client disconnected");
    if (chromeClient === ws) {
      chromeClient = null;
      logToFile("chromeClient set to null");
    }
  });

  ws.on("error", (err) => {
    logToFile(`WebSocket error: ${err?.message}`);
    if (chromeClient === ws) {
      chromeClient = null;
    }
  });
}

startWebSocketServer();

const server = new Server(
  { name: "gemini-web-bridge", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  logToFile("ListToolsRequest called by MCP client");
  return {
    tools: [
      {
        name: "ask_gemini_web",
        description:
          "Send a prompt to Gemini in Firefox and return the response. Recommended: omit 'workspace' (Planner/Reviewer mode, 1-2 calls; Antigravity executes). Optional: pass 'workspace' for jailed autonomous mode (paced, max_steps default 10, max 25; note web UI ToS/account risk).",
        inputSchema: {
          type: "object",
          properties: {
            prompt: {
              type: "string",
              description: "The prompt/task to send to Gemini",
            },
            workspace: {
              type: "string",
              description: "Optional absolute path to a local workspace folder. Enables autonomous mode where Gemini reads/edits files and runs commands directly inside this folder until done.",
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
          "Continue waiting for a running autonomous Gemini-in-Firefox job returned by ask_gemini_web (avoids the 3-minute MCP call timeout on long multi-turn tasks).",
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
    ],
  };
});

async function sendPromptToExtension(prompt) {
  if (!chromeClient || chromeClient.readyState !== 1) {
    logToFile("Warning: Chrome extension not connected, waiting up to 40s...");
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      if (chromeClient && chromeClient.readyState === 1) {
        logToFile("Extension reconnected during wait time");
        break;
      }
    }
  }
  if (!chromeClient || chromeClient.readyState !== 1) {
    throw new Error("Extension not connected. Open a Gemini tab in Firefox with Gemini Bridge loaded.");
  }

  const requestId = `req_${Date.now()}_${++requestIdCounter}`;
  logToFile(`Sending prompt (${prompt.length} chars) to extension (req: ${requestId})...`);
  console.error(`[Bridge] Sending prompt (${prompt.length} chars, req: ${requestId})...`);

  const res = await new Promise((resolve) => {
    const timeout = setTimeout(() => {
      logToFile(`Error: Request ${requestId} timed out after 1200s`);
      pendingRequests.delete(requestId);
      resolve({
        content: [{ type: "text", text: `Error: Request timed out after 1200s (req: ${requestId}).` }],
      });
    }, 1_200_000);

    pendingRequests.set(requestId, { resolve, timeout });

    chromeClient.send(JSON.stringify({ action: "ask", prompt, requestId }), (err) => {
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

  return String(res?.content?.[0]?.text ?? "");
}

const jobs = new Map();
let jobCounter = 0;

const TURN_PACING_MS = 2_500;

function runAgentJob(job, absRoot, userPrompt) {
  job.donePromise = (async () => {
    let currentPrompt = `${buildAgentSystemPrompt(absRoot)}\n\nTASK:\n${userPrompt}`;
    try {
      for (let step = 1; step <= job.maxSteps; step++) {
        if (step > 1) await new Promise((r) => setTimeout(r, TURN_PACING_MS));
        job.turn = step;
        logToFile(`[Agent ${job.id}] Step ${step}/${job.maxSteps} sending to Gemini...`);
        const reply = await sendPromptToExtension(currentPrompt);
        if (reply.startsWith("Error: Request timed out") || reply.startsWith("Error sending to extension")) {
          job.status = "error";
          job.result = `${reply}\n\n[Agent trace before failure — job ${job.id}]\n${job.trace.join("\n")}`;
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
        currentPrompt = formatToolResults(results);
      }

      const touched = job.filesModified.size ? `Files modified: ${[...job.filesModified].join(", ")}\n` : "";
      job.status = "done";
      job.result = `[Agent hit max_steps=${job.maxSteps} (${job.id}) before final summary]\n${touched}${job.trace.join("\n")}`;
      return job.result;
    } catch (err) {
      logToFile(`[Agent ${job.id}] Error: ${err?.message}`);
      job.status = "error";
      job.result = `Internal error in ${job.id}: ${err.message}\n\n${job.trace.join("\n")}`;
      return job.result;
    }
  })();
  return job.donePromise;
}

async function waitForJob(job, waitMs) {
  if (job.status !== "running") {
    return { content: [{ type: "text", text: job.result }] };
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
  const workspace = args.workspace ? String(args.workspace) : "";
  const autonomous = typeof args.autonomous === "boolean" ? args.autonomous : Boolean(workspace);
  const maxSteps = Math.max(1, Math.min(25, Number(args.max_steps) || 10));

  try {
    if (!autonomous) {
      const jobId = `job_${Date.now()}_${++jobCounter}`;
      const job = {
        id: jobId,
        status: "running",
        result: "",
        trace: [],
        filesModified: new Set(),
        turn: 1,
        maxSteps: 1,
        createdAt: Date.now(),
        donePromise: null,
      };
      jobs.set(jobId, job);
      job.donePromise = (async () => {
        try {
          const reply = await sendPromptToExtension(userPrompt);
          job.status = "done";
          job.result = reply;
          return reply;
        } catch (err) {
          job.status = "error";
          job.result = `Error: ${err.message}`;
          return job.result;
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
      status: "running",
      result: "",
      trace: [],
      filesModified: new Set(),
      turn: 0,
      maxSteps,
      createdAt: Date.now(),
      donePromise: null,
    };
    jobs.set(jobId, job);
    runAgentJob(job, absRoot, userPrompt);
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
logToFile("MCP server ready on stdio");
console.error("[Bridge] MCP server ready on stdio");
