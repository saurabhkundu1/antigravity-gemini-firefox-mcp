# Changelog

All notable changes to `antigravity-gemini-firefox-mcp` are documented in this file.

## [1.4.0] - 2027-01-02

### Added
- **DeepSeek Web Provider (`https://chat.deepseek.com/*`):**
  - Narrow permission expansion in `firefox-extension/manifest.json` (`https://chat.deepseek.com/*` only; no `<all_urls>`).
  - Optional `provider: "gemini" | "deepseek"` parameter (default `"gemini"`) on both `ask_gemini_web` and `gemini_health_check`.
  - Per-provider tab registries (`tabMap`, `focusedByProvider`, `modeByProvider`) in `background.js`; fails fast when the requested provider tab is not open instead of routing across providers.
  - DeepSeek DOM `SELECTORS` adapter in `content.js` with React-safe native `HTMLTextAreaElement.prototype.value` setter, `Enter` fallback, shared Send/Stop icon-slot guard (`<rect>` detection), direct `.ds-markdown` extraction, DeepThink thought-block stripping, and odd code-fence completion hold.
  - Per-provider single-flight lock (`inflightByProvider`) in `server.js` so overlapping requests on the same tab are rejected cleanly while Gemini and DeepSeek remain independent.
  - Multi-provider UI in `popup.html` / `popup.js` with separate `GEMINI` / `DEEPSEEK` health rows and `GM` / `DS` tab badges with independent `FOCUS` radios.

### Changed
- Bumped `firefox-extension/manifest.json` and `gemini-bridge/package.json` to `1.4.0`.
- Updated `README.md` with DeepSeek setup, `provider` parameter docs, and `gemini_health_check` provider support.

## [1.3.0] - 2026-12-29

### Added
- **WebSocket Security & Auth:** Binds strictly to `127.0.0.1`, verifies `moz-extension://` / `chrome-extension://` origins (`403` CSWSH rejection), auto-generates a 32-byte shared secret at `~/.antigravity-gemini-mcp/token` (`0600`), validates tokens with `crypto.timingSafeEqual` on `identify`, and adds an Auth Token box in `popup.html`.
- **Disk-Backed Job Persistence & Reply Replay:** Atomically persists jobs to `~/.antigravity-gemini-mcp/jobs.json` (auto-prunes entries `>24h`), sends `ack` after receipt, buffers unacked replies in `browser.storage.local`, and automatically replays them on reconnect (surviving MCP server restarts).
- **Thinking-Aware Completion Gate:** Holds completion while the **Stop** button is visible, strips collapsible `model-thoughts` reasoning blocks, and finishes faster (`2.5s`) once Copy/Thumbs action icons render (`6s` fallback).
- **Per-Request `new_chat` Flag:** Optional `new_chat: true` on `ask_gemini_web` starts a fresh thread before injecting.
- **Centralized Selector Registry & `gemini_health_check`:** Consolidated DOM selectors into a fallback map and exposed live match counts via both `popup.js` and the `gemini_health_check` MCP tool.

## [1.2.0] - 2026-12-27

### Fixed
- Switched Firefox extension to **MV2 persistent background** (`persistent: true`) to prevent 30-second idle WebSocket disconnects.
- Switched extension API calls to `browser.*` Promises (`const api = typeof browser !== "undefined" ? browser : chrome;`) to prevent MV2 startup crashes.
- Replaced unthrottled `MutationObserver` on `document.body` with lightweight `500ms` response polling (`6s` stabilization) to stop Firefox slow-page freezes.
- Wrapped plain (`!autonomous`) `ask_gemini_web` calls inside the resumable `jobs` + `wait_gemini_job` flow so replies `>140s` are never dropped at the 3-minute MCP call timeout.

### Changed
- Doubled wait/timeout limits (`40s` reconnect wait, `6 min` standard, `20 min` extended/request, `6s` stabilization).
- Updated `README.md` with Auto Tab Discard guidance and tightened `GEMINI.md` routing example.

## [1.1.0] - 2026-12-22

### Added
- Initial Firefox port of [Walkoud/gemini-browser-mcp](https://github.com/Walkoud/gemini-browser-mcp) (MIT).
- Optional workspace-jailed autonomous tool loop (`gemini-bridge/tools.js`: `list_dir`, `read_file`, `search_text`, `write_file`, `replace_text` with Windows CRLF fallback, `run_cmd`), `wait_gemini_job` (`140s` soft deadline), `2.5s` turn pacing, safer `max_steps` (`10`/`25`), `BRIDGE_PORT` config, and ToS/account-risk warning in `README.md`.
- Fixed upstream `identify` handshake bug and duplicate WebSocket bursts (`CONNECTING` guard).
