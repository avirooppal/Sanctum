# Sanctum Codebase Audit (`01-sanctum-audit.md`)

Audit of `./reference/sanctum/` against `./spec/00-brief.md` (Sanctum Desktop). All claims cite verified paths under `reference/sanctum/`.

---

## 1. What Sanctum Does Today

Sanctum is a strictly local, private Windows AI workspace and agent harness (`README.md`, `FEATURES.md`, `CAPABILITIES.md`, `HARNESS.md`, `PROTOCOL.md`, `THREATS.md`). Its verified capabilities (backed by `feature_registry.json` and 70+ tests in `tests/`) are:

1. **Strictly Local Inference**:
   - Local-only providers: Ollama (`tools/native/harness/OllamaProvider.cs`), loopback-only OpenAI-compatible endpoints (`LocalOpenAiCompatibleProvider` in `tools/native/harness/Providers.cs`, rejecting non-loopback hosts), and a scripted `MockModelProvider` for deterministic testing.
   - Cloud providers were explicitly removed with startup migration notices (`FEATURES.md`).
   - Live capability probing via Ollama `/api/show`, VRAM/CPU-offload inspection via `/api/ps`, model preloading, connect/first-chunk/idle-gap timeouts, and pre-delta 503/connection retries (`OllamaProvider.cs`).
   - Capability-gated reasoning/thinking toggle (`src/components/chat/WorkspaceTools.tsx`, `AgentLoop.cs`).
2. **Model-Adaptive Agent Harness**:
   - Unified chat/agent execution path across UI, CLI (`HarnessCli.cs`), and loopback HTTP+SSE API (`HarnessServer.cs`, `AgentLoop.cs`).
   - Model tiering (`ModelTierManager` in `tools/native/harness/ModelTiering.cs`): auto-selects `minimal`, `standard`, or `full` tiers based on context length, tool support, and local 40-task eval results (`model_evals.json`), capping tool count and max steps for weaker local models.
   - Tolerant tool-call parsing, alias normalization, and JSON repair (`tools/native/harness/ToolCallParser.cs`, mirrored in `core/ai/tools/parse_calls.ts`).
   - Explicit `num_ctx` sizing from physical RAM (`ContextEngine.cs`) and pre-truncation auto-compaction (`core/ai/tools/context_compactor.ts`, `ContextEngine.cs`).
   - Fast vs. Plan mode (`PLAN.md` review before mutating workspace files), `todo_read`/`todo_write`, project verification command discovery (`ProjectVerifier.cs`), and partial Git worktree / subagent support (`AgentOrchestration.cs`).
3. **Security, Privacy & Host-Enforced Trust Model**:
   - Single enforcement point in the native host (`THREATS.md`, `PermissionEngine.cs`, `HarnessServer.cs`): UI checks are cosmetic; high-risk mutations (`full_auto`, shell exec, destructive deletes, persistent rules, MCP registration, hooks, schedules, disabling Offline mode) require the trusted channel (user-ACL Windows Named Pipe or native `WebMessageReceived` single-use `X-Sanctum-Approval` tokens).
   - Call-bound, single-use approvals bound to `(approvalId, sessionId, runId, callId, canonicalArgsSha256)` (`PermissionEngine.cs`).
   - Host-level `EgressHttpFactory.cs`: deny-by-default outbound allowlist, global Offline kill-switch, and append-only redacted egress ledger; WebView2 renderer locked with `--host-resolver-rules="MAP * ~NOTFOUND, ..."` for 0 background connections (`docs/adr/0104-standalone-embedded-webview2-and-tauri-decision.md`).
   - Untrusted-content delimiter wrapping (`UntrustedContent.Wrap` in `StateServices.cs`) with closing-tag breakout neutralization and persistent session taint tracking (`_taintedSessions` in `AgentLoop.cs`).
   - PowerShell AST command evaluator (`PowerShellAstEvaluator.cs`), Windows Job Objects with `KILL_ON_JOB_CLOSE`, memory/process caps, UI restrictions (`ProcessJobObject` in `Extensibility.cs`), and secret env-var stripping.
   - Content-hashed workspace trust (`WorkspaceTrust.cs`) for `.sanctum/*`, `AGENTS.md`, hooks, and MCP configs.
   - DPAPI (`CurrentUser`) optional encryption at rest + PBKDF2-HMAC-SHA256 (100k iter) + AES-256-CBC + HMAC-SHA256 portable archives (`DataAtRestCrypto.cs`), plus HMAC-SHA256 hash-chained redacted audit logs (`HarnessAuditLog` in `StateServices.cs`).
4. **Workspaces, Files, Checkpoints & Artifacts**:
   - Switchable isolated workspaces with canonical root validation, host-layer data isolation, attention inbox (`/v1/attention`), and export/import (`WorkspaceManager.cs`, `PROTOCOL.md`).
   - Right-side artifact viewer (`src/components/viewer/ArtifactViewerPanel.tsx`), lazy file tree (`WorkspaceFileTree.tsx`), sandboxed renderers for Markdown, HTML/SVG (`<iframe sandbox="">`), code, JSON, CSV, PDF, media (`FileContentRenderer.tsx`), per-hunk diff review (`DiffReviewModal.tsx`), shadow-git checkpoints & rewind, recoverable `tool-trash`, Deliverables ZIP export, and Open IDE integration (`CAPABILITIES.md`).
   - Experimental A2UI v0.9.1 rich replies (`A2uiService.cs`, `src/components/a2ui/A2uiSurfaceRenderer.tsx`), off by default.
5. **Memory, Local RAG, Speech & OCR**:
   - Host-owned memory store (`HostMemoryService` in `MemoryService.cs`) with global/workspace scopes, provenance tracking, secret redaction, 200-entry cap, untrusted-context save gate, and Settings Memory editor (`SettingsMemory.tsx`).
   - Hybrid local RAG with embedding/chunk versioning, hash incremental re-indexing, and Document Vault (`core/ai/rag/*`, `VaultService.cs`, `src/lib/vaultStorage.ts`).
   - Local-only Speech-to-Text (`core/ai/speech/whisperx_server.py`, `stt_download.py`: Qwen3-ASR-0.6B, Nemotron 3.5, Windows offline dictation) and local OCR (`core/ai/ocr/ocr_server.py`, Windows offline OCR + PaddleOCR-VL-1.6).
6. **Extensibility, Scheduler, Browser Agent & Feed Pane**:
   - Stdio MCP client manager with Job Object supervision (`Extensibility.cs`, `DesktopMcpEndpoints.cs`, `core/ai/mcp/client_manager.ts`) and `.sanctum/` skills/agents/commands/hooks discovery.
   - Basic interval scheduler (`HarnessScheduler` in `Extensibility.cs`): 10-second poll timer, `IntervalSeconds >= 60`, expiry check, `unattended: true` fail-closed execution, markdown run reports.
   - Optional `browser-use` Python sidecar (`packs/browser-agent/sidecar.py`, `DesktopBrowserEndpoints.cs`, `core/infra/security/browser_policy.ts`) controlling host Edge/Chrome with isolated profile, SSRF/DNS-rebinding blocks, and Pause/Take Over/Resume/Stop controls.
   - Isolated side Feed Pane (`FeedPaneController.cs`, `FeedAttentionEngine.cs`, `FeedNetworkPolicy.cs`, `FeedPaneTab.tsx`) with separate WebView2 profile and attention/wellbeing controls.
   - Independent split-view chat (`SplitChatPane.tsx`), manual signed self-updater (`UpdateVerifier.cs`), and window-close-to-tray run survival (`DesktopHost.cs`).

### Known Limits (Stated in `FEATURES.md` & `THREATS.md`)
- Windows-only (`.NET Framework 4.7.2`, WebView2, Named Pipes, DPAPI, Job Objects).
- `workspace_only` does **not** OS-sandbox approved shell commands.
- Local model tool reliability varies; tracked via 40-task eval suite.
- Dual-codebase drift between TypeScript (`core/`, `src/app/api/`) and production C# (`tools/native/`).

---

## 2. Current Stack

| Layer | Technology & Evidence |
|---|---|
| **Desktop Shell (Production)** | Native C# `.NET Framework 4.7.2` WinForms host (`tools/native/DesktopHost.cs`, 3,916 lines) embedding `Microsoft.Web.WebView2` (`vendor/webview2/`). Compiled offline via `tools/compile_desktop_host.py` using vendored Roslyn (`vendor/roslyn/csc.exe`) + `Newtonsoft.Json.dll` (`vendor/newtonsoft/`). |
| **Desktop Shell (Unused Stub)** | `src-tauri/` (`Cargo.toml`, `src/main.rs` — 30-line Tauri 2 stub, not used for production packaging). |
| **Backend / Agent Harness** | Embedded C# harness (`tools/native/harness/*.cs`, 32 files) exposing Protocol v1 over User-ACL Windows Named Pipe + authenticated loopback HTTP/SSE (`127.0.0.1:<port>/v1/*`). |
| **Frontend UI** | Next.js `15.5.28` (`package.json`, `next.config.ts`) static export served over WebView2 virtual host `https://sanctum.app`, React `19.0.0`, TypeScript `5.7.3`, Tailwind CSS `3.4.17`, Zustand `5.0.3` (`src/store/useAppStore.ts`), `lucide-react`, `@tabler/icons-react`, `sonner`, `@xterm/xterm`, `pdfjs-dist`, `mammoth`. UI shell is derived from Jan v0.8.7 (`src/components/jan/*`, `docs/adr/0103-pinned-jan-v087-ui-architecture.md`). |
| **Duplicate TS Core / Dev API** | `core/` (TypeScript domain, inference, RAG, tools, security) + `src/app/api/*` (42 Next.js API routes) used in dev/unit tests; production routes are intercepted by C# `DesktopHost.cs` and `HarnessServer.cs`. |
| **Storage** | **No SQLite.** Flat files under `%APPDATA%\Sanctum\`: hash-chained JSONL session logs (`SessionLog.cs`), offloaded blobs, JSON config/state files (`memory.json`, `schedules.json`, `permission_rules.json`, `audit.jsonl`, `workspaces/`), plus browser `localStorage` (`useAppStore.ts`) and IndexedDB (`src/lib/vaultStorage.ts`). |
| **Optional Sidecars / Packs** | Python 3.10+ venvs for `packs/browser-agent/sidecar.py` (`browser-use` + Playwright), `core/ai/speech/whisperx_server.py`, and `core/ai/ocr/ocr_server.py`. |
| **Testing & CI** | Node `--experimental-strip-types --test` (70+ test files in `tests/`), Playwright (`@playwright/test`), architecture check (`tools/check_architecture.py`), wiring inventory (`wiring.json`), evals (`evals/`). |

---

## 3. Module Inventory

| Directory / Area | Key Files | Role |
|---|---|---|
| **Native Desktop Host** | `tools/native/DesktopHost.cs`, `DesktopServices.cs`, `DesktopWorkspaceEndpoints.cs`, `DesktopBrowserEndpoints.cs`, `DesktopMcpEndpoints.cs`, `FeedPaneController.cs` | WinForms window, WebView2 hosting, virtual host mapping, tray icon, legacy `/api/*` handlers, embedded harness bootstrap. |
| **Native Agent Harness** | `tools/native/harness/HarnessServer.cs`, `AgentLoop.cs`, `Protocol.cs`, `SessionLog.cs`, `HarnessCli.cs` | Protocol v1 HTTP/SSE + Named Pipe server, run loop, taint tracking, hash-chained JSONL persistence, CLI entrypoint. |
| **Harness Providers & Tuning** | `tools/native/harness/Providers.cs`, `OllamaProvider.cs`, `ModelTiering.cs`, `ToolCallParser.cs`, `ContextEngine.cs` | `IModelProvider`, Ollama & loopback OpenAI-compatible adapters, model tiering, JSON tool-call repair, `num_ctx` & compaction. |
| **Harness Security & Data** | `tools/native/harness/PermissionEngine.cs`, `PowerShellAstEvaluator.cs`, `EgressHttpFactory.cs`, `DataAtRestCrypto.cs`, `StateServices.cs`, `WorkspaceTrust.cs`, `UpdateVerifier.cs`, `PrivacyPlatformHelpers.cs` | Single-point approvals, AST shell check, egress firewall/ledger, DPAPI & PBKDF2-AES-HMAC crypto, HMAC audit log, repo trust, signed updates. |
| **Harness Features** | `tools/native/harness/BuiltinTools.cs`, `AgentOrchestration.cs`, `Extensibility.cs`, `MemoryService.cs`, `VaultService.cs`, `WorkspaceManager.cs`, `WebTools.cs`, `ProjectVerifier.cs`, `A2uiService.cs`, `FeedAttentionEngine.cs`, `FeedNetworkPolicy.cs` | File/shell tools, worktrees/subagents, MCP & interval scheduler, memory, vault, workspaces, web fetch/search, A2UI, feed pane. |
| **Frontend App & Store** | `src/app/*`, `src/lib/harnessClient.ts`, `src/lib/hostBridge.ts`, `src/lib/vaultStorage.ts`, `src/store/useAppStore.ts`, `src/store/slices/*` | Next.js pages, Protocol v1 thin client, WebView2 bridge, IndexedDB vault, Zustand slices (`agent`, `chat`, `models`, `navigation`, `rag`, `telemetry`, `viewer`). |
| **Frontend Components** | `src/components/jan/*`, `src/components/chat/*`, `src/components/viewer/*`, `src/components/a2ui/*`, `src/components/terminal/*`, `src/components/ocr/*`, `src/components/speech/*`, `src/components/ui/*` | Jan-derived shell/settings/setup, chat composer/markdown/approval modal, artifact viewer/file tree/diff modal, A2UI renderer, xterm, STT/OCR pickers, primitive UI components. |
| **TypeScript Core & Contracts** | `contracts/*`, `core/ai/*`, `core/domain/*`, `core/infra/*` | Typed API contracts, error codes, hardware VRAM fit (`core/ai/hardware/fit.ts`), RAG (`core/ai/rag/*`), tool parser oracle (`core/ai/tools/parse_calls.ts`), browser SSRF policy (`core/infra/security/browser_policy.ts`), markdown sanitizer (`core/infra/security/content_sanitizer.ts`), OCR & STT Python servers. |
| **Packs & Build Tools** | `packs/browser-agent/*`, `packs/*/pack.json`, `tools/compile_desktop_host.py`, `tools/build_installer.py`, `tools/check_architecture.py` | Optional capability packs and Windows packaging scripts. |

---

## 4. Reuse, Rewrite, or Drop

Aligned with `./spec/00-brief.md` (Electron + React + TypeScript, local background service, SQLite, WSL2 containers per bot, Windows DPAPI/Credential Manager, calm messaging UX from `./spec/06-ui-design.md`).

### Reuse (Direct Code or Direct Port of Proven Design)
- **Local Model Interface & Reliability Patterns** (`tools/native/harness/Providers.cs`, `OllamaProvider.cs`, `ModelTiering.cs`, `ToolCallParser.cs`, `ContextEngine.cs`, `core/ai/tools/parse_calls.ts`, `core/ai/hardware/fit.ts`):
  - Directly reuse `core/ai/hardware/fit.ts` and `core/ai/tools/parse_calls.ts` (and its test corpus).
  - Port the exact Ollama `/api/show` + `/api/ps` probing, loopback-only OpenAI-compatible validation (`LocalOpenAiCompatibleProvider`), tiering (`minimal`/`standard`/`full`), and RAM-based `num_ctx` calculation into the new TS local service.
- **Security & Privacy Invariants** (`EgressHttpFactory.cs`, `PermissionEngine.cs`, `StateServices.cs`, `DataAtRestCrypto.cs`, `WorkspaceTrust.cs`, `core/infra/security/browser_policy.ts`, `core/infra/security/content_sanitizer.ts`):
  - Directly reuse `core/infra/security/browser_policy.ts` and `core/infra/security/content_sanitizer.ts`.
  - Port the deny-by-default egress barrier + ledger, untrusted-content delimiter wrapping + taint tracking, call-bound single-use approvals, HMAC-chained redacted audit log, and PBKDF2+AES-256 encrypted single-file backup/restore format.
- **Protocol v1 Event & Streaming Semantics** (`PROTOCOL.md`, `src/lib/harnessClient.ts`):
  - Reuse the replayable event-stream model (`?after=<seq>`), idempotency keys, single-writer run lock, and slow-consumer reconnect semantics for the background service <-> Electron UI protocol.
- **Rich Chat & Artifact Rendering Components** (`src/components/chat/MarkdownRenderer.tsx`, `src/components/viewer/FileContentRenderer.tsx`, `src/components/viewer/DiffReviewModal.tsx`, `src/components/ui/*`):
  - Reuse sandboxed Markdown/code/table/file renderers and diff viewer, restyled to `./spec/06-ui-design.md`.
- **Local RAG, OCR & STT Sidecars** (`core/ai/rag/*`, `core/ai/ocr/*`, `core/ai/speech/*`):
  - Reuse versioned hybrid RAG and offline OCR/STT engines as optional local capabilities.
- **Architecture & Eval Harness** (`tools/check_architecture.py`, `evals/`, `tests/` patterns):
  - Keep strict layer boundaries (`ui -> contracts -> domain -> ai -> infra`) and the 40-task local-model tool eval harness.

### Rewrite / Replace (with Justification)
1. **Desktop Shell (`tools/native/DesktopHost.cs` C# WinForms/WebView2 -> Electron + React + TypeScript)**:
   - *Why*: `DesktopHost.cs` is a 3,916-line `.NET Framework 4.7.2` (`LangVersion 5`) monolith compiled via vendored Roslyn, forcing a permanent C#/TypeScript split. Electron + TypeScript matches the brief, cleanly supports the frameless top-center always-on-top status overlay, system tray, `globalShortcut` (global Stop), and native `safeStorage` (DPAPI), while eliminating C# build complexity. *Condition*: Replicate Sanctum's ADR 0104 Gate 1 network silence in Electron (`session.webRequest` deny-by-default egress block, disable Chromium background services/telemetry).
2. **Backend Service (`tools/native/harness/*.cs` -> Local Node.js/TypeScript Background Service)**:
   - *Why*: Unifies `core/` and harness into a single TypeScript codebase (ending dual-implementation drift), natively runs MCP clients (`@modelcontextprotocol/sdk`), orchestrates WSL2 Docker/Podman containers, manages OAuth/API app connectors, and talks to SQLite directly. Bind strictly to `127.0.0.1` + user-ACL Named Pipe/IPC for trusted-channel approvals.
3. **Storage (`SessionLog.cs` JSONL + flat JSON + `localStorage`/IndexedDB -> SQLite)**:
   - *Why*: Flat JSON files (`memory.json`, `schedules.json`, `permission_rules.json`) and `localStorage` (`useAppStore.ts`) cannot cleanly handle multi-bot contacts, shared rooms, routine histories, per-bot activity logs, usage accounting, or relational queries. SQLite (WAL mode) is requested by the brief and keeps single-file backup/restore deterministic.
4. **Frontend Build & Shell (Next.js `15.5.28` + `src/components/jan/*` -> Vite + React + TypeScript + `./spec/06-ui-design.md`)**:
   - *Why*: Next.js is only used as a static export in production (`src/app/api/*` is dead in prod), and `src/components/jan/*` is a developer-workspace layout. Replacing with Vite + a calm messaging UI (left contacts, center chat, right collapsible bot panel) removes framework overhead and matches the brief.
5. **Browser Agent (`packs/browser-agent/sidecar.py` on host Edge/Chrome -> Per-Bot Linux Container on WSL2 via Docker/Podman)**:
   - *Why*: Host-side browser automation lacks a full isolated desktop per bot and risks leaking host state. A container per bot gives each bot its own browser + Linux desktop + live stream (VNC/WebRTC/frame stream) with safe human mouse/keyboard takeover while pausing the bot.
6. **Scheduler (`HarnessScheduler` in `Extensibility.cs` -> Full Routines Engine)**:
   - *Why*: Current scheduler only supports fixed `IntervalSeconds >= 60` polling and strictly `unattended: true` fail-closed runs. Must be rewritten for one-shot, weekday, time-window intervals, cron, app events, local webhooks, optional Windows wake-lock (`SetThreadExecutionState`), sleep handling, and 12-hour missed-run catch-up.

### Drop
- `src-tauri/` — unused 30-line Tauri stub (`src-tauri/src/main.rs`).
- `vendor/roslyn/`, `vendor/webview2/`, `vendor/newtonsoft/`, `tools/compile_desktop_host.py`, `tools/native/Sanctum.Desktop.csproj` — C# `.NET Framework 4.7.2` build toolchain.
- `src/app/api/*` — 42 duplicate Next.js dev API routes superseded by the local background service.
- `src/components/jan/*`, `docs/UI_PARITY.md`, `docs/ui-provenance.md`, `docs/ui-deviations.md` — Jan v0.8.7 developer-dashboard UI.
- `src/app/landing/*`, `src/components/landing/*`, `website/`, `brag-output/` — marketing/landing pages.
- `tools/native/FeedPaneController.cs`, `FeedAttentionEngine.cs`, `FeedNetworkPolicy.cs`, `src/components/viewer/FeedPaneTab.tsx` — embedded Instagram/social Feed Pane (outside the bots-as-contacts scope; confirm before permanently removing if item 11 requires parity).

---

## 5. Gap Analysis: Brief Requirements Missing in Sanctum

| Brief Requirement (`00-brief.md`) | Sanctum Today | Gap / What Is Missing |
|---|---|---|
| **1. Bots as contacts** (name, job, instructions, skills, model, permission level; switch model keeping chats/files/memory; later local voice) | **Missing** (has Workspaces + Sessions in `WorkspaceManager.cs`, not persistent Bot personas/contacts) | First-class Bot entity in SQLite (profile, job, instructions, skills, model, autonomy, per-bot workspace/container, status: `idle`/`working`/`needs you`/`failed`/`offline`), contact list UX, seamless model switching with preserved history/memory/files, natural-language bot creation ("Make Nova..."). |
| **2. Own computer** (browser + desktop per bot; watch live; human mouse/keyboard takeover for login/captcha; bot paused during takeover) | **Partial** (`packs/browser-agent/sidecar.py` has browser-only Pause/Take Over/Resume on host Edge/Chrome) | Per-bot Linux container on WSL2 (Docker/Podman) with full desktop + browser, live interactive viewport inside right panel's Computer tab, automatic bot pause on human input/takeover and clean hand-back, zero access to host Windows desktop. |
| **3. Routines** (once, daily on weekdays, every N min/hr in time window, cron, app event, webhook; keep plugged-in PC awake; 12h missed-run catch-up; chat creation + editable list; sleep policy) | **Partial** (`HarnessScheduler` in `Extensibility.cs` only does `IntervalSeconds >= 60` polling, fail-closed) | Full schedule parser (once, weekday, windowed interval, cron), local webhook listener & app-event triggers, Windows power/wake-lock integration (when plugged in), defined sleep/wake behavior + 12h catch-up window, conversational routine creation, and Routines management tab. |
| **4. Approvals** (one-tap cards for questions & risky steps: send/buy/delete/run/publish; per-bot autonomy; separate "send in my name" toggle; questions & missing sign-ins always reach user) | **Partial** (`PermissionEngine.cs` + `ToolApprovalModal.tsx` handle tool approvals; `/v1/sessions/:id/user-input-requested` exists) | Inline one-tap chat approval cards (e.g., Send / Edit / Cancel), semantic risk categories (`send`, `buy`, `delete`, `run`, `publish`), separate per-bot "Send in my name" permission gate, guaranteed human-escalation path for real questions and missing sign-ins regardless of autonomy level. |
| **5. Memory** (per-bot notes on preferences & people; read/edit/delete every note) | **Partial** (`MemoryService.cs` + `SettingsMemory.tsx` are global/workspace-scoped, not per-bot) | Per-bot scoped memory table (preferences, people/contacts, facts) with provenance & taint protection, surfaced directly in each bot's right-panel Memory tab with full read/edit/delete UI. |
| **6. Rooms** (multi-bot shared thread, handoffs, loop & turn limits, user steps in on approval) | **Missing** (only parent->child `spawn_subagent` in `AgentOrchestration.cs`, no shared multi-bot threads) | Multi-bot Room entity, turn-routing/handoff protocol, strict loop/turn ceilings, untrusted inter-bot message isolation (another bot's message cannot grant permissions), and user approval/intervention in shared threads. |
| **7. Apps & MCP** (GitHub, Notion, Linear, Stripe, Airtable, Todoist, Trello, ClickUp, HubSpot, Jira, Shopify, Cloudflare, Gmail app-password; any MCP server by URL or command; per-bot opt-in; later Composio / local MCP server) | **Partial** (stdio MCP client in `Extensibility.cs`; remote MCP gated off by default; zero first-party app connectors) | 13 built-in opt-in app connectors (including Gmail IMAP/SMTP via app password), URL/SSE/Streamable-HTTP + stdio MCP server support, per-bot app/tool allowlist UI, and later Composio + exposing Sanctum Desktop as a local MCP server. |
| **8. Secrets** (save login once; app auto-fills; model never sees secret in prompts/chats/logs/screenshots; optional 1Password) | **Missing** (`DataAtRestCrypto.cs` encrypts files at rest and `SecretsRedactor` redacts logs, but no credential vault or blind autofill) | Windows DPAPI / Credential Manager secret store, blind credential injection into bot container browser/forms so secrets never enter LLM context, chat, logs, or screenshots (masking password fields before capture), plus optional 1Password CLI/integration. |
| **9. Move in** (import bots from OpenClaw, Hermes Agent, Grok bot, or ChatGPT/Claude paste-in export prompt) | **Missing** | Importers/parsers for OpenClaw, Hermes Agent, and Grok bot formats, plus a guided "copy export prompt -> paste answer" flow for ChatGPT and Claude that creates a bot pre-populated with extracted memories/instructions. |
| **10. Glanceable status** (top-center overlay + tray icon showing who is working / needs user) | **Partial** (basic tray icon in `DesktopHost.cs` + `/v1/attention` endpoint, no overlay) | Always-on-top frameless top-center status pill/overlay window + rich tray icon/menu showing live bot states ("Quill needs a yes") across other Windows apps, clicking through to the exact bot/approval card. |
| **UI Layout & Feel** (left contacts, middle chat, collapsible right bot panel with 8 tabs; calm messaging UX; light/dark themes; keyboard nav; designed empty/loading/error states) | **Missing** (Jan developer-workspace layout in `src/components/jan/*`) | Complete UI implementation strictly following `./spec/06-ui-design.md` with the 8-tab right panel (`Computer`, `Routines`, `Memory`, `Permissions`, `Instructions`, `Skills`, `Model`, `Usage`). |
| **First-run onboarding** (hardware check, find/install Ollama or LM Studio, pick fitting model, create first bot) | **Partial** (`SetupScreen.tsx` + `core/ai/hardware/fit.ts` handle Ollama setup only) | Hardware profiler (RAM, VRAM, GPU) with explicit min/recommended specs & concurrent-bot limits, auto-detect/install Ollama or LM Studio, recommended model picker, and guided first-bot creation. |
| **Global Stop shortcut** | **Missing** (only in-app stop button / `/v1/sessions/:id/interrupt`) | OS-level Windows global hotkey (`globalShortcut`) that immediately halts all active bot runs and container actions from any app. |
| **Per-bot Activity Log & Usage** | **Partial** (`audit.jsonl` is global/session-level, developer-facing) | Human-readable per-bot Activity Log of every action taken (clickable/filterable) and per-bot Usage tab (tokens, runs, tool calls, container uptime). |
| **Encrypted single-file backup & restore (>=12 char password)** | **Partial** (`DataAtRestCrypto.cs` has PBKDF2+AES-256-HMAC archive primitives; `WorkspaceManager.cs` exports workspace JSON) | Unified one-file encrypted backup/restore covering SQLite DB, bot files, memories, routines, and (optionally/safely) secrets, enforcing >=12-character password policy. |
| **LM Studio first-class support** | **Partial** (`LocalOpenAiCompatibleProvider` supports loopback OpenAI endpoints manually) | Auto-discovery and first-class LM Studio model listing/capability handling alongside Ollama under one unified local provider interface. |
