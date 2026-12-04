# Sanctum Desktop — Project State (`state.md`)

> **First file every new agent reads.** Only the coordinating agent edits this file. A ticket moves to `done` **only after independent verification**.

## Project Summary
Strictly local, private Windows 10/11 (incl. Home) desktop app where local-LLM AI helpers live as contacts with isolated WSL2 Linux containers, routines, inline approvals, per-bot memory, DPAPI blind secrets, opt-in apps/MCP, and calm messaging UX. Target baseline hardware: Windows 11, i5-1334U, 16 GB RAM, CPU-only, 1 TB SSD (1 active inference, 1 running container capped at 2 GB RAM / 2 vCPU).

## How to Work
1. Read `state.md`, `AGENTS.md`, and the ticket's listed spec files in `spec/`.
2. Never mix frontend and backend in one ticket; respect `ui -> contracts -> services -> adapters`.
3. Every frontend ticket must follow `spec/06-ui-design.md` and its named `./design-inspirations/` images.
4. Run `npm run typecheck`, `npm run lint`, and relevant `npm test` / `npm run test:e2e` before marking a ticket `in review`.
5. Wait for independent verification before the coordinator marks it `done`.

## Ticket Board
Statuses: `todo` | `in progress` | `in review` | `done` | `blocked`

| ID | Title | Status | Blockers | Spec Files | Branch |
|---|---|---|---|---|---|
| `T-01` | Monorepo Scaffolding, Boundary Lint, SQLite Schema & Deterministic Mocks | `done` | None | `02`, `03`, `04`, `07` | `feat/t01-scaffold` |
| `T-02` | Local Model Providers, Tool-Call Reliability, Agent Harness & Protocol v1 Daemon | `done` | `T-01` | `01`, `02`, `03`, `04`, `05`, `07` | `feat/t02-harness` |
| `T-03` | Per-Bot WSL2 Container Runtime, Local Egress Proxy & Human Takeover | `done` | `T-01` | `02`, `03`, `05`, `07` | `feat/t03-computer` |
| `T-04` | DPAPI Secrets Vault, Blind `fill_secret` & Leak Scrubbing | `done` | `T-02`, `T-03` | `02`, `04`, `05`, `07` | `feat/t04-secrets` |
| `T-05` | Routines Engine (Schedules, AC Wake-Lock, 12h Catch-Up & Local Webhooks) | `done` | `T-02` | `02`, `03`, `04`, `07` | `feat/t05-routines` |
| `T-06` | Opt-In MCP Client, Curated Apps (GitHub, Linear, Gmail) & Sanctum Carry-Over | `done` | `T-02`, `T-04` | `01`, `02`, `04`, `05`, `07` | `feat/t06-apps-mcp` |
| `T-07` | ChatGPT/Claude Importer, Encrypted `.sanctumbak` Backup/Restore & Manual Signed Updater | `done` | `T-02` | `02`, `04`, `05`, `07` | `feat/t07-import-backup` |
| `T-08` | Electron Shell, Design Tokens, Contact List, Core Chat, Overlay & Global Stop | `done` | `T-02` | `02`, `03`, `06`, `07` | `feat/t08-core-ui` |
| `T-09` | Right Bot Panel (Overview, Computer Take Control, Routines, Memory, Permissions, Usage & Activity Log) | `done` | `T-03`, `T-04`, `T-05`, `T-08` | `02`, `06`, `07` | `feat/t09-bot-panel-ui` |
| `T-10` | First-Run Onboarding, Connect Apps/MCP, Secrets UI, Move-In Importer, Backup/Restore & NSIS Installer | `done` | `T-06`, `T-07`, `T-08` | `02`, `05`, `06`, `07` | `feat/t10-onboarding-installer` |
| `T-11` | Chat Tabs Persistence, Message Edit/Delete/Safe Rerun, Bot Transfer, Backgrounds Storage & Universal FTS5 Search | `todo` | `T-10` | `02`, `04`, `05`, `07` | `feat/t11-v11-backend` |
| `T-12` | Unified Frameless Header, Animated Avatars (Pause & Reduced Motion), Bot Transfer UI & Typing Indicator | `todo` | `T-11` | `02`, `06`, `07` | `feat/t12-header-avatars-typing` |
| `T-13` | Browser-Style Chat Tabs, Edit/Delete Confirmations, Custom Backgrounds & Universal Search (`Ctrl+K`) | `todo` | `T-12` | `02`, `06`, `07` | `feat/t13-tabs-backgrounds-search` |

## Next Unblocked Tickets
- **`T-11`** (Backend — `feat/t11-v11-backend`), awaiting user plan approval before coding. Unlocks `T-12` -> `T-13`.

## Locked Decisions
- **Stack:** Electron + Vite + React + TS + Node/TS user-session daemon + SQLite (WAL, `better-sqlite3` `^12.2.0` verified on Windows Node `v24.14.0`) + Podman/Docker on WSL2 + Windows DPAPI (`03-architecture.md`).
- **Baseline Hardware:** 16 GB RAM, CPU-only (i5-1334U), 1 active inference, 1 container (2 GB / 2 vCPU), default `qwen3:4b` (`02-requirements.md`).
- **UI:** Calm messenger per `spec/06-ui-design.md` (approved), 3-pill Bot Panel + drill-downs, 6 curated flat WCAG-AA bot accents, Light/Dark/System, official logo `design-inspirations/logo.jpg`.
- **Security:** Daemon is sole enforcement point; Named Pipe trusted channel for high-risk mutations; 4 autonomy levels + Always-Ask floor + separate `allow_send_as_user`; delimiter wrapping + persistent taint; rootless containers + host egress proxy (`05-security-privacy.md`).
- **Deferred to v1.1/v1.2:** Multi-bot Rooms (`LAT-001`), remaining 10 app connectors (`LAT-002`), OpenClaw/Hermes/Grok importers (`LAT-003`), local voice (`LAT-004`), Composio & local MCP server exposure (`LAT-005`).

## Known Issues
- `npm ci` reports 4 transitive vulnerabilities in dev/tooling dependencies (`eslint@9` / `prebuild-install` deprecation warnings); non-blocking for offline dev, monitor when upgrading tooling.
- `T-03` live WSL2 container verification (`npm run verify:container`) was not run automatically (requires live WSL2 + Podman/Docker image build); offline container/egress integration & adversarial tests all pass.
- `T-02` Named Pipe currently uses Node `http.createServer().listen(pipePath)` (default user-session ACL); explicit Windows user-only DACL wrapper can be hardened further in `T-08`/`T-10` packaging.

## Session Log
- **2026-12-03:** Completed brief (`00`), Sanctum audit (`01`), requirements (`02`), architecture (`03`), data model (`04`), security/privacy (`05`), approved UI design (`06`) + offline preview (`design-preview/index.html`) with Sanctum `logo.jpg`, implementation plan (`07`), `state.md`, and `AGENTS.md`. Ready to start `T-01`.
- **2026-12-03:** Completed `T-01` (`feat/t01-scaffold`) — initialized git repo, monorepo workspaces (`packages/contracts`, `packages/core`, `apps/daemon`, `apps/desktop`), strict TS/ESLint + automated layer-boundary linter (`scripts/check-boundaries.mjs`), SQLite WAL schema + migrations (all 17 tables + FTS5), and `MockModelProvider` / `MockContainerRuntime`. Independent Test Agent uncovered a side-effect import regex bug in `scripts/check-boundaries.mjs` (fixed & covered); Acceptance Agent returned PASS. Merged to `main` and re-verified (`typecheck`, `lint`, `test` 33/33, `build` all exit 0). Unlocks parallel `T-02` and `T-03`.
- **2026-12-03:** Completed parallel Wave 1: `T-02` (`feat/t02-harness`) and `T-03` (`feat/t03-computer`).
  - `T-03`: Built rootless `container/bot-image/` (`Dockerfile`, `entrypoint.sh`, `bridge.mjs`), `PodmanWslRuntime` & `DockerWslRuntime`, `browser-policy.ts`, `EgressProxy`, `EgressLedger`, and `verify:container`. Independent Test Agent caught 2 real security bugs (blocked ports `11434`/`1234` only gated on local candidates; Offline Mode did not sever active in-flight HTTP sockets) — both fixed & verified (60/60 pass); Acceptance Agent returned PASS.
  - `T-02`: Built `OllamaProvider`, `LmStudioProvider`, `LoopbackOpenAiProvider`, SQLite repositories, `taint.ts`, `SecurityGate`, HMAC `AuditLog`, `ToolCallParser`, `AgentHarness`, and Protocol v1 `DaemonServer` (Named Pipe + `127.0.0.1` HTTP/SSE). Independent Test Agent added 29 adversarial tests (all pass) and flagged `POST /v1/bots` `auto_safe` HTTP gating (tightened); Acceptance Agent returned PASS including live `npm run test:live-ollama` on local `qwen3:4b`.
  - Merged both into `main` (`bfcfcc8`); full combined suite passes (`typecheck`, `lint`, `test` 11 files / 104/104, `build`). Unlocks Wave 2 (`T-04`, `T-05`, `T-07`, `T-08`).
- **2026-12-03:** Completed parallel Wave 2: `T-04`, `T-05`, `T-07`, and `T-08`.
  - `T-04` (`feat/t04-secrets`): DPAPI `WindowsDpapiCipher`/`TestDpapiCipher`, `SecretsVault` (exact origin pinning, per-bot grants, 1Password `op` adapter), `SecretScrubber` (raw/URL/Base64/JSON), `BlindSecretInjector`, and `AgentHarness` scrubbing. Test Agent caught fail-open `OpCliOnePasswordAdapter` approval & `\n` in `op://` regex (both fixed); Acceptance Agent returned PASS.
  - `T-05` (`feat/t05-routines`): 6 routine trigger types, AC-only Windows `SetThreadExecutionState` wake-lock, 12h coalesced `[Catch-up]` vs `skipped_missed`, 24h approval expiry, localhost bearer-token webhook server, `create_routine` tool. Test Agent caught HIGH-severity webhook/event taint race condition (fixed by persisting `initialTainted` atomically at run creation); Acceptance Agent returned PASS.
  - `T-07` (`feat/t07-import-backup`): ChatGPT/Claude paste importer (`provenance = 'imported'`, zero auto-permissions), `.sanctumbak` PBKDF2-600k + AES-256-GCM backup/restore (`>=12` char password, secrets excluded & `VACUUM`ed by default), manual-only Ed25519/RSA signed `UpdateVerifier`. Test Agent (11 adversarial tests) + Acceptance Agent returned PASS.
  - `T-08` (`feat/t08-core-ui`): Electron main (`session.webRequest` deny-by-default egress lock, Named Pipe IPC, tray, frameless overlay pill, `Ctrl+Alt+S` Global Stop), sandboxed preload, Vite+React+TS renderer (`06-ui-design.md` Light/Dark tokens, local Inter & JetBrains Mono, `logo.jpg`, Markdown tables/code/diffs/files, inline approvals). Test Agent passed 5 adversarial E2E tests; Design Agent caught 2 spec + 2 polish items (header model badge, `"T-09"` copy, snake_case approval titles, idle stop color) + fixed streaming-buffer clear on terminal status; Design Re-Verification (7 Light/Dark screenshots) + Acceptance Agent returned PASS.
  - Merged all 4 into `main`; full combined suite passes (`typecheck`, `lint`, `test` 17 files / 153/153, `build`, `test:e2e` 6/6 in 5.6s). Unlocks parallel `T-06` and `T-09`.
- **2026-12-04:** Completed Wave 3 `T-06` (`feat/t06-apps-mcp`) — opt-in MCP client (stdio with secret-env stripping + Streamable HTTP/SSE with SSRF/Offline blocks), curated GitHub (5 tools), Linear (4 tools), Gmail (4 tools) connectors via `SecretsVault`, `RagVault`, loopback OCR/STT sidecar adapters, `PlanModeManager`, `CheckpointStore`, non-destructive `%APPDATA%\Sanctum\` migrator, 40-task local-model eval suite (`npm run eval:mock`), and remaining Protocol v1 daemon routes (all high-risk mutations gated `403 trusted_channel_required` over HTTP). Independent Test Agent (11 adversarial tests, 0 bugs) + Acceptance Agent returned PASS. Merged to `main`; full combined suite passes (`typecheck`, `lint`, `test` 19 files / 172/172, `eval:mock` 40/40, `build`, `test:e2e` 6/6). Unlocks final Wave 4 (`T-09` & `T-10`).
- **2026-12-04:** Completed `T-09` (`feat/t09-bot-panel-ui`) — collapsible `316px` Right Bot Panel (`Overview | Computer | Settings` + `<` drill-downs covering Computer Take Control/Hand Back/Expand/Asleep, Routines CRUD/toggles/AC wake-lock/12h catch-up, Memory `N/200` CRUD, Permissions 4 levels + Send-in-my-name, Instructions, Skills, Model switcher preserving history/memory/files, Usage, and Activity Log), wired over Named Pipe IPC for mutations. Independent Test Agent (5 adversarial E2E suites, 0 bugs), Design Verification Agent (12 Light/Dark screenshots, PASS), and Acceptance Agent all returned PASS. Merged to `main`; full combined suite passes (`typecheck`, `lint`, `test` 19 files / 172/172, `build`, `test:e2e` 12/12 in 14.9s). Only `T-10` remains for MVP v1.0.
- **2026-12-04:** Completed final MVP ticket `T-10` (`feat/t10-onboarding-installer`) — 4-step First-Run Onboarding wizard (`logo.jpg`, hardware/runtime check, model pick, optional `%APPDATA%\Sanctum\` migration, first bot), 2-column Settings modal (`Connect apps` GitHub/Linear/Gmail + stdio/HTTP MCP, DPAPI `Secrets Vault` metadata-only UI + 1Password toggle, `Move In` ChatGPT/Claude paste-in preview/commit, `.sanctumbak` Backup/Restore with `>=12`-char enforcement, `Privacy & Updates` Offline kill-switch + manual update check), `logo.jpg` -> `apps/desktop/build/icon.ico`, Windows Startup login item registration, and per-user NSIS installer (`npm run package:win` -> `SanctumDesktop-Setup-0.1.0.exe`). Independent Test Agent (5 adversarial E2E suites, 0 bugs), Design Verification Agent (9 Light/Dark screenshots, PASS), and Acceptance Agent all returned PASS. Merged to `main`; full MVP suite passes (`typecheck`, `lint`, `test` 19 files / 172/172, `eval:mock` 40/40, `build`, `test:e2e` 24/24, `package:win` exit 0). All 10/10 MVP v1.0 tickets DONE.
