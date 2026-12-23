# Antigravity Gemini Firefox MCP

> **⚠️ Account & Terms-of-Service Warning:** This tool automates the consumer `gemini.google.com` web UI via DOM injection. Using it heavily (especially in rapid multi-turn autonomous loops) may violate Google's Terms of Service and carry account-restriction risk. Use it sparingly for low-frequency planning/review prompts—or use the **official Gemini API** for high-volume automation.

MCP server and Firefox MV3 extension that connects **Google Antigravity** (or any stdio MCP client) to **Gemini in Mozilla Firefox**.

**Recommended workflow — Planner / Reviewer Mode (default):** Send 1–2 focused prompts to **Gemini Neon** in Firefox for planning, architecture, debugging insight, or code review, then let **Antigravity (Helium/Hydrogen)** execute edits and run tests with its native harness. This is faster, more reliable, stretches your Gemini web quota much further, and significantly reduces automated-UI risk.

**Optional — Autonomous Workspace Mode:** Pass `workspace` (with `autonomous: true`) when you explicitly want Neon to run a jailed local tool loop (`list_dir`, `read_file`, `search_text`, `write_file`, `replace_text`, `run_cmd`) directly inside a project folder.

> Built on top of [Walkoud/gemini-browser-mcp](https://github.com/Walkoud/gemini-browser-mcp) (MIT License).

## What This Fork Adds

- **Firefox MV3 Extension (`firefox-extension/`):**
  - Gecko MV3 manifest (`browser_specific_settings.gecko`, `background.scripts`, explicit localhost CSP).
  - Reliable text insertion for Gemini's Quill editor (`execCommand('insertText')` + DOM `<p>` fallback + empty-input guard).
  - WebSocket reconnect fallback (`ws://127.0.0.1:8085` -> `ws://localhost:8085`) with `CONNECTING` guard to avoid duplicate sockets.
  - 20-second keepalive ping from the Gemini tab so Firefox MV3 doesn't suspend the background script while idle.
- **Safer Dual-Mode MCP Server (`gemini-bridge/tools.js` + `server.js`):**
  - **Default Planner/Reviewer mode:** Single-turn `ask_gemini_web({ prompt })` — no file mutation, minimal web quota and ToS footprint.
  - **Optional Autonomous Workspace mode:** Pass `workspace` on `ask_gemini_web` for workspace-jailed tools (`list_dir`, `read_file`, `search_text`, `write_file`, `replace_text` with Windows CRLF support, and `run_cmd`).
  - Safer autonomous defaults: `max_steps` defaults to `10` (max `25`) with a `2.5s` pacing delay between turns to avoid rapid-fire UI hammering.
  - Parses both fenced ```` ```tool ```` JSON blocks and Gemini DOM-stripped code blocks.
  - Resumable `wait_gemini_job` tool with a 140s soft deadline so long tasks never hit Antigravity's 3-minute MCP call timeout.
  - Fixes upstream handshake handling (`identify` is ignored/promoted instead of resolving pending requests with `undefined`).
  - Configurable WebSocket port via `BRIDGE_PORT` (default `8085`).

## Prerequisites

- **Node.js** 20+ (tested on v24)
- **Mozilla Firefox** 121+ (logged into `https://gemini.google.com`)
- **Google Antigravity** (or any MCP client supporting stdio servers)

## Setup

### 1. Install dependencies

```bash
git clone https://github.com/saurabhkundu1/antigravity-gemini-firefox-mcp.git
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
- `prompt` (required): Focused prompt, plan request, or code-review question for Gemini in Firefox.
- `workspace` (optional): Absolute path to a local folder. Enables optional autonomous mode inside that folder.
- `autonomous` (optional): Defaults to `true` only when `workspace` is set, `false` otherwise. **Recommended: omit `workspace` and let Antigravity execute.**
- `max_steps` (optional): Max tool-loop turns in autonomous mode (default `10`, max `25`).
- `wait_seconds` (optional): Soft wait before returning a resumable `job_id` (default `140`, max `150`).

### `wait_gemini_job`
- `job_id` (required): Continue waiting for a running autonomous task returned as `STILL_RUNNING`.
- `wait_seconds` (optional): Soft wait in seconds (default `140`, max `150`).

## Optional Global Antigravity Rule (`~/.gemini/config/GEMINI.md`)

```markdown
## Default Execution Routing (Neon Plans/Reviews, AG Executes)
- **Default (Planner/Reviewer mode):** For complex architecture, debugging, or final code review, send **1–2 concise prompts** to Gemini Neon via `gemini-firefox` (`ask_gemini_web`, **no `workspace`**). Let Antigravity (Helium/Hydrogen) read, edit, and run tests with its native harness.
- **Avoid rapid-fire loops:** Do NOT use autonomous `workspace` mode unless the user explicitly asks for it (reduces web quota burn and Google ToS/account risk).
- **Exceptions:** Skip `gemini-firefox` for simple tasks, quick Q&A, or explicit `"do it directly in AG"`.
- **High-stakes gate:** Always get explicit approval before `git push`, deletes, migrations, or secrets/prod actions.
- **Hard fail-stop:** On MCP disconnect, auth/CAPTCHA wall, or timeout, stop and inform the user instead of silently retrying or hammering the web UI.
```

## Security, ToS & Limits

- **Terms of Service risk:** Automating the consumer Gemini web UI is unofficial and could lead to account warnings or bans if abused. Keep usage low-frequency and prefer the official Gemini API for heavy automated workflows.
- All autonomous file tools are path-jailed to the passed `workspace` directory (escaping paths are rejected).
- `run_cmd` executes inside `workspace` with a 60-second timeout and truncated output — only run autonomous mode on trusted prompts/repos and require approval for destructive/external commands.
- Uses the Gemini web UI DOM, so future `gemini.google.com` UI updates may occasionally require selector adjustments.

## Credits & License

- Original Chrome bridge by [Walkoud](https://github.com/Walkoud/gemini-browser-mcp) (MIT License).
- Firefox MV3 port and autonomous workspace tool loop modifications also released under MIT.
