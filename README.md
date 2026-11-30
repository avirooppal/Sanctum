<p align="center">
  <img src="public/logo.jpg" alt="Sanctum logo" width="84" height="84" />
</p>

<h1 align="center">Sanctum</h1>

<p align="center">
  A strictly local, private AI workspace and agent harness for Windows.
</p>

<p align="center">
  <a href="Sanctum.exe">Download Sanctum.exe</a> ·
  <a href="SHA256SUMS">SHA-256</a> ·
  <a href="FEATURES.md">Features</a> ·
  <a href="CAPABILITIES.md">Capabilities</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a>
</p>

<p align="center">
  <img src="public/sanctum-preview.jpg" alt="Sanctum desktop workspace" width="880" />
</p>

---

## Quick Start

1. Download [Sanctum.exe](Sanctum.exe) (on GitHub, click **Download raw file**).
2. Run it — Sanctum unpacks automatically and sets up local Ollama + a starter model on first launch.
3. Chat, attach documents, or pick a local workspace folder directly from the composer.

No Node.js, Python, or terminal setup required. Verify your download against [SHA256SUMS](SHA256SUMS):

```powershell
Get-FileHash .\Sanctum.exe -Algorithm SHA256
```

## Features

See [FEATURES.md](FEATURES.md) for the full test-backed feature registry and known limits.

- **Strictly Local Inference & Context Control** — Powered by local Ollama or loopback OpenAI-compatible servers (no cloud LLM providers), with per-chat model selection, capability-gated thinking toggles, explicit `num_ctx`, pre-truncation auto-compaction, model-adaptive capability tiers, and a 40-task local reliability eval badge.
- **Unified Agent Harness (UI, CLI & HTTP API)** — One host-owned hash-chained JSONL session store shared across the desktop UI, Named Pipe CLI (`run`, `sessions`, `resume`), and authenticated loopback HTTP API, with window-close run survival and live reattach.
- **Isolated Workspaces & Independent Split View** — Switchable workspaces (`Ctrl+Shift+W`) with canonical root validation, host-layer data isolation, attention inbox, quick search (`Ctrl+K`), and side-by-side Split View (`... → Open in Split View`) with simultaneous streaming.
- **Workspace File Tools, Plan Mode & Checkpoints** — Pick any local folder from the composer, use **Plan** mode (`PLAN.md` review), inspect per-hunk diffs, rewind turns with shadow-git checkpoints, run project verifier discovery, and recover deleted files from `tool-trash`.
- **Local-First Security & Privacy Controls** — Deny-by-default host `EgressHttpFactory` allowlist, redacted egress ledger, global Offline mode switch, PowerShell AST command evaluator with Job Object caps and secret env stripping, content-hashed Workspace Trust for `AGENTS.md`/`.sanctum/*`/MCP, call-bound single-use approvals, provenance-gated host memory, optional DPAPI/AES-256 encryption + erase-all, and manual RSA-2048/SHA-256 verified updates.
- **Hybrid Local RAG, Offline Documents & OCR** — Attach PDFs, DOCX, CSV, JSON, Markdown, and code with versioned hybrid vector + BM25 retrieval, untrusted-source citations, and built-in offline Windows OCR (plus optional `PaddleOCR-VL` sidecar).
- **Local Voice, MCP, Scheduler & Optional Packs** — Offline Windows dictation / local STT (`Qwen3-ASR`), trusted MCP server connectors, fail-closed unattended scheduler, optional opt-in `browser-use` agent & web tools (off by default, Offline-blocked), and experimental A2UI v0.9.1 rich replies (off by default).
- **Isolated Side Feed Pane** — Separate native WebView2 profile (`Ctrl+Shift+F`) with host attention auto-pause, strict domain allowlist, Offline awareness, and zero agent/screenshot visibility.
- **System Monitor, Terminal & Logs** — Live Windows CPU/RAM/GPU metrics, integrated interactive terminal, and local JSONL logs in Settings.

## Build from Source

Requires Windows, Node.js 22+, Python 3.10+, and .NET Framework C# compiler:

```powershell
npm ci
python tools/build_installer.py
python tools/package_distribution.py
```

### Dev Checks

```powershell
npm run typecheck
npm run lint
npm test
npm run build
```

## License

MIT — see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt).
