# Antigravity Gemini Firefox MCP

MCP server and Firefox MV3 extension that connects **Google Antigravity** (or any stdio MCP client) to **Gemini in Mozilla Firefox** — including an autonomous local tool loop so Gemini (e.g., Neon) can inspect files, edit code, run commands, and verify results directly inside a scoped workspace while keeping Antigravity token usage low.

> Built on top of [Walkoud/gemini-browser-mcp](https://github.com/Walkoud/gemini-browser-mcp) (MIT License).

## What This Fork Adds

- **Firefox MV3 Extension (`firefox-extension/`):**
  - Gecko MV3 manifest (`browser_specific_settings.gecko`, `background.scripts`, explicit localhost CSP).
  - Reliable text insertion for Gemini's Quill editor (`execCommand('insertText')` + DOM `<p>` fallback + empty-input guard).
  - WebSocket reconnect fallback (`ws://127.0.0.1:8085` -> `ws://localhost:8085`) with `CONNECTING` guard to avoid duplicate sockets.
  - 20-second keepalive ping from the Gemini tab so Firefox MV3 doesn't suspend the background script while idle.
- **Autonomous Workspace Tool Loop (`gemini-bridge/tools.js` + `server.js`):**
  - Optional `workspace` parameter on `ask_gemini_web` enables autonomous mode with workspace-jailed tools: `list_dir`, `read_file`, `search_text`, `write_file`, `replace_text` (CRLF-preserving on Windows), and `run_cmd`.
  - Parses both fenced ```` ```tool ```` JSON blocks and Gemini DOM-stripped code blocks.
  - Resumable `wait_gemini_job` tool with a 140s soft deadline so long multi-turn tasks never hit Antigravity's 3-minute MCP call timeout.
  - Fixes upstream handshake handling (`identify` is ignored/promoted instead of resolving pending requests with `undefined`).
  - Configurable WebSocket port via `BRIDGE_PORT` (default `8085`).

## Prerequisites

- **Node.js** 20+ (tested on v24)
- **Mozilla Firefox** 121+ (logged into `https://gemini.google.com`)
- **Google Antigravity** (or any MCP client supporting stdio servers)

## Setup

### 1. Install dependencies

```bash
git clone https://github.com/<your-username>/antigravity-gemini-firefox-mcp.git
cd antigravity-gemini-firefox-mcp/gemini-bridge
npm install
```

### 2. Register the MCP server in Antigravity

Add this entry to `~/.gemini/config/mcp_config.json` (replace paths with your machine's paths):

```json
{
  "mcpServers": {
    "gemini-firefox": {
      "command": "node",
      "args": [
        "/absolute/path/to/antigravity-gemini-firefox-mcp/gemini-bridge/server.js"
      ]
    }
  }
}
```

Restart Antigravity (or reload MCP servers).

### 3. Load the Firefox extension

1. Open `about:debugging` in Firefox -> **This Firefox**.
2. Click **Load Temporary Add-on...** and select `firefox-extension/manifest.json`.
3. Open `https://gemini.google.com`, select your preferred model (e.g., **Neon**), and refresh the tab (`F5`).
4. Click the **Gemini Bridge** popup icon and confirm it shows **Connected**.

> Note: Firefox removes temporary add-ons on browser restart, so repeat step 3 after reopening Firefox.

## Tools Exposed

### `ask_gemini_web`
- `prompt` (required): Task or question to send to Gemini in Firefox.
- `workspace` (optional): Absolute path to a local folder. Enables autonomous mode inside that folder.
- `autonomous` (optional): Defaults to `true` when `workspace` is set, `false` otherwise.
- `max_steps` (optional): Max tool-loop turns (default `20`, max `40`).
- `wait_seconds` (optional): Soft wait before returning a resumable `job_id` (default `140`, max `150`).

### `wait_gemini_job`
- `job_id` (required): Continue waiting for a running autonomous task returned as `STILL_RUNNING`.
- `wait_seconds` (optional): Soft wait in seconds (default `140`, max `150`).

## Optional Global Antigravity Rule (`~/.gemini/config/GEMINI.md`)

```markdown
## Default Execution Routing (GiB via `gemini-firefox`)
- **Scope:** Delegate ALL non-trivial coding, debugging, refactoring, and repo analysis to Gemini Neon via `gemini-firefox`.
- **Exceptions ONLY:** Quick factual Q&A, trivial 1–3 line edits, or explicit `"do it directly in AG"`.
1. **Zero-preflight clarify:** Do NOT read, grep, or inspect repo files before delegating—let GiB explore. Ask the user only if requirements or target project are ambiguous.
2. **High-stakes gate:** Get explicit user approval before delegating irreversible/external actions (`git push`, deletes, migrations, secrets/prod), and instruct GiB not to run them unapproved.
3. **Scoped delegation:** Call `ask_gemini_web` with `workspace` set to the **exact** active project root (autonomous mode; never a parent or wrong repo), noting to use a fresh Neon tab/chat per distinct task, and one complete prompt (goal, constraints, exact test/verification to run).
4. **Silent wait & `max_steps`:** Do zero parallel repo work. On `STILL_RUNNING`, call `wait_gemini_job(job_id)` until done. If stalled or `max_steps` is hit, report GiB's partial state and ask to continue in the same GiB chat—never redo in AG.
5. **Lean verify:** Report from GiB's returned summary; only run `git diff --stat` or one targeted test if high-risk (never re-read whole files).
- **Hard fail-stop:** On MCP disconnect, auth/CAPTCHA wall, timeout, or tool error, stop immediately and inform the user; never silently fall back to AG.
```

## Security & Limits

- All autonomous file tools are path-jailed to the passed `workspace` directory (escaping paths are rejected).
- `run_cmd` executes inside `workspace` with a 60-second timeout and truncated output — only run autonomous mode on trusted prompts/repos and require approval for destructive/external commands.
- Uses the Gemini web UI DOM, so future `gemini.google.com` UI updates may occasionally require selector adjustments.

## Credits & License

- Original Chrome bridge by [Walkoud](https://github.com/Walkoud/gemini-browser-mcp) (MIT License).
- Firefox MV3 port and autonomous workspace tool loop modifications also released under MIT.
