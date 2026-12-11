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

| Action Category | Examples | `read_only` | `ask_first` *(default)* | `auto_edits` | `full_access` |
|---|---|---|---|---|---|
| **Read / Search** | Read working folder, local RAG, read-only app queries, web search/read | Allow | Allow | Allow | Allow |
| **Working Folder Edits** | Create/edit files in Private or chosen working folder (with diff + Undo) | Deny | Ask | Allow | Allow |
| **Sandbox Command / Browse** | Run command in bot container, navigate/click in bot browser | Deny | Ask *(Allow if exact match in Command Allowlist)* | Ask *(Allow if exact match in Command Allowlist)* | Allow *(unless tainted)* |
| **Send in My Name** | Emails, messages, posts (connected apps only) | Per `send_policy`: `never` (Deny) / `ask_each_time` *(default, Ask)* / `daily_limit` (Allow while `used < limit` & untainted, else Ask) | Same | Same | Same |
| **Hard Always-Ask Floor** | Deleting (Recycle Bin), missing sign-ins/CAPTCHAs, real questions, **first use of a newly connected app**, `buy`, public `publish`, creating a bot | **Always Ask** | **Always Ask** | **Always Ask** | **Always Ask** |

- **Per-Chat Approval Snapshot:** Each thread locks the bot's approval level at creation (`threads.approval_level_snapshot`); changing the bot's level affects new chats until the user clicks `"Apply to every chat"` (Named Pipe).
- **Working Folder Containment:** File/document tools resolve canonical paths via `fs.realpathSync` (and segment `lstat`), confining access strictly to either the bot's `Private` folder or its single user-chosen working folder (blocking `..`, null bytes, UNC, NTFS ADS, symlinks, and junctions). File deletions move strictly to Windows Recycle Bin and always ask.
- **Skills Security (`skills.sh`):** Fetched directly from GitHub in Sanctum's own code pinned to a commit SHA (zero `npx skills` telemetry), disabled in Offline Mode, previewed (`SKILL.md`, scripts, license, commit) before install, and treated as untrusted data (`<untrusted_skill_content>`). Skills can never alter approval levels, working folders, or settings; scripts execute only inside the bot's sandbox under normal approval rules.
- **Chief of Staff Isolation:** Chief has delegation-only tools (zero file/command/web tools), 1-level max depth, <= 5 tasks/request, serialized worker execution, and cannot modify worker settings or read worker memory. Worker outputs return wrapped in `<untrusted_bot_message_content>` (data, never instructions).
- **Loopback Web Tools (`SearXNG` + `HybridWebReader`):** Loopback-only (`127.0.0.1`), obey global `Offline Mode`, pre-flight + per-hop redirect SSRF checks, `robots.txt` + crawl caps (`limit <= 20`, `depth <= 3`). Firecrawl Local remains an optional unmodified external companion (`FIRECRAWL_CLOUD=off`) with `BuiltinLocalReader` fallback.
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

## 7. Uninstall, Deletion & Ownership

Uninstall is a **privileged deletion path** and follows the same single-enforcement-point rule as every other high-risk mutation.

- **Deletion gate:** Only `UninstallEngine` (`packages/core/uninstall/`) may delete artifacts outside the app's own folders. The renderer can select items and show progress, but cannot supply arbitrary paths to delete. Selection is an enum/mask validated by the engine against the fixed inventory ([08-uninstall-inventory.md](./08-uninstall-inventory.md)).
- **Trusted channel:** `GET /v1/uninstall/inventory`, `POST /v1/uninstall/plan`, and `POST /v1/uninstall/apply` (including Settings > Advanced "Delete all Sanctum data") are high-risk and return `403 trusted_channel_required` over loopback HTTP; they succeed only over the User-ACL Named Pipe. Uninstall itself makes **zero outbound network requests**.
- **Ledger is untrusted input:** The engine treats `install-ledger.jsonl` as data, not authority. Every entry is re-validated against the inventory allowlist, `installId`, marker/label, and a path-safety check. It refuses delete requests for:
  - Windows/System32/Program Files/Program Files (x86), drive roots, `C:\Users`, the user-profile root, UNC paths, and reparse-point targets;
  - anything outside the resolved Sanctum install/data roots unless it is an exact known artifact (working folder, backup, model, container, image, volume, registry value) and ownership is proven;
  - ancestors of kept items (for example deleting `%APPDATA%` because a descendant was Sanctum's).
- **Never delete (hard-coded):** other apps/containers/images/volumes/networks, Docker Desktop/Podman/WSL distros, Ollama/LM Studio models not pulled by Sanctum, `%APPDATA%\Sanctum\` (migration source), user working folders, exported `.sanctumbak` backups, DPAPI master keys, Credential Manager entries not created by Sanctum, and shared Windows bookkeeping binaries. The cleanup tool has the same floor even when the user selects "all".
- **Secrets & privacy:** The ledger stores paths/metadata only — never secret values, bearer tokens, chat contents, or file bodies. Secret ciphertext is deleted with `sanctum.db` under the data selection. Crash dumps/caches/logs may contain sensitive fragments and are removed with the "Caches, logs & crash reports" row; with keep-data, the UI warns that logs/crash dumps can contain sensitive text. The result file may contain user paths; it stays local and is never uploaded.
- **No surprise elevation:** Normal per-user uninstall runs without UAC. Items that genuinely need Administrator (some `%PROGRAMDATA%` WER archives, machine-wide firewall rules) are reported under **Could not remove** with "needs administrator"; the standalone tool may offer an explicit elevation action. UAC is never raised silently mid-uninstall.
- **Update safety:** The custom NSIS hook returns before any deletion when `--updated` is present; `deleteAppDataOnUninstall` remains `false`. An upgrade never writes `delete` ledger events and never stops/removes containers or images.
- **Honest failure:** A locked file is retried, then scheduled through a per-user `RunOnce` resume job; the result is partial (`exit 2`) and lists the exact path. The engine never reports an item as removed unless it verified absence (or verified a scheduled reboot removal, clearly labelled as such).
- **Not a secure wipe:** Deleting files/registry/containers does not guarantee forensic erasure. The final screen states this; Sanctum does not claim to overwrite SSDs, restore points, backups, or crash dumps held by Windows.

---

## 8. Unresolved Items & Assumptions Used

| Item | Assumption Used |
|---|---|
| KDF choice for `.sanctumbak` (Argon2id vs PBKDF2-HMAC-SHA256) | Assumed Node `crypto.scrypt` or PBKDF2-HMAC-SHA256 (600k iter) using built-in Node `crypto` (zero native C++ crypto build deps) + AES-256-GCM; upgradeable via versioned header `SANCTUM_BAK_V1`. |
| Windows Authenticode code-signing certificate for public releases | Assumed build pipeline supports Authenticode signing via CI secret; local dev builds run unsigned. |
| Uninstall engine trust boundary | Assumed the engine runs in the user's session (or elevated only when explicitly requested) and validates every ledger entry; a same-user attacker who can rewrite the ledger can already delete user files, so the guard is about preventing accidental/out-of-scope deletion, not stopping same-user malware. |
| Crash-dump sensitivity | Assumed crash dumps/caches/logs are deleted by default and warned about under keep-data; Windows WER archives may need Administrator and are reported. |
| Uninstall result retention | Assumed `uninstall-result-<ts>.json` stay under `%APPDATA%\.sanctum\uninstall\` (the one proof file surviving delete-all inside the data root) and are removed by the cleanup tool or a later uninstall. |
| Reboot scheduling | Assumed `HKCU\...\RunOnce` works without Administrator; `PendingFileRenameOperations` only when already elevated. |
