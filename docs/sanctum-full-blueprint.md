# Sanctum Full Blueprint (REA Extraction & Parity Specification)

> **License:** MIT (clean-room specification & original implementation — zero PolyForm source code copied).
> **Reference Analyzed:** `C:\Users\aviroop\Desktop\duskbot` via REA v7.0.0 (`analyze-javascript-application`, `inspect-artifact`, `inspect-desktop-application`) + architectural documentation audit.
> **Target Workspace:** `C:\Users\aviroop\Desktop\SanctumBot` (Sanctum Desktop + Headless Daemon + CLI + MCP Server).
> **Mandatory Architectural Deltas:**
> 1. **100% Rebrand to Sanctum:** `sanctum` CLI, `SANCTUM_DATA_DIR`, `SANCTUM_PORT`, `SANCTUM_WEBHOOK_PORT`, `SANCTUM_TOKEN`, MIT `LICENSE`.
> 2. **Universal Local Inference Layer (Zero Cloud AI):** Excludes ChatGPT, Claude, Grok, Gemini, Cursor, Copilot, OpenRouter, `dusk cloud`, Composio cloud brokers, and telemetry. Supports **any local model runtime** (Ollama, LM Studio, llama.cpp, vLLM, KoboldCpp, LocalAI, or any custom loopback/SSH-tunneled OpenAI-compatible/native endpoint) with port auto-discovery, live loaded-model detection, per-bot runtime/model assignment, and dual tool-calling (native `tool_calls` + structured JSON fallback).
> 3. **SSH-Only Remote Server Link (Zero Cloudflare Relay):** Excludes Cloudflare tunnels, link-relay, and remote cloud brokers. Remote connections operate strictly over **direct loopback (`127.0.0.1`)** or **SSH local port forwarding (`ssh -N -L`)**.

---

## 1. REA Extraction Methodology & Target Inventory

REA (`C:\Users\aviroop\Desktop\rea`, `scripts/rea.mjs`) was compiled and executed across every target directory in `C:\Users\aviroop\Desktop\duskbot`:

| Target Directory | REA Operation | Files / Entries Examined | Key Structural Findings |
|---|---|---|---|
| `src/` | `analyze-javascript-application` | 2,712 entries (1,702 non-test UI/state files) | React 19 + Vite + Tailwind UI: `App.tsx`, `components/bot-panel/`, `components/bot-settings/`, `components/browser/`, `components/rooms` & `room-panel/`, `components/onboarding/`, `components/vps-link/`, `components/keys/`, `components/connect-apps/`, `components/automations/`, `components/routines/`, `components/widget/`. |
| `electron/` | `analyze-javascript-application` | 669 entries (649 non-test files) | Electron main (`main.mjs`), frameless window chrome, system tray, startup screen, local desktop input/screen driver (`cua.mjs`, Windows & Linux drivers), local speech helper, egress/frame guards, NSIS/AppImage packaging hooks. |
| `server/` | `analyze-javascript-application` | 3,408 entries (1,745 non-test files) | Node HTTP/SSE + SQLite harness (`duskbot.ts`, `schema.ts`, `message-db.ts`), `runtime/` job & assignment tree, `harness/`, `room-*` orchestrator, `browser/` Playwright per-bot sessions, `local-computer.ts`, `secret-vault.ts`, `cli-pairing.ts`, `mcp-bridge.ts`, `tts/`, `local-voice/`. |
| `shared/` | `analyze-javascript-application` | 313 entries (235 non-test files) | Cross-layer contracts: `wire.ts`, `ask-question.ts`, `approval-mode.ts`, `command-allowlist.ts`, `routine-schedule.ts`, `room-mentions.ts`, `saved-secrets.ts`, `pairing-link.ts`, `bot-access.ts`, `memory-distill.ts`, `workspace-backup.ts`. |
| `skills/` | `inspect-artifact` | 28 nodes / 19 files | Built-in skill packages (`manifest.json` + `SKILL.md` + helper scripts/templates): `business-workflows`, `create-verification-skill`, `data-dashboards`, `pdf-files`, `phone-harness`, `social-posts`, `song-from-video`. |
| `apps/companion/` | `analyze-javascript-application` | 51 entries (26 files) | Local companion proxy & device pairing/revocation manager (`8810`/`8811` loopback control), mDNS advertisement, viewer relay. |
| `apps/link-service/` | `analyze-javascript-application` | 69 entries (44 files) | Cloud relay & handoff pages (intentionally **excluded** in Sanctum; replaced by SSH-only local port forwarding). |
| Repo root | `inspect-desktop-application` | 12,762 entries | Complete monorepo topology, `pnpm` workspace structure, assets, and build scripts. |

---

## 2. Complete UI/UX & Component Parity (`src/` & `electron/`)

### 2.1 Application Shell & Window Management
- **Frameless Unified Chrome (`titleBarStyle: 'hidden'` + theme-synced `titleBarOverlay`):** Integrated top drag bar with Windows caption controls, Light/Dark/System theme parity (`tokens.css`), and WCAG AA >= 4.5:1 contrast across all surfaces.
- **No Anti-Patterns:** Strictly flat, calm messenger aesthetic — zero glassmorphism (`backdrop-filter: blur`), zero purple/rainbow gradients, zero drop shadows on chat bubbles, zero emoji as UI icons (Lucide icons + bundled `Inter` and `JetBrains Mono` fonts).
- **Tray & Floating Overlay Pill:**
  - System tray with bot activity summary, Show/Hide Sanctum, and Emergency Stop.
  - Always-on-top compact overlay pill showing active working/waiting bot status.
- **Emergency Stop Shortcuts:**
  - Global + in-app emergency stop bound to **`Ctrl+.`** (`CommandOrControl+.`) and **`Ctrl+Alt+S`** (`CommandOrControl+Alt+S`).
  - Immediately calls `POST /v1/control/stop-all` over the trusted Named Pipe, halts all active model runs, clears running UI indicators, and updates tray/overlay state.

### 2.2 Sidebar, Bots, Multi-Bot Rooms & Universal Search (`Ctrl+K`)
- **Contact Sidebar (`256px` collapsible via `Ctrl+B`):**
  - Header with Sanctum logo (`logo.jpg`), Search button (`Ctrl+K`), and `+` New Bot button.
  - **Bots Section:** Chief of Staff pinned to top with Crown badge; each row displays animated `.webp` avatar (paused off-screen and respecting `prefers-reduced-motion: reduce`), bot name, status dot (`working`, `needs_you`, `failed`, `offline`), and preview line.
  - **Rooms Section:** Multi-bot rooms list with `+` New Room button (`CreateRoomModal`), participant count/avatars, unread/active status, and click-to-switch.
  - Footer: Theme toggle (Light/Dark), Settings gear, Emergency Stop button when runs are active.
- **5-Slot Workspace Indicator:** Floating centered pill below header (`Ctrl+1..5` + mouse wheel + History popover + `SlotReplaceModal`) keeping per-slot draft & scroll state.
- **Universal FTS5 Search (`Ctrl+K`):** Full-text search across bots, rooms, and closed threads with `My prompts only` filter and cross-bot jump-to-message.

### 2.3 Chat Thread & Multi-Bot Room Thread
- **Direct Chat Thread:**
  - Header with animated bot avatar, name, role, active runtime/model badge, and right-panel toggle.
  - Message stream supporting rich Markdown (`MarkdownMessage`), GFM tables, syntax-highlighted code blocks, unified diffs with 1-click checkpoint undo (`ToolActionLine`), cited web source chips (`SourceLinksStrip`), and file/CSV/PDF attachment previews.
  - Live 3-dot typing indicator (`Working...` / `Waiting on <Worker>...`) and expandable delegation lines (`Asked <Worker> to ...`).
- **Multi-Bot Room Thread:**
  - Header showing room title, member avatar chips, and `Edit members` action.
  - Messages attributed per bot with avatar + bot name + accent badge.
  - Composer supports `@BotName` mention targeting (click chip or type `@Name`) to route turns to specific participants, or broadcast to the room lead/participants.
  - Sequential multi-bot responses stream live into the shared thread; peer messages are isolated with untrusted delimiters behind the scenes.

### 2.4 Interactive Approval Card (Permissions & One-Tap Choices)
- **Risk-Gated Permission Cards:** Plain-English preview (diffs for file edits, Recycle Bin target for deletes, recipient/subject/body for sends, exact command for sandbox runs), untrusted-taint warning banner when `runs.tainted = 1`, `Approve`, `Edit & Approve` (inline JSON/args editor), and `Deny`.
- **One-Tap Interactive Choice Cards (`ask_user`):**
  - When a bot calls `ask_user({ question, choices, allowCustom })` (`riskCategory: 'question'`), the Approval Card renders the question and lettered one-tap choice buttons (`A`, `B`, `C`, ...).
  - Clicking a choice immediately resolves the approval with `edited_approved` + `{ selectedChoice }` and resumes the bot turn; optional free-text input is offered when `allowCustom` is true.
  - Settled cards collapse into a compact timestamped receipt (`Approved`, `Sent`, `Denied`, `Expired`, or selected choice).

### 2.5 Bot Side Panel (`316px` Collapsible)
Three top-level tabs (**Overview** | **Computer** | **Settings**) with `<` drill-down views:
1. **Overview Tab:** Status pill, quick summary cards for Routines, Memory (`N/200`), Permissions, Model/Runtime, Usage, and Activity Log.
2. **Computer Tab:**
   - Live viewport rendering either loopback **noVNC** iframe (`http://127.0.0.1:<port>/vnc.html`) or live **local Chromium/desktop PNG stream** (`GET /v1/bots/:id/computer/frame`).
   - **"Take Control" / "Release Control"** overlay bar + action buttons: pauses bot automation immediately (`paused_for_human`) so a human can complete logins, MFA, or CAPTCHAs without the bot seeing keystrokes/secrets, then hands control back (`running`).
   - Expandable full-window modal (`Esc` closes) + `Ctrl+.` emergency stop reminder.
3. **Settings Tab (3 Grouped Cards + Drill-Downs):**
   - **This bot:** Name & role, **Instructions** (`SOUL.md` / system instructions), **Memory** (`N/200` notes editor with `preference`/`person`/`fact` categories, pin, provenance badges, edit/delete), **Voice** (enable toggle, Browser Speech vs Local Loopback TTS/STT sidecar, voice selector, test playback), **Chat background** (presets/local upload/dim slider).
   - **Access:** **Permissions** (4 autonomy levels: `read_only`, `ask_first`, `auto_edits`, `full_access`; Chief of Staff toggle; Ask before contacting other bots; exact Command Allowlist; Daily Send Policy & counter; Apply to all chats), **Tools** (App connectors, MCP servers, local services), **Working folder** (`private` vs `custom` host grant), **Sessions** (5 workspace slots + History).
   - **Actions:** **Model** (per-bot Local Runtime + Model picker with live loaded indicators), **Backup model** (automatic fallback model on failure/OOM), **Skills** (Built-in skills + `skills.sh` GitHub installer), **Routines** (create/toggle/delete schedules & webhooks), **Usage** (daily tokens/steps), **Activity Log**, Duplicate bot, Clear conversations, Delete bot.

### 2.6 Settings Modal & First-Run Onboarding
- **Onboarding Wizard (4 steps):** Welcome (`logo.jpg`) -> Local Runtime & Hardware Discovery (auto-probes Ollama, LM Studio, llama.cpp, vLLM, KoboldCpp, LocalAI, custom endpoints) -> Default Model selection -> Create first bot (with optional legacy migration).
- **Settings Modal (2-column rail):**
  1. **Local Runtimes:** Auto-discover button, live runtime status cards (latency, loaded models, endpoint), add/edit/remove custom loopback or SSH-tunneled OpenAI-compatible/native endpoints.
  2. **Connect apps & MCP:** Curated connectors (GitHub, Linear, Gmail) + custom stdio/HTTP MCP servers.
  3. **Bots:** Global defaults for new bots (default autonomy, send limit, working folder).
  4. **Chat background:** Global theme background & dim control.
  5. **Secrets Vault:** DPAPI-encrypted saved logins (metadata-only UI — secrets never displayed to LLM), origin pinning, per-bot grant matrix, 1Password CLI toggle.
  6. **Remote & Pairing (SSH-Only):**
     - **Client Pairing:** Generate 5-minute single-use `XXX-XXX` pairing codes, copy `sanctum mcp` JSON config, view and revoke 30-day paired sessions.
     - **SSH Tunnels:** Configure `ssh -N -L 127.0.0.1:<local>:127.0.0.1:<remote> <user>@<host>` profiles, Connect/Disconnect with live status, copy CLI command. Zero cloud relays.
  7. **Move In:** ChatGPT / Claude / legacy assistant paste-in importer (`provenance: 'imported'`).
  8. **Backup & Restore:** Single-file `.sanctumbak` export/import encrypted with PBKDF2-HMAC-SHA256 (600,000 iterations) + AES-256-GCM (`>= 12`-char passphrase; excludes secrets by default).
  9. **Privacy & Updates:** Offline Mode kill-switch, manual signed update check, factory erase data.

---

## 3. Complete Backend, Data & Tool Parity (`server/`, `shared/`, `skills/`)

### 3.1 Database & Storage Layout (`SANCTUM_DATA_DIR`)
- **Data Root:** `SANCTUM_DATA_DIR` env override, else `%APPDATA%\.sanctum` on Windows / `~/.sanctum` on Linux/macOS.
- **Directory Layout:**
  - `sanctum.db` (+ `-wal`, `-shm`) — SQLite with `journal_mode = WAL`, `foreign_keys = ON`, `busy_timeout = 5000`.
  - `audit.key` (`0600` 32-byte HMAC key), `runtime.json` (`0600` active pipe/HTTP/webhook/token metadata).
  - `bots/<botId>/workspace/` (bot private files) & `bots/<botId>/browser-profile/` (isolated per-bot browser data).
  - `backgrounds/`, `profile/` (Electron `userData`), `logs/`, `install-ledger.jsonl`.
- **SQLite Migrations (`001`–`006`):**
  - `001_initial_schema`: `bots`, `threads`, `thread_participants`, `runs`, `messages`, `approvals`, `bot_memories`, `routines`, `routine_runs`, `secrets`, `bot_secrets`, `integrations`, `bot_integrations`, `bot_skills`, `usage_daily`, `audit_log`, `settings`, `rag_chunks` + `rag_chunks_fts`.
  - `002_v11_tabs_backgrounds_rerun`: `threads` tab columns, `messages.executed_side_effects_json`, `messages.deleted_at`, `messages_fts`.
  - `003_v12_workspace_slots`: `bots.active_workspace_slot`, `threads.workspace_slot` + unique active slot index.
  - `004_v13_superpowers`: `tool_invocations`, `bot_folder_grants`, `file_checkpoints`.
  - `005_v14_settings_chief_skills`: Chief of Staff single-chief partial unique index, `bot_command_allowlist`, `bot_send_usage_daily`, `bot_first_app_use`, `installed_skills`, `delegated_tasks`, `threads.approval_level_snapshot`, `bots.backup_model_id`, `bots.working_folder_*`, `bots.send_*`.
  - `006_v16_parity_runtimes_rooms_pairing_voice`: `local_runtimes`, `pairing_codes`, `paired_sessions`, `ssh_tunnels`, plus `bots.runtime_id`, `bots.voice_enabled`, `bots.voice_provider`, `bots.voice_id`, `bots.voice_tts_url`, `bots.voice_stt_url`.

### 3.2 Universal Local Inference Layer (`packages/core/providers/`)
- **Strict Loopback Enforcement (`assertLoopbackUrl`):** Rejects any URL whose host is not `127.0.0.1`, `localhost`, or `[::1]`. Remote servers are accessed solely by tunneling them onto `127.0.0.1` via SSH.
- **Supported Runtimes:** `ollama` (`:11434`), `lmstudio` (`:1234`), `llamacpp` (`:8080`/`8081`), `vllm` (`:8000`), `koboldcpp` (`:5001`), `localai` (`:8082`), and arbitrary `openai-compatible` loopback endpoints.
- **Auto-Discovery & Live Loaded Detection:** Concurrent non-blocking port probe (`discoverLocalRuntimes`) fingerprints runtime type, fetches available models, and queries live loaded/active model status (`/api/ps` for Ollama, `/api/v0/models` for LM Studio, `/props` for llama.cpp, `/api/v1/model` for KoboldCpp).
- **Dual Tool-Calling Strategy:**
  1. Primary: Native OpenAI `tools` / `tool_calls` streaming (or Ollama `/api/chat` native tool schemas).
  2. Automatic Structured JSON Fallback: When a runtime rejects native `tools` (HTTP 400/422/501) or a quantized model emits tool JSON in prose (` ```json {"tool":...} ``` ` or `<tool_call>...</tool_call>`), `UniversalLocalProvider` retries with prompt-injected tool schemas and extracts structured `ToolCall` objects seamlessly for `ToolCallParser` (2-retry tolerant JSON repair).

### 3.3 Per-Bot Computer, Browser & Local Desktop Runtime
- **Container Isolation (WSL2 Podman/Docker):** Rootless Linux desktop containers per bot with memory/CPU caps (2 GB / 2 vCPU), `EgressProxy` allowlist/Offline kill-switch, and loopback noVNC viewer.
- **Isolated Local Browser (`LocalBrowserRuntime`):** Per-bot persistent user-data directory under `<dataDir>/bots/<botId>/browser-profile`, headless/headed Playwright driver, live PNG frame capture for the Computer Tab, human takeover pause/resume, and blind `fill_secret`.
- **Windows Local Desktop Driver (`LocalDesktopDriver`):** Opt-in Windows screen frame capture (disabled by default; gated by explicit approval) with graceful fallback on headless Linux.

### 3.4 Vault, Pairing & Security Model
- **Trusted Channel Architecture:** Daemon is the sole enforcement point. High-risk mutations (approvals, autonomy changes, secrets, runtimes, SSH tunnels, rooms, MCP/app registration, pairing code creation, session revocation, Offline toggle, Global Stop) require the User-ACL Named Pipe (`\\.\pipe\sanctum-*`) and return `403 trusted_channel_required` over HTTP.
- **5-Minute Pairing & 30-Day Sessions (`PairingManager`):**
  - Single-use 6-char codes (`XXX-XXX`, 5-minute TTL, SHA-256 hashed at rest).
  - Brute-force protection (5 failed attempts -> 15-minute `429 pairing_rate_limited` lockout).
  - Exchanges for a 30-day `sanctum_sess_*` bearer token (stored SHA-256 hashed, revocable anytime).
- **Blind Secrets & Scrubbing:** Windows DPAPI encryption (`WindowsDpapiCipher`), exact origin pinning (`scheme + host + port`), `fill_secret` blind injection, and `SecretScrubber` (raw, URL-encoded, Base64, JSON-escaped) across all DOM reads, tool outputs, messages, and logs.
- **Untrusted Data Tainting:** Web, email, file, MCP, imported, and peer-bot messages are wrapped in `<untrusted_*_content>` delimiters and taint the run (`runs.tainted = 1`), requiring human approval for risky/outbound/memory actions.

### 3.5 Routines, Skills & MCP Server Hosting
- **Routines Engine:** `once`, `daily_weekdays`, `interval_window`, `cron`, `app_event`, and `webhook` (localhost HTTP server bound to `127.0.0.1:<SANCTUM_WEBHOOK_PORT>`, per-routine Bearer token, 256 KiB/1 MiB body guard), Windows AC-only `SetThreadExecutionState` wake-lock, and up to 12-hour missed-run coalesced catch-up.
- **Skills Engine:** Built-in MIT skill packs (`business-workflows`, `data-dashboards`, `pdf-files`, `social-posts`, `verification-checklist`) + GitHub commit-pinned `skills.sh` installer with lazy `read_skill` loading.
- **MCP Server (`sanctum mcp`):** Stdio JSON-RPC 2.0 MCP server enabling external agents to inspect bots/rooms/transcripts/models and dispatch messages via loopback discovery (`SANCTUM_PORT` / `SANCTUM_URL` / `8799`), while strictly withholding human-only approvals, secrets, and destructive mutations.

---

## 4. Cloud Exclusions & SSH-Only Replacements

| Excluded DuskBot Cloud Feature | Sanctum Replacement |
|---|---|
| ChatGPT / Claude / Grok / Gemini / Cursor / Copilot / OpenRouter / xAI / Mistral / Groq / Cerebras / MiniMax cloud providers | `UniversalLocalProvider` + `discoverLocalRuntimes` (Ollama, LM Studio, llama.cpp, vLLM, KoboldCpp, LocalAI, custom loopback) |
| `dusk cloud` / `apps/cloud-service` hosted sandboxes & accounts | Local WSL2/Podman/Docker containers + `LocalBrowserRuntime` + self-hosted headless Linux daemon |
| Cloudflare `link-relay`, `cloudflared` quick tunnels, `inbound-mail`, `composio-broker` | `SshTunnelManager` (`ssh -N -L 127.0.0.1:<local>:127.0.0.1:<remote>`) + `PairingManager` + native local connectors & MCP |
| Telemetry / `experience-relay` / `product-events` / remote update checks | Zero telemetry (`ElectronEgressLock` deny-by-default); manual signed local update verification only |
