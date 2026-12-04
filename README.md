<p align="center">
  <img src="apps/desktop/renderer/assets/logo.jpg" alt="Sanctum Desktop Logo" width="84" style="border-radius: 16px;" />
</p>

<h1 align="center">Sanctum Desktop</h1>

<p align="center">
  <strong>Strictly local, private Windows desktop app where local-LLM AI helpers live as contacts.</strong><br/>
  Zero cloud LLMs. Zero telemetry. Zero accounts. Isolated WSL2 bot computers, blind DPAPI secrets, routines, and calm messaging UX.
</p>

---

## Screenshots

### Core Chat & Inline Approvals (Light & Dark)

| Light Mode | Dark Mode |
|---|---|
| ![Sanctum Desktop — Light Mode Chat](docs/screenshots/chat-light.png) | ![Sanctum Desktop — Dark Mode Chat](docs/screenshots/chat-dark.png) |

### Collapsible Right Bot Panel & Bot Computer Takeover

| Right Bot Panel (Dark) | Bot Computer — Take Control / Hand Back (Light) |
|---|---|
| ![Right Bot Panel Overview](docs/screenshots/panel-overview-dark.png) | ![Bot Computer Live View & Takeover](docs/screenshots/panel-computer-light.png) |

### First-Run Onboarding & Connect Apps / MCP Settings

| First-Run Onboarding | Settings — Connect Apps & MCP (Dark) |
|---|---|
| ![First-Run Onboarding Wizard](docs/screenshots/onboarding-light.png) | ![Connect Apps & MCP Settings](docs/screenshots/settings-apps-dark.png) |

---

## Key Features (MVP v1.0)

- **Bots as Contacts (`REQ-001`–`REQ-004`):** Create, edit, and chat with local AI helpers in a calm 3-pane messaging UI (Light & Dark themes, locally bundled `Inter` & `JetBrains Mono`, WCAG AA contrast). Switch a bot's local model anytime while preserving 100% of its chat history, files, memories, routines, and permissions.
- **Strictly Local Model Providers (`REQ-005`–`REQ-006`):** Unified interface for **Ollama**, **LM Studio** (auto-detected on `127.0.0.1:1234`), and loopback OpenAI-compatible servers. Non-loopback provider URLs are rejected. Built-in tool-call JSON repair (`<= 2` retries), `<= 10` active tools per turn, tier step caps (`10 / 16 / 24`), 2× consecutive identical-call loop breaker, and RAM-aware `num_ctx` sizing for 16 GB CPU-only machines (`qwen3:4b` default baseline).
- **Per-Bot Isolated WSL2 Computer (`REQ-007`–`REQ-008`):** Rootless Linux container (`Podman` preferred, `Docker` supported) with Xvfb, Openbox, Chromium, Playwright DOM-first bridge, and localhost noVNC (`2 GB RAM / 2 vCPU / 128 PIDs`, `--cap-drop=ALL`, zero host mounts, 10-min idle auto-stop). Click **Take control** to pause the bot immediately and **Hand back** to resume.
- **Routines Engine (`REQ-009`–`REQ-010`):** Supports `once`, `daily_weekdays`, `interval_window`, 5-field `cron`, `app_event`, and `127.0.0.1` bearer-token `webhook` triggers. Includes AC-only Windows `SetThreadExecutionState` wake-lock (never on battery), 12-hour coalesced `[Catch-up]` vs. `skipped_missed`, and 24-hour unattended approval expiry.
- **Inline Approvals & Prompt-Injection Taint (`REQ-011`):** 4 autonomy levels (`ask_first`, `auto_read_only`, `auto_safe`, `full_access`), separate `allow_send_as_user` toggle, hard Always-Ask floor (`buy`, `delete`, `publish`, `question`, `signin`, `permission`), call-bound single-use approvals, and persistent run taint (`runs.tainted = 1`) with `<untrusted_*_content>` delimiter neutralization.
- **DPAPI Secrets Vault & Blind `fill_secret` (`REQ-013`):** Origin-pinned secrets encrypted with Windows DPAPI (`CurrentUser`) plus optional user-approved 1Password `op` CLI. The LLM sees opaque handles only; secrets are injected blindly into DOM inputs, masked in screenshots, and scrubbed (raw, URL-encoded, Base64, JSON-escaped) across prompts, messages, tool outputs, and logs.
- **Opt-In MCP & Curated Apps (`REQ-014`):** Arbitrary stdio (secret-env stripped) and Streamable HTTP/SSE MCP servers plus curated **GitHub** (5 tools), **Linear** (4 tools), and **Gmail** (4 tools) connectors with strict per-bot opt-in.
- **Per-Bot Memory, Move-In Importer & Encrypted Backups (`REQ-012`, `REQ-016`, `REQ-019`):** 200-note / 500-char per-bot memory (`<= 1,500` tokens injected), ChatGPT/Claude paste-in importer (zero auto-permissions), non-destructive `%APPDATA%\Sanctum\` migrator, single-file `.sanctumbak` backup/restore (PBKDF2-HMAC-SHA256 600k iter + AES-256-GCM, `>= 12`-char password, secrets excluded by default), and manual-only Ed25519/RSA signed update verifier.
- **Glanceable Overlay & Global Stop (`REQ-017`):** Always-on-top top-center status pill, Windows system tray, and global `Ctrl+Alt+S` hotkey that aborts all active LLM runs and freezes containers in `< 500 ms`.
- **Per-User Windows NSIS Installer (`REQ-021`):** Installs to `%LOCALAPPDATA%\Programs\SanctumDesktop` with zero UAC elevation required.

---

## Architecture & Security Boundaries

```text
apps/desktop/renderer (Vite + React + TS, sandboxed)
  └─> packages/contracts (types, Zod schemas, Protocol v1 events)
apps/daemon (User-ACL Named Pipe + 127.0.0.1 HTTP/SSE)
  └─> packages/core/{harness,routines,security,connectors,importers,capabilities}
        └─> packages/core/{providers,computer,storage} (SQLite WAL + WSL2 + Local LLM)
              └─> packages/contracts
```

- **Single Enforcement Point:** The local background daemon enforces all permissions, taint overrides, origin pinning, egress policy, and audit HMAC chaining (`audit.jsonl`).
- **Trusted Channel:** High-risk mutations (approvals, autonomy changes, secrets, apps/MCP, routines, Offline kill-switch, Global Stop) require the User-ACL Named Pipe and fail with `403 trusted_channel_required` over HTTP.
- **Zero Background Egress:** Electron `session.webRequest` blocks all non-localhost requests; container traffic routes strictly through the host `EgressProxy` blocking `127.0.0.1`, RFC1918, `169.254.169.254`, dangerous schemes, local inference ports, and DNS rebinding.

---

## Quick Start (Development)

**Prerequisites:** Windows 10/11 (incl. Home), Node.js `>= 22` (tested on `v24.14.0`), npm `>= 10`. Optional for live inference/containers: Ollama (`qwen3:4b`) or LM Studio, and WSL2 with Podman or Docker.

```powershell
# Install dependencies
npm ci

# Typecheck, lint (incl. architectural layer-boundary check), build
npm run typecheck
npm run lint
npm run build

# Run offline unit & integration tests (19 files, 172 tests — 0 GPU/WSL2 required)
npm test

# Run 40-task local-model tool-calling eval suite (offline MockModelProvider)
npm run eval:mock

# Run offline Playwright Electron E2E suite (24 tests)
npm run test:e2e

# Build per-user Windows NSIS installer -> apps/desktop/release/SanctumDesktop-Setup-0.1.0.exe
npm run package:win
```

### Optional Live Hardware Checks

```powershell
# 2-step live tool-call smoke test against local Ollama qwen3:4b
npm run test:live-ollama

# Live WSL2 container + EgressProxy + noVNC + 2 GB memory cap verification
npm run verify:container
```

---

## Specs & Project State

All design specs and execution history live in `spec/` and [state.md](state.md):
- [spec/00-brief.md](spec/00-brief.md) — Product brief
- [spec/02-requirements.md](spec/02-requirements.md) — Functional requirements & hardware tiers
- [spec/03-architecture.md](spec/03-architecture.md) — Process topology & module interfaces
- [spec/04-data-model.md](spec/04-data-model.md) — SQLite WAL schema, caps & migration mapping
- [spec/05-security-privacy.md](spec/05-security-privacy.md) — Threat model, autonomy matrix, DPAPI secrets & egress policy
- [spec/06-ui-design.md](spec/06-ui-design.md) — Visual design system (Light & Dark tokens)
- [spec/07-implementation-plan.md](spec/07-implementation-plan.md) — Vertical-slice ticket plan (`T-01`–`T-10`)
