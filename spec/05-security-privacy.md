# Sanctum Desktop — Security & Privacy (`05-security-privacy.md`)

Single source of truth for threat model, trust boundaries, autonomy/risk policy, secret handling, prompt-injection defense, container/network isolation, cryptography, and update verification.
Builds directly on Sanctum's verified controls in `reference/sanctum/THREATS.md`.

---

## 1. Trust Boundaries & Single Enforcement Point

The **local background daemon** is the sole security enforcement point; renderer UI checks are cosmetic.

| Boundary | Defense |
|---|---|
| **T1: Renderer <-> Daemon** | Renderer runs with `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`. High-risk mutations (approvals, autonomy elevation, "Send in my name", enabling apps/MCP, creating routines, changing Offline mode, secret writes, Global Stop) **require the User-ACL Windows Named Pipe** via Electron Main/preload; loopback HTTP Bearer returns `403 trusted_channel_required`. |
| **T2: Daemon <-> Local Model** | All LLM outputs and tool arguments are untrusted data; validated against strict JSON schemas before execution. |
| **T3: Daemon <-> External Data** | Web pages, emails, attachments, MCP outputs, imported prompts, and **other bots' messages** are untrusted data that can never grant permissions. |
| **T4: Daemon / Electron <-> Network** | Zero cloud models, zero telemetry, zero accounts. Electron `session.webRequest` blocks all non-localhost requests; daemon & containers route all outbound HTTP(S) through a single **deny-by-default Egress Proxy** with a global **Offline Mode** kill-switch and append-only redacted `egress_ledger.jsonl`. Services bind `127.0.0.1` only. |
| **T5: Daemon <-> Bot Container** | Rootless WSL2 container per bot, **zero host filesystem mounts**, no host network, resource caps (2 GB RAM / 2 vCPU on Min tier), and zero access to the user's real Windows desktop. |

---

## 2. Autonomy & Risk Matrix

Each bot has one `autonomy_level` plus an independent `allow_send_as_user` toggle (**off by default**).

| Action Category | Examples | `ask_first` | `auto_read_only` *(default)* | `auto_safe` | `full_access` |
|---|---|---|---|---|---|
| **Read / Search** | Read bot files, local RAG, read-only app queries, web read | Ask | Allow | Allow | Allow |
| **Bot-local Write / Browse** | Edit `/home/bot` files, navigate/click in bot container | Ask | Ask | Allow | Allow |
| **Container Shell / Non-destructive App Write** | Run command in bot container, create draft/ticket/todo | Ask | Ask | Ask | Allow *(unless tainted)* |
| **Send in My Name / External Send** | Send email, post comment/PR/message (`send`) | Ask | Ask | Ask | **Always Ask** *(Send & Delete never go above Ask first)* |
| **Hard Always-Ask Floor** | Real questions, missing sign-ins/CAPTCHAs, `buy`, destructive `delete`, `send`, public `publish`, new app/MCP/secret/folder grants | **Always Ask** | **Always Ask** | **Always Ask** | **Always Ask** |

- **Per-Bot Superpowers Override (Default: All `Off`):** Every bot capability (`read_files`, `write_files`, `delete_files`, `run_commands`, `web_search`, `web_read`, `browser_control`, `documents`, `memory`, `routines`, `apps_mcp`) starts **`Off`** and carries its own `Off | Ask | Allow` setting enforced strictly in `AgentHarness` / `SecurityGate`. Tools for `Off` powers are omitted from model tool schemas and blocked if invoked; `delete_files` and external `send` actions are hard-capped at `Ask` (`Allow` rejected on pipe & API); untrusted runs still force `Ask` on sensitive/side-effect tools even if a power is set to `Allow`.
- **Host Folder Containment:** File/document powers resolve canonical paths via `fs.realpathSync` (and canonical parent dirs for new targets), blocking `..`, null bytes, ungranted drives/UNC paths, symlinks, and NTFS junctions escaping the bot's granted `bot_folder_grants`. File deletions move strictly to Windows Recycle Bin (never permanent `unlink`).
- **Loopback Web Tools (`SearXNG` + external `Firecrawl Local`):** Both adapters enforce strict `127.0.0.1` loopback URLs and obey global `Offline Mode`. `Firecrawl Local` must run with `FIRECRAWL_CLOUD=off`, robots.txt enabled, bounded crawl limits (`limit <= 20`, `maxDiscoveryDepth <= 3`), and host pre-flight SSRF checks (`browser-policy.ts`) blocking `localhost`, RFC1918, `169.254.0.0/16`, and DNS rebinding. Due to AGPL-3.0 licensing, Firecrawl Local is invoked strictly as an external, unmodified user-managed localhost companion service over HTTP (never modified or bundled inside Sanctum's binary/installer). SearXNG UI clearly discloses that web search queries still traverse upstream public search engines.
- **Call Binding:** Every approval is single-use and cryptographically bound to `(approvalId, runId, callId, canonicalArgsSha256)`. Replaying or mutating arguments after approval fails closed.

---

## 3. Secrets & Blind Autofill

- **Storage:** Encrypted via **Windows DPAPI (`CurrentUser`)** (Electron `safeStorage` / native DPAPI) and stored as opaque blobs in SQLite `secrets` ([04-data-model.md](./04-data-model.md#secrets-metadata-only-ciphertext-stored-via-windows-dpapi)). Optional **1Password** integration reads via user-approved local `op` CLI on demand and never caches plaintext to disk.
- **Origin Pinning & Per-Bot Grants:** Every secret is pinned to an exact origin/app (e.g., `https://shop.example.com`) and must be explicitly granted to a bot (`bot_secret_grants`).
- **Blind Injection:** The model only sees `{ secretId, label, origin }`. To sign in, it calls `fill_secret(secretId, selector)`. The daemon verifies the bot's grant and the container browser's current exact origin, then injects the value directly into the DOM input via Playwright without returning it to the LLM.
- **Leak Scrubbing:** Before any tool output, DOM dump, chat message, or log is persisted or sent to the LLM, the daemon scrubs all active secret values (exact, URL-encoded, and Base64 forms). Before capturing any screenshot for a vision model or Activity Log, password/secret-filled DOM elements are masked with solid boxes.

---

## 4. Prompt Injection & Taint Tracking

Ported from Sanctum's `UntrustedContent.Wrap` (`StateServices.cs`) and `_taintedSessions` (`AgentLoop.cs`):
1. **Delimiter Wrapping:** All untrusted text is wrapped in `<untrusted_<kind>_content source="...">...</untrusted_<kind>_content>` (`kind`: `web`, `email`, `file`, `mcp`, `bot_message`, `imported`), escaping any closing-tag breakout attempts.
2. **Persistent Run Taint:** Reading any untrusted source sets `runs.tainted = 1` for the remainder of the run (surviving context compaction).
3. **Taint Restrictions:** While `tainted = 1`, `memory_save`, `routine_create`, `send`, `buy`, `delete`, `publish`, `exec`, and permission changes **always require user approval**, overriding `full_access` and `allow_send_as_user`.
4. **Inter-Bot Isolation:** In Rooms (`LAT-001`), Bot A's message to Bot B is wrapped as `untrusted_bot_message_content` and can never elevate Bot B's autonomy or tool grants.

---

## 5. Container & Network Isolation

- **Container Hardening:** Rootless user inside container, dropped Linux capabilities (`--cap-drop=ALL`), `no-new-privileges`, read-only rootfs where feasible with writable `/home/bot` and `/tmp`, PID limit (`--pids-limit=128`), memory/CPU cap (`2 GB / 2 vCPU` on Min tier).
- **Host Egress Proxy:** Container network has no direct internet or LAN route; traffic exits only through the daemon's localhost HTTP(S) proxy enforcing `reference/sanctum/core/infra/security/browser_policy.ts`:
  - Hard-blocks `file://`, `javascript:`, `data:`, `chrome://`, `127.0.0.1`, `::1`, RFC1918 (`10/8`, `172.16/12`, `192.168/16`), link-local/cloud metadata (`169.254.0.0/16`), Ollama/LM Studio/daemon ports, and DNS rebinding across redirects.
  - Enforces global **Offline Mode** kill-switch immediately.
  - Logs `{ ts, botId, domain, action, allowed }` (never query strings or auth headers) to `egress_ledger.jsonl`.
- **Webhooks:** Local webhook endpoints listen on `127.0.0.1` only and require a per-routine random bearer token.

---

## 6. Cryptography, Audit, Backup & Updates

- **Tamper-Evident Audit Log:** `audit.jsonl` uses Sanctum's DPAPI-wrapped HMAC-SHA256 hash chain (`HarnessAuditLog` in `StateServices.cs`) with stored head (`audit_head.json`) and secret redaction before disk write.
- **Single-File Backup (`.sanctumbak`):** Encrypted with **Argon2id** (or PBKDF2-HMAC-SHA256, 600,000 iterations) + **AES-256-GCM** (random 16-byte salt + 12-byte nonce, authenticated tag). Enforces password length **>= 12 characters**. Secrets are **excluded by default** (explicit opt-in checkbox with warning).
- **Updates:** **Manual-only** ("Check for updates"). Verifies pinned RSA-2048/Ed25519 release signature, 64-hex SHA-256 checksum, and strict SemVer upgrade (`candidate > current`, downgrade refused) before launching the signed per-user NSIS installer.
- **Known OS Limit (Same-User Malware):** Same-user processes share Windows privileges and DPAPI `CurrentUser` scope; full defense against already-running same-user malware is out of scope, mitigated only by least-privilege containers, secret scrubbing, and full `Erase All Data`.

---

## 7. Unresolved Items & Assumptions Used

| Item | Assumption Used |
|---|---|
| KDF choice for `.sanctumbak` (Argon2id vs PBKDF2-HMAC-SHA256) | Assumed Node `crypto.scrypt` or PBKDF2-HMAC-SHA256 (600k iter) using built-in Node `crypto` (zero native C++ crypto build deps) + AES-256-GCM; upgradeable via versioned header `SANCTUM_BAK_V1`. |
| Windows Authenticode code-signing certificate for public releases | Assumed build pipeline supports Authenticode signing via CI secret; local dev builds run unsigned. |
