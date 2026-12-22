import fs from "fs";
import path from "path";
import { execFile } from "child_process";

const MAX_OUTPUT_CHARS = 12_000;
const CMD_TIMEOUT_MS = 60_000;
const SKIP_DIRS = new Set([".git", "node_modules", ".gradle", "build", "dist", "__pycache__", ".next", ".venv"]);

function cap(str, limit = MAX_OUTPUT_CHARS) {
  const s = String(str ?? "");
  if (s.length <= limit) return s;
  return `${s.slice(0, limit)}\n...[truncated ${s.length - limit} chars]`;
}

function resolveSafe(workspace, relPath = ".") {
  const root = path.resolve(workspace);
  const target = path.resolve(root, relPath || ".");
  const rootNorm = process.platform === "win32" ? root.toLowerCase() : root;
  const targetNorm = process.platform === "win32" ? target.toLowerCase() : target;
  if (targetNorm !== rootNorm && !targetNorm.startsWith(rootNorm + path.sep)) {
    throw new Error(`Path escapes workspace: ${relPath}`);
  }
  return target;
}

export function buildAgentSystemPrompt(workspace) {
  const root = path.resolve(workspace);
  return [
    `You are an autonomous software engineer connected to a local execution bridge.`,
    `Workspace root: ${root}`,
    ``,
    `HOW TO ACT:`,
    `- You have local tools executed automatically by the bridge. To invoke tool(s), output ONLY fenced \`\`\`tool blocks containing valid JSON:`,
    `\`\`\`tool`,
    `{"tool":"list_dir","path":"."}`,
    `\`\`\``,
    `- After emitting \`\`\`tool block(s), STOP immediately. Do not guess results.`,
    `- You may emit multiple read-only tool blocks in one turn. Emit mutating tools (write_file, replace_text, run_cmd) one at a time.`,
    `- Read before editing. Prefer replace_text over write_file for existing files.`,
    `- Never claim a file was changed or a test passed without receiving the tool result.`,
    `- When the task is fully implemented and verified, reply with NO \`\`\`tool blocks: give a concise final summary of files changed, verification output, and any remaining issues.`,
    ``,
    `TOOLS:`,
    `1. list_dir:     {"tool":"list_dir","path":"."}`,
    `2. read_file:    {"tool":"read_file","path":"rel/file","start_line":1,"end_line":200}`,
    `3. search_text:  {"tool":"search_text","query":"substring_or_regex","path":"."}`,
    `4. write_file:   {"tool":"write_file","path":"rel/file","content":"full text"}`,
    `5. replace_text: {"tool":"replace_text","path":"rel/file","target":"exact old text","replacement":"new text"}`,
    `6. run_cmd:      {"tool":"run_cmd","command":"shell command"}`,
  ].join("\n");
}

const KNOWN_TOOLS = new Set(["list_dir", "read_file", "search_text", "write_file", "replace_text", "run_cmd"]);

function extractBalancedJson(text) {
  const objs = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "{") continue;
    let depth = 0, inStr = false, esc = false;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (esc) { esc = false; continue; }
      if (ch === "\\" && inStr) { esc = true; continue; }
      if (ch === "\"") { inStr = !inStr; continue; }
      if (inStr) continue;
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          const slice = text.slice(i, j + 1);
          if (slice.includes("\"tool\"")) {
            try {
              const p = JSON.parse(slice);
              if (p && typeof p.tool === "string" && KNOWN_TOOLS.has(p.tool)) {
                objs.push(p);
                i = j;
              }
            } catch {}
          }
          break;
        }
      }
    }
  }
  return objs;
}

export function parseToolCalls(text) {
  const src = String(text || "");
  const calls = [];
  const fenceRe = /```tool\s*([\s\S]*?)```/gi;
  let m;
  while ((m = fenceRe.exec(src)) !== null) {
    const raw = m[1].trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item.tool === "string") calls.push(item);
        }
      } else if (parsed && typeof parsed.tool === "string") {
        calls.push(parsed);
      } else {
        calls.push({ tool: "__parse_error__", error: "Missing 'tool' field", raw: cap(raw, 400) });
      }
    } catch (e) {
      calls.push({ tool: "__parse_error__", error: e.message, raw: cap(raw, 400) });
    }
  }
  // Gemini web UI renders ```tool blocks as HTML <code-block>, so innerText often strips backticks.
  if (calls.length === 0) {
    return extractBalancedJson(src);
  }
  return calls;
}

function searchWalk(dir, root, regex, hits, maxHits = 60) {
  if (hits.length >= maxHits) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (hits.length >= maxHits) return;
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      searchWalk(full, root, regex, hits, maxHits);
    } else if (ent.isFile()) {
      let stat;
      try { stat = fs.statSync(full); } catch { continue; }
      if (stat.size > 1_000_000) continue;
      let content;
      try { content = fs.readFileSync(full, "utf8"); } catch { continue; }
      if (content.includes("\0")) continue;
      const lines = content.split(/\r?\n/);
      const rel = path.relative(root, full).replace(/\\/g, "/");
      for (let i = 0; i < lines.length; i++) {
        if (regex.test(lines[i])) {
          hits.push(`${rel}:${i + 1}: ${lines[i].slice(0, 200)}`);
          if (hits.length >= maxHits) return;
        }
      }
    }
  }
}

export async function executeToolCall(call, workspace) {
  const root = path.resolve(workspace);
  const name = call?.tool;

  if (name === "__parse_error__") {
    return { tool: name, ok: false, output: `Invalid JSON in \`\`\`tool block: ${call.error}\nRaw: ${call.raw}` };
  }

  try {
    if (name === "list_dir") {
      const target = resolveSafe(root, call.path || ".");
      const entries = fs.readdirSync(target, { withFileTypes: true })
        .map((e) => `${e.isDirectory() ? "[D]" : "[F]"} ${e.name}`)
        .sort();
      return { tool: name, ok: true, output: cap(entries.join("\n") || "(empty directory)") };
    }

    if (name === "read_file") {
      if (!call.path) throw new Error("read_file requires 'path'");
      const target = resolveSafe(root, call.path);
      const lines = fs.readFileSync(target, "utf8").split(/\r?\n/);
      const start = Math.max(1, Number(call.start_line) || 1);
      const end = Math.min(lines.length, Number(call.end_line) || Math.min(lines.length, start + 249));
      const slice = lines.slice(start - 1, end).map((l, idx) => `${start + idx}: ${l}`);
      return { tool: name, ok: true, output: cap(`(${call.path} lines ${start}-${end} of ${lines.length})\n${slice.join("\n")}`) };
    }

    if (name === "search_text") {
      if (!call.query) throw new Error("search_text requires 'query'");
      const target = resolveSafe(root, call.path || ".");
      let regex;
      try {
        regex = new RegExp(call.query, "i");
      } catch {
        const escaped = String(call.query).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        regex = new RegExp(escaped, "i");
      }
      const hits = [];
      const stat = fs.statSync(target);
      if (stat.isFile()) {
        const lines = fs.readFileSync(target, "utf8").split(/\r?\n/);
        const rel = path.relative(root, target).replace(/\\/g, "/");
        for (let i = 0; i < lines.length && hits.length < 60; i++) {
          if (regex.test(lines[i])) hits.push(`${rel}:${i + 1}: ${lines[i].slice(0, 200)}`);
        }
      } else {
        searchWalk(target, root, regex, hits, 60);
      }
      return { tool: name, ok: true, output: cap(hits.join("\n") || "(no matches)") };
    }

    if (name === "write_file") {
      if (!call.path) throw new Error("write_file requires 'path'");
      if (typeof call.content !== "string") throw new Error("write_file requires string 'content'");
      const target = resolveSafe(root, call.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, call.content, "utf8");
      return { tool: name, ok: true, output: `Wrote ${call.path} (${call.content.length} chars)` };
    }

    if (name === "replace_text") {
      if (!call.path) throw new Error("replace_text requires 'path'");
      if (typeof call.target !== "string" || !call.target.length) throw new Error("replace_text requires non-empty 'target'");
      if (typeof call.replacement !== "string") throw new Error("replace_text requires string 'replacement'");
      const targetPath = resolveSafe(root, call.path);
      const orig = fs.readFileSync(targetPath, "utf8");
      let count = orig.split(call.target).length - 1;
      let next;
      if (count > 0) {
        if (count > 1) throw new Error(`Target text matched ${count} times in ${call.path}; include more context`);
        next = orig.replace(call.target, () => call.replacement);
      } else if (orig.includes("\r\n")) {
        // Fallback for Windows CRLF files when model emits LF line endings
        const origLf = orig.replace(/\r\n/g, "\n");
        const targetLf = call.target.replace(/\r\n/g, "\n");
        const replLf = call.replacement.replace(/\r\n/g, "\n");
        count = origLf.split(targetLf).length - 1;
        if (count === 0) throw new Error(`Target text not found in ${call.path}`);
        if (count > 1) throw new Error(`Target text matched ${count} times in ${call.path}; include more context`);
        next = origLf.replace(targetLf, () => replLf).replace(/\n/g, "\r\n");
      } else {
        throw new Error(`Target text not found in ${call.path}`);
      }
      fs.writeFileSync(targetPath, next, "utf8");
      return { tool: name, ok: true, output: `Replaced 1 occurrence in ${call.path}` };
    }

    if (name === "run_cmd") {
      if (!call.command) throw new Error("run_cmd requires 'command'");
      const shell = process.platform === "win32" ? "powershell.exe" : "sh";
      const args = process.platform === "win32"
        ? ["-NoProfile", "-Command", String(call.command)]
        : ["-c", String(call.command)];
      return await new Promise((resolve) => {
        execFile(shell, args, { cwd: root, timeout: CMD_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
          const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
          const out = [
            `exit_code=${code}`,
            stdout ? `STDOUT:\n${stdout}` : "",
            stderr ? `STDERR:\n${stderr}` : "",
            err && err.killed ? "(killed: timeout)" : "",
          ].filter(Boolean).join("\n");
          resolve({ tool: name, ok: code === 0, output: cap(out) });
        });
      });
    }

    return { tool: String(name), ok: false, output: `Unknown tool: ${name}` };
  } catch (e) {
    return { tool: String(name), ok: false, output: `ERROR: ${e.message}` };
  }
}

export function formatToolResults(results) {
  return [
    `[TOOL_RESULTS]`,
    ...results.map((r, i) => `--- #${i + 1} ${r.tool} (${r.ok ? "ok" : "error"}) ---\n${r.output}`),
    `[/TOOL_RESULTS]`,
    `Continue. Emit next \`\`\`tool block(s) if more work/verification is needed, or provide the final summary with NO \`\`\`tool blocks.`,
  ].join("\n");
}
