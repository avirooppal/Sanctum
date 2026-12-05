# Sanctum Desktop — Implementation Plan (`07-implementation-plan.md`)

Vertical-slice execution plan for MVP (`v1.0`). Every ticket is sized for one fresh agent session, strictly separates backend from frontend, and puts the 3 riskiest unknowns first (`T-02` local model tool calling, `T-03` WSL2 per-bot computer on Windows Home, `T-04` blind secret filling).

---

## 1. Dependency Order & Parallelism

```text
Wave 0:  T-01 (Scaffold + Mocks + Boundaries)
           |
           +-----------------------+
           v                       v
Wave 1:  T-02 (Models & Harness)  T-03 (WSL2 Computer & Egress)   [PARALLEL — Risk #1 & #2]
           |                       |
           +-------+-------+-------+-------+
           v       v       v               v
Wave 2:  T-04    T-05    T-07            T-08                      [PARALLEL — Risk #3 + Routines + Import/Backup + Core UI]
       (Secrets)(Routines)(Import/Bak) (Electron + Chat UI)
           |       |       |               |
           v       |       |               |
Wave 3:  T-06      |       |               |                       [MCP + Apps + Sanctum Carry-Over]
           |       |       |               |
           +-------+-------+-------+-------+
                   v               v
Wave 4:          T-09            T-10                              [PARALLEL — Bot Panel UI + Onboarding/Settings/Installer]
```

---

## 2. Requirement Traceability Matrix

| Req ID | Backend Ticket(s) | Frontend Ticket(s) | Notes |
|---|---|---|---|
| `REQ-001` Bots as contacts | `T-02` | `T-08` | Bot CRUD + natural-language creation |
| `REQ-002` Model switch persistence | `T-02` | `T-09` | Keeps chats, files, memories, routines |
| `REQ-003` Contact states | `T-02` | `T-08` | `idle`, `working`, `needs_you`, `failed`, `offline` |
| `REQ-004` Rich chat & 8-section panel | `T-02` | `T-08`, `T-09` | Tables, code, files, diffs, 3-pill + drill-down panel |
| `REQ-005` Local model interface | `T-02` | `T-09`, `T-10` | Ollama, LM Studio, loopback OpenAI only |
| `REQ-006` Local-model reliability | `T-02` | `T-08` | <=10 tools, 2 retries, 10/16/24 steps, 2x loop breaker |
| `REQ-007` Per-bot WSL2 container | `T-03` | `T-09` | Podman/Docker, rootless, 2 GB/2 vCPU, 10m idle stop |
| `REQ-008` Live view & Take Control | `T-03` | `T-09` | noVNC stream, auto-pause on takeover, Hand Back |
| `REQ-009` Routine triggers | `T-05` | `T-09` | Once, weekdays, window, cron, event, localhost webhook |
| `REQ-010` Sleep, wake-lock & catch-up | `T-05` | `T-09` | AC-only wake-lock, 12h coalesced catch-up, 24h expiry |
| `REQ-011` Inline approval cards | `T-02` | `T-08` | 4 autonomy levels, Always-Ask floor, Send-as-user |
| `REQ-012` Per-bot memory | `T-02` | `T-09` | 200 notes, 500 chars, <=1,500 tokens injected, CRUD |
| `REQ-013` Secrets & blind autofill | `T-04` | `T-10` | DPAPI, origin-pinned `fill_secret`, redaction, 1Password |
| `REQ-014` Apps & MCP (MVP) | `T-06` | `T-10` | stdio+URL MCP + GitHub, Linear, Gmail (<=4–6 tools each) |
| `REQ-015` First-run onboarding | `T-02`, `T-03` | `T-10` | Hardware check, Ollama/LM Studio, model pick, first bot |
| `REQ-016` Move in (ChatGPT/Claude) | `T-07` | `T-10` | Copyable export prompt, deterministic parser, preview |
| `REQ-017` Overlay, tray & Global Stop | `T-02`, `T-03` | `T-08` | Top-center pill, tray, `Ctrl+Alt+S` < 500 ms |
| `REQ-018` Activity log & Usage | `T-02` | `T-09` | HMAC `audit.jsonl`, human Activity Log, Usage tab |
| `REQ-019` Encrypted backup/restore | `T-07` | `T-10` | `.sanctumbak`, >=12-char password, secrets opt-in |
| `REQ-020` Sanctum carry-over & migration | `T-06` | `T-10` | RAG, OCR/STT, Plan, checkpoints, 40-task eval, migration |
| `REQ-021` Installer, updates & offline CI | `T-01`, `T-07` | `T-10` | Per-user NSIS, manual signed updates, Mock CI |
| `LAT-001`–`LAT-005` | Deferred (`v1.1`/`v1.2`) | Deferred | Rooms schema reserved in `T-01`/`T-02`; UI in `v1.1` |

---

## 3. Tickets

### `T-01` — Monorepo Scaffolding, Boundary Lint, SQLite Schema & Deterministic Mocks *(Backend/Infra)*
- **Blockers:** None
- **Read first:** `spec/02-requirements.md`, `spec/03-architecture.md`, `spec/04-data-model.md`
- **Scope:** Initialize workspace layout (`packages/contracts`, `packages/core`, `apps/daemon`, `apps/desktop`, `container/bot-image`, `tests/`), strict TypeScript, ESLint + automated layer-boundary check (`ui -> contracts -> services -> adapters`), Vitest runner, SQLite WAL database + migration runner implementing all tables/indices in `04-data-model.md`, and deterministic `MockModelProvider` + `MockContainerRuntime`.
- **Acceptance Criteria:**
  1. `npm run typecheck` exits `0`.
  2. `npm run lint` (including boundary violation test fixture) exits `0` and fails when a test import violates layer direction.
  3. `npm test` runs SQLite schema migration + `MockModelProvider` + `MockContainerRuntime` smoke tests offline (no GPU/WSL2) and exits `0`.

### `T-02` — Local Model Providers, Tool-Call Reliability, Agent Harness & Protocol v1 Daemon *(Backend — Risk #1)*
- **Blockers:** `T-01` | **Parallel with:** `T-03`
- **Read first:** `spec/02-requirements.md`, `spec/03-architecture.md`, `spec/04-data-model.md`, `spec/05-security-privacy.md`, `spec/01-sanctum-audit.md`
- **Scope:** Implement `ModelProvider` (Ollama `/api/show` + `/api/ps`, LM Studio auto-detect, loopback-only OpenAI, RAM-aware `num_ctx`, >80% RAM unload), `AgentHarness` (bot/thread/message CRUD, model switching preserving history/memory/files, serialized 1-inference queue, `ToolCallParser` JSON repair, <=10 active tools, 2 retries, 10/16/24 step caps, 2x loop breaker, delimiter wrapping + persistent `runs.tainted`, 4-level autonomy + Always-Ask floor + separate `allow_send_as_user` + call-bound single-use approvals, per-bot `bot_memories` with 200-note/500-char/1,500-token caps, HMAC `audit.jsonl`, `usage_daily`), and `apps/daemon` exposing User-ACL Named Pipe + `127.0.0.1` HTTP/SSE (`?after=<seq>`, `idempotencyKey`, `POST /v1/control/stop-all`).
- **Acceptance Criteria:**
  1. `npm test -- tests/integration/harness.test.ts` proves: non-loopback provider URL rejected; malformed tool JSON repaired in <=2 retries; 2x identical call breaks loop; tainted run forces approval even on `full_access`; HTTP bearer returns `403 trusted_channel_required` for high-risk approvals while Named Pipe succeeds; `stop-all` aborts active run in `< 500 ms`; `audit.jsonl` HMAC chain verifies.
  2. Manual/optional live check: `npm run test:live-ollama` runs a 2-step tool call on local `qwen3:4b` (skipped in CI when Ollama absent).

### `T-03` — Per-Bot WSL2 Container Runtime, Local Egress Proxy & Human Takeover *(Backend — Risk #2)*
- **Blockers:** `T-01` | **Parallel with:** `T-02`
- **Read first:** `spec/02-requirements.md`, `spec/03-architecture.md`, `spec/05-security-privacy.md`
- **Scope:** Author `container/bot-image/Dockerfile` (rootless Linux + Xvfb + Openbox + Chromium + Playwright + x11vnc/websockify), implement `PodmanWslRuntime` (preferred) & `DockerWslRuntime` (on-demand start, 10-min idle auto-stop, 2 GB RAM / 2 vCPU / 128 PID caps, zero host mounts, persistent `/home/bot` volume, DOM-first Playwright bridge, `pauseForHuman` / `resumeFromHuman`, `freezeAll`), and host `EgressProxy` enforcing `browser_policy.ts` (blocks `127.0.0.1`, RFC1918, `169.254.169.254`, DNS rebinding, Offline kill-switch, redacted `egress_ledger.jsonl`).
- **Acceptance Criteria:**
  1. `npm test -- tests/integration/egress_and_container.test.ts` passes offline using `MockContainerRuntime`, proving SSRF/private-IP/Offline blocks, `egress_ledger.jsonl` redaction, and pause-on-takeover state transitions.
  2. Manual Windows 11 Home check: `npm run verify:container` boots 1 bot container on WSL2, loads an allowed page via egress proxy, blocks `http://127.0.0.1:11434`, serves localhost noVNC, and enforces 2 GB memory cap.

### `T-04` — DPAPI Secrets Vault, Blind `fill_secret` & Leak Scrubbing *(Backend — Risk #3)*
- **Blockers:** `T-02`, `T-03` | **Parallel with:** `T-05`, `T-07`, `T-08`
- **Read first:** `spec/02-requirements.md`, `spec/04-data-model.md`, `spec/05-security-privacy.md`
- **Scope:** Implement DPAPI `SecretsVault` (`secrets` + `bot_secret_grants`, origin-pinning, optional local `op` CLI), `fill_secret(secretId, selector)` Playwright injection, secret scrubber (raw + URL-encoded + Base64 redaction across DOM dumps, tool outputs, messages, logs), and password-input DOM masking before screenshot capture.
- **Acceptance Criteria:**
  1. `npm test -- tests/integration/secrets_canary.test.ts` injects a canary secret via `fill_secret`, attempts wrong-origin autofill (must deny), attempts ungranted bot access (must deny), and asserts the canary string (raw/URL/Base64) appears **0 times** in prompts, SQLite `messages`, `audit.jsonl`, tool outputs, and masked screenshots.

### `T-05` — Routines Engine (Schedules, AC Wake-Lock, 12h Catch-Up & Local Webhooks) *(Backend)*
- **Blockers:** `T-02` | **Parallel with:** `T-04`, `T-07`, `T-08`
- **Read first:** `spec/02-requirements.md`, `spec/03-architecture.md`, `spec/04-data-model.md`
- **Scope:** Implement `RoutineEngine` supporting `once`, `daily_weekdays`, `interval_window`, `cron`, `app_event`, and `127.0.0.1` bearer-token `webhook`; Windows AC-only `SetThreadExecutionState` 5 min before due run; wake/startup coalesced catch-up (<=12h runs once tagged `[Catch-up]`, >12h logs `skipped_missed`); 24h unattended approval auto-cancel; and chat tool `create_routine`.
- **Acceptance Criteria:**
  1. `npm test -- tests/integration/routines.test.ts` uses fake clock to prove all 6 trigger types, 12h coalesced catch-up vs. `skipped_missed`, AC-only wake-lock guard (skipped on battery), and 24h approval expiry.

### `T-06` — Opt-In MCP Client, Curated Apps (GitHub, Linear, Gmail) & Sanctum Carry-Over *(Backend)*
- **Blockers:** `T-02`, `T-04` | **Parallel with:** `T-05`, `T-07`, `T-08`
- **Read first:** `spec/01-sanctum-audit.md`, `spec/02-requirements.md`, `spec/04-data-model.md`, `spec/05-security-privacy.md`
- **Scope:** Implement stdio + Streamable HTTP/SSE MCP client manager (per-bot opt-in, Job Object supervision), 3 built-in connectors using `SecretsVault` — **GitHub** (PAT), **Linear** (API key), **Gmail** (IMAP/SMTP app password) with <=4–6 curated tools each — plus carried-over Sanctum RAG/Document Vault, offline OCR/STT sidecar adapters, Plan mode, file checkpoints/diffs, non-destructive `%APPDATA%\Sanctum\` migrator, and the 40-task local-model eval harness.
- **Acceptance Criteria:**
  1. `npm test -- tests/integration/connectors_and_migration.test.ts` proves per-bot opt-in enforcement, <=6 tools per built-in app, local mock MCP stdio+HTTP calls, RAG retrieval, checkpoint diff/rewind, and non-destructive migration from a fixture `%APPDATA%\Sanctum\` folder (source untouched, permissions reset to `auto_read_only`).
  2. `npm run eval:mock` runs the 40-task eval suite against `MockModelProvider` and exits `0`.

### `T-07` — ChatGPT/Claude Importer, Encrypted `.sanctumbak` Backup/Restore & Manual Signed Updater *(Backend)*
- **Blockers:** `T-02` | **Parallel with:** `T-04`, `T-05`, `T-08`
- **Read first:** `spec/02-requirements.md`, `spec/04-data-model.md`, `spec/05-security-privacy.md`
- **Scope:** Implement copyable ChatGPT/Claude export prompt + deterministic parser (`provenance = 'imported'`, zero auto-permissions), `.sanctumbak` exporter/restorer (`>=12`-char password enforced, PBKDF2/scrypt + AES-256-GCM, SQLite `VACUUM INTO` + `bots/*/files/`, secrets excluded by default with opt-in flag), and manual-only `UpdateVerifier` (pinned signature + SHA-256 + strict SemVer upgrade).
- **Acceptance Criteria:**
  1. `npm test -- tests/integration/import_backup_update.test.ts` proves: ChatGPT/Claude paste parses into bot instructions + memories with zero permissions; `<12`-char backup password rejected; round-trip backup/restore into clean data dir restores bots/chats/memories/files (and excludes secrets by default); tampered or downgrade update manifests rejected.

### `T-08` — Electron Shell, Design Tokens, Contact List, Core Chat, Overlay & Global Stop *(Frontend)*
- **Blockers:** `T-02` | **Parallel with:** `T-04`, `T-05`, `T-07`
- **Read first:** `spec/02-requirements.md`, `spec/03-architecture.md`, `spec/06-ui-design.md`, `design-preview/index.html`
- **Reference images:** `design-inspirations/app-dark.webp`, `chat-echo.webp`, `chat-quill.webp`, `panel-overview.webp`, `logo.jpg`
- **Scope:** Build Electron Main + sandboxed Preload (Named Pipe IPC, `session.webRequest` deny-by-default egress lock, Windows tray icon, frameless always-on-top top-center Glanceable Overlay pill, `globalShortcut` `Ctrl+Alt+S` Global Stop), Vite + React + TS renderer with locally bundled `Inter` & `JetBrains Mono` + Light/Dark/System tokens (`06-ui-design.md`), Left Contact Sidebar (all 5 states + `logo.jpg` on `Sanctum`), Center Chat (floating bot pill, user/bot bubbles, tables, code, file/diff cards, inline one-tap approval & `A/B/C/D` choice cards, floating composer), keyboard nav, and reduced-motion support.
- **Acceptance Criteria:**
  1. `npm run test:e2e -- tests/e2e/core_chat.spec.ts` (Playwright Electron offline against `MockModelProvider`) proves: Light/Dark switch, create bot, send message, render table/code/file card, tap inline approval card over Named Pipe, trigger Global Stop `< 500 ms`, verify 0 outbound non-localhost requests in `session.webRequest`.
  2. Visual check against `design-preview/index.html` and `06-ui-design.md` Do/Don't checklist (zero gradients, zero glassmorphism, zero emoji icons).

### `T-09` — Right Bot Panel (Overview, Computer Take Control, Routines, Memory, Permissions, Usage & Activity Log) *(Frontend)*
- **Blockers:** `T-03`, `T-04`, `T-05`, `T-08` | **Parallel with:** `T-10`
- **Read first:** `spec/02-requirements.md`, `spec/06-ui-design.md`, `design-preview/index.html`
- **Reference images:** `design-inspirations/panel-overview.webp`, `panel-routines.webp`, `panel-memory.webp`, `panel-permissions.webp`, `work.gif`
- **Scope:** Implement collapsible `316px` Right Bot Panel (`Overview | Computer | Settings`) with `<` drill-downs covering all 8 brief sections: `Computer` (dark bezel localhost noVNC viewport, **Take control** / **Hand back** pause/resume, Expand, Asleep empty state), `Routines` (list, toggles, edit sheet with AC keep-awake & 12h catch-up), `Memory` (toggle, `N/200` counter, add/edit/delete notes), `Permissions` (4 autonomy levels + separate "Send in my name"), `Instructions`, `Skills`, `Model` switcher (preserving chat/memory/files), `Usage` bar, and human-readable per-bot `Activity Log`.
- **Acceptance Criteria:**
  1. `npm run test:e2e -- tests/e2e/bot_panel.spec.ts` proves: open/close panel, switch all 3 pills & drill-downs, toggle routine, add/edit/delete memory note, click Take Control -> bot pauses -> Hand Back resumes, switch model without losing history, inspect Activity Log entries.

### `T-10` — First-Run Onboarding, Connect Apps/MCP, Secrets UI, Move-In Importer, Backup/Restore & NSIS Installer *(Frontend/Packaging)*
- **Blockers:** `T-06`, `T-07`, `T-08` | **Parallel with:** `T-09`
- **Read first:** `spec/02-requirements.md`, `spec/05-security-privacy.md`, `spec/06-ui-design.md`
- **Reference images:** `design-inspirations/panel-memory.webp`, `panel-permissions.webp`, `chat-echo.webp`, `logo.jpg`
- **Scope:** Build First-Run Onboarding wizard (hardware detection, Ollama/LM Studio check/install guide, fitting model recommendation, optional Sanctum data migration prompt, first bot creation), 2-column Settings modal (`Connect apps` for GitHub/Linear/Gmail + arbitrary MCP URL/command, DPAPI Secrets Vault + 1Password toggle, Move-In ChatGPT/Claude paste-in modal with preview, `.sanctumbak` backup/restore dialogs, Offline Mode kill-switch, manual Check for Updates), and `electron-builder` per-user NSIS installer (`%LOCALAPPDATA%\Programs\SanctumDesktop`, Windows Startup daemon shortcut, `logo.jpg` -> `.ico`).
- **Acceptance Criteria:**
  1. `npm run test:e2e -- tests/e2e/onboarding_and_settings.spec.ts` proves: onboarding flow with mock hardware/runtime, paste ChatGPT export -> preview -> create bot, add/delete secret, enable MCP/GitHub per bot, export & restore `.sanctumbak` with 12-char password.
  2. `npm run package:win` builds per-user NSIS installer cleanly; manual install on Windows 11 Home runs without UAC prompt and launches daemon on login.

---

## 4. v1.1 UX & Messaging Polish Tickets (`T-11` – `T-13`)

```text
Wave 5:  T-11 (Backend: Tabs, Edit/Delete/Safe Rerun, Bot Transfer, Backgrounds, FTS5 Search)
           |
           v
         T-12 (Frontend: Unified Header, Animated Avatars w/ Pause & Reduced Motion, Bot Migration, Typing Indicator)
           |
           v
         T-13 (Frontend: Browser Chat Tabs, Edit/Delete Confirmations, Custom Backgrounds, Universal Ctrl+K Search)
```

### `T-11` — Chat Tabs Persistence, Message Edit/Delete/Safe Rerun, Bot Transfer, Backgrounds Storage & Universal FTS5 Search *(Backend)*
- **Blockers:** `T-10`
- **Read first:** `spec/02-requirements.md` (`REQ-023`, `REQ-025`–`REQ-028`), `spec/04-data-model.md`, `spec/05-security-privacy.md`
- **Scope:**
  - SQLite migration `002_v11_tabs_backgrounds_rerun.ts`: adds `bots.background_json`, `threads.tab_open`, `threads.tab_order`, `threads.is_active_tab`, and `executed_side_effects` table (plus FTS5 cleanup verification on message/thread/bot deletion).
  - Thread tab lifecycle APIs: `PATCH /v1/threads/:id` (rename, `tabOpen`, `isActiveTab`), `POST /v1/bots/:id/threads/reorder`, `DELETE /v1/threads/:id` (trusted pipe, cascade delete + FTS5 purge).
  - Bot transfer & delete: `POST /v1/bots/:id/transfer` (trusted pipe, atomically moves threads/messages + memories within 200-note cap + files to target bot before deleting source bot) and `GET /v1/bots/:id/delete-preview` (returns counts of tabs, messages, memories, routines that will be lost).
  - User message edit, delete & safe rerun: `PATCH /v1/threads/:id/messages/:msgId`, `DELETE /v1/threads/:id/messages/:msgId`, `POST /v1/threads/:id/messages/:msgId/rerun` (trusted pipe). Records executed side-effect tool calls in `executed_side_effects`; on rerun, `SecurityGate` forces explicit user approval before repeating any previously executed external side-effect action (e.g., sent email, external write, buy, delete, publish, shell exec).
  - Local custom background storage: `GET/PUT /v1/settings/background` (global default), `PUT /v1/bots/:id/background` (per-bot override), `POST /v1/backgrounds/upload` (trusted pipe, validates image MIME/size, saves under `%APPDATA%\SanctumDesktop\backgrounds/<sha256>.<ext>`), `GET /v1/backgrounds/:filename` (path-traversal-safe local image read).
  - Universal local search: `GET /v1/search?q=...&sender=all|user&botId=...&limit=50` backed by `messages_fts` returning bot, tab, date, and highlighted match snippet; guarantees deleted messages/tabs/bots never appear.
- **Acceptance Criteria:**
  1. `npm test -- tests/integration/v11_backend.test.ts` proves: tab open/close/reopen/reorder/delete persistence across DB reopen; bot transfer preserves chats/memories; message edit/delete/rerun never auto-repeats a previously executed `send` tool without explicit approval; background upload rejects path traversal/non-images and persists global + per-bot overrides; FTS5 search supports `sender=user` filter and returns 0 results for deleted messages, tabs, or bots; all high-risk mutations return `403 trusted_channel_required` over HTTP and succeed over Named Pipe.

### `T-12` — Unified Frameless Header, Animated Avatars (Pause & Reduced Motion), Remove Default "Sanctum" Bot & Typing Indicator *(Frontend)*
- **Blockers:** `T-11`
- **Read first:** `spec/02-requirements.md` (`REQ-022`–`REQ-024`), `spec/06-ui-design.md`, `design-inspirations/avatars/*`
- **Scope:**
  - Electron Main (`apps/desktop/main/windows.ts`, `main/index.ts`): switch to `titleBarStyle: 'hidden'` + theme-synced `titleBarOverlay` (no `"Sanctum Desktop"` titlebar text or empty top gap); add drag region to top header bar (`-webkit-app-region: drag`) with `no-drag` on interactive controls.
  - Copy animated `.webp` avatars into `design-inspirations/avatars/` and keep bundled in `apps/desktop/renderer/assets/avatars/`. Build `AnimatedAvatar` component that plays animated `.webp` when visible, pauses to a `<canvas>` still frame when off-screen (`IntersectionObserver`) or window-hidden (`visibilitychange`), and renders a static still frame when `prefers-reduced-motion: reduce` is enabled.
  - Remove hardcoded `"Sanctum"` default bot creation in onboarding & special-casing in `BotAvatar`; allow picking any animated avatar when creating **or editing** a bot; if an existing `"Sanctum"` bot is present, surface a calm transfer modal letting the user move its chats and memories to another bot before deleting it.
  - Immediate typing-style indicator bubble in the chat pane right after sending a prompt (until streaming tokens or reply arrive; static under reduced motion).
- **Acceptance Criteria:**
  1. `npm run test:e2e -- tests/e2e/v11_header_avatars_typing.spec.ts` proves: no `"Sanctum Desktop"` titlebar gap, `"Sanctum"` brand row flush at top; animated avatar picker works on create & edit, pauses off-screen and shows still frame under `prefers-reduced-motion: reduce`; existing `"Sanctum"` bot chats & memories transfer cleanly to another bot; typing indicator appears immediately after sending a prompt and disappears on reply.
  2. Before/after Light & Dark screenshot comparison passes `06-ui-design.md` checklist.

### `T-13` — Browser-Style Chat Tabs, Edit/Delete Flows, Custom Backgrounds & Universal Search (`Ctrl+K`) *(Frontend)*
- **Blockers:** `T-12`
- **Read first:** `spec/02-requirements.md` (`REQ-025`–`REQ-028`), `spec/06-ui-design.md`
- **Scope:**
  - Browser-style tab strip inside each bot: new tab (`+`), inline rename, drag/button reorder, close tab (`×`, keeps chat), reopen closed tabs menu, horizontal overflow scrolling/menu, background tab live status dot (`working` / `needs you`), shared bot memory across tabs, persisted across restarts.
  - Edit & Delete UX with clear loss-summary confirmation dialogs for bots (shows tab/message/memory/routine counts), chat tabs (shows message count), and user's own messages (edit offers **Save** or **Save & rerun from here**, surfacing approval card if rerun attempts to repeat a prior side-effect action).
  - Custom chat background UI in Settings (global default) and Bot Panel Settings (per-bot override): calm local presets + upload own local image, live preview, dim slider (`0–80%`) keeping text readable in Light & Dark, and Reset.
  - Universal Search modal (`Ctrl+K`) across all bots & tabs: covers user prompts + bot replies, `"My prompts only"` toggle, displays bot, tab, date, highlighted match, clicking jumps to exact bot/tab/message; deleted content never appears.
- **Acceptance Criteria:**
  1. `npm run test:e2e -- tests/e2e/v11_tabs_backgrounds_search.spec.ts` proves: tab new/rename/reorder/close/reopen/overflow/persistence/background-working badge; bot/tab/message edit & delete with loss confirmation + safe rerun approval; global & per-bot custom background preset/image + dim + reset in Light & Dark; `Ctrl+K` universal search with `"My prompts only"` filter, jump-to-message, and 0 deleted results; 0 outbound non-localhost requests.
  2. Before/after Light & Dark screenshot comparison passes `06-ui-design.md` checklist.

---

## 5. v1.2 Minimal Workspace Indicator Tickets (`T-14` – `T-15`)

```text
Wave 6:  T-14 (Backend: 5 Workspace Slots Schema, Overflow Migration & Slot Persistence)
           |
           v
         T-15 (Frontend: Floating 5-Slot Workspace Pill, Shortcuts, History, Replace Modal & Per-Slot Draft/Scroll)
```

### `T-14` — Workspace Slots Schema, Overflow Migration (`>5` Tabs -> History), & Active Slot Persistence *(Backend)*
- **Blockers:** `T-13`
- **Read first:** `spec/02-requirements.md` (`REQ-026`), `spec/04-data-model.md`, `spec/05-security-privacy.md`
- **Scope:**
  - Add SQLite migration `003_v12_workspace_slots.ts`: adds `bots.active_workspace_slot` (`1..5`, default `1`), adds `threads.workspace_slot` (`1..5` nullable) with partial unique index `(primary_bot_id, workspace_slot) WHERE workspace_slot IS NOT NULL AND primary_bot_id IS NOT NULL`.
  - Non-destructively migrate existing per-bot open threads (`tab_open = 1`): keep the **5 most recent** per bot in slots `1..5` (`workspace_slot = 1..5`, preserving active slot in `bots.active_workspace_slot`) and move remaining threads to History (`workspace_slot = NULL`, `tab_open = 0`, `is_active_tab = 0`). Update `bots.transferData` to place transferred threads into free target slots `1..5` and overflow extras into History without violating uniqueness.
  - Update `packages/contracts/domain.ts`, `packages/core/storage/repositories.ts`, `AgentHarness`, and `apps/daemon/server.ts`:
    - `PATCH /v1/bots/:id/workspace-slot` (trusted Named Pipe): sets `bots.active_workspace_slot` (`1..5`) and syncs `threads.is_active_tab`.
    - `POST /v1/bots/:id/threads/:threadId/assign-slot` (trusted Named Pipe): places thread into slot `1..5` (returns `409 slot_occupied` if full/occupied unless `displaceToHistory: true`, which atomically moves the displaced chat to History without deletion).
    - Update `POST /v1/threads` and `PATCH /v1/threads/:id` to support `workspaceSlot` (`1..5 | null`), reject invalid slot numbers (`<1` or `>5`) or occupied-slot collisions (`409`), and sync `tab_open` (`workspaceSlot !== null`).
- **Acceptance Criteria:**
  1. `npm test -- tests/integration/v12_workspace_slots.test.ts` proves: migration `003` keeps 5 most recent open threads in slots `1..5` and moves overflow `>5` non-destructively to History (`0` lost messages); active slot persists per bot across DB reopen; `assign-slot` rejects occupied collision without `displaceToHistory` (`409`) and moves displaced thread safely to History when `displaceToHistory: true`; HTTP mutations return `403 trusted_channel_required` while Named Pipe succeeds; `transferData` respects the 5-slot cap cleanly.

### `T-15` — Floating Workspace Indicator Pill, Shortcuts, Context Menu, Replace Modal & Per-Slot Draft/Scroll *(Frontend)*
- **Blockers:** `T-14`
- **Read first:** `spec/02-requirements.md` (`REQ-026`), `spec/06-ui-design.md` (§7, §9, §10)
- **Scope:**
  - Replace `ChatTabBar.tsx` and the whole `.chat-tab-bar` row (plus remove the `+` new-tab button) so `.chat-stage` and its custom background move up cleanly into that freed vertical space.
  - Build `WorkspaceIndicator.tsx`: floating opaque capsule pill centered just below `.chat-header-pill` in matching `--bg-surface-elevated` style (`--shadow-pill`, `9999px` radius), with `.chat-scroll` starting clear below it (`margin-top` clearance so messages are never covered by the pill at any scroll position), paired right beside the **History** button (`History` icon + badge when history non-empty).
  - Render 5 fixed slots (`1..5`, each `>= 24×24 px` target): active slot = filled rounded square in `--bot-accent`; used slots = bright numeral; empty slots = dim numeral; background working slots pulse gently (`sanctumPulse`, disabled under `prefers-reduced-motion: reduce`); unread reply (`circle` shape + cobalt/accent marker) vs waiting-for-approval (`diamond` rotated square shape + amber `--status-needs-you-dot`) differ by shape as well as color.
  - Full interaction & accessibility: click switches (empty slot starts a new chat there); `Ctrl+1`–`Ctrl+5` jump directly to slots 1–5; wheel scroll over the pill cycles slots without polluting DB with blank threads; hover & keyboard `:focus-visible` display a crisp tooltip (`role="tooltip"`) showing chat title + status; right-click and `Shift+F10` open slot menu (`Rename`, `Clear slot (move to history)`, `Delete chat...` with confirmation); when all 5 slots are full, opening a chat from History or `Ctrl+K` Universal Search prompts a calm **Replace workspace slot (`1`–`5`)** dialog (moving replaced chat to History without deletion).
  - Per-slot draft preservation and scroll position preservation per `(botId, slot)`, plus active slot persistence per bot across restarts and clean alignment at `820 × 580` minimum window size (no overlap with `140 × 40` window controls or right panel).
- **Acceptance Criteria:**
  1. `npm run test:e2e -- tests/e2e/v12_workspace_indicator.spec.ts` proves: tab row & `+` button removed and chat stage moves up; floating pill readable over custom background and never overlaps messages; 5 slots render accent square / bright used / dim empty / working pulse / shape-distinct unread & needs-you markers; `>= 24×24px` hit targets; `Ctrl+1..5`, wheel scroll, click empty slot, hover/focus tooltip, right-click/`Shift+F10` rename/clear/delete confirmation; History & `Ctrl+K` Search slot-replace dialog when all 5 full; per-slot draft & scroll persistence + reload persistence of active slot; min-window `820×580` & `prefers-reduced-motion: reduce` checks; 0 outbound non-localhost requests.
  2. Fresh subagent audits every item and compares Light & Dark before/after screenshots against `spec/06-ui-design.md`.

---

## 6. v1.3 Bot Superpowers & Agent Execution Tickets (`T-16` – `T-19`)

```text
Wave 7:  T-16 (Backend: Superpowers Policy, Agent Loop Hardening, Host Folder Sandbox & Local Tools)
           |
           v
         T-17 (Backend: Container Exec, Browser Control Tools, SearXNG Search & Firecrawl Local Reader/Crawler)
           |
           +-------------------------------+
           v                               v
         T-18 (Frontend: Superpowers UI)   [Wait/Seq -> T-19]
           |
           v
         T-19 (Frontend: Tool Call Lines, Diffs + Undo, Approvals, Web Citations & Live Takeover)
```

### `T-16` — Superpowers Policy, Agent Loop Hardening, Host Folder Sandbox & Built-in Local Tools *(Backend)*
- **Blockers:** `T-15`
- **Read first:** `spec/02-requirements.md` (`REQ-029`–`REQ-031`), `spec/03-architecture.md`, `spec/04-data-model.md`, `spec/05-security-privacy.md`
- **Scope:**
  - Migration `004_v13_superpowers.ts`: adds `bot_superpowers`, `bot_folder_grants`, and `tool_invocations`; contracts in `packages/contracts/`.
  - Security & Loop Hardening:
    - Filter `toolDefs` strictly by each bot's enabled superpowers (`mode !== 'off'`) + app grants (`<= 10` budget) AND block calls to disabled powers in `AgentHarness` / `SecurityGate`.
    - Enforce `delete_files` max `'ask'` ceiling and always-ask floor for external `send` (overriding `allowSendAsUser` / `full_access`).
    - Enforce per-run wall-clock timeout + per-tool timeout alongside step caps (`10/16/24`), 2x loop breaker, immediate `AbortController` Stop, and emit persisted `tool_call_finished` (`summary`, `detailJson`, `diffText`, `checkpointId`, `citationsJson`). Refuse to report unverified tool success.
  - Wire existing & new local tools into `apps/daemon/cli.ts`:
    - `HostFolderSandbox`: `fs.realpathSync` canonical validation blocking `..`, null bytes, ungranted drives/UNC paths, symlinks, and NTFS junctions outside `bot_folder_grants`.
    - Powers `1` (`read_files`: `read_file`, `list_dir`, `search_files`), `2` (`write_files`: `create_file`, `edit_file` reusing `CheckpointStore` diffs + `PlanModeManager`), `3` (`delete_files`: Windows Recycle Bin move adapter, always `'ask'`), `8` (`documents`: extend `RagVault` with offline PDF text extraction + folder sync, wiring `rag_search`), `9` (`memory`: `memory_save`, `memory_search`, `memory_delete`), `10` (`routines`: wire `createRoutineTool` + `list_routines`), `11` (`apps_mcp`: wire `ConnectorRegistry` dynamic per-run resolution with `'send'` forced `'ask'`).
  - Trusted Named-Pipe daemon routes: `GET /v1/bots/:id/superpowers`, `PUT /v1/bots/:id/superpowers/:powerId`, `POST/DELETE /v1/bots/:id/folders`, `POST /v1/bots/:id/checkpoints/:checkpointId/rewind`.
- **Acceptance Criteria:**
  1. `npm test -- tests/integration/v13_superpowers_core.test.ts` proves: all 11 powers start `'off'` and expose 0 tools to the model until enabled; `Off` tools are rejected if invoked; `delete_files` and `send` reject `'allow'` / always trigger approvals; `HostFolderSandbox` blocks `..`, UNC, symlink, and junction escapes; `write_files` produces diffs + rewinds via checkpoint; `delete_files` invokes Recycle Bin adapter; `documents` extracts local PDF + wraps untrusted `<untrusted_file_content>` and sets `tainted = 1`; `runTimeoutMs` aborts stalled runs cleanly; HTTP mutations fail `403 trusted_channel_required`.

### `T-17` — Sandbox Command Exec, Browser Control Tools, Local SearXNG & Firecrawl Local Adapter *(Backend)*
- **Blockers:** `T-16`
- **Read first:** `spec/02-requirements.md` (`REQ-029`–`REQ-031`), `spec/03-architecture.md`, `spec/05-security-privacy.md`
- **Scope:**
  - **Power 4 (`run_commands`):** Add `/exec` handler in `container/bot-image/bridge.mjs` running bounded non-root commands in `/home/bot` with zero host mounts + output caps; add `execCommand` to `IContainerRuntime` (`PodmanWslRuntime`, `DockerWslRuntime`, `MockContainerRuntime`) and `sandbox_run` `HarnessTool`; wire lazy `detectContainerRuntime()` in `apps/daemon/cli.ts`.
  - **Power 7 (`browser_control`):** Wrap `ContainerRuntime.execBrowserAction` (`browser_open`, `browser_click`, `browser_type`, `browser_snapshot`, `browser_scroll`) honoring `pauseForHuman` / `resumeFromHuman`, login/CAPTCHA gates, `EgressProxy`, and `<untrusted_web_content>` taint.
  - **Power 5 (`web_search`):** Loopback-only `SearxngClient` (`http://127.0.0.1:8080`, `Offline Mode` enforced) + `web_search` `HarnessTool` returning untrusted snippets + citations.
  - **Power 6 (`web_read`):** Loopback-only external companion `FirecrawlLocalClient` (`http://127.0.0.1:3002`, `FIRECRAWL_CLOUD=off`) + `web_read` / `web_crawl` (`limit <= 20`, `maxDiscoveryDepth <= 3`, `ignoreRobotsTxt: false`) with host-side `browser-policy.ts` SSRF pre-flight validation (blocking localhost, RFC1918, `169.254.0.0/16`, DNS rebinding) + `<untrusted_web_content>` taint + citations.
  - Probe health cleanly in `GET /v1/bots/:id/superpowers` so missing runtimes (`Podman/Docker`, `SearXNG`, `Firecrawl Local`) report `available: false` with plain-English `unavailableReason` instead of crashing.
- **Acceptance Criteria:**
  1. `npm test -- tests/integration/v13_web_sandbox_tools.test.ts` proves: `sandbox_run` executes strictly in `ContainerRuntime` (zero host fs) and obeys timeout/stop; `browser_*` tools respect `pauseForHuman` takeover & `fill_secret` origin pinning; `SearxngClient` and `FirecrawlLocalClient` reject non-loopback URLs, fail closed on Offline Mode, block `127.0.0.1`/RFC1918/`169.254.169.254`/DNS rebinding targets via `browser-policy.ts`, enforce `robots.txt` + crawl caps, and taint runs on every web/command read; unavailable runtimes report `available: false` without erroring.

### `T-18` — Superpowers Settings UI in Bot Creation & Right Bot Panel + Folder Picker *(Frontend)*
- **Blockers:** `T-17`
- **Read first:** `spec/02-requirements.md` (`REQ-029`–`REQ-030`), `spec/06-ui-design.md` (§4, §8, §11)
- **Scope:**
  - Add `SuperpowersList.tsx` & `SuperpowersView.tsx` inside Right Bot Panel (`Settings -> Superpowers` + `Overview` quick summary) using exact tokens & card styles from `06-ui-design.md`: 11 grouped flat rows (`16px` monochrome Lucide icon, title, 1-line summary, `Off | Ask | Allow` pill selector; `Delete files` capped at `Ask`; `"Sending always asks"` caption under `Apps & MCP`).
  - Render calm **"Unavailable"** status pill + setup reason when backend reports missing dependency (without jargon/stack traces).
  - Add native Host Folder Picker via Electron Main IPC (`dialog.showOpenDialog` -> Named Pipe `addBotFolder` / `removeBotFolder`) when folder-scoped powers are configured.
  - Display clear notice under `Web search` (SearXNG): *"Runs locally via SearXNG, though search queries still go to outside search engines."*
  - Add collapsible `"Superpowers"` section to `CreateBotModal.tsx` (all `'off'` by default, synced on bot create).
- **Acceptance Criteria:**
  1. `npm run test:e2e -- tests/e2e/v13_superpowers_ui.spec.ts` proves: all 11 powers visible in `CreateBotModal` and `RightPanel -> Settings -> Superpowers` starting `Off`; `Off / Ask / Allow` updates persist across reload over Named Pipe; `Delete files` cannot be set to `Allow`; folder picker grants & removes folders; unavailable services render clean Unavailable state; Light & Dark `06-ui-design.md` screenshot check passes with zero outbound egress.

### `T-19` — In-Chat Tool Execution Lines, Diffs + Undo Checkpoints, Web Citations & Live Takeover *(Frontend)*
- **Blockers:** `T-18`
- **Read first:** `spec/02-requirements.md` (`REQ-030`–`REQ-031`), `spec/06-ui-design.md` (§8, §11)
- **Scope:**
  - Render compact inline expandable tool-call rows inside chat turns (`ToolActionLine.tsx`): monochrome icon, plain summary, live working/done/denied/stopped status; expands on click to show arguments, scrubbed output, unified code diff (`MarkdownMessage` diff styling) + 1-click **Undo edit** (`rewindCheckpoint`) button, and Recycle Bin receipt.
  - Render **Source links** chip strip (`SourceLinksStrip.tsx`) under web-assisted replies from persisted `citationsJson`.
  - Ensure inline Approval cards handle file edits/deletes/sandbox commands/send actions cleanly with taint warnings and call-bound buttons; upgrade `ComputerTab.tsx` viewport to connect to localhost noVNC URL when live container session is running while preserving Take Control / Hand Back flow.
- **Acceptance Criteria:**
  1. `npm run test:e2e -- tests/e2e/v13_agent_chat_ux.spec.ts` proves: live multi-step tool execution renders compact expandable tool lines, persists across reload, displays diffs + triggers checkpoint Undo rewind cleanly, surfaces inline approval cards for `Ask`-level & tainted calls, renders web source citations, and passes before/after Light & Dark screenshot audit against `06-ui-design.md` with 0 outbound non-localhost requests.
