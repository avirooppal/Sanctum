# Sanctum Codebase Cleanup Plan

- **Branch**: `cleanup/sanctum-audit` (branched from `main`, zero source code modified in Phase 1–2)
- **Date**: 2026-11-29
- **Status**: **AWAITING USER APPROVAL** (Phase 1 & Phase 2 complete; Phase 3 not started)

---

## 1. Phase 1: Baseline Results (Actual Commands & Outcomes)

| Command | Result | Details |
|---|---|---|
| `npx tsc --noEmit` | **PASS** (exit 0) | 0 TypeScript errors |
| `npm run check-arch` | **PASS** (exit 0) | 0 architectural boundary violations |
| `python tools/compile_desktop_host.py` | **PASS** (exit 0) | Compiled `deploy/installer/build_payload/Sanctum-Desktop.exe` (810,496 bytes, Roslyn 5.12.0) |
| `npm run build` | **TIMED OUT (>150 s, cancelled)** | Hung at `Creating an optimized production build ...` (note: `next.config.ts` does not set `output: "export"`; `tools/prepare_installer_payload.py` copies only `.next/server/app/index.html` + `.next/static/` + `public/`, and all 41 `src/app/api/*` routes are compiled unnecessarily) |
| `npm test` | **FAIL** (exit 1) | **322 tests**: **296 pass**, **14 fail**, **12 skipped** (72.9 s) |
| `python tools/exe-verify/verify_security.py` (with temp `APPDATA`) | **FAIL** (exit 1) | `FileNotFoundError`: `evals/results/exe/sec_loopback.log` missing (`os.makedirs(RESULTS_DIR, exist_ok=True)` omitted in script) |
| `tools/exe-verify/verify_data_safety.py`, `verify_downloads.py` | **NOT RUN (UNVERIFIED)** | Hardcode `%APPDATA%` writes; skipped to honor Hard Rule 3 until isolated |
| `tools/exe-verify/verify_standalone_window.py`, `verify_setup_ui.cjs`, `verify_workspace_ui.cjs`, `verify_first_model_setup.py` | **UNVERIFIED** | Require live desktop WebView2 GUI / Playwright / `~/.ollama/models/qwen3:1.7b` |

### 1.1 Baseline `npm test` Failures (14)

1. `tests/app_not_wrapper.test.ts:35` — UI virtual-host/streaming assertion failed (stale check against refactored transport).
2. `tests/chat_reliability.test.ts:18` — origin/session binding test failed.
3. `tests/chat_reliability.test.ts:46` — stop/abort transport test failed.
4. `tests/chat_reliability.test.ts:103` — retry attachment test (`string` arg `undefined`).
5. `tests/phase1a_harness.test.ts:325` — CLI end-to-end Named Pipe run timed out (`daemonExit=null`).
6. `tests/phase1b_harness.test.ts:230` — high-risk shell approval assertion (`0 !== 403`) because `WorkspaceTrust` blocks `run_command` in untrusted temp `wsDir` before approval is emitted.
7. `tests/phase1c_migration_and_reattach.test.ts:66` — legacy `threads.json` migration assertion failed.
8. `tests/phase2_safety_and_state.test.ts:96` — C#/TS permission-rules corpus mismatch on `rm_rf_root`.
9. `tests/phase3_context_and_agents.test.ts:87` — `AGENTS.md` / `.sanctum/rules` / repo map deep-equal mismatch.
10. `tests/phase3_one_chat_path.test.ts:32` — CLI run timed out (`The operation has timed out.`).
11. `tests/phase5_cleanup_migration_and_benchmarks.test.ts:144` — session create latency `283.1 ms` exceeded threshold under parallel test load.
12. `tests/phase6_feature_registry.test.ts:9` — `feature_registry.json` (`FEAT-WORKSPACES`) references missing file `tests/part_a4_workspace_ui.test.ts`.
13. `tests/settings_reality_gate.test.ts:37` — 5 denylist hits for literal word `"telemetry"` in `SettingsCapabilities.tsx` (lines 613, 720) and `SettingsMonitor.tsx` (lines 78, 114, 117).
14. `tests/settings_reality_gate.test.ts:74` — `SettingsNetworkActivity.tsx` failed interactive-controls regex check.

### 1.2 Baseline Skipped Tests (12)
All 12 skips are live-engine integration tests (`P1.2`, `P1.3`, `P2.2–P2.4`, `P3.1–P3.3`, `P5.4`, `P8.5–P8.6`) skipped because neither Ollama (`127.0.0.1:11434`) nor oracle `llama-server` (`127.0.0.1:18080`) was running during baseline.

### 1.3 UNVERIFIED Features & Manual Test Steps
- **Interactive WebView2 Desktop GUI (`Sanctum.exe` / `Sanctum-Desktop.exe`)**: launch `Sanctum.exe` with `%APPDATA%` pointed to a copy, verify window chrome, DPI scaling (100%/150%), chat send/stop/retry, Settings tabs, Feed Pane open/close + Offline destroy, and system tray exit.
- **GPU Inference (Ollama / VRAM offload)**: start local `ollama serve` with a small local model (e.g. `qwen3:1.7b`), run `npm test` to exercise the 12 skipped live-engine tests, and confirm `/api/ps` VRAM reporting.
- **Microphone / Local Windows Speech Dictation**: click mic button in ChatScreen, speak a phrase, confirm `System.Speech.Recognition.SpeechRecognitionEngine` transcribes locally with Offline mode ON.
- **OCR & WhisperX Python Sidecars**: start `core/ai/ocr/ocr_server.py` / `core/ai/speech/whisperx_server.py` and verify PDF scan / audio transcription.

---

## 2. Untracked & Ignored Files Inventory (Hard Rule 2 — None Deleted)

### Untracked files currently in workspace root / folders
- **Likely accidental / scratch artifacts (recommend delete ONLY with your approval)**:
  - `Unconfirmed 872849.crdownload` (incomplete Chrome download)
  - `cat-playing.mp4`, `cat-sleeping.mp4`, `golden-retriever.mp4`, `koala.mp4`, `toad.mp4` (root-level video files, zero code references)
  - `brag-output-2026-11-22-201821/` (20 files: generated launch video & Hyperframes artifacts; `.gitignore` only ignores `brag-output/`, not timestamped `brag-output-*/`)
- **Active hardening & inventory files created in this session (keep / commit)**:
  - `tools/egress-verify/` (`README.md`, `exceptions.json`, `parse_events.mjs`, `run_egress_verify.ps1`)
  - `tools/generate_wiring_inventory.mjs`, `wiring.json`
  - `tools/native/harness/AtomicFile.cs`, `PrivacyPlatformHelpers.cs`, `SandboxLauncher.cs`
  - `tests/p0_privacy_and_trust_hardening.test.ts`, `w1_wiring_inventory.test.ts`, `p1_sandbox_and_mcp_isolation.test.ts`, `p1_inference_robustness.test.ts`, `p1_taint_and_local_surfaces.test.ts`
- **Ignored directories**: `.next/`, `node_modules/`, `deploy/installer/build_payload/`, `brag-output/`, `__pycache__/`, `*.tsbuildinfo`.

---

## 3. Phase 2: Feature, Module & Artifact Inventory

Evidence comes from [wiring.json](file:///c:/Users/aviroop/Desktop/Sanctum/wiring.json) (148 C# routes, 67 UI calls with 0 unmatched, 40 settings keys, 33 WebMessages, 161 TS modules), ripgrep indirect-reference scans, `tools/prepare_installer_payload.py`, and `.github/workflows/`.

| Item | Class | Evidence | Files Affected | Proposed Action | User-Visible Effect | Risk |
|---|---|---|---|---|---|---|
| Core Chat, Sessions, Streaming, Workspaces, Vault, Memory, Feed Pane, Offline Mode, Egress Ledger, Local Speech, Shadow-Git Checkpoints, MCP Host Client | **WIRED** | 67/67 UI `fetch()` calls match C# routes in `tools/native/**`; covered by passing host/harness tests | `src/components/**`, `tools/native/**` | **Keep** | None | None |
| `src/app/api/**` (41 Next.js route handlers) | **DUPLICATE / DEAD IN PACKAGED APP** | `tools/prepare_installer_payload.py` packages ONLY `.next/server/app/index.html` + `.next/static/` + `public/`. Packaged `Sanctum.exe` serves all `/api/*` and `/v1/*` from C# (`DesktopHost.cs`, `DesktopWorkspaceEndpoints.cs`, `HarnessServer.cs`). `src/app/api/*` is never shipped in `Sanctum.exe` and only slows `next build` / creates logic drift. | `src/app/api/**` (41 files) | **Remove** after verifying no test imports them directly (check `tests/api_contracts.test.ts` first) | None in desktop app (faster builds) | Medium (dev `next dev` without C# host would lose mock routes) |
| `core/ai/tools/tool_router.ts` | **DEAD** | 0 imports/references across `src/`, `core/`, `apps/`, `tools/`, `tests/` | `core/ai/tools/tool_router.ts` | **Remove** | None | Low |
| `src/components/hub/HardwareConfigModal.tsx` | **DEAD** | 0 imports/references across entire repo | `src/components/hub/HardwareConfigModal.tsx` | **Remove** | None | Low |
| `src/components/diff/DiffPreviewModal.tsx` | **DEAD** | 0 imports/references across entire repo | `src/components/diff/DiffPreviewModal.tsx` | **Remove** | None | Low |
| `src/components/checkpoints/CheckpointDrawer.tsx` | **DEAD** | 0 imports/references across entire repo | `src/components/checkpoints/CheckpointDrawer.tsx` | **Remove** | None | Low |
| `src/components/viewer/BrowserAgentTab.tsx` | **DEAD** | 0 imports/references across entire repo | `src/components/viewer/BrowserAgentTab.tsx` | **Remove** | None | Low |
| `src/components/ui/card.tsx` | **DEAD** | 0 imports/references across entire repo | `src/components/ui/card.tsx` | **Remove** | None | Low |
| `src/components/a2ui/A2uiSurfaceRenderer.tsx` | **PARTIAL** | Never imported/mounted by any page or component; only read as raw text in `tests/phase3b_a2ui_ui_and_model.test.ts` | `src/components/a2ui/A2uiSurfaceRenderer.tsx`, `tools/native/harness/A2uiService.cs`, `tests/phase3b_a2ui_*` | **Choose**: wire into `ChatScreen.tsx` OR remove A2UI feature completely | If removed: removes unused A2UI tool | Low |
| `core/ai/*` non-UI TS modules (14 files: `ollama_client.ts`, `debug_gate.ts`, `debug_token.ts`, `inspect.ts`, `trace.ts`, `assemble.ts`, `context_compactor.ts`, `executor.ts`, `parse_calls.ts`, `permission_gate.ts`, `permissions.ts`, `scheduler.ts`, `schema.ts`, `types.ts`) | **DUPLICATE (test-only / api-only)** | All inference, tool parsing, permissions, compaction, and scheduling run in C# (`tools/native/harness/`). These TS copies are only imported by legacy TS unit tests and `src/app/api/*`. Note: `parse_calls.ts` serves as oracle for `tests/phase1b_harness.test.ts`. | `core/ai/inference/*`, `core/ai/observability/*`, `core/ai/prompts/*`, `core/ai/tools/*` | **Keep `parse_calls.ts` oracle & 14 UI-imported helpers for now**; remove `debug_token.ts` (api-only) with `src/app/api/*`; migrate remaining TS-only duplicates in small commits | None | Medium |
| `core/ai/ocr/*` & `core/ai/speech/*` (Python sidecars) | **UNVERIFIED (WIRED IN UI/HOST)** | Referenced by `src/lib/attachments.ts`, `SetupScreen.tsx`, `DesktopWorkspaceEndpoints.cs` | `core/ai/ocr/*.py`, `core/ai/speech/*.py` | **Keep** (remove tracked `__pycache__/*.pyc` if any) | Preserves local OCR & WhisperX | Low |
| `src-tauri/` (4 files: `Cargo.toml`, `tauri.conf.json`, `capabilities/default.json`, `src/main.rs`) | **DEAD (legacy shell)** | Sanctum builds pure C# WinForms + WebView2 (`Sanctum-Desktop.exe`). Only referenced by `tests/app_not_wrapper.test.ts` and `docs/adr/0104-*` | `src-tauri/**`, `tests/app_not_wrapper.test.ts` | **Remove `src-tauri/`** (update `app_not_wrapper.test.ts` to assert C# host config instead, or keep if Tauri migration is still planned) | None | Low |
| `class-variance-authority` npm dependency | **DEAD** | 0 imports across `src/`, `core/`, `apps/`, `tools/`, `tests/`; listed only in `package.json` & `tools/package_distribution.py` | `package.json`, `package-lock.json`, `tools/package_distribution.py` | **Remove** | Smaller `node_modules` | Low |
| `autoprefixer` npm dependency | **WIRED** | Used in `postcss.config.mjs` | `package.json`, `postcss.config.mjs` | **Keep** | None | None |
| `website/` (3 files) | **WIRED (CI)** | Deployed by `.github/workflows/deploy-pages.yml` | `website/**` | **Keep** | Preserves GitHub Pages site | None |
| `public/sanctum-preview.jpg` | **DEAD** | 0 references in `src/`, `website/`, `tools/`, `docs/` | `public/sanctum-preview.jpg` | **Remove** (after verifying README doesn't link it) | Smaller packaged payload | Low |
| `public/mascot.jpg` & `assets/icons/contact_sheet.png` | **WIRED** | `mascot.jpg` used in `ChatScreen.tsx` & `FeedPaneTab.tsx`; `contact_sheet.png` generated by `generate_icon.py` and checked in `jan_parity_flow.test.ts` | `public/mascot.jpg`, `assets/icons/contact_sheet.png` | **Keep** | None | None |
| `apps/ui/api-client/index.ts` & `apps/ui/i18n/strings.ts` | **PARTIAL (test-only)** | `strings.ts` imported only by `tests/ui_strings.test.ts`; `api-client/index.ts` not imported by `src/` | `apps/ui/**` | **Keep or consolidate** (do not delete until confirmed unused by external tooling) | None | Low |
| `appearance.wallpaperBlur`, `appearance.wallpaperOpacity` settings | **PARTIAL (write-only)** | Written in UI settings, never read by any renderer or C# host | `src/components/jan/**` | **Fix (apply CSS) or Remove controls** | Removes dead sliders or makes them work | Low |
| `tools/exe-verify/verify_security.py` | **PARTIAL** | Crashes with `FileNotFoundError` because `evals/results/exe/` is not auto-created | `tools/exe-verify/verify_security.py` | **Fix** (`os.makedirs(RESULTS_DIR, exist_ok=True)`) | Restores security verification script | Low |
| `feature_registry.json` (`FEAT-WORKSPACES`) | **PARTIAL** | References missing `tests/part_a4_workspace_ui.test.ts`, causing `tests/phase6_feature_registry.test.ts` to fail | `feature_registry.json` | **Fix** (point to existing workspace tests `part_a1`/`part_a2`/`part_a3` or add `part_a4`) | Fixes baseline test failure | Low |
| Root untracked clutter (`Unconfirmed 872849.crdownload`, `cat-*.mp4`, `golden-retriever.mp4`, `koala.mp4`, `toad.mp4`, `brag-output-2026-11-22-201821/`) | **DEAD (untracked)** | Zero references anywhere in repo | Root directory | **Delete with your approval** + add `brag-output-*/` and `*.crdownload` to `.gitignore` | Cleaner repo root | None |

---

## 4. Security / Privacy / Permissions / Persistence / Migration / Update `PARTIAL` Items (Your Decision Required)

Per your instructions, these items touch trust boundaries, persistence, migrations, or updates and are listed separately so you can choose **Fix** vs **Remove**:

| # | Item | Area | Current Gap / Evidence | Proposed Fix vs Removal |
|---|---|---|---|---|
| 1 | `tests/phase2_safety_and_state.test.ts:96` (`rm_rf_root` mismatch) | **Permissions / Shell Safety** | C# `PowerShellAstEvaluator` returned `"ask"` instead of `"deny"` on `rm_rf_root` fixture case, diverging from TS corpus. | **Recommend FIX**: harden `PowerShellAstEvaluator.cs` so `rm -rf /` / `rm_rf_root` returns hard `deny` matching the corpus. |
| 2 | `privacy.diagnosticOptIn` & `privacy.strictConsentPrompt` settings keys | **Privacy / Permissions** | Listed as read-only in `wiring.json` — no UI toggle writes them, so user cannot change them from Settings. | **Recommend FIX or REMOVE**: either wire explicit toggles in Privacy settings or remove dead keys if superseded by Egress Policy / Offline Mode. |
| 3 | `agent.enableCheckpoints`, `agent.postEditHook`, `agent.requireHunkApproval`, `agent.runPostEditHook` settings keys | **Permissions / Persistence** | Read-only in `wiring.json` — no Settings UI control writes them. | **Recommend FIX or REMOVE**: wire into Settings UI or remove dead reads if controlled via `.sanctum/` + WorkspaceTrust. |
| 4 | `tests/phase1c_migration_and_reattach.test.ts:66` (legacy `threads.json` migration) | **Persistence / Migration** | Baseline test failed; migration path may have drifted from current `SessionLogStore` format. | **Recommend FIX**: inspect and fix migration regression so existing users' `threads.json` imports cleanly. |
| 5 | `tests/phase1a_harness.test.ts:325` & `tests/phase3_one_chat_path.test.ts:32` (CLI Named Pipe `run` timeout) | **Permissions / Trusted Channel** | CLI `Sanctum-Desktop.exe run` timed out connecting over Named Pipe in baseline test. Needs investigation (may relate to `IsTrustedPipeClient` or CLI pipe handshake). | **Recommend FIX**: diagnose & fix CLI Named Pipe `run` path without weakening S1 pipe PID/image verification. |
| 6 | `tools/exe-verify/verify_data_safety.py` & `verify_downloads.py` | **Persistence / Update Safety** | Hardcode `%APPDATA%` instead of `--data-dir` / isolated temp profile, making them unsafe to run on a dev machine with real user data. | **Recommend FIX**: accept `--data-dir` / isolate `APPDATA` to a temp copy inside the scripts. |
| 7 | `SettingsNetworkActivity.tsx` & `SettingsCapabilities.tsx` / `SettingsMonitor.tsx` | **Privacy UI** | `tests/settings_reality_gate.test.ts` fails on literal `"telemetry"` wording in privacy explanations and interactive-control regex on `SettingsNetworkActivity.tsx`. | **Recommend FIX**: adjust copy/controls (or confirm if reality-gate denylist should allow `"Zero Telemetry"`). |

---

## 5. Stop Point — Waiting for Approval

No source code or untracked files have been deleted or modified during Phase 1–2.
Reply with which items you approve for **Phase 3 (Remove — one commit per feature/module)**, **Phase 4 (Tidy)**, and your choices on **Section 4 (Security/Privacy/Persistence/Migration items #1–#7)**.
