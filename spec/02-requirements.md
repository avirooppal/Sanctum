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

### v1.3 Selectable Bot Superpowers *(Superseded by v1.4 REQ-032 – REQ-036)*
- **REQ-029 *(Superseded)*:** Per-bot 11-row Superpowers grid (`Off | Ask | Allow`) and `bot_superpowers` filtering are replaced in v1.4 by **Approval Levels + Working Folder + Tools + Skills + Chief of Staff** (`REQ-032`–`REQ-036`).
- **REQ-030 *(Retained underneath v1.4)*:** Host folder containment (`realpath` + segment `lstat`, blocking `..`/symlinks/junctions/UNC/ADS/system roots), unified diffs + Undo checkpoints, Windows Recycle Bin delete, taint tracking (`<untrusted_*_content>`, `runs.tainted = 1`), SSRF blocks, `robots.txt` + crawl caps, and SearXNG upstream disclosure remain enforced in v1.4.
- **REQ-031 *(Retained underneath v1.4)*:** Hardened agent loop (schema validation, `10/16/24` step caps, run/tool timeouts, 2x loop breaker, fail-fast infra errors, immediate Stop), compact expandable `ToolActionLine`s, `SourceLinksStrip` citations, and live noVNC takeover remain enforced in v1.4.

### v1.4 Bot Settings Model, Approval Levels, Skills.sh & Chief of Staff
- **REQ-032 (Grouped Bot Panel Settings & Removal of Superpowers):** Remove the Superpowers screen, its `Off | Ask | Allow` rows, the `"N enabled"` summary, and the Superpowers section in `CreateBotModal`. Organize `Right Bot Panel > Settings` in exact order: *(Voice chat group hidden until local voice `LAT-004` is built; Slack & Phone excluded)*; **This bot:** `Name and role`, `Instructions`, `What it remembers`, `Skills`, `Sessions` (bot's 5 slots & History), `Chat background`; **Access:** `Tools`, `Permissions`, `Working folder`, `Backup model` (optional local fallback model if primary fails, `Off` by default); **Actions:** `Remove chief of staff` (chief only), `Duplicate bot`, `Delete all conversations`, `Delete bot`. Keep `Overview` (incl. primary `Model & Usage`) and `Computer` tabs unchanged. Global defaults for new bots live in `Settings > Bots`.
- **REQ-033 (Approval Levels, Command Allowlist & Daily Send Policy):** Each bot has an approval level: `read_only` (`Read-only`), `ask_first` (`Ask first`, default), `auto_edits` (`Auto-accept edits`), or `full_access` (`Full access`, requires plain-words confirmation; acts without asking inside the bot's sandbox and working folder). Existing chats keep the level they started with until `"Apply to every chat"` is clicked. Hard Always-Ask floor at every level: deleting, missing sign-ins/CAPTCHAs, real questions, and first use of a new app. **Command allowlist** holds exact sandbox-only commands (no wildcards; add/edit/remove) that skip approval in `Ask first`. **Sending in my name** (`emails, messages, posts`, only for connected apps): `never` | `ask_each_time` *(default)* | `daily_limit` (with configurable daily cap and `"N of M used today"` counter). **"Ask before contacting other bots"** toggle (on by default).
- **REQ-034 (Working Folder, Tools & Local Services):** **Working folder** is either `Private` (the bot's own folder, default) or one user-chosen folder; nothing outside it is reachable (including via links); edits show diffs with Undo. **Tools** lists connected Apps & MCP servers with per-bot on/off toggles plus a Local Services status list (`Web search`, `Web reading`, `Sandbox`) showing `Ready` or `Unavailable` with a 1-line fix/Start action (no per-tool `Off | Ask | Allow` grid). Web and sandbox actions follow the bot's approval level and global Offline Mode.
- **REQ-035 (Built-in & `skills.sh` Skills Installer):** `Skills` has two groups: **Built in** (RAG, OCR, Speech-to-Text, Plan Mode) and **Added** (from `skills.sh` or pasted `owner/repo` / GitHub URL). Network fetch is clearly labeled `"Uses internet"`, runs only on user click, and is disabled in Offline Mode. Fetched directly from GitHub in Sanctum's own code pinned to an exact commit SHA (never `npx skills`). Preview before install shows `SKILL.md`, any scripts, detected license (warns if no OSI-approved license), and commit SHA. No auto-updates; `"Check for updates"` shows a diff. Per-bot enable cap: **max 5 skills**; prompt receives only each skill's name + description, loading full `SKILL.md` lazily on use; token cost measured on default model. Skills are untrusted: they cannot change approval levels, folders, or settings, and scripts run only in the sandbox under normal approval rules.
- **REQ-036 (Chief of Staff):** Optional, max one per workspace, pinned at the top of the contact list with a small badge. Toggle explains what changes and moves the badge if another bot holds it. Front-door coordinator: routes requests to fitting worker bots, tracks in-flight tasks, follows up on stalled work, checks results, and surfaces only decisions and blockers; if no bot fits, offers to create one (always requires user approval). Chief tools are **delegation-only** (`list_bots`, `delegate_task`, `check_task_status`, `read_task_result`, `propose_new_bot` — zero file/command/web tools). Workers keep their own approval level, working folder, and memory (chief cannot change them or read other bots' memory); worker approvals reach the user labeled with the worker bot's name. Local-model limits: 1 level of delegation, max 5 tasks per request, 1 active worker at a time on baseline tier (serialized by inference scheduler), timeouts, loop detection; worker replies are untrusted data (`<untrusted_bot_message_content>`). Delegations appear in chat as compact expandable lines (`"Asked Poh to ..."`) and typing indicator shows who it is waiting on.

---

## 3. Later Requirements (v1.1 / v1.2)

- **LAT-001 (Multi-Bot Rooms — v1.1):** Shared threads where bots hand work via `@BotName` / `handoff(botId, summary)`. Hard limits: **max 8 bot turns** per user message, **max 2 consecutive ping-pong handoffs** between the same pair, **1 active bot turn at a time**; hitting a limit or approval pauses for user (`Continue (+4)` / `Stop`). Schema reserved in [04-data-model.md](./04-data-model.md).
- **LAT-002 (Remaining 10 App Connectors — v1.1):** Notion, Stripe, Airtable, Todoist, Trello, ClickUp, HubSpot, Jira, Shopify, Cloudflare (personal API tokens or local loopback OAuth PKCE; <= 4–6 curated tools each).
- **LAT-003 (Additional Importers — v1.1):** File/folder importers for OpenClaw, Hermes Agent, and Grok bot (`provenance = 'imported'`, zero auto-permissions).
- **LAT-004 (Local Per-Bot Voice — v1.1):** Local-only TTS/STT voice profiles per bot.
- **LAT-005 (Ecosystem & MCP Server — v1.2):** Composio integration; reuse existing user MCP configs/skills; expose Sanctum Desktop as a localhost MCP server; optional A2UI rich replies.
- **LAT-006 ("Approve for me" AI Auto-Approver — Later):** Intentionally omitted in v1.4 so a local model never approves its own risky steps.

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
