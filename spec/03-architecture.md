# Sanctum Desktop — Architecture (`03-architecture.md`)

Single source of truth for process topology, deep modules, narrow interfaces, data flows, and repository layout.
Requirements live in [02-requirements.md](./02-requirements.md); SQLite schema in [04-data-model.md](./04-data-model.md); security controls in [05-security-privacy.md](./05-security-privacy.md).

---

## 1. Process Topology & Trust Channels

```text
+-------------------------------------------------------------------+
| Electron Main Process (Node/TS)                                   |
| - Main Window (Vite + React + TS, ./spec/06-ui-design.md)         |
| - Overlay Window (frameless, always-on-top, top-center pill)      |
| - System Tray, Global Stop (globalShortcut), DPAPI (safeStorage)  |
| - Chromium egress lock (session.webRequest deny-by-default)       |
+-------------------------------+-----------------------------------+
                                |
        Trusted Channel: User-ACL Windows Named Pipe (approvals,
        high-risk mutations, secrets, global stop)
        Stream Channel:  Loopback HTTP+SSE 127.0.0.1:<port>/v1/*
                         (Bearer token, strict Host/Origin check)
                                |
+-------------------------------v-----------------------------------+
| Local Background Daemon (Node/TS user-session process)            |
| - Survives window close; auto-starts on Windows user sign-in      |
| - Modules: Harness, Providers, ContainerMgr, Routines,            |
|            Connectors/MCP, Security/Egress, Storage (SQLite WAL)  |
+-------+------------------+------------------+---------------------+
        |                  |                  |
        v                  v                  v
  Loopback LLM        WSL2 Container      Host Local Egress Proxy
 (Ollama / LM Studio  (Podman / Docker)   (127.0.0.1:<proxyPort>)
  / OpenAI-local)     Rootless, no host   Enforces allowlist, SSRF
                      mounts, noVNC on    block, Offline kill-switch
                      127.0.0.1           & egress ledger
```

---

## 2. Core Modules & Narrow Interfaces

Five deep modules inside the background daemon keep coupling low and testability high. Dependency rule: `ui -> contracts -> daemon/services -> daemon/adapters` (never reverse).

### 2.1 `ModelProvider` (`packages/core/providers/`)
- **Interface:**
  - `listModels(): Promise<ModelInfo[]>`
  - `getCapabilities(model: string): Promise<ModelCapabilities>` (`tools`, `vision`, `thinking`, `contextLength`, `sizeBytes`)
  - `streamChat(req: ChatRequest, onDelta, signal: AbortSignal): Promise<TurnResult>`
  - `unload(model: string): Promise<void>`
- **Implementations:** `OllamaProvider`, `LmStudioProvider`, `LoopbackOpenAiProvider` (rejects non-loopback hosts), `MockModelProvider` (scripted JSON fixtures for offline CI).
- **Internal logic:** RAM-aware `num_ctx` sizing (ported from `ContextEngine.cs`), pre-delta retries (max 2), tolerant tool-call JSON repair (`parse_calls.ts`), and VRAM/RAM pressure unload.

### 2.2 `AgentHarness` (`packages/core/harness/`)
- **Interface:**
  - `startRun(botId, threadId, input, trigger): Promise<RunHandle>`
  - `resolveApproval(approvalId, decision, editedArgs?): Promise<void>`
  - `stopRun(runId)` / `stopAll(reason: 'user_global_stop')`
  - `subscribeEvents(threadId, afterSeq): AsyncIterable<ProtocolEvent>`
- **Internal logic:** Serialized inference queue (1 active on Min tier, also serializing Chief-of-Staff delegated worker runs), model tiering (`minimal`/`standard`/`full`), active tool budget (`<= 10` tools/turn) filtered by bot role (delegation-only tools for Chief of Staff; standard local/web/sandbox/app tools governed by approval level + connected apps + working folder for regular bots), step/time/loop breakers (10/16/24 steps, wall-clock run timeout, 2x repeat, fail-fast `ToolInfrastructureError`), persistent taint tracking ([05-security-privacy.md](./05-security-privacy.md#4-prompt-injection--taint)), Plan mode, Undo checkpoints, lazy skill body loading (`read_skill`), and Chief-of-Staff delegation coordinator (`DelegationManager`).

### 2.3 `ContainerRuntime` (`packages/core/computer/`)
- **Interface:**
  - `ensureRunning(botId): Promise<ComputerSession>` (returns localhost noVNC WS URL + Playwright bridge endpoint)
  - `execBrowserAction(botId, action): Promise<ActionResult>` (DOM-first Playwright + blind `fill_secret` + masked screenshot)
  - `execCommand(botId, command, timeoutMs?): Promise<SandboxExecResult>` (non-root `/home/bot` execution only)
  - `pauseForHuman(botId)` / `resumeFromHuman(botId)`
  - `stop(botId)` / `freezeAll()`
- **Implementations:** `PodmanWslRuntime` (preferred), `DockerWslRuntime`, `MockContainerRuntime` (fake DOM/frames/exec/login gates for offline CI). Auto-detected lazily on live daemon startup without blocking launch.

### 2.4 `RoutineEngine` (`packages/core/routines/`)
- **Interface:** `upsert(routine)`, `delete(id)`, `triggerNow(id)`, `handleWebhook(path, payload)`, `onSystemResume()`.
- **Internal logic:** Cron/interval/weekday/once scheduler, AC-only Windows `SetThreadExecutionState` wake-lock (5 min pre-run), 12-hour coalesced catch-up on wake/startup, 24-hour unattended approval expiry.

### 2.5 `ToolRegistry & SecurityGate` (`packages/core/security/`, `packages/core/connectors/`, `packages/core/capabilities/`)
- **Interface:** `listToolsForBot(botId)`, `evaluateCall(ctx, tool, args): PermissionDecision`, `executeTool(ctx, tool, args, approvalToken?)`.
- **Internal logic:** Single enforcement point ([05-security-privacy.md](./05-security-privacy.md#1-trust-boundaries--single-enforcement-point)), per-bot approval levels (`read_only` | `ask_first` | `auto_edits` | `full_access`, snapshotted per thread until `"Apply to every chat"`), exact-match sandbox command allowlist, per-bot daily send policy (`never` | `ask_each_time` | `daily_limit`), `HostFolderSandbox` (single `Private` or user-chosen working folder with `realpath` junction/symlink containment) + Windows Recycle Bin delete adapter, DPAPI secret vault + redactor, stdio+URL MCP client manager, curated GitHub/Linear/Gmail connectors, local RAG/PDF/OCR/STT sidecar bridges, GitHub-pinned `SkillInstaller` (no `npx skills`), loopback-only SearXNG (`web_search`) & `HybridWebReader` (Firecrawl Local + `BuiltinLocalReader` fallback) with pre-flight & post-redirect SSRF checks, and HMAC-chained `AuditLog`.

### 2.6 `InstallLedger`, `InventoryScanner` & `UninstallEngine` (`packages/core/uninstall/`)
- **Interface:**
  - `record(event: OwnershipEvent): Promise<void>` / `readAll(): OwnershipEvent[]` / `compact(): Promise<void>`
  - `scanInventory(mode): Promise<InventoryReport>` (files, shortcuts, registry, startup, tasks, firewall, WER, temp, processes, listeners, containers, images, volumes, WSL distros, models, components; sizes + resolved ownership)
  - `buildPlan(selection, mode: 'delete_all' | 'keep_data' | 'data_only'): UninstallPlan`
  - `applyPlan(plan, onProgress): Promise<UninstallResult>` / `resume(jobFile): Promise<UninstallResult>`
- **Hosts (same code path):** daemon for `Settings > Advanced`; Electron main for `--uninstall-page`; the NSIS custom uninstall hook; the standalone cleanup tool. The engine is a dependency-light module (Node `fs`/`path`/`child_process`, registry through `reg.exe`/PowerShell, container CLIs) with no Electron, SQLite, or native modules, so it can run while the app is closing and after the app is gone.
- **Internal logic:** append-only `install-ledger.jsonl` + installer `install-manifest.json` merge; ownership proof (installId, `.sanctum-owned` marker, container labels, exact known names); path allowlist + reparse/UNC/root guards; exact-name/label container removal (never `prune`); locked-file retry + per-user `RunOnce` resume job; result JSON with Removed / Kept / Could not remove. Full inventory and rules in [08-uninstall-inventory.md](./08-uninstall-inventory.md).

---

## 3. Key Data Flows

### 3.1 Chat Turn with Approval & Takeover
1. UI sends `POST /v1/threads/:id/messages` (with `idempotencyKey`) -> daemon persists user message in SQLite, enqueues run, streams events over SSE (`?after=<seq>`).
2. `AgentHarness` assembles prompt (bot instructions + `<= 1,500` tokens of bot memories + `<= 10` tools) and calls `ModelProvider.streamChat`.
3. Tool call arrives -> `ToolCallParser` repairs/validates JSON -> `SecurityGate` evaluates autonomy + taint + risk class.
4. If `Ask`: daemon emits `approval_requested`, sets bot state `needs you`, Electron updates tray + top-center overlay. User clicks one-tap card -> Electron sends approval over **Named Pipe** -> daemon verifies single-use `(approvalId, callId, argsSha256)` and executes tool.
5. If container hits login/CAPTCHA: bot emits `takeover_requested`, pauses loop, opens `Computer` tab; user interacts via localhost noVNC, clicks **Hand Back** -> daemon resumes loop with fresh DOM snapshot.

### 3.2 Global Stop Flow (`< 500 ms`)
1. User presses `Ctrl+Alt+S` from any Windows app -> Electron `globalShortcut` fires.
2. Electron sends `POST /v1/control/stop-all` over Named Pipe.
3. Daemon triggers `AbortController` on all active LLM streams, calls `ContainerRuntime.freezeAll()`, cancels pending tool calls, marks runs `stopped`, logs `user_global_stop`, and broadcasts state update to UI/overlay.

### 3.3 Uninstall Flow
1. Entry point is `Settings > Advanced`, the NSIS uninstaller (`--uninstall-page`), or silent `Uninstall.exe /S`. The engine reads `install-manifest.json` + `install-ledger.jsonl` and runs `scanInventory()` against the live machine (read-only).
2. `buildPlan()` merges manifest/ledger/scan, resolves ownership (`sanctum` | `preexisting` | `user` | `windows`), computes sizes, and marks conflicts. The UI shows the checklist (all removable rows checked by default; pre-existing/user rows disabled with reasons) and offers **Export a backup first**.
3. `applyPlan()` gracefully closes Sanctum, stops the daemon/child processes, stops/removes only verified Sanctum containers/images/volumes, then deletes verified files/shortcuts/registry/startup/registrations. Locked items are retried; unresolved ones get a per-user `RunOnce` resume job.
4. The engine writes `uninstall-result.json` (Removed / Kept / Could not remove + reasons) and exits `0` or partial `2`. NSIS then removes the remaining install shell/uninstaller last. The final screen is shown by the app/cleanup UI; silent mode relies on the result file.

### 3.4 Installer Update Flow (No Cleanup)
1. electron-builder launches the previous `Uninstall.exe` in silent mode with `--updated` before installing the new version.
2. Sanctum's custom uninstall hook detects `${isUpdated}`/`--updated` first and returns before reading the ledger or stopping/deleting anything.
3. The new installer writes a new `install-manifest.json` (same `installId`, new version/paths) and the app appends `install`/`adopt` ledger events. No `delete` events are written, `deleteAppDataOnUninstall` stays `false`, and data/containers/images are untouched.

---

## 4. Folder Structure

```text
SanctumBot/
  spec/                         # 00-brief.md .. 06-ui-design.md
  packages/
    contracts/                  # Shared TS types, Zod schemas, Protocol v1 events, error codes
    core/
      providers/                # IModelProvider, Ollama, LM Studio, LoopbackOpenAI, Mock
      harness/                  # AgentLoop, Tiering, ToolCallParser, ContextCompactor, Rooms
      computer/                 # IContainerRuntime, Podman/Docker WSL2, Playwright bridge, Mock
      routines/                 # Scheduler, Cron/Window parser, WakeLock, CatchUp, Webhooks
      connectors/               # MCP client (stdio+HTTP/SSE), GitHub, Linear, Gmail
      security/                 # SecurityGate, EgressProxy, Taint, SecretsVault, AuditLog, Crypto
      storage/                  # SQLite (WAL) migrations, repositories, Backup/Restore, SanctumMigrator
      importers/                # ChatGPT/Claude paste parser (+ v1.1 OpenClaw/Hermes/Grok)
      capabilities/             # Carried-over RAG, OCR/STT sidecar bridges, Checkpoints
      uninstall/                # InstallLedger, InventoryScanner, UninstallEngine, path/ownership guards
  apps/
    daemon/                     # Local background service entrypoint (Named Pipe + 127.0.0.1 HTTP/SSE)
    uninstaller/                # Headless engine CLI bundled for NSIS + standalone cleanup tool
    desktop/
      main/                     # Electron main, tray, overlay window, globalShortcut, safeStorage
      preload/                  # Minimal contextBridge IPC (no Node exposure to renderer)
      renderer/                 # Vite + React + TS UI (strictly per ./spec/06-ui-design.md)
  container/
    bot-image/                  # Rootless Linux Dockerfile (Xvfb, Openbox, Chromium, Playwright, noVNC)
  tests/
    unit/                       # Pure module tests (parser, policy, scheduler, crypto, migrations)
    integration/                # Daemon Protocol v1 tests with MockModelProvider + MockContainerRuntime
    e2e/                        # Playwright Electron E2E tests (100% offline)
    evals/                      # Carried-over 40-task local-model tool eval suite
  scripts/
    uninstall-snapshot.ps1      # Before/after FS/registry/process/container snapshot + diff
```

### 4.1 Packaging & Uninstall Hooks

- `electron-builder.yml` keeps `perMachine: false`, `allowElevation: false`, and **`deleteAppDataOnUninstall: false`**. Sanctum's own engine, not electron-builder's `RMDir /r`, decides what data to delete.
- The NSIS installer writes `install-manifest.json` and bundles the self-contained uninstall engine under the install dir/resources. `customUnInit`/`customUnInstall` macros:
  - return immediately when `${isUpdated}` / `--updated` is present;
  - map `/S` + `--keep-data` (alias `/KEEP_DATA`) to the engine mode;
  - launch the app uninstall page when interactive, with a native fallback page if the app cannot start;
  - run the headless engine with `--apply` and capture its exit code/result JSON;
  - remove the install shell/uninstaller last.
- The standalone cleanup tool is the same engine CLI packaged as a portable executable/zip (no installer), so orphan cleanup and installed uninstall share one implementation.

---

## 5. Unresolved Items & Assumptions Used

| Item | Assumption Used |
|---|---|
| SQLite Node binding (`better-sqlite3` vs Node built-in `node:sqlite`) | Assumed `better-sqlite3` (mature synchronous WAL performance, widely tested in Electron/Node) unless Node 22+ `node:sqlite` stabilizes without experimental flags. |
| Windows Named Pipe + `SetThreadExecutionState` access from Node | Assumed Node `net.createServer('\\\\.\\pipe\\...')` with a small PowerShell/N-API helper for user-only pipe ACLs and `SetThreadExecutionState`. |
| Daemon process ownership | Assumed Electron Main launches the daemon detached on startup if not already running, and Windows Startup shortcut launches daemon at user sign-in so routines run even before the UI opens. |
| Uninstall engine runtime | Assumed one TypeScript engine bundled as a self-contained Windows executable (Node SEA or equivalent) and reused by the daemon, NSIS hook, and standalone cleanup tool. PowerShell-only fallback evaluated in `T-31` if packaging size/signing is unacceptable. |
| Uninstall primary UI host | Assumed in-app full-screen flow (`--uninstall-page` / Settings), with a native NSIS fallback page when the app cannot launch. |
| Locked-file reboot scheduling | Assumed per-user `HKCU\...\RunOnce` resume job; `PendingFileRenameOperations` only when already elevated. |
