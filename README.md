<p align="center">
  <img src="apps/desktop/renderer/assets/logo.jpg" alt="Sanctum Desktop Logo" width="84" style="border-radius: 16px;" />
</p>

<h1 align="center">Sanctum Desktop</h1>

<p align="center">
  <strong>Strictly local, private desktop app (Windows, macOS, Linux) where local-LLM AI helpers live as contacts.</strong><br/>
  Zero cloud LLMs. Zero telemetry. Zero accounts. Isolated bot computers, blind secrets, routines, Chief of Staff delegation, and calm messaging UX.
</p>

<p align="center">
  <a href="https://github.com/avirooppal/Sanctum/raw/main/Sanctum.exe"><strong>Download for Windows (Sanctum.exe)</strong></a>
  &nbsp;&middot;&nbsp;
  <strong>macOS (.dmg/.zip) &amp; Linux (.AppImage/.deb)</strong> via <code>package:mac</code> / <code>package:linux</code> &amp; GitHub Actions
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

## Key Features

- **Bots as Contacts & 5-Slot Workspaces:** Create, duplicate, edit, and chat with local AI helpers in a calm 3-pane messaging UI (Light & Dark themes, bundled `Inter` & `JetBrains Mono`, WCAG AA contrast, animated `.webp` avatars with off-screen pause & reduced-motion freeze, custom chat backgrounds, 5 floating conversation slots + History, and `Ctrl+K` universal local FTS5 search).
- **Chief of Staff Delegation:** Optional single Chief of Staff pinned at the top of the contact list with 5 delegation-only tools (`list_bots`, `delegate_task`, `check_task_status`, `read_task_result`, `propose_new_bot`), 1-level depth, serialized worker execution, worker-labeled approval cards, and expandable `"Asked <Worker> to ..."` chat lines.
- **Strictly Local Model Providers & Backup Model:** Unified interface for **Ollama**, **LM Studio** (`127.0.0.1:1234`), and loopback OpenAI-compatible servers. Non-loopback provider URLs are rejected. Includes automatic local **Backup model** fallback, tool-call JSON repair, step/time limits, and 2× loop breaker.
- **4 Approval Levels, Command Allowlist & Daily Send Cap:** `Read-only`, `Ask first` *(default)*, `Auto-accept edits`, and `Full access` (per-chat snapshot with `"Apply to every chat"`), exact sandbox-only Command Allowlist (no wildcards), `"Sending in my name"` (`Never`, `Ask each time`, or `Allow a daily amount` with `"N of M used today"`), hard Always-Ask floor (deleting, sign-ins, questions, first use of a new app), and persistent run taint (`<untrusted_*_content>`).
- **Working Folder, Local Web & Isolated Bot Computer:** Confine file tools to a bot's `Private` folder or one chosen folder (symlink/junction/traversal blocked) with unified diffs + 1-click Undo and Windows Recycle Bin delete. Auto-managed local Docker companions for **SearXNG** web search, **HybridWebReader** (Firecrawl Local + built-in local reader), and isolated **Bot Sandbox** (`python3`, Playwright, localhost noVNC with **Take control / Hand back**).
- **Direct GitHub `skills.sh` Installer & Built-in Skills:** Built-in RAG, OCR, Speech-to-Text, and Plan Mode plus direct commit-pinned GitHub `skills.sh` installs (zero `npx skills` telemetry, Offline Mode block, `SKILL.md`/scripts/OSI-license preview, update diffs, max 5 enabled per bot, lazy loading).
- **Secrets Vault, Routines, Backups & Erase All Data:** Origin-pinned encrypted secrets with blind `fill_secret`, scheduled/webhook routines, `.sanctumbak` encrypted backup/restore, `Ctrl+Alt+S` Global Stop (`< 500 ms`), and one-click **Erase all data** factory reset (`Settings > Privacy & Updates > Danger zone`, requires typing `ERASE` over Named Pipe).
- **Cross-Platform Native Installers:** Per-user Windows NSIS installer (`Sanctum.exe`), macOS `.dmg`/`.zip` (`arm64` + `x64`), and Linux `.AppImage`/`.deb` (`x64`).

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

# Build native installers
npm run package:win    # Windows NSIS (.exe)
npm run package:mac    # macOS (.dmg + .zip, arm64 + x64)
npm run package:linux  # Linux (.AppImage + .deb, x64)
```

### Optional Live Hardware Checks

```powershell
# 2-step live tool-call smoke test against local Ollama qwen3:4b
npm run test:live-ollama

# Live WSL2 container + EgressProxy + noVNC + 2 GB memory cap verification
npm run verify:container
```

---

