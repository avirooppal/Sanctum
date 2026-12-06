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

## 6. v1.3 Bot Superpowers (`T-16` – `T-19`) *(Superseded by v1.4 `T-22` – `T-28`)*
- `T-16`–`T-19` built the Superpowers UI/table plus the underlying agent loop, folder sandbox, Recycle Bin delete, checkpoints/Undo, SSRF/web tools, citations, and `ToolActionLine`. In v1.4, the Superpowers UI & `bot_superpowers` table are replaced by `T-22`–`T-28`, while all underlying safety, loop, sandbox, diff/Undo, and live-tool protections (`T-16`, `T-17`, `T-19`, `T-20`) are retained.

---

## 7. v1.4 Bot Settings Model, Approval Levels, Skills.sh & Chief of Staff (`T-22` – `T-29`)

```text
Wave 8 (Backend):  T-22 (Data Model & Migration 005)
                     |
         +-----------+-----------+
         v           v           v
       T-23        T-24        T-25
    (Approval,   (skills.sh   (Chief of
     Allowlist,   Installer)   Staff
     Send Cap,                 Delegation)
     Bots Defs)
         \           |           /
          +----------+----------+
                     v
Wave 9 (Frontend): T-26 (Grouped Settings, Working Folder, Tools, Sessions, Backup Model & Skills UI)
                     |
                     v
                   T-27 (Permissions, Allowlist, Daily Send & Global Bots Defaults UI — Frontend Only)
                     |
                     v
                   T-28 (Chief of Staff Pinned Badge, Delegation Lines, Waiting Indicator & Small-Model Warning UI)
                     |
                     v
Wave 10 (Verify):  T-29 (Independent Final Verification — Fresh Adversarial, Light/Dark Screenshots & Live Baseline)
```

### `T-22` — Data Model, Contracts & Non-Destructive Migration `005` *(Backend)*
- **Blockers:** `T-21`
- **Spec Files:** `02` (`REQ-032`–`REQ-036`), `04`, `05`
- **Scope:**
  - Migration `005_v14_settings_chief_skills.ts`: takes a pre-migration SQLite backup copy (`sanctum.db.pre-v14.bak`) before altering tables; adds v1.4 columns on `bots` (`is_chief_of_staff` + partial unique index, `ask_before_contacting_bots`, `working_folder_mode`, `working_folder_path`, `send_policy`, `send_daily_limit`, `backup_model_id`, migrates `autonomy_level` to `read_only | ask_first | auto_edits | full_access`), `threads.approval_level_snapshot`, `bot_command_allowlist`, `bot_send_usage_daily`, `bot_first_app_use`, `installed_skills`, `delegated_tasks`.
  - Lossless v1.3 -> v1.4 conversion: maps `bot_folder_grants` -> single `working_folder_path` (`custom`), maps `bot_superpowers` to the strictest matching `autonomy_level` (**migration NEVER yields `full_access`** — capped at `auto_edits` max), snapshots every existing thread's `approval_level_snapshot` to the strictest level it previously had, and drops `bot_superpowers` & `bot_folder_grants` without losing any chats, memories, routines, or files. Supports clean rollback to the pre-migration backup on failure.
  - Adds `duplicateBot` and `deleteAllConversations` repository/daemon endpoints (Named Pipe).
- **Acceptance Criteria:**
  1. `npm test -- tests/integration/v14_migration.test.ts` proves: pre-migration DB backup created, lossless upgrade, migration NEVER yields `full_access`, existing chats keep the strictest level they had, simulated mid-migration failure rolls back cleanly, chief uniqueness enforced, and `duplicateBot` / `deleteAllConversations` work.
  2. Live daemon proof: boot real `apps/daemon` against a migrated v1.3 SQLite DB and verify `GET /v1/bots`, `GET /v1/bots/:id/threads`, and `POST /v1/bots/:id/duplicate` succeed with zero data loss.

### `T-23` — Approval Levels, Command Allowlist, Daily Send Policy, Working Folder, Backup Model & `Settings > Bots` Defaults Storage *(Backend)*
- **Blockers:** `T-22`
- **Spec Files:** `02` (`REQ-033`–`REQ-034`), `03`, `05`
- **Scope:**
  - Remove `bot_superpowers` filtering from `AgentHarness` / `SecurityGate`; enforce the 4 approval levels (`read_only`, `ask_first`, `auto_edits`, `full_access`) using `threads.approval_level_snapshot`, plus `"Apply to every chat"` Named Pipe endpoint.
  - Persist & serve global **`Settings > Bots` defaults** (`GET /v1/settings/bot-defaults`, Named Pipe `PUT /v1/settings/bot-defaults` stored in `settings` key `new_bot_defaults`) and apply them automatically when creating new bots.
  - Enforce exact-match sandbox-only `bot_command_allowlist` (reject wildcards `*`, `?`, `;`, `|`, `&&`, `` ` ``, `$()`), daily `send_policy` (`never` | `ask_each_time` | `daily_limit` with `bot_send_usage_daily`), Always-Ask floor (delete, missing sign-in, real question, first use of a new app via `bot_first_app_use`), single-folder `HostFolderSandbox` (`private` vs `custom`), and automatic local `backup_model_id` fallback in `AgentHarness` when primary model fails.
- **Acceptance Criteria:**
  1. `npm test -- tests/integration/v14_permissions.test.ts` proves all 4 levels, per-chat snapshot vs apply-all, `Settings > Bots` defaults persistence & application, exact allowlist (wildcard rejection), daily send counter & cap, first-app-use Always-Ask, symlink/traversal containment, and `backup_model_id` fallback.
  2. Live daemon proof: exercise real `apps/daemon` Named Pipe `PUT /v1/settings/bot-defaults`, `PUT /v1/bots/:id/permissions`, `POST /v1/bots/:id/apply-approval-all`, allowlist CRUD, and live `verify:live-tools` path/sandbox enforcement.

### `T-24` — Direct GitHub `skills.sh` Installer, Lazy Loading & Token Cost Measurement *(Backend)*
- **Blockers:** `T-22`
- **Spec Files:** `02` (`REQ-035`), `03`, `04`, `05`
- **Scope:**
  - `SkillInstaller` (`packages/core/capabilities/skill-installer.ts`): searches/browses `skills.sh` or parses `owner/repo` / GitHub URL, fetches directly from GitHub pinned to a commit SHA (never `npx skills`), disabled in Offline Mode, previews `SKILL.md` + scripts + SPDX license (warns if non-OSI) + commit SHA before install, `"Check for updates"` diff without auto-update.
  - Per-bot cap of **5** enabled added skills; prompt injects only `{ name, description }`; `read_skill` tool loads full `SKILL.md` lazily wrapped in `<untrusted_skill_content>` (taints run; cannot mutate settings; scripts run only in sandbox under normal approvals).
  - Measure & log prompt token overhead on default local model.
- **Acceptance Criteria:**
  1. `npm test -- tests/integration/v14_skills_installer.test.ts` proves Offline Mode block, commit-pinned fetch, non-OSI warning, diff check, 5-skill cap, lazy load + tainting, and measured token cost.
  2. Live daemon proof: run real `apps/daemon` preview/install/update-check/uninstall against a real public GitHub skill repo (when online) and verify Offline Mode blocks it live.

### `T-25` — Chief of Staff Delegation Engine, Single-Chief Backend Enforcement & Built-in Instructions *(Backend)*
- **Blockers:** `T-22`, `T-23`
- **Spec Files:** `02` (`REQ-036`), `03`, `04`, `05`
- **Scope:**
  - `DelegationManager` exposing **exactly 5 delegation-only tools** for the Chief bot (zero file, command, or web tools): (1) `list_bots`, (2) `delegate_task`, (3) `check_task_status`, (4) `read_task_result`, and (5) `propose_new_bot` (always requires explicit user approval before creating a bot).
  - Backend single-chief enforcement (Named Pipe `PUT /v1/bots/:id/chief` & `DELETE /v1/bots/:id/chief`): atomically enforces at most 1 chief per workspace, handles badge transfer when promoting a new chief (demoting the previous chief in one transaction), and cleanly removes chief status.
  - Enforce 1-level depth, max 5 tasks/request, serialized 1-worker-at-a-time execution via inference queue, timeouts, loop detection, `"Ask before contacting other bots"` approval gate, worker isolation (own approval level, folder, memory; approvals tagged with worker bot name), and `<untrusted_bot_message_content>` wrapping of worker replies.
  - Concise, rigid built-in Chief instructions + provisional minimum recommended model size (`>= 4B` provisional; actual threshold set empirically by `T-25`'s real-model delegation accuracy benchmark across the user's installed Ollama models and recorded in `state.md`).
- **Acceptance Criteria:**
  1. `npm test -- tests/integration/v14_chief_delegation.test.ts` proves chief has only the 5 named tools, `propose_new_bot` always asks approval, single-chief atomic transfer & removal work over Named Pipe (`403` over HTTP), depth=1 & max=5 & loop breaker hold, and worker replies are wrapped as untrusted data.
  2. Live real-model proof: run `npm run verify:chief-live` against the user's installed local Ollama models + live daemon, measure delegation accuracy per model, set the minimum model size from those measured results, and record the measured numbers in `state.md`.

### `T-26` — Grouped Bot Settings, Working Folder, Tools, Sessions, Backup Model & Skills UI *(Frontend)*
- **Blockers:** `T-22`, `T-23`, `T-24`
- **Spec Files:** `02` (`REQ-032`, `REQ-034`, `REQ-035`), `06`
- **Scope:**
  - Remove Superpowers screen, `"N enabled"` summary, and `CreateBotModal` Superpowers section.
  - Rebuild `SettingsTab` into the 3 grouped cards in exact order (`This bot`: Name and role, Instructions, What it remembers, Skills, Sessions, Chat background; `Access`: Tools, Permissions, Working folder, Backup model; `Actions`: Remove chief of staff [chief only], Duplicate bot, Delete all conversations, Delete bot) with right-aligned current values + chevrons; hide Voice chat (`LAT-004`) and exclude Slack/Phone; add `SessionsView`, `WorkingFolderView`, `BackupModelView`, `ToolsView` (Apps/MCP toggles + Local Services status), `SkillsView` (`Built in` + `Added` `skills.sh` search/preview/install/diff/5-cap), `Duplicate bot`, and `Delete all conversations`.
- **Acceptance Criteria:** `npm run test:e2e -- tests/e2e/v14_settings_skills_ui.spec.ts` passes with zero Superpowers UI remaining and zero regressions to existing features.

### `T-27` — Permissions, Command Allowlist, Daily Send & Global `Settings > Bots` Defaults UI *(Frontend Only)*
- **Blockers:** `T-26`
- **Spec Files:** `02` (`REQ-033`), `06`
- **Scope:**
  - **Frontend only** (consumes `T-23` backend endpoints over Named Pipe): rebuild `PermissionsView` with Chief of staff toggle (with transfer explanation), `"Ask before contacting other bots"`, 4-level approval selector + Full Access plain-words confirmation + `"Apply to every chat"`, exact Command Allowlist editor (add/edit/remove, wildcard rejection), and `"Sending in my name"` (`Never` / `Ask each time` / `Allow a daily amount` with `"N of M used today"`).
  - Add `Bots` defaults section in global `SettingsModal` wired to `T-23`'s `/v1/settings/bot-defaults`.
- **Acceptance Criteria:** `npm run test:e2e -- tests/e2e/v14_permissions_ui.spec.ts` passes with zero backend changes in this ticket.

### `T-28` — Chief of Staff Pinned Badge, Delegation Chat Lines, Waiting Indicator & Small-Model Warning UI *(Frontend)*
- **Blockers:** `T-25`, `T-27`
- **Spec Files:** `02` (`REQ-036`), `06`
- **Scope:**
  - Pin Chief bot at top of `ContactSidebar` with compact flat badge; wire `Remove chief of staff` in Actions card.
  - Render compact expandable delegation lines in chat (`"Asked Poh to ..."`), show who the chief is waiting on in the typing indicator, label worker approval cards clearly with the worker bot's name, and display a calm inline warning when the Chief bot's selected model is below the empirical minimum model size measured in `T-25`.
- **Acceptance Criteria:** `npm run test:e2e -- tests/e2e/v14_chief_ui.spec.ts` passes covering pinned badge, transfer/removal, delegation lines, waiting indicator, worker-named approvals, and below-minimum model warning.

### `T-29` — Independent Final Verification *(Fresh Subagents Only — No Feature Code)*
- **Blockers:** `T-28`
- **Spec Files:** `02`, `05`, `06`, `07`
- **Scope:**
  - Fresh Adversarial Security Agent: attempts permission bypass, symlink/junction escape, prompt injection via `skills.sh` / web pages / worker replies, wildcard allowlist bypass, delegation loops, and chief privilege escalation.
  - Fresh Design Verification Agent: captures and compares before/after Light & Dark screenshots against `spec/06-ui-design.md` (WCAG AA `>= 4.5:1`, zero blur/gradients/emoji, `820x580` clearance).
  - Full regression & live-daemon suite compared against saved baseline (`v1.4-baseline.txt`): `npm run build`, `npm run typecheck`, `npm run lint`, `npm test`, `npm run eval:mock`, `npm run test:e2e`, `npm run verify:live-tools`, `npm run verify:chief-live`, and `npm run package:win`.
- **Acceptance Criteria:** All fresh verification agents return `PASS` with zero regressions vs `v1.4-baseline.txt`.
