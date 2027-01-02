# Antigravity Gemini Firefox MCP

> **⚠️ Account & Terms-of-Service Warning:** This tool automates the consumer `gemini.google.com` web UI via DOM injection. Using it heavily (especially in rapid multi-turn autonomous loops) may violate Google's Terms of Service and carry account-restriction risk. Use it sparingly for low-frequency planning/review prompts—or use the **official Gemini API** for high-volume automation.

MCP server and Firefox extension (MV2 persistent background) that connects **Google Antigravity** (or any stdio MCP client) to **Gemini** and **DeepSeek** in Mozilla Firefox.

**Recommended workflow — Planner / Reviewer Mode (default):** Send 1–2 focused prompts to **Gemini Neon** in Firefox for planning, architecture, debugging insight, or code review, then let **Antigravity (Helium/Hydrogen)** execute edits and run tests with its native harness. This is faster, more reliable, stretches your Gemini web quota much further, and significantly reduces automated-UI risk.

**Optional — Autonomous Workspace Mode:** Pass `workspace` (with `autonomous: true`) when you explicitly want Neon to run a jailed local tool loop (`list_dir`, `read_file`, `search_text`, `write_file`, `replace_text`, `run_cmd`) directly inside a project folder.

> Built on top of [Walkoud/gemini-browser-mcp](https://github.com/Walkoud/gemini-browser-mcp) (MIT License).

## What This Fork Adds

- **Firefox Persistent Extension (`firefox-extension/` v1.4.0):**
  - Supports **`gemini`** (`https://gemini.google.com/*`) and **`deepseek`** (`https://chat.deepseek.com/*`) with tight permissions (no `<all_urls>`).
  - Independent per-provider tab tracking, `FOCUS` selection, model badge, and selector health in `popup.html` (`GM` / `DS`).
  - React-safe `<textarea>` injection (native value setter + `input` event + `Enter` fallback) and shared Send/Stop slot guard for DeepSeek.
  - DeepThink / `model-thoughts` stripping + odd-fence code-block completion guard so streaming replies aren't cut off early.
  - Gecko MV2 manifest (`browser_specific_settings.gecko`, `persistent: true`, explicit localhost CSP) so Firefox never kills the background WebSocket after 30s idle.
  - Uses `browser.*` Promise API (via `const api = typeof browser !== "undefined" ? browser : chrome;`) so MV2 background, content, and popup scripts never crash on `.then`/`.catch`.
  - Centralized `SELECTORS` fallback registry + `healthCheck` diagnostic surfaced in both `popup.js` and `gemini_health_check`.
  - Thinking-aware completion gate: holds stabilization while the **Stop** button is visible, strips collapsible `model-thoughts` reasoning blocks from final output, and finishes fast (`2.5s`) once Copy/Thumbs action icons appear (`6s` fallback).
  - Per-request `new_chat` support + `execCommand('insertText')` / DOM `<p>` fallback / empty-input guard.
  - Lightweight `500ms` response polling (`6 min` standard / `20 min` extended timeout) instead of an unthrottled `MutationObserver` to avoid slowing down Firefox.
  - Buffered reply replay (`unackedResponse` in `browser.storage.local`) automatically replays unacked responses on WebSocket reconnect.
  - WebSocket reconnect fallback (`ws://127.0.0.1:8085` -> `ws://localhost:8085`) with `CONNECTING` guard + **Auth Token** UI in `popup.html`.
  - *(Tip: if you use Auto Tab Discard or a tab sleeper, whitelist `gemini.google.com`.)*
- **Hardened Dual-Mode MCP Server (`gemini-bridge/tools.js` + `server.js` v1.4.0):**
  - Optional `provider: "gemini" | "deepseek"` (default `"gemini"`) on `ask_gemini_web` and `gemini_health_check`, with per-provider single-flight locking so overlapping calls never collide inside the same tab while Gemini and DeepSeek can run independently.
  - **Origin & Auth Security:** Binds strictly to `127.0.0.1`, verifies `moz-extension://` origin (blocks CSWSH with `403`), auto-generates a 32-byte shared secret at `~/.antigravity-gemini-mcp/token` (`0600`), and validates it with `timingSafeEqual` on `identify`.
  - **Disk-Backed Job Store:** Atomically persists jobs to `~/.antigravity-gemini-mcp/jobs.json` (auto-prunes `>24h`) and recovers replayed responses across MCP server restarts.
  - **Default Planner/Reviewer mode:** Single-turn `ask_gemini_web({ prompt, new_chat? })` — wrapped in resumable `jobs` + `wait_gemini_job` so replies >140s (up to 20 min) are never dropped at Antigravity's 3-minute MCP call timeout.
  - **Optional Autonomous Workspace mode:** Pass `workspace` on `ask_gemini_web` for workspace-jailed tools (`list_dir`, `read_file`, `search_text`, `write_file`, `replace_text` with Windows CRLF support, and `run_cmd`).
  - Safer autonomous defaults: `max_steps` defaults to `10` (max `25`) with a `2.5s` pacing delay between turns.
  - New `gemini_health_check` MCP tool for instant connectivity, auth, model, and selector diagnostics.
  - Doubled timeouts: `40s` extension reconnect wait and `20 min` (`1200s`) per-request timeout.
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
4. On first launch of `v1.3.0`, copy the auto-generated auth token from `~/.antigravity-gemini-mcp/token`, paste it into the **Auth Token** box inside the **Gemini Bridge** popup, click **Save**, and confirm it shows **Connected & authenticated**.

> Note: Firefox removes temporary add-ons on browser restart, so repeat step 3 after reopening Firefox.

## Tools Exposed

### `ask_gemini_web`
- `prompt` (required): Focused prompt, plan request, or code-review question for the target browser AI tab.
- `provider` (optional): `"gemini"` (default) or `"deepseek"`.
- `new_chat` (optional): Start a fresh chat before sending the prompt (default `false`).
- `workspace` (optional): Absolute path to a local folder. Enables optional autonomous mode inside that folder.
- `autonomous` (optional): Defaults to `true` only when `workspace` is set, `false` otherwise. **Recommended: omit `workspace` and let Antigravity execute.**
- `max_steps` (optional): Max tool-loop turns in autonomous mode (default `10`, max `25`).
- `wait_seconds` (optional): Soft wait before returning a resumable `job_id` (default `140`, max `150`).

### `wait_gemini_job`
- `job_id` (required): Continue waiting for a running task returned as `STILL_RUNNING` (persisted across server restarts in `~/.antigravity-gemini-mcp/jobs.json`).
- `wait_seconds` (optional): Soft wait in seconds (default `140`, max `150`).

### `gemini_health_check`
- `provider` (optional): `"gemini"` (default) or `"deepseek"`. Returns WebSocket connection/auth state, active model, tab count, `inflightByProvider`, and DOM selector match counts without sending a prompt.

## Optional Global Antigravity Rule (`~/.gemini/config/GEMINI.md`)

```markdown
## Default Execution Routing (`ask_gemini_web` First)
- **Mandatory in every chat (existing and new):** Gather minimal local context first (targeted search/snippets), then—before coding, debugging, reviewing, designing, **researching**, or **brainstorming**—call `ask_gemini_web` via `call_mcp_tool(ServerName="gemini-firefox", ToolName="ask_gemini_web", Arguments={"prompt": "..."})` (no `workspace`) for **1–2 concise prompts per task**. Antigravity integrates, applies edits, and verifies natively.
- **Trigger on intent, not keywords:** Do NOT wait for the user to mention `ask_gemini_web` or `gemini-firefox`; do NOT use `workspace` mode unless explicitly requested.
- **`STILL_RUNNING` polling:** If `ask_gemini_web` returns `STILL_RUNNING job_id=...` (~140s), do NOT re-call `ask_gemini_web` or abort—call `wait_gemini_job(job_id)` (max 3 polls) until complete.
- **Hard fail-stop:** On MCP disconnect, auth/CAPTCHA wall, tool error, or exhausted `wait_gemini_job` polls, stop and inform the user instead of silently retrying or doing the whole task in AG.
- **Exceptions ONLY:** Simple factual Q&A, trivial local actions (1-line typo fixes, test/status commands, `LESSONS.md`/`GEMINI.md` updates), or explicit `"do it directly in AG"`.
- **Redact before sending:** Strip `.env` values, API keys, auth tokens, and confidential/proprietary data from prompts.
```

## Security, ToS & Limits

- **Terms of Service risk:** Automating the consumer Gemini web UI is unofficial and could lead to account warnings or bans if abused. Keep usage low-frequency and prefer the official Gemini API for heavy automated workflows.
- All autonomous file tools are path-jailed to the passed `workspace` directory (escaping paths are rejected).
- `run_cmd` executes inside `workspace` with a 60-second timeout and truncated output — only run autonomous mode on trusted prompts/repos and require approval for destructive/external commands.
- Uses the Gemini web UI DOM, so future `gemini.google.com` UI updates may occasionally require selector adjustments.

## Credits & License

- Original Chrome bridge by [Walkoud](https://github.com/Walkoud/gemini-browser-mcp) (MIT License).
- Firefox MV3 port and autonomous workspace tool loop modifications also released under MIT.
