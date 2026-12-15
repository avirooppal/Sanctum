# Sanctum Desktop — Data Model (`04-data-model.md`)

Single source of truth for SQLite persistence, filesystem layout, caps, retention, and migration mapping.
All data lives under `%APPDATA%\.sanctum\` (user-only NTFS ACL; pre-consolidation installs used `%APPDATA%\SanctumDesktop\`, migrated on first run). Single SQLite database (`sanctum.db`, **WAL mode**, `foreign_keys = ON`).

---

## 1. On-Disk Layout

```text
%APPDATA%\.sanctum\
  sanctum.db                    # Primary SQLite database (WAL mode)
  profile\                      # Electron userData (pinned; window/local storage/logs/caches)
  runtime.json                  # Daemon PID, pipeName, httpPort, bearerToken (user-only ACL)
  audit.jsonl                   # Append-only HMAC-SHA256 hash-chained audit log
  audit_head.json               # Latest audit chain HMAC head
  egress_ledger.jsonl           # Append-only redacted outbound domain log
  install-ledger.jsonl          # Append-only ownership ledger (paths/kinds/owner; no secrets)
  blobs/<sha256>                # Offloaded large tool outputs (> 16 KiB, max 4 MiB)
  backgrounds/<sha256>.<ext>    # Locally stored custom chat background images (global or per-bot)
  bots/<botId>/
    .sanctum-owned              # Marker: { installId, kind } for ownership proof
    files/                      # Persistent /home/bot workspace volume + user attachments
    checkpoints/                # Pre-edit file snapshots for diff/rewind
  vault/                        # Carried-over local RAG chunks/index per bot

%APPDATA%\.sanctum\uninstall\
  pending-cleanup-<jobId>.json   # Locked-file resume job for next sign-in (RunOnce)
  uninstall-result-<ts>.json     # Latest Removed / Kept / Could not remove result (kept proof after delete-all)

%LOCALAPPDATA%\Programs\Sanctum Desktop\
  install-manifest.json          # Installer-written: installId, version, paths, keys, shortcuts
```

---

## 2. SQLite Schema

### `bots`
| Column | Type | Notes |
|---|---|---|
| `id` | `TEXT PK` | `bot_<nanoid>` |
| `name` | `TEXT NOT NULL` | Display name (e.g., `Nova`) |
| `job` | `TEXT NOT NULL` | Short plain-English role description |
| `instructions` | `TEXT NOT NULL` | System instructions (editable in `Instructions` tab) |
| `avatar` | `TEXT` | Icon/color token |
| `provider_id` | `TEXT NOT NULL` | `ollama` \| `lmstudio` \| `openai-local` \| `mock` |
| `model_id` | `TEXT NOT NULL` | e.g., `qwen3:4b` |
| `autonomy_level` | `TEXT NOT NULL` | `ask_first` \| `auto_read_only` \| `auto_safe` \| `full_access` |
| `allow_send_as_user` | `INTEGER NOT NULL DEFAULT 0` | Separate "Send in my name" boolean (0 = ask) |
| `status` | `TEXT NOT NULL DEFAULT 'idle'` | `idle` \| `working` \| `needs_you` \| `failed` \| `offline` |
| `computer_enabled` | `INTEGER NOT NULL DEFAULT 1` | Whether bot may spin up WSL2 container |
| `background_json` | `TEXT` | Optional per-bot custom background JSON (`{ kind, presetId?, imageFilename?, dim }`); NULL inherits global setting |
| `active_workspace_slot` | `INTEGER NOT NULL DEFAULT 1` | Persisted active workspace slot (`1`–`5`) per bot across restarts |
| `created_at` / `updated_at` | `TEXT NOT NULL` | ISO-8601 UTC |

### `threads` *(supports 5 workspace slots per bot + History overflow, plus multi-bot Rooms)*
| Column | Type | Notes |
|---|---|---|
| `id` | `TEXT PK` | `thr_<nanoid>` |
| `kind` | `TEXT NOT NULL` | `direct` \| `room` |
| `title` | `TEXT NOT NULL` | Workspace / Conversation or Room name |
| `primary_bot_id` | `TEXT FK(bots.id) ON DELETE CASCADE` | Nullable for rooms |
| `tab_open` | `INTEGER NOT NULL DEFAULT 1` | Legacy/mirror flag synced with `workspace_slot IS NOT NULL` |
| `tab_order` | `INTEGER NOT NULL DEFAULT 0` | Persistent zero-based slot/list ordering (`workspace_slot - 1` when slotted) |
| `workspace_slot` | `INTEGER` | `1`–`5` when mapped to a workspace slot; `NULL` when in History (unique partial index per `(primary_bot_id, workspace_slot)`) |
| `is_active_tab` | `INTEGER NOT NULL DEFAULT 0` | `1` = active conversation thread when its slot is selected |
| `max_turns_per_msg` | `INTEGER NOT NULL DEFAULT 8` | Room turn ceiling (`LAT-001`) |
| `max_ping_pong` | `INTEGER NOT NULL DEFAULT 2` | Consecutive pair handoff cap |
| `created_at` / `updated_at` | `TEXT NOT NULL` | ISO-8601 UTC |

### `thread_participants` *(joins `threads` <-> `bots` for Rooms)*
- `thread_id TEXT FK(threads.id) ON DELETE CASCADE`, `bot_id TEXT FK(bots.id) ON DELETE CASCADE`, `PRIMARY KEY (thread_id, bot_id)`.

### `messages`
| Column | Type | Notes |
|---|---|---|
| `id` | `TEXT PK` | `msg_<nanoid>` |
| `thread_id` | `TEXT NOT NULL FK(threads.id) ON DELETE CASCADE` | Indexed with `seq` |
| `seq` | `INTEGER NOT NULL` | Monotonic per-thread sequence for SSE replay `?after=<seq>` |
| `run_id` | `TEXT FK(runs.id)` | Nullable for user messages |
| `sender_type` | `TEXT NOT NULL` | `user` \| `bot` \| `system` |
| `sender_bot_id` | `TEXT FK(bots.id)` | Set when `sender_type = 'bot'` |
| `content_md` | `TEXT NOT NULL` | Markdown body (redacted of secrets) |
| `attachments_json` | `TEXT` | JSON array of file refs / diff summaries |
| `created_at` | `TEXT NOT NULL` | ISO-8601 UTC |

### `runs`
| Column | Type | Notes |
|---|---|---|
| `id` | `TEXT PK` | `run_<nanoid>` |
| `thread_id` | `TEXT NOT NULL FK(threads.id)` | |
| `bot_id` | `TEXT NOT NULL FK(bots.id)` | |
| `trigger_kind` | `TEXT NOT NULL` | `chat` \| `routine` \| `catchup` \| `webhook` \| `handoff` |
| `status` | `TEXT NOT NULL` | `queued` \| `running` \| `waiting_approval` \| `waiting_takeover` \| `completed` \| `stopped` \| `failed` |
| `tainted` | `INTEGER NOT NULL DEFAULT 0` | Persistent untrusted-data taint flag ([05-security-privacy.md](./05-security-privacy.md#4-prompt-injection--taint)) |
| `model_id` | `TEXT NOT NULL` | Model used for this run |
| `step_count` | `INTEGER NOT NULL DEFAULT 0` | |
| `prompt_tokens` / `completion_tokens` | `INTEGER NOT NULL DEFAULT 0` | Powers `Usage` tab |
| `error_message` | `TEXT` | Plain-English error if `failed` |
| `started_at` / `finished_at` | `TEXT` | ISO-8601 UTC |

### `approvals`
| Column | Type | Notes |
|---|---|---|
| `id` | `TEXT PK` | `apr_<nanoid>` |
| `run_id` | `TEXT NOT NULL FK(runs.id)` | |
| `bot_id` | `TEXT NOT NULL FK(bots.id)` | |
| `call_id` | `TEXT NOT NULL` | Tool call ID |
| `risk_category` | `TEXT NOT NULL` | `question` \| `signin` \| `send` \| `buy` \| `delete` \| `run` \| `publish` \| `permission` \| `memory` |
| `tool_name` | `TEXT NOT NULL` | |
| `args_json` | `TEXT NOT NULL` | Redacted preview payload |
| `args_sha256` | `TEXT NOT NULL` | Canonical hash bound to approval |
| `summary_text` | `TEXT NOT NULL` | Plain-English card text |
| `status` | `TEXT NOT NULL` | `pending` \| `approved` \| `edited_approved` \| `denied` \| `expired` |
| `expires_at` | `TEXT` | `created_at + 24h` for unattended routines |
| `resolved_at` | `TEXT` | ISO-8601 UTC |

### `bot_memories`
| Column | Type | Notes |
|---|---|---|
| `id` | `TEXT PK` | `mem_<nanoid>` |
| `bot_id` | `TEXT NOT NULL FK(bots.id) ON DELETE CASCADE` | |
| `category` | `TEXT NOT NULL` | `preference` \| `person` \| `fact` |
| `content` | `TEXT NOT NULL` | Max **500 chars** |
| `pinned` | `INTEGER NOT NULL DEFAULT 0` | Prioritized in prompt budget |
| `provenance` | `TEXT NOT NULL` | `user` \| `bot_approved` \| `imported` \| `sanctum_migrated` |
| `created_at` / `updated_at` | `TEXT NOT NULL` | ISO-8601 UTC |

### `routines` & `routine_runs`
- **`routines`:** `id`, `bot_id FK`, `name`, `prompt`, `trigger_type` (`once` | `daily_weekdays` | `interval_window` | `cron` | `app_event` | `webhook`), `schedule_json` (days, window start/end, interval, cron expr, webhook token), `keep_awake_ac INTEGER DEFAULT 0`, `catchup_limit_hours INTEGER DEFAULT 12`, `enabled INTEGER DEFAULT 1`, `next_run_at`, `last_run_at`, `created_at`.
- **`routine_runs`:** `id`, `routine_id FK`, `run_id FK(runs.id)`, `scheduled_for`, `outcome` (`completed` | `catchup_completed` | `skipped_missed` | `expired_unanswered` | `failed` | `stopped`), `created_at`.

### `secrets` *(metadata only; ciphertext stored via Windows DPAPI)*
- `id TEXT PK`, `label TEXT NOT NULL`, `kind TEXT NOT NULL` (`login` | `api_key` | `app_password` | `onepassword_ref`), `origin_domain TEXT NOT NULL` (pinned origin, e.g. `https://shop.example.com` or `github`), `username TEXT`, `dpapi_blob BLOB NOT NULL`, `created_at`, `updated_at`.
- **`bot_secret_grants`:** `(bot_id, secret_id)` composite PK — explicit opt-in per bot.

### `integrations` & `bot_integrations`
- **`integrations`:** `id TEXT PK`, `kind` (`builtin_app` | `mcp_stdio` | `mcp_url`), `provider` (`github` | `linear` | `gmail` | `mcp`), `name`, `config_json` (non-secret config), `secret_id FK(secrets.id)`, `enabled INTEGER DEFAULT 0`, `created_at`.
- **`bot_integrations`:** `(bot_id, integration_id, allowed_tools_json)` — per-bot opt-in.

### `activity_events` & `usage_daily`
- **`activity_events`:** `id`, `bot_id FK`, `run_id FK`, `kind` (`tool_call` | `approval` | `egress` | `takeover` | `routine` | `global_stop` | `error`), `summary` (plain English), `detail_json` (redacted), `created_at`. Indexed on `(bot_id, created_at DESC)`.
- **`usage_daily`:** `(bot_id, date_utc, model_id)` PK, `runs_count`, `tool_calls_count`, `prompt_tokens`, `completion_tokens`, `container_seconds`.

### `bot_skills`, `installed_skills`, `bot_command_allowlist`, `bot_send_usage_daily`, `delegated_tasks`, `tool_invocations`, `settings` & `executed_side_effects`
- **`bots` *(extended in migration `005_v14_settings_chief_skills.ts`)*:**
  - `autonomy_level` (`'read_only' | 'ask_first' | 'auto_edits' | 'full_access'`, default `'ask_first'`; migrates legacy `'auto_read_only' -> 'read_only'`, `'auto_safe' -> 'auto_edits'`)
  - `is_chief_of_staff INTEGER NOT NULL DEFAULT 0` (partial unique index `WHERE is_chief_of_staff = 1` enforcing max 1 chief per workspace)
  - `ask_before_contacting_bots INTEGER NOT NULL DEFAULT 1`
  - `working_folder_mode TEXT NOT NULL DEFAULT 'private' CHECK (working_folder_mode IN ('private','custom'))`
  - `working_folder_path TEXT` (single canonicalized host folder when `working_folder_mode = 'custom'`, migrated from `bot_folder_grants`)
  - `send_policy TEXT NOT NULL DEFAULT 'ask_each_time' CHECK (send_policy IN ('never','ask_each_time','daily_limit'))`
  - `send_daily_limit INTEGER NOT NULL DEFAULT 10`
  - `backup_model_id TEXT` (optional local fallback model ID used automatically if primary model fails; `NULL` / off by default)
- **`threads` *(extended in migration `005`)*:**
  - `approval_level_snapshot TEXT` — locks the approval level a chat started with until the user clicks `"Apply to every chat"` (which updates all threads for that bot).
- **`bot_superpowers` & `bot_folder_grants` *(deprecated & migrated in `005`)*:** Migration `005` converts existing `bot_folder_grants` (first grant -> `working_folder_mode = 'custom'`, `working_folder_path`) and maps `bot_superpowers` to the strictest matching `autonomy_level`, then drops `bot_superpowers` and `bot_folder_grants` without losing any user chats, memories, or files.
- **`bot_command_allowlist` *(migration `005`)*:** `id TEXT PK`, `bot_id TEXT FK(bots.id) ON DELETE CASCADE`, `command_exact TEXT NOT NULL`, `created_at TEXT NOT NULL`, UNIQUE `(bot_id, command_exact)` — exact sandbox-only commands (no wildcards) that skip approval in `ask_first`.
- **`bot_send_usage_daily` *(migration `005`)*:** `(bot_id TEXT FK(bots.id) ON DELETE CASCADE, date_utc TEXT)` PK, `used_count INTEGER NOT NULL DEFAULT 0` — tracks `"N of M used today"` for `daily_limit` send policy.
- **`bot_first_app_use` *(migration `005`)*:** `(bot_id TEXT FK(bots.id) ON DELETE CASCADE, integration_id TEXT)` PK, `approved_at TEXT NOT NULL` — enforces Always-Ask on first use of any newly connected app at every approval level.
- **`installed_skills` *(migration `005`)*:** `id TEXT PK`, `slug TEXT UNIQUE NOT NULL`, `name TEXT NOT NULL`, `description TEXT NOT NULL`, `source_repo TEXT NOT NULL`, `source_commit TEXT NOT NULL`, `license_spdx TEXT`, `osi_approved INTEGER NOT NULL DEFAULT 0`, `skill_md TEXT NOT NULL`, `scripts_json TEXT`, `installed_at TEXT NOT NULL`, `updated_at TEXT NOT NULL` — locally stored `skills.sh` / GitHub-pinned skills.
- **`bot_skills`:** `(bot_id, skill_id, enabled, config_json)` — attaches built-in (`rag`, `ocr`, `stt`, `plan_mode`) and added (`installed_skills.id`, max **5** enabled per bot) skills.
- **`delegated_tasks` *(migration `005`)*:** `id TEXT PK`, `chief_bot_id TEXT NOT NULL FK(bots.id) ON DELETE CASCADE`, `chief_run_id TEXT NOT NULL`, `chief_thread_id TEXT NOT NULL`, `worker_bot_id TEXT NOT NULL FK(bots.id) ON DELETE CASCADE`, `worker_run_id TEXT`, `worker_thread_id TEXT`, `task_prompt TEXT NOT NULL`, `status TEXT NOT NULL CHECK (status IN ('queued','running','needs_approval','completed','failed','stopped','timed_out'))`, `result_summary TEXT`, `created_at TEXT NOT NULL`, `finished_at TEXT` — tracks Chief-of-Staff delegations (1 level max, <= 5 per request).
- **`tool_invocations` *(migration `004`)*:** `id TEXT PK`, `call_id TEXT NOT NULL`, `run_id TEXT NOT NULL FK(runs.id) ON DELETE CASCADE`, `thread_id TEXT NOT NULL FK(threads.id) ON DELETE CASCADE`, `bot_id TEXT NOT NULL FK(bots.id) ON DELETE CASCADE`, `tool_name TEXT NOT NULL`, `power_id TEXT NOT NULL`, `summary TEXT NOT NULL`, `status TEXT NOT NULL CHECK (status IN ('running','completed','failed','denied','stopped'))`, `detail_json TEXT`, `diff_text TEXT`, `checkpoint_id TEXT`, `citations_json TEXT`, `created_at TEXT NOT NULL`, `finished_at TEXT`.
- **`settings`:** `key TEXT PK`, `value_json TEXT NOT NULL`, `updated_at` (stores `offline_mode`, `chat_background_global`, `searxng_url`, `firecrawl_local_url`, `new_bot_defaults`).
- **`executed_side_effects`:** `id TEXT PK`, `thread_id TEXT NOT NULL FK(threads.id) ON DELETE CASCADE`, `run_id TEXT NOT NULL`, `message_seq INTEGER NOT NULL`, `tool_name TEXT NOT NULL`, `risk_class TEXT NOT NULL`, `args_sha256 TEXT NOT NULL`, `created_at TEXT NOT NULL`.

---

## 3. Caps & Retention

| Resource | Hard Cap | Enforcement |
|---|---|---|
| Memories per bot | **200 notes**, **500 chars/note** | Enforced on insert/update; UI shows remaining count. |
| Memory prompt injection | **<= 1,500 tokens/turn** | Ranked: `pinned DESC`, keyword overlap, `updated_at DESC`. |
| Active tools per turn | **<= 10 tools** | Filtered by bot's enabled skills/integrations + model tier. |
| Tool output inline size | **16 KiB** (offloaded to `blobs/`, max **4 MiB**) | Truncated + blob link returned to model. |
| Activity log UI retention | Last **10,000 events/bot** (older pruned from SQLite; `audit.jsonl` remains append-only) | Daily vacuum/prune job. |
| Install ledger | **10,000 lines** before compaction; one live entry per artifact identity; never drop an existing item | `T-30` compaction (atomic temp+rename). |
| Uninstall result/history | Result **<= 1 MiB**; history **<= 100** entries; pending job TTL **30 days** | `T-31` writes/rotates; expired jobs reported. |

---

## 4. Sanctum Migration Mapping (`%APPDATA%\Sanctum\` -> `sanctum.db`)

Non-destructive one-time copy into a default bot named **"Sanctum"** (`autonomy_level = 'auto_read_only'`, `allow_send_as_user = 0`):
- `sessions/*.jsonl` -> `threads` (`kind = 'direct'`) + `messages` (preserving original timestamps).
- `memory.json` & `workspaces/*/memory.json` -> `bot_memories` (`provenance = 'sanctum_migrated'`, truncated cleanly at 500 chars if needed).
- Workspace Document Vault items -> `vault/` linked to the "Sanctum" bot's RAG skill.
- **Not migrated:** `runtime.json`, `permission_rules.json` (reset for safety), `feed-profile/`.

---

## 5. Install Ledger & Install Manifest

Authoritative ownership record for uninstall. JSONL (not SQLite) so the uninstaller can read it before the daemon, native modules, or database are available. Full inventory and rules: [08-uninstall-inventory.md](./08-uninstall-inventory.md).

### 5.1 `install-manifest.json` (installer-written, install dir)

```json
{
  "v": 1,
  "installId": "9f4c2f5e-...",
  "appId": "local.sanctum.desktop",
  "version": "0.1.0",
  "installedAt": "2026-12-09T10:00:00.000Z",
  "installDir": "C:\\Users\\<user>\\AppData\\Local\\Programs\\Sanctum Desktop",
  "exePath": "C:\\Users\\<user>\\AppData\\Local\\Programs\\Sanctum Desktop\\Sanctum Desktop.exe",
  "uninstallerPath": "C:\\Users\\<user>\\AppData\\Local\\Programs\\Sanctum Desktop\\Uninstall.exe",
  "shortcuts": ["C:\\Users\\<user>\\Desktop\\Sanctum Desktop.lnk", "C:\\Users\\<user>\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Sanctum Desktop.lnk"],
  "registry": [
    { "hive": "HKCU", "key": "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\1b2f62e7-56bf-5b8a-b72d-29612fce33b0", "kind": "key" },
    { "hive": "HKCU", "key": "Software\\1b2f62e7-56bf-5b8a-b72d-29612fce33b0", "kind": "key" }
  ],
  "startup": { "hive": "HKCU", "key": "Software\\Microsoft\\Windows\\CurrentVersion\\Run", "name": "electron.app.Sanctum Desktop" },
  "dataDir": "C:\\Users\\<user>\\AppData\\Roaming\\SanctumDesktop"
}
```

### 5.2 `install-ledger.jsonl` (runtime, append-only)

One JSON object per line. Values are metadata only (never secret/token/content).

| Field | Type | Notes |
|---|---|---|
| `v` | `1` | Schema version |
| `id` | `TEXT` | `evt_<ulid>` |
| `at` | ISO-8601 | UTC |
| `installId` | `TEXT` | Matches manifest; survives updates |
| `action` | `create` \| `adopt` \| `delete` \| `keep` \| `conflict` | `adopt` = Sanctum now uses a pre-existing item, stores true owner |
| `kind` | enum | See [08-uninstall-inventory.md](./08-uninstall-inventory.md#artifact-kinds) |
| `owner` | `sanctum` \| `preexisting` \| `user` \| `windows` | Deletion gate |
| `path` | `TEXT?` | Normalized absolute path for file/dir/shortcut/temp/cache/log/crash/model/component/working-folder/backup |
| `registry` | object? | `{ hive, key, name?, view? }` |
| `container` | object? | `{ engine, id?, name?, image?, labels? }` |
| `bytes` | `INTEGER?` | Size at scan/write time (estimate; never trusted for safety) |
| `sha256` | `TEXT?` | Optional content hash for exported backups/components |
| `details` | object? | Small, non-secret context (`pulled`, `built`, `reason`, `tool`) |
| `verified` | `BOOLEAN` | Writer confirmed the artifact exists and matches |

Rules:
- Append with `fsync`; tolerate one torn/corrupt trailing line on read.
- Compaction rewrites a temp file with the latest entry per unique key (`kind` + `path` / registry identity / container identity) and atomically renames. Retain `owner`, `installId`, and the earliest `adopt` context.
- `delete` is appended only after the artifact is gone (or scheduled + verified absent). A failed delete stays `create`/`conflict`.
- Cap: compact when > 10,000 lines; never drop an entry for an item that still exists.
- Ledger is written by `T-30` for every external artifact; new features must call it (enforced by review + test fixture).

### 5.3 Uninstall result

```json
{
  "v": 1,
  "jobId": "un_...",
  "mode": "delete_all",
  "startedAt": "...",
  "finishedAt": "...",
  "removed": [{ "id": "A1", "label": "Sanctum app", "bytes": 0 }],
  "kept": [{ "id": "B10", "path": "D:\\Projects", "reason": "Your working folder" }],
  "couldNotRemove": [{ "id": "B4", "path": "...\\Crashpad\\...", "reason": "file in use", "scheduledFor": "next_sign_in" }],
  "exitCode": 2
}
```

Caps: result file <= 1 MiB; history <= 100 entries; pending job TTL 30 days (expired jobs are reported, not silently deleted).

---

## 6. Unresolved Items & Assumptions Used

| Item | Assumption Used |
|---|---|
| Full-text search across chats/memories | Assumed SQLite FTS5 virtual table (`messages_fts`) over `messages.content_md` and `bot_memories.content` for instant local search. |
| Backup format internal packaging | Assumed SQLite `VACUUM INTO` clean snapshot + tar/zip of `bots/*/files/` + manifest JSON inside the encrypted `.sanctumbak` envelope. |
| Ledger durability vs. crashes | Assumed append-only JSONL with `fsync` and torn-last-line tolerance is sufficient; a crash can lose the last unsynced event, so the engine also reconciles against the live inventory/manifest. |
| Ownership of `searxng/searxng:latest` | Recorded as `preexisting` when already present; removed only when the ledger proves Sanctum pulled it and no other container uses it. |
| Bot workspace volumes in keep-data | Assumed named volumes `sanctum-bot-<id>` are user data and survive keep-data; containers/images are still removed. |
