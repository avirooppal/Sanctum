# Sanctum Desktop — Requirements (`02-requirements.md`)

Single source of truth for functional requirements, hardware tiers, MVP vs. Later scope, and non-goals.
Visual design is governed exclusively by `./spec/06-ui-design.md`. Security rules live in [05-security-privacy.md](./05-security-privacy.md); module interfaces in [03-architecture.md](./03-architecture.md); storage schemas and caps in [04-data-model.md](./04-data-model.md).

---

## 1. Platform & Hardware Tiers

- **OS:** Windows 10 (22H2+) and Windows 11, including **Home** editions (WSL2 required for bot computers; no Hyper-V Pro dependency).

| Tier | Hardware | Default Model Class | Concurrency Limits |
|---|---|---|---|
| **Minimum** *(baseline target)* | 16 GB RAM, 4+ core CPU / iGPU (e.g., i5-1334U, no dGPU), 30 GB free SSD | 3B–4B tool model (e.g., `qwen3:4b`); 7B–8B optional when container paused | **1** active LLM inference (others queued); **1** running bot container (2 GB RAM, 2 vCPU cap) |
| **Recommended** | 32 GB RAM, 12–16 GB+ VRAM GPU, 60 GB free SSD | 14B–20B tool model (e.g., `qwen2.5:14b`) | **1–2** concurrent inferences; up to **3** running bot containers |

- **RAM Pressure Guard:** When host RAM usage exceeds **80%**, unload idle LLM (`keep_alive: 2m`) before starting a container, and pause idle containers (>10 min inactive) before loading a >5 GB model.

---

## 2. MVP Requirements (v1.0 — Numbered & Testable)

### Bots & Chat
- **REQ-001 (Bots as Contacts):** User can create, edit, and delete bots via UI or natural language ("Make Nova, who tracks competitor prices") with name, job, instructions, skills, model, and autonomy level.
- **REQ-002 (Model Switching Persistence):** Switching a bot's model preserves 100% of its chat history, files, memories, routines, and permissions.
- **REQ-003 (Contact States):** Each bot contact accurately reflects live state: `idle`, `working`, `needs you`, `failed`, or `offline`.
- **REQ-004 (Rich Chat & Layout):** Layout follows `./spec/06-ui-design.md` (left contact list, center chat, collapsible right bot panel with 8 tabs: `Computer`, `Routines`, `Memory`, `Permissions`, `Instructions`, `Skills`, `Model`, `Usage`). Chat renders Markdown tables, code blocks, file cards/diffs, inline approval cards, and live step progress.
- **REQ-005 (Local Model Interface):** Single provider interface ([03-architecture.md](./03-architecture.md#2-core-modules--interfaces)) supports Ollama, LM Studio (auto-detected on localhost), and any loopback OpenAI-compatible URL. Non-loopback URLs are rejected.
- **REQ-006 (Local-Model Reliability):** Harness probes capabilities (`/api/show` or equivalent), caps active tools to **<= 10 per turn**, retries transient HTTP/503 or malformed JSON tool calls up to **2 times** with schema hints, enforces tier step limits (**10** minimal / **16** standard / **24** full), breaks loops after **2 identical consecutive calls**, and asks the user when stuck.

### Own Computer
- **REQ-007 (Per-Bot Container):** Each bot owns a rootless Linux container on WSL2 (Podman preferred, Docker supported) with persistent `/home/bot` volume, browser (Playwright DOM-first; vision fallback only if model passes vision probe), and lightweight desktop. Containers start on demand and auto-stop after 10 min idle.
- **REQ-008 (Live View & Human Takeover):** Right-panel `Computer` tab streams the bot's desktop/browser over localhost noVNC/WebSockets. Clicking **Take Over** (or interacting with the viewport) immediately pauses the bot loop until the user clicks **Hand Back**; bot resumes from the updated screen/DOM state.

### Routines
- **REQ-009 (Routine Triggers):** Support `once`, `daily_weekdays`, `interval_window` (every N min/hr inside a start–end window), `cron`, `app_event`, and localhost `webhook`. Routines can be created via chat and viewed/edited/toggled/deleted in the `Routines` tab.
- **REQ-010 (Sleep, Wake & Catch-Up):**
  - Opt-in per-routine **Keep Awake** acquires Windows `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)` 5 min before due time **only on AC power** (never on battery; never wakes powered-off PC).
  - On wake/startup, missed runs within the routine's catch-up limit (default **12 hours**) coalesce to **at most 1** `[Catch-up]` execution; older missed runs log `skipped_missed`.
  - If a routine hits an approval gate while unattended, it pauses (`needs you`), shows an approval card + overlay, and auto-cancels after **24 hours** if unanswered.

### Approvals, Memory, Secrets & Apps
- **REQ-011 (Approvals):** Risky steps and questions arrive as inline one-tap cards (`Approve` / `Edit` / `Cancel` or `Send` / `Edit` / `Cancel`) governed by the autonomy matrix and "Send in my name" toggle in [05-security-privacy.md](./05-security-privacy.md#2-autonomy--risk-matrix).
- **REQ-012 (Per-Bot Memory):** Bots save notes (`preference`, `person`, `fact`) within caps in [04-data-model.md](./04-data-model.md#3-caps--retention). User can read, add, edit, and delete every note in the `Memory` tab. Prompt injection into LLM is capped at **<= 1,500 tokens**.
- **REQ-013 (Secrets & Blind Autofill):** User saves domain/app logins once in DPAPI-backed vault (optional 1Password via local `op` CLI). Model receives opaque handles only and invokes `fill_secret`; secret values never appear in prompts, chats, logs, DOM dumps, or screenshots ([05-security-privacy.md](./05-security-privacy.md#3-secrets--blind-autofill)).
- **REQ-014 (Apps & MCP — MVP):** Support arbitrary opt-in MCP servers (stdio + Streamable HTTP/SSE URL) plus 3 built-in connectors: **GitHub** (PAT), **Linear** (API key), and **Gmail** (IMAP/SMTP app password). Each built-in connector exposes **<= 4–6 curated tools** and is enabled per bot.

### Onboarding, Status, Control, Migration & Backup
- **REQ-015 (First-Run Onboarding):** Detects CPU/RAM/GPU/VRAM and WSL2/Podman/Docker, guides installing/connecting Ollama or LM Studio, recommends a fitting model (e.g., `qwen3:4b` on 16 GB CPU), and creates the first bot.
- **REQ-016 (Move In — MVP):** Paste-in importer for ChatGPT and Claude using one copyable export prompt; deterministically parses structured output and previews editable instructions + memories before bot creation (`provenance = 'imported'`, zero auto-permissions).
- **REQ-017 (Glanceable Status & Global Stop):** Always-on-top frameless top-center status overlay + Windows tray icon show active bots and `needs you` alerts across other apps, clicking through to the bot/card. Global hotkey (default `Ctrl+Alt+S`, customizable) aborts all active LLM runs and pauses containers within **< 500 ms**, logging `user_global_stop`.
- **REQ-018 (Activity Log & Usage):** Every tool call, approval, egress domain, and stop event is recorded per bot in a human-readable Activity Log (backed by HMAC-chained audit log) and summarized in the `Usage` tab (tokens, runs, tool calls, container minutes).
- **REQ-019 (Encrypted Backup & Restore):** Export/restore all app state (SQLite DB + bot `/home/bot` user files; secrets opt-in, off by default; container OS images excluded) into one `.sanctumbak` file protected by a password of **>= 12 characters** ([05-security-privacy.md](./05-security-privacy.md#6-cryptography-backup--updates)).
- **REQ-020 (Sanctum Carry-Over & Migration):** Carry over Sanctum's local hybrid RAG/Document Vault, offline OCR/STT sidecars, sandboxed file/diff viewer, checkpoints, Plan mode, egress firewall + Offline kill-switch, and 40-task local-model eval suite. On first run, offer non-destructive one-time copy-import from `%APPDATA%\Sanctum\` into a default **"Sanctum"** bot (resetting permissions to `Auto read-only`).
- **REQ-021 (Installer, Updates & Offline Testing):** Per-user NSIS installer (no Admin/UAC); user-session daemon on Windows Startup; manual-only signed updates; full automated unit/integration/E2E test suite runs offline using `MockModelProvider` and `MockContainerRuntime`.

### v1.1 UX & Messaging Upgrades
- **REQ-022 (Unified Top Header):** Remove redundant OS `"Sanctum Desktop"` titlebar chrome (`titleBarStyle: 'hidden'` + native window controls overlay) and lift the `"Sanctum"` brand row to the top edge with zero empty gap.
- **REQ-023 (Animated Bot Avatars & Removing Default "Sanctum" Bot):** Remove the hardcoded default `"Sanctum"` bot. Bots use animated avatars from `./design-inspirations/avatars/` selectable when creating or editing a bot. Animations pause when off-screen or window-hidden and render a still first frame when `prefers-reduced-motion: reduce` is enabled. If an existing `"Sanctum"` bot has chats or memories, offer a safe transfer flow to move them to another bot before removal.
- **REQ-024 (Immediate Typing Indicator):** Immediately after the user sends a prompt, display an inline typing-style bot indicator in the chat stream until tokens or a reply arrive.
- **REQ-025 (Edit, Delete & Safe Rerun):** Users can edit and delete bots, chat tabs, and their own messages. Every delete requires confirmation clearly stating what will be lost. Editing a user message offers to rerun from that point; editing or rerunning NEVER repeats an external side-effect action already executed in the superseded branch (e.g., sent email, external write, buy, delete, publish, shell exec) without explicit user approval.
- **REQ-026 (Per-Bot Workspace Slots & Chat History):** Each bot provides **5 persistent conversation slots (`1`–`5`)** anchored below the bot header pill (replacing the horizontal tab strip), plus a compact **History** button beside the indicator (`+` removed). Active slot renders a flat filled rounded square in `--bot-accent`; used slots show bright numbers, empty slots dim numbers; background working slots pulse gently, and `unread reply` vs `needs you` states use distinct shapes (`circle` vs `diamond`) in addition to semantic color. Click/scroll/`Ctrl+1..5` switches slots (clicking an empty slot starts a new chat); right-click or `Shift+F10` supports Rename, Clear slot (moves chat to History), and Delete (confirmation required). When all 5 slots are used, opening a chat from History or `Ctrl+K` Search prompts which slot to replace without deleting any chat. Per-slot draft & scroll position persist in-session; active slot persists per bot across restarts. Existing users with `>5` open tabs retain the 5 most recent in slots `1`–`5` with excess chats moved non-destructively to History. Each slot has an independent conversation while sharing per-bot memory.
- **REQ-027 (Custom Chat Backgrounds):** Global default background plus optional per-bot override, choosing from calm local presets or a locally stored user image (`%APPDATA%\SanctumDesktop\backgrounds/`), with live preview, dim/scrim control (preserving WCAG AA >= 4.5:1 readability in Light & Dark), and Reset.
- **REQ-028 (Universal Local Search — `Ctrl+K`):** Single local FTS5 search modal across all bots covering both user prompts and bot replies, with a `"My prompts only"` filter. Results show bot, tab, date, and highlighted match; clicking jumps directly to that bot, tab, and message. Deleted messages, tabs, and bots never appear.

### v1.3 Selectable Bot Superpowers & Agent Execution
- **REQ-029 (Selectable Per-Bot Superpowers — All Off by Default):** Each bot has 11 configurable superpowers, all **`Off`** by default: (1) `read_files`, (2) `write_files` (create/edit), (3) `delete_files` (Recycle Bin only; max `Ask`), (4) `run_commands` (bot Linux sandbox container only), (5) `web_search` (local SearXNG), (6) `web_read` (local Firecrawl `apps/local` on `127.0.0.1` with `FIRECRAWL_CLOUD=off`), (7) `browser_control` (with human takeover), (8) `documents` (local PDF/notes RAG search), (9) `memory`, (10) `routines`, and (11) `apps_mcp` (per-app toggles; external sending max `Ask`). Each power uses `Off | Ask | Allow` (`Delete files` and external `Send` capped at `Ask`). Only tools whose power is switched on (`Ask` or `Allow`) are exposed to the model per turn, enforced strictly in the daemon backend. Unavailable runtime dependencies show cleanly as **Unavailable** with reason and degrade without crashing.
- **REQ-030 (Host Folder Sandbox, Diffs, Undo Checkpoints & Uninterrupted Safety):** File powers (`read_files`, `write_files`, `delete_files`, `documents`) operate strictly inside user-picked folders per bot (blocking relative `..`, drive/UNC escapes, symlinks, and NTFS junctions via canonical `realpath` verification). Edits produce unified diffs + `CheckpointStore` snapshots with 1-click Undo rewind. Deletes move files to Windows Recycle Bin and always ask approval. Web pages and files set `runs.tainted = 1`, wrap output in `<untrusted_*_content>`, never grant powers or override instructions, block SSRF (`localhost`, RFC1918, metadata IPs, DNS rebinding), and respect `robots.txt` + crawl limits (`limit <= 20`, `depth <= 3`). SearXNG search UI clearly discloses that web search queries still reach upstream search engines.
- **REQ-031 (Agent Execution Loop & Chat Tool UX):** Hardened plan -> tool -> check result -> continue loop with schema validation, step caps (`10/16/24`), wall-clock run/tool timeouts, immediate `Stop` at any step, strict refusal to claim action success without a valid tool result, compact expandable in-chat tool-use rows (summary, args, scrubbed output, diffs + Undo, approvals), and clickable/copyable source citation links on web answers. Superpowers editor appears in both Bot Creation (collapsible section) and Right Bot Panel (`Settings -> Superpowers`).

---

## 3. Later Requirements (v1.1 / v1.2)

- **LAT-001 (Multi-Bot Rooms — v1.1):** Shared threads where bots hand work via `@BotName` / `handoff(botId, summary)`. Hard limits: **max 8 bot turns** per user message, **max 2 consecutive ping-pong handoffs** between the same pair, **1 active bot turn at a time**; hitting a limit or approval pauses for user (`Continue (+4)` / `Stop`). Schema reserved in [04-data-model.md](./04-data-model.md).
- **LAT-002 (Remaining 10 App Connectors — v1.1):** Notion, Stripe, Airtable, Todoist, Trello, ClickUp, HubSpot, Jira, Shopify, Cloudflare (personal API tokens or local loopback OAuth PKCE; <= 4–6 curated tools each).
- **LAT-003 (Additional Importers — v1.1):** File/folder importers for OpenClaw, Hermes Agent, and Grok bot (`provenance = 'imported'`, zero auto-permissions).
- **LAT-004 (Local Per-Bot Voice — v1.1):** Local-only TTS/STT voice profiles per bot.
- **LAT-005 (Ecosystem & MCP Server — v1.2):** Composio integration; reuse existing user MCP configs/skills; expose Sanctum Desktop as a localhost MCP server; optional A2UI rich replies.

---

## 4. Non-Goals (Out of Scope)

- Cloud LLM providers, hosted accounts, telemetry, or automatic background update checks.
- Mobile/phone app, cloud hosting, remote servers, relays, or public tunnels (webhooks stay localhost-only unless user explicitly exposes them).
- Bots controlling the user's real Windows desktop, host mouse/keyboard, or arbitrary host files.
- Sanctum's legacy Instagram Feed Pane (`FeedPaneController.cs`) and Jan developer-dashboard chrome.

---

## 5. Unresolved Items & Assumptions Used

| Item | Assumption Used |
|---|---|
| Default global Stop keybinding conflict with other Windows apps | Default `Ctrl+Alt+S`, customizable in Settings with conflict warning if OS registration fails. |
| Exact container base image size for WSL2 Linux desktop + Chromium | Assumed ~1.2–1.8 GB compressed image (Alpine/Debian + Xvfb + Fluxbox/Openbox + Chromium + Playwright + x11vnc/websockify), pulled once during onboarding with user consent. |
| 1Password CLI (`op`) desktop biometric unlock on Windows Home | Assumed optional; only invoked when user enables 1Password and explicitly approves `op` execution. |
