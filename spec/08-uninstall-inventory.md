# Sanctum Desktop — Uninstall Inventory & Cleanup Contract (`08-uninstall-inventory.md`)

Single source of truth for **what Sanctum creates outside its own install folder**, how ownership is recorded, what uninstall must remove or keep, and how removal is verified.
Requirements live in [02-requirements.md](./02-requirements.md) (`REQ-037`–`REQ-045`); architecture in [03-architecture.md](./03-architecture.md); storage/ledger schema in [04-data-model.md](./04-data-model.md); security rules in [05-security-privacy.md](./05-security-privacy.md); screens in [06-ui-design.md](./06-ui-design.md); ticket split in [07-implementation-plan.md](./07-implementation-plan.md) (`T-30`–`T-34`).

**Scope of this document:** the *target* contract for the uninstall work. It is not a claim that the current build already satisfies it. Differences between the current build and this contract are implementation work for `T-30`–`T-34`.

---

## 1. Non-Negotiable Principles

1. **Nothing Sanctum created may remain after uninstall**, except data the user explicitly chose to keep or files that are not Sanctum's.
2. **Never delete anything Sanctum did not create (or adopt with proof).** Pre-existing Ollama models, LM Studio models, Podman/Docker installations, WSL distros, other containers/images/volumes, other apps, user documents, working folders, and exported backups are always kept.
3. **Every feature that creates something outside Sanctum's own data folder must write to the Install Ledger** — path or registry/container descriptor, `kind`, and `owner` (`sanctum` vs `preexisting`). A feature that forgets is a defect.
4. **The uninstaller is a verifier, not a blind `rm -rf`.** It reads the ledger, reconciles it against a fixed inventory and the live machine, and removes only items it can prove are Sanctum-owned.
5. **Honest reporting beats a clean-looking result.** The final screen must list what was removed, what was kept (and why), and the exact paths that could not be removed. Never show "Uninstalled successfully" when anything Sanctum-owned remains.
6. **Normal deletion is not a secure wipe.** Deleting files/registry values/containers does not guarantee forensic erasure on SSDs, in backups, in Windows restore points, or in crash dumps. The UI says so in plain words.
7. **Updates are not uninstalls.** An installer upgrade must never run cleanup, delete data, remove containers/images, or rewrite ownership to `deleted`.
8. **Per-user by default.** The normal path needs no Administrator/UAC. When an item genuinely requires elevation (for example another user's WER queue or a machine-wide firewall rule), report it instead of silently skipping or falsely succeeding.

### Ownership classes

| `owner` | Meaning | Uninstall default |
|---|---|---|
| `sanctum` | Sanctum created it (or adopted it with proof such as install manifest, marker, label, install path, or installId). | Delete when the matching checklist item is selected. |
| `preexisting` | It existed before Sanctum used it (e.g. Docker Desktop, an Ollama model, `searxng/searxng:latest`, an existing WSL distro). | **Keep.** Shown as "Not installed by Sanctum — kept." |
| `user` | User-owned content: working folders, exported `.sanctumbak` files, original `%APPDATA%\Sanctum\` data. | **Keep.** Listed under "Kept (yours)" with paths. |
| `windows` | Windows-generated bookkeeping (MuiCache, UserAssist, AppListBackup, prefetch). | Not deleted; documented as Windows-managed (see §12). |

### Artifact kinds

`install_dir`, `shortcut`, `registry_key`, `registry_value`, `startup`, `scheduled_task`, `wake_timer`, `file`, `directory`, `cache`, `log`, `crash_dump`, `temp`, `process`, `listener`, `named_pipe`, `container`, `image`, `volume`, `network`, `wsl_distro`, `model`, `component`, `working_folder`, `backup_export`, `credential`, `protocol`, `notification`, `firewall_rule`.

---

## 2. Verification Method (Required Before Claiming "Done")

Uninstall cannot be validated on a machine that already has Sanctum history. Use **either** a throwaway Windows 11 VM **or** a dedicated local Windows account created only for this test. Never use the user's real profile, real documents, real containers, or real models.

1. Create the account/VM. Record its SID and user profile path.
2. Run `scripts/uninstall-snapshot.ps1 -Label before` (created in `T-30`), capturing:
   - Files: install roots, `%APPDATA%`, `%LOCALAPPDATA%`, `%TEMP%`, `%PROGRAMDATA%`, Desktop, Start Menu, Startup, Documents, Downloads, user-chosen working folders.
   - Registry: `HKCU` export + selected `HKLM` keys (uninstall, Run/RunOnce, Classes/AppUserModelId, Notifications, firewall policy).
   - Processes with command lines; `Get-NetTCPConnection`; named pipes under `\\.\pipe\sanctum*`.
   - `docker ps -a --format json`, `docker images --format json`, `docker volume ls`, `docker network ls`, `wsl -l -v`, `podman ...`, `ollama list`.
   - `schtasks /query /xml`, `powercfg /waketimers`, `netsh advfirewall firewall show rule name=all`, `cmdkey /list` (names only).
   - Windows Error Reporting queues/archives.
3. Install the **test build**, run onboarding, create a bot and a chat, connect a routine with Keep Awake, start a bot container, pull/record at least one companion image, grant a working folder, export one backup.
4. Run the uninstall scenario from §12.
5. Run `scripts/uninstall-snapshot.ps1 -Label after`.
6. Diff and classify every hit:
   - `sanctum-created` — must be **zero** unless the user chose Keep.
   - `kept-user` — must match the "Kept (yours)" report and the selected keep list.
   - `windows-managed` — allowed, listed in §12, never claimed as removed.
   - `unrelated` — pre-existing or other apps; must be unchanged.
7. A fresh agent who did **not** write the code repeats the diff on a clean snapshot and signs off. Captured artifacts (snapshots, result JSON, logs, screenshots) are stored outside git or under a git-ignored `artifacts/` folder.

---

## 3. Install Ledger & Install Manifest

The ledger is the memory that lets an uninstaller distinguish "Sanctum made this" from "this was here first". It must be readable **before** any data deletion and without loading the daemon, SQLite, Electron, or native modules.

### 3.1 Two sources, merged at uninstall time

| File | Written by | Lives in | Purpose |
|---|---|---|---|
| `install-manifest.json` | NSIS installer (`T-31`) | Install dir root | Static facts known at install time: `installId`, version, install dir, shortcut paths, registry keys/values, uninstaller path, Run value name, expected exe path. Removed last by NSIS. |
| `install-ledger.jsonl` | App/daemon (`T-30`) | `%APPDATA%\SanctumDesktop\install-ledger.jsonl` | Append-only runtime record of everything created/adopted/deleted outside the data dir: containers, images, volumes, models, components, temp dirs, firewall/task/protocol registrations, working-folder grants, backup exports. |

The engine merges manifest + ledger + live scan. A disagreement is a **conflict** and is surfaced to the user, not silently resolved by deleting.

### 3.2 Entry shape (JSONL, one object per line)

```json
{"v":1,"id":"evt_01J...","at":"2026-12-09T10:00:00.000Z","installId":"<uuid>","action":"create","kind":"container","owner":"sanctum","path":null,"registry":null,"container":{"engine":"docker","name":"sanctum-searxng","id":"sha256:...","image":"searxng/searxng:latest","labels":{"io.sanctum.managed":"true","io.sanctum.install-id":"<uuid>","io.sanctum.component":"searxng"}},"bytes":null,"details":{"pulled":true},"verified":true}
```

- `action`: `create` | `adopt` | `delete` | `keep` | `conflict`.
- `verified`: `true` only after the writer confirmed the artifact exists and matches the descriptor.
- Writes are append-only, flushed with `fsync`, and tolerate a single torn/corrupt last line on read. Compaction rewrites a temp file with the latest entry per unique key (`kind` + `path`/registry/container identity) and atomically renames it. Compaction never drops an `owner` or `installId`.
- The ledger contains **paths and metadata only** — never secret values, tokens, bearer keys, or file contents.
- A ledger entry is not an authorization to delete. The engine re-validates every entry against the inventory allowlist (§4) and refuses paths outside approved roots (System32, Windows, Program Files, `C:\Users`, user profile root, drive roots, UNC paths, reparse-point targets, etc.).

### 3.3 Proof markers

- Directories Sanctum creates get a `.sanctum-owned` file containing `{ "installId": "...", "kind": "..." }`.
- Containers get labels at creation: `io.sanctum.managed=true`, `io.sanctum.install-id=<uuid>`, `io.sanctum.component=<bot|searxng|firecrawl|...>`.
- Images built by Sanctum get matching labels where the engine supports labels; pulled third-party images are recorded as `preexisting` if they were already present, `sanctum` only if Sanctum pulled them.
- For installs that predate labels/markers, the engine may fall back to **exact known names + expected image + install path** (for example `sanctum-bot-<id>` using `sanctum-bot:latest`), but only after showing the item to the user. It must never use prefix-only bulk commands such as `docker system prune`, `docker volume prune`, or "remove all containers".

---

## 4. Artifact Inventory

Legend: **Owner** is the expected class; **Keep-data** says whether the item survives `--keep-data`; **Remove** is the only permitted removal method.

### A. Installer-created (install scope)

| ID | Artifact | Location | Owner | Kind | Evidence | Remove | Keep-data |
|---|---|---|---|---|---|---|---|
| `A1` | Install directory (Electron app, `Uninstall.exe`, `resources\daemon`, native modules, `install-manifest.json`) | `%LOCALAPPDATA%\Programs\Sanctum Desktop\` (electron-builder per-user default; exact path recorded in manifest) | sanctum | install_dir | `apps/desktop/electron-builder.yml` (`perMachine: false`, `allowElevation: false`) | Engine removes contents; NSIS removes the last shell/uninstaller after engine exits | Deleted |
| `A2` | Desktop shortcut | `%USERPROFILE%\Desktop\Sanctum Desktop.lnk` | sanctum | shortcut | `createDesktopShortcut: true` | Delete only if target path is the install exe or shortcut name matches manifest | Deleted |
| `A3` | Start Menu shortcut | `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Sanctum Desktop.lnk` | sanctum | shortcut | `createStartMenuShortcut: true` | Same as `A2` | Deleted |
| `A4` | Apps & features uninstall entry | `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\1b2f62e7-56bf-5b8a-b72d-29612fce33b0` (GUID derived from `appId`) | sanctum | registry_key | electron-builder NSIS template; observed on user PC | Delete key by exact manifest key | Deleted |
| `A5` | App key (`InstallLocation`, `ShortcutName`) | `HKCU\Software\1b2f62e7-56bf-5b8a-b72d-29612fce33b0` | sanctum | registry_key | electron-builder NSIS template; observed | Delete key by exact manifest key | Deleted |
| `A6` | Installer/updater cache | `%LOCALAPPDATA%\@sanctumdesktop-updater\` | sanctum (legacy builds) | cache | Observed 136,702,417 B containing `SanctumDesktop-Setup-0.1.0.exe`; current build has no electron-updater | Remove only when folder contains a `SanctumDesktop-Setup-*.exe` matching the known installer name/size/hash; otherwise report | Deleted (if recognized) |
| `A7` | NSIS plugin/temp extraction | `%TEMP%\ns*.tmp`, `%TEMP%\~nsu*.tmp` | sanctum | temp | NSIS runtime | NSIS self-clean; engine removes stale folders matching the exact NSIS patterns only | Deleted |

### B. Runtime data, caches, logs & crash dumps

| ID | Artifact | Location | Owner | Kind | Evidence | Remove | Keep-data |
|---|---|---|---|---|---|---|---|
| `B1` | Daemon data root: `sanctum.db`, `-wal`, `-shm`, `runtime.json`, `audit.jsonl`, `audit_head.json`, `egress_ledger.jsonl`, `blobs/`, `backgrounds/`, `bots/<id>/files`, `bots/<id>/checkpoints`, `vault/`, `install-ledger.jsonl` | `%APPDATA%\.sanctum\` (single data root; see `SANCTUM_DATA_DIR_NAME`) | sanctum (contains user content) | directory | `apps/desktop/main/daemon-launcher.ts`; `apps/daemon/cli.ts` `resolveDataDir()`; `04-data-model.md` | Delete tree only with "bots/chats/memory/vault" checked; ledger must be read first | **Kept** |
| `B2` | Electron userData profile: Local Storage, IndexedDB, Session Storage, Preferences, Network Persistent State, GPUCache, Dawn caches | Pinned `%APPDATA%\.sanctum\profile\` (`app.setPath('userData', …)` in Electron main); legacy candidates `%APPDATA%\Sanctum Desktop\`, `%APPDATA%\@sanctum\desktop\` also scanned; ledger-recorded path always merged | sanctum | directory | Electron main sets `userData` before ready (skipped in test mode) | Delete tree when data item checked | **Kept** |
| `B3` | Electron logs (`main.log`, renderer logs) | Resolved `app.getPath('logs')` | sanctum | log | Electron default; no telemetry | Delete | **Kept** |
| `B4` | Crashpad dumps | Resolved `app.getPath('crashDumps')` (typically under `%LOCALAPPDATA%`) | sanctum | crash_dump | Electron main process | Delete; may contain memory, so never keep unless keep-data | **Kept** with keep-data |
| `B5` | Electron/Chromium caches (`Cache`, `Code Cache`, `GPUCache`, `DawnGraphiteCache`, `DawnWebGPUCache`, `ShaderCache`, `D3DSCache`) | Resolved `app.getPath('cache')` and sibling cache dirs under `%LOCALAPPDATA%` | sanctum | cache | Electron defaults | Delete cache dirs, not the whole `%LOCALAPPDATA%` | Deleted (cache is not user data) |
| `B6` | Temp working folders from backups, uploads, evals, E2E, crashes | `%TEMP%\sanctum-*` | sanctum | temp | `os.tmpdir()` usage; observed 794 dirs / 23,266,711 B on this PC | Delete only entries matching `sanctum-*` with a marker, manifest, or known subfolder shape; default all checked | Deleted |
| `B7` | Daemon socket/pipe artifacts | `%TEMP%\sanctum-desktop-<pid>-*.sock` (non-Windows path) and `\\.\pipe\sanctum-*` | sanctum | named_pipe | `apps/daemon/server.ts` | File variant deleted; named pipe disappears with process; verify no listener | Deleted |
| `B8` | Windows Error Reporting for Sanctum | `%LOCALAPPDATA%\Microsoft\Windows\WER\ReportQueue\AppCrash_Sanctum*`, `%PROGRAMDATA%\Microsoft\Windows\WER\ReportArchive\AppCrash_Sanctum-Desktop_*` | windows (contains Sanctum data) | crash_dump | Observed 4 archive dirs / 293,854 B | Best effort: delete per-user queue; ProgramData archive only if permitted; otherwise list under "Could not remove (needs administrator)" | Deleted (best effort) |
| `B9` | `%PROGRAMDATA%\SanctumDesktop\` | Whole folder | none expected | directory | No code writes it today | Detect and report; remove only if manifest says Sanctum created it in a future version | Deleted if owned |
| `B10` | User-chosen working folders | Anywhere the user granted (e.g. `D:\Projects\...`) | user | working_folder | `HostFolderSandbox`; `REQ-034` | **Never delete.** List exact path under "Kept (yours)" | **Kept** |
| `B11` | Exported backups (`.sanctumbak`) | User-chosen save path | user | backup_export | `REQ-019`; `BackupTab` | **Never delete.** List path under "Kept (yours)" | **Kept** |
| `B12` | Original `%APPDATA%\Sanctum\` (pre-existing Sanctum data used for migration) | `%APPDATA%\Sanctum\` | user | directory | `REQ-020`, `SanctumMigrator` | **Never delete or modify.** List as kept source data | **Kept** |
| `B13` | Pre-consolidation data root from installs before `%APPDATA%\.sanctum\` | `%APPDATA%\SanctumDesktop\` | sanctum (contains user content) | directory | First-run `migrateLegacyDataDir` moves it to `.sanctum` (refused while its daemon is live); remains only when the app never launched the new version | Delete with the data group like B1; kept under keep-data | **Kept** |
| `B14` | Uninstall proof/results inside the data root | `%APPDATA%\.sanctum\uninstall\uninstall-result-*.json`, `pending-cleanup-<jobId>.json` | sanctum | file | Engine `defaultResultPath`/`pendingCleanupDir` | Rewritten each run; the folder survives delete-all only as this proof (no user content) | **Kept** |

### C. Autostart, shell integration & OS registrations

| ID | Artifact | Location | Owner | Kind | Evidence | Remove | Keep-data |
|---|---|---|---|---|---|---|---|
| `C1` | Login item (Windows Startup) | `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\electron.app.<AppName>` with data `"<install exe>" --sanctum-startup` | sanctum | startup | `apps/desktop/main/index.ts` `configureWindowsLoginItem()`; observed `electron.app.Sanctum Desktop` and dev `electron.app.Electron` | Delete value only when name starts `electron.app.` **and** data points to the manifest exe/install dir; also clear via `app.setLoginItemSettings({openAtLogin:false})` | Deleted |
| `C2` | Startup-folder shortcut (if any) | `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Sanctum Desktop.lnk` | sanctum | shortcut | Not created by current code; detect | Delete only if target is the install exe | Deleted |
| `C3` | Scheduled tasks | Task Scheduler store | none expected | scheduled_task | No `schtasks`/Task Scheduler API usage in code | Detect by task name or action path containing Sanctum/install exe; remove only exact matches; never touch other tasks | Detect only |
| `C4` | Wake timers / power requests | `powercfg /waketimers`, `powercfg /requests` | sanctum (transient) | wake_timer | `packages/core/routines/wake-lock.ts` uses `SetThreadExecutionState`, released on exit | No persistent timer to delete; after process exit verify none remain. If one remains, report exact owner/process | Verify |
| `C5` | Protocol handler | `HKCU\Software\Classes\sanctum*`, `...\sanctum-desktop` | none expected | protocol | No `setAsDefaultProtocolClient` in code | Detect; remove only if `shell\open\command` points to the install exe | Deleted if present |
| `C6` | Notification / AppUserModelID registration | `HKCU\Software\Microsoft\Windows\CurrentVersion\Notifications\Settings\<AUMID>`, `HKCU\Software\Classes\AppUserModelId\<AUMID>` | sanctum (if used) | notification | No explicit AUMID in code; Windows may create on first notification | Remove app-specific AUMID key/value only; never touch other apps' notification settings | Deleted if present |
| `C7` | Firewall rules | `netsh advfirewall firewall` rules with Program = install exe or name containing Sanctum | none expected | firewall_rule | No firewall API/command in code | Detect; remove only exact program-path matches. May need Administrator; otherwise report | Deleted if owned |
| `C8` | Port proxy, hosts, system proxy | `netsh interface portproxy`, `%SystemRoot%\System32\drivers\etc\hosts`, WinINET proxy | none expected | registry_value | No code writes them; loopback only | Detect; never modify unless a rule references the install exe/daemon port and the user confirms | Detect only |
| `C9` | Jump lists / recent-docs entries | `%APPDATA%\Microsoft\Windows\Recent\AutomaticDestinations`, `CustomDestinations` | windows | file | OS-generated when app opens files | Optional privacy cleanup; these are opaque binary files shared by Windows. Do not delete whole files; report as Windows-managed unless a future feature creates an app-specific jump list | Not removed |
| `C10` | MuiCache, UserAssist, AppSwitched, AppListBackup | `HKCU\Software\Classes\Local Settings\...\MuiCache`, Explorer keys | windows | registry_value | Windows bookkeeping for every app | Do **not** delete shared binary blobs. Optional: remove only exact MuiCache values for the install exe if safe; otherwise document as Windows-managed | Not removed |

### D. Processes, listeners & container/WSL resources

| ID | Artifact | Location | Owner | Kind | Evidence | Remove | Keep-data |
|---|---|---|---|---|---|---|---|
| `D1` | Electron processes (main, renderer, GPU, utility, crashpad) | Install exe path | sanctum | process | Electron | Graceful quit first (tray Quit / `WM_CLOSE`), then terminate by executable path; wait; retry | Stopped |
| `D2` | Background daemon | `node.exe` (or Electron-as-node) running `...\resources\daemon\apps\daemon\dist\cli.js` with `SANCTUM_DATA_DIR` | sanctum | process | `daemon-launcher.ts` spawns `node <cliPath>` | Identify by command line + data dir, never by image name; terminate after graceful stop; do not kill unrelated `node.exe` | Stopped |
| `D3` | Container processes / runtime | WSL2 `vmmem`, Docker Desktop, Podman machine | preexisting | process | Runtime is user-installed | **Never kill or uninstall Docker Desktop/Podman/WSL.** Only stop/remove Sanctum containers | Kept |
| `D4` | Localhost listeners | Daemon ephemeral port, noVNC ports, `127.0.0.1:8080` (SearXNG), `127.0.0.1:3002` (Firecrawl) | sanctum | listener | `CompanionManager`, `DaemonServer`, noVNC bridge | After stopping processes/containers, verify closed; if a listener remains and belongs to a Sanctum process, kill that process; if another app owns the port, do not touch it | Stopped |
| `D5` | Named pipes | `\\.\pipe\sanctum-*` | sanctum | named_pipe | `DaemonServer` | Process exit removes them; verify none remain | Stopped |
| `D6` | WSL distros | `wsl -l -v` | preexisting | wsl_distro | Sanctum does not create distros; observed `Ubuntu-22.04`, `Ubuntu`, `docker-desktop` | **Never unregister or modify.** Ledger may record `adopt` for dependency awareness only | Kept |
| `D7` | Bot sandbox containers | `sanctum-bot-<botId>` (run with `--rm`) | sanctum | container | `packages/core/computer/wsl-runtime-base.ts` (`--name sanctum-bot-${safeId}`) | `docker/podman rm -f` exact name after label/name+image verification; stop first; never `prune` | Stopped/removed |
| `D8` | Bot workspace volumes | `sanctum-bot-<botId>` named volume (`/home/bot`) | sanctum (contains bot files) | volume | `buildRunArgs` `-v sanctum-bot-${safeId}:/home/bot` | Remove with data deletion; **keep with keep-data**. Never remove a volume not matching the exact bot list | **Kept** |
| `D9` | Companion containers | `sanctum-searxng`, `sanctum-firecrawl` | sanctum | container | `CompanionManager` (`SEARXNG_CONTAINER_NAME`, `FIRECRAWL_CONTAINER_NAME`) | `rm -f` exact name after label/name+image verification | Stopped/removed |
| `D10` | Companion images | `sanctum-bot:latest` (built), `sanctum-firecrawl:latest` (built), `searxng/searxng:latest` (pulled) | sanctum for built; `preexisting` if already present | image | `DEFAULT_BOT_IMAGE`, `DEFAULT_FIRECRAWL_IMAGE`, `DEFAULT_SEARXNG_IMAGE` | Remove built images by exact tag. Remove `searxng/searxng:latest` only if ledger proves Sanctum pulled it and no other container uses it; otherwise keep and say so | Built images removed; preexisting kept |
| `D11` | Custom Docker/Podman networks | none expected | none expected | network | Code uses default bridge | Detect networks with the install label; remove only those; never `network prune` | Removed if owned |
| `D12` | Podman machine | User-created | preexisting | wsl_distro | No `podman machine init` in code | **Never remove.** If a future version creates one, ledger records it and it becomes an explicit checklist item | Kept |

### E. Models, components & developer artifacts

| ID | Artifact | Location | Owner | Kind | Evidence | Remove | Keep-data |
|---|---|---|---|---|---|---|---|
| `E1` | Ollama models | Ollama store (`%USERPROFILE%\.ollama\models` or `OLLAMA_MODELS`) | user / preexisting | model | Sanctum never pulls models; onboarding tells the user to run `ollama pull` | **Never delete.** Show "Models downloaded by Sanctum: none" and list user-installed models as kept (names + sizes optional) | Kept |
| `E2` | LM Studio models | LM Studio store | user / preexisting | model | Provider auto-detect only | **Never delete.** Same treatment as `E1` | Kept |
| `E3` | Playwright browsers | Inside `sanctum-bot:latest` image | sanctum | component | `container/bot-image/Dockerfile` | Removed with the image. If a future version downloads browsers to host (`%LOCALAPPDATA%\ms-playwright`), ledger records it and the engine removes only the matching browser folder | Removed with image |
| `E4` | Firecrawl Local image + source | Image `sanctum-firecrawl:latest`; build context `container/firecrawl-local` inside install/repo | sanctum | component | `CompanionManager.ensureFirecrawlBuilt` | Remove image; source lives inside install dir and is removed with `A1` | Removed |
| `E5` | SearXNG image/container | `searxng/searxng:latest`, `sanctum-searxng` | sanctum if pulled/created; preexisting image if already present | component | `CompanionManager.startSearxng` | Remove container; remove image only if ledger says Sanctum pulled it and no other container uses it | Container removed; preexisting image kept |
| `E6` | Local OCR/STT/RAG sidecars | No persistent install today | none expected | component | Sidecar adapters only | Detect; remove only if manifest/ledger says Sanctum installed them | Removed if owned |
| `E7` | Legacy .NET Sanctum Desktop install | `%LOCALAPPDATA%\Programs\Sanctum\` (observed 98 files / 6,488,573 B, contains its own `Uninstall.exe`, `Sanctum-Desktop.exe`, WebView2) | preexisting (older Sanctum product) | install_dir | Observed on user PC | **Never auto-delete.** Cleanup tool reports "Older Sanctum install found; uninstall it from Apps & features or choose it explicitly." If the user explicitly selects it, run its own uninstaller or delete only after a second confirmation | Kept |
| `E8` | Unrelated source repo `~/Desktop/Sanctum` | `C:\Users\<user>\Desktop\Sanctum` | user | directory | Observed 2.1 GB source repo, unrelated to this app | **Never touch.** Cleanup tool must not match it; path-safety check rejects it | Kept |
| `E9` | Developer build artifacts (`dist/`, `release/`, `node_modules/`, test temp) | Repo only | user/developer | directory | Build output | Not part of end-user uninstall; cleanup tool developer mode may report, never delete without explicit selection | Kept |

### F. Credentials, DPAPI & secrets

| ID | Artifact | Location | Owner | Kind | Evidence | Remove | Keep-data |
|---|---|---|---|---|---|---|---|
| `F1` | Secret ciphertext | Inside `sanctum.db` (`secrets` table) | sanctum | file | `REQ-013`, `SecretsVault` | Deleted with `B1`; DPAPI decrypts only for the current user | **Kept** |
| `F2` | Credential Manager entries | `cmdkey /list` | none expected | credential | Sanctum uses DPAPI, not Credential Manager | Detect names containing Sanctum; remove only exact matches if any appear | Deleted if present |
| `F3` | DPAPI master keys | `%APPDATA%\Microsoft\Protect\<SID>` | windows | directory | Shared OS key store | **Never delete.** Removing it breaks other apps and does not securely erase Sanctum data | Kept |
| `F4` | 1Password CLI session/data | Managed by 1Password | preexisting | credential | Optional `op` adapter | **Never touch** | Kept |

---

## 5. Delete-All vs Keep-Data Selection

The checklist is the user's contract. Defaults:

| Checklist row | Contents | Default | Keep-data behavior |
|---|---|---|---|
| **Sanctum app** | `A1`–`A5`, `C1`, `C5`–`C7`, `B5` caches | Checked | App removed; shortcuts/registry/startup removed |
| **Your bots, chats, memory & vault** | `B1`, `B2`, `B3`, `B4`, `D8` bot volumes | Checked | **Kept** (DB, audit, egress log, bot files, vault, secrets) |
| **Bot sandbox containers & images** | `D7`, `D9`, `D10` built images, `D11` | Checked | Containers stopped/removed; `sanctum-bot` image removed; volumes kept (they are data) |
| **Models Sanctum downloaded** | `E1`/`E2` only when ledger says Sanctum fetched them | Checked (shows 0 B today) | Kept |
| **Components Sanctum installed** | `E3`–`E6`, `D10` companion images | Checked | Kept |
| **Caches, logs & crash reports** | `B5`–`B8`, `A6`, `A7` | Checked | Caches/logs removed; crash dumps removed; data logs kept (inside `B1`) |
| **System entries** | `C1`–`C7`, `F2` | Checked | Startup/registry/shortcuts removed; no change to data |
| **Kept (yours)** — not a checkbox | `B10`–`B12`, `E1`/`E2`, `E7`, `E8`, `F3`, `D3`, `D6`, `D12` | Always kept | Always kept |

Pre-existing items must be visible in the same dialog as disabled rows with the reason: *"Ollama is installed on this PC. Sanctum did not install it, so it will stay."* The same applies to Docker Desktop, Podman, WSL distros, LM Studio, and user-installed models/components.

A keep-data uninstall must still remove the app, shortcuts, startup entry, and app-owned containers/images while leaving `B1`, `B2`, `B3`, `D8` volumes, backups, and working folders intact. A later reinstall must detect and reuse (not duplicate) that data.

---

## 6. Update Behavior (Must Never Look Like Uninstall)

electron-builder upgrades run the previous uninstaller in silent mode with `--updated` (verified in `node_modules/app-builder-lib/templates/nsis/include/installUtil.nsh` and `uninstaller.nsh`). Sanctum's custom uninstall hook must:

1. Detect `${isUpdated}` / `--updated` **first** and exit before reading the ledger, stopping containers, or deleting anything.
2. Leave `deleteAppDataOnUninstall: false` in `electron-builder.yml` (current default; do not enable).
3. Let the installer write the new `install-manifest.json` and append an `install`/`adopt` ledger event for the new version; never emit `delete` events.
4. Preserve the `installId` across updates (unless the user deliberately keeps data and wants a fresh identity; then record the old id as `superseded`).
5. Reconcile paths that changed between versions (install dir, Run value, shortcuts) without deleting user data.

Required regression test: install v1 test build, create data/routine/container/image, upgrade to v2 over it, then assert data intact, no cleanup events, no containers/images removed, Run value points to v2, and a subsequent normal uninstall removes everything.

The current silent path is also invoked with `/KEEP_APP_DATA` by the updater. The custom hook must not interpret that internal flag as a user keep-data request outside an update; user-facing silent keep-data uses `--keep-data` (accept `/KEEP_DATA` as an alias).

---

## 7. Locked Files, Elevation & Honest Partial Failure

1. Try graceful app/daemon shutdown first; wait for handles to close (Electron exit, daemon health endpoint gone, containers stopped).
2. Delete each item; on `EPERM`/`EBUSY`/`ENOTEMPTY`/sharing violation, retry with backoff (for example 5 attempts over 5 seconds).
3. If still locked, schedule a one-time resume:
   - Preferred (no Admin): write `pending-cleanup-<jobId>.json` under `%APPDATA%\.sanctum\uninstall\` and a `HKCU\...\RunOnce\SanctumCleanup-<jobId>` value that runs the bundled engine with `--resume <jobFile>`. The engine retries at next sign-in, records the result, and removes the RunOnce value and job file.
   - If the process is already elevated: optionally use `MoveFileEx(..., MOVEFILE_DELAY_UNTIL_REBOOT)` / `PendingFileRenameOperations` for files that cannot wait for sign-in.
4. The final screen lists those exact paths under **Could not remove yet** with the reason and the reboot note. Exit code is partial (`2`), not success.
5. If scheduling itself fails, still exit partial and show the paths with a plain instruction. Never claim the path was removed.
6. Items requiring Administrator (for example `%PROGRAMDATA%` WER archives) are reported with "needs administrator" rather than triggering a surprise UAC prompt during uninstall. The standalone cleanup tool may offer an explicit "Restart as administrator for these items" action.

---

## 8. Uninstall Flows

### 8.1 Entry points

| Entry point | Behavior |
|---|---|
| **Settings > Advanced > Uninstall Sanctum** | Primary path. Opens the full uninstall screen inside the running app (§8.2), using the same engine. On completion, launches the NSIS uninstaller with a cleanup-done marker so NSIS only removes the remaining install shell. |
| **Windows Settings > Apps > Sanctum Desktop > Uninstall** | NSIS uninstaller starts, stops the running app, then relaunches it in `--uninstall-page` mode to show the same checklist. If relaunch fails, NSIS shows a minimal fallback page (item summary + keep-data choice) and runs the headless engine. |
| **`Uninstall.exe /S`** | Silent: delete all Sanctum-owned items, no UI, exit `0`/`2`. |
| **`Uninstall.exe /S --keep-data`** | Silent keep-data: remove app/components, keep `B1`–`B4`, volumes, backups, working folders; write result JSON. |
| **`--updated` (installer upgrade)** | Skip all cleanup (see §6). |
| **Standalone cleanup tool** | For machines where the app/installer is already gone (§9). |

### 8.2 Checklist page

- Full-screen sheet or dedicated window, not a tiny modal; Light/Dark; `820×580` minimum; keyboard first.
- Title: **"Uninstall Sanctum"**. One plain sentence: *"Choose what to remove. Anything you keep stays on this PC."*
- Rows from §5, each with a checkbox (checked by default), a short description, and a size (`—` when unknown; sizes are estimates from the scan, refreshed before apply).
- Disabled/kept rows show the reason inline (pre-existing app, user folder, backup).
- **"Export a backup first"** button (recommended, not forced) runs the existing `.sanctumbak` export before deletion; if the daemon is unhealthy, the button explains why it cannot run rather than pretending.
- Primary action: **"Remove selected"**. Cancel is always available before apply. Destructive confirmation is plain language, not a developer warning.
- While applying: per-row progress (`Waiting`, `Removing`, `Removed`, `Kept`, `Could not remove`), no fake percentage. The app may close near the end; the result is persisted so the final screen can be shown after relaunch if needed.

### 8.3 Final screen

Three groups, in this order:

1. **Removed** — human names + sizes (not raw IDs).
2. **Kept (yours)** — exact paths for working folders, backups, original `%APPDATA%\Sanctum\`, user models, other containers/WSL distros; one line explaining why each was kept.
3. **Could not remove** — exact paths, reason, and what happens next (for example "will be removed after you restart").

Footer, verbatim intent: *"Deleting files is not a secure wipe. Copies may remain in Windows restore points, crash dumps, backups, or on the disk until overwritten."* No "100% clean" claims. A "Copy details" action exports the result JSON/text for support.

### 8.4 Silent exit codes

| Code | Meaning |
|---|---|
| `0` | All selected items removed; kept items reported |
| `2` | Partial: at least one selected item could not be removed or was scheduled for reboot |
| `3` | Cancelled by user (UI only) |
| `4` | Fatal: engine missing/corrupt or plan could not be built; nothing deleted |

Silent mode writes `uninstall-result.json` next to the job/result path and to the user's temp/known location; it never relies on a GUI.

---

## 9. Standalone Cleanup Tool (Orphaned or Hand-Deleted Installs)

Purpose: the user already deleted the app or installer, but leftovers remain (this is the state of the user's PC today, §11). The tool must **show everything first and delete only what the user confirms**.

- Distribution: a portable zip/exe (no installer, no background service, no telemetry). Can run without the app, daemon, ledger, Node, or the original installer.
- First screen: **"What I found"** — grouped by the same inventory IDs, with path/size/owner/why it is considered Sanctum's. Nothing is selected by default for ambiguous items; only items proven by manifest/marker/label/exact known path may start checked, and the user still clicks **"Delete selected"**.
- Never selected/deletable: `preexisting`, `user`, `windows`, other apps' containers/images/volumes, WSL distros, Ollama/LM Studio models, the original `%APPDATA%\Sanctum\`, exported backups, working folders, and the unrelated `~/Desktop/Sanctum` repo.
- Before deleting data, offer **"Save a copy of my Sanctum data folder"** (zip/copy to a user-chosen location). This is the orphan equivalent of "Export a backup first" and does not require the app.
- Use the same engine and the same path-safety/ownership rules as the installed uninstaller; no `docker system prune`, no `rm -rf` on a guessed root.
- If the older `.NET` Sanctum install is found (`E7`), show it as a separate app with its own uninstaller; do not fold it into the Electron cleanup.
- After running: show the same Removed / Kept (yours) / Could not remove report and write a JSON report the user can save.

---

## 10. Settings > Advanced "Delete all Sanctum data"

- Lives in `Settings > Advanced` (new section; not buried in Privacy & Updates).
- Deletes the same data selection as the uninstall checklist's **"Your bots, chats, memory & vault"** + **"Bot sandbox containers & images"** (data + volumes + containers + built images), while leaving the app installed.
- Uses the **same engine and plan builder** as uninstall (`--keep-app` / selection mask), never a second deletion implementation.
- Requires an explicit, plain-words confirmation (for example type `DELETE` or check "I understand my bots, chats, memories, and vault will be gone"). Offers **"Export a backup first"**.
- Final report uses the same three groups and the same secure-wipe disclaimer.
- A subsequent app launch behaves like a fresh install (no bots), while app files/version remain.

---

## 11. Verification Matrix (`T-34`)

| # | Scenario | Must prove |
|---|---|---|
| 1 | UI uninstall, everything checked | App + data + containers/images/caches/registry/startup/shortcuts gone; snapshot diff has zero Sanctum-created entries |
| 2 | UI uninstall with a running app, bot container, routine + wake timer | Processes stopped, containers stopped/removed, no wake timer remains, report honest |
| 3 | Silent `/S` | All selected items removed; no UI; exit `0`/`2` correctly |
| 4 | Silent `/S --keep-data` | App/components gone; `B1`–`B4`, volumes, backups, working folders kept and listed |
| 5 | Upgrade v1 -> v2 | Data intact, no cleanup events, no containers/images removed, startup points to v2 |
| 6 | Clean reinstall after uninstall | No stale data/state; fresh install works; no duplicate startup/registry entries |
| 7 | Double uninstall | Second run is a no-op success; no error dialog; result says nothing left |
| 8 | Locked file (open handle during uninstall) | Retry, reboot/resume job, exact path reported; after restart removed; no false success before reboot |
| 9 | Partial failure (permission denied / read-only path) | Exact paths under "Could not remove"; exit `2`; nothing else falsely marked removed |
| 10 | Standalone cleanup on a hand-deleted install | Finds leftovers, shows first, deletes only confirmed items, leaves pre-existing apps/models/containers untouched |
| 11 | User-owned guard | Working folders, exported backups, `%APPDATA%\Sanctum\`, Ollama/LM Studio models, WSL distros, other containers/images, Docker Desktop/Podman untouched |
| 12 | Settings > Advanced "Delete all Sanctum data" | Data deleted via same engine; app remains; fresh-install behavior; backup offer works |
| 13 | No network | Uninstall makes zero outbound connections; no telemetry/crash upload |
| 14 | No Admin (normal path) | No UAC; per-user items removed; admin-only items reported honestly |

Acceptance: every scenario passes on a clean account/VM; snapshots and reports are captured; the verifier is a fresh agent who did not write the code.

---

## 12. Windows-Managed Records (Documented, Not Claimed)

These are created by Windows for every app and cannot be safely removed without touching unrelated data. They are **not** counted as Sanctum leftovers in acceptance, but are listed here so the claim "nothing remains" is honest:

- `MuiCache`, `UserAssist`, `AppSwitched`, `AppListBackup`, prefetch, `Amcache`, SRUM, event logs, restore points, volume shadow copies.
- Windows Error Reporting archives under `%PROGRAMDATA%` when permission is denied (attempted and reported).
- Jump lists / recent-docs binary files (`C9`).
- DPAPI master keys (`F3`) and Windows-managed credential stores.
- Files inside a user-created backup (`.sanctumbak`) or a user working folder — kept by design.

The final report may include a short "Windows may still keep usage history" note, but must not imply Sanctum removed it.

---

## 13. Observed State of the User's PC (Read-Only; No Deletion Performed)

Inspected on 2026-12-09 with read-only commands only. **Nothing was deleted or changed.** The user must approve any cleanup on this machine.

| Finding | Detail | Classification | Cleanup tool behavior |
|---|---|---|---|
| Apps & features entry | `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\1b2f62e7-56bf-5b8a-b72d-29612fce33b0` = "Sanctum Desktop"; `InstallLocation`/uninstaller point to `C:\Users\aviroop\Desktop\Sanctum Desktop` (folder absent) | sanctum (orphan) | Offer to remove the stale uninstall entry |
| App key | `HKCU\Software\1b2f62e7-56bf-5b8a-b72d-29612fce33b0` (`InstallLocation`, `ShortcutName`) | sanctum (orphan) | Offer to remove |
| Startup values | `HKCU\...\Run\electron.app.Electron` and `electron.app.Sanctum Desktop` both point to missing install folders | sanctum (orphan) | Offer to remove only these two values after path check |
| Legacy updater cache | `%LOCALAPPDATA%\@sanctumdesktop-updater\` — 1 file, **136,702,417 B**, contains `SanctumDesktop-Setup-0.1.0.exe` | sanctum (legacy build) | Offer after hash/name verification |
| Legacy .NET install | `%LOCALAPPDATA%\Programs\Sanctum\` — 98 files, **6,488,573 B**, contains `Sanctum-Desktop.exe`, `Uninstall.exe`, WebView2 | preexisting (older Sanctum product) | Show separately; do not fold into Electron cleanup |
| Temp leftovers | `%TEMP%\sanctum-*` — **794** folders, **23,266,711 B** (test/eval/baseline dirs) | sanctum/developer | Show; default selection conservative; never touch non-`sanctum-*` temp |
| WER crash archives | `%PROGRAMDATA%\Microsoft\Windows\WER\ReportArchive\AppCrash_Sanctum-Desktop_*` — **4** dirs, **293,854 B** | windows (contains Sanctum data) | Best effort; may need Administrator; report if denied |
| Install dir | `%LOCALAPPDATA%\Programs\Sanctum Desktop\` — **absent** | already gone | Report nothing to remove |
| Shortcuts | Desktop / Start Menu / Startup `Sanctum Desktop.lnk` — **absent** | already gone | Report nothing to remove |
| Daemon data | `%APPDATA%\SanctumDesktop\` — **absent** (user already removed it) | already gone | No data to keep/remove |
| WSL distros | `Ubuntu-22.04`, `Ubuntu`, `docker-desktop` | preexisting | Never touch |
| Scheduled tasks / firewall / Credential Manager | No Sanctum entries found | none | Report "none found" |
| Running processes | No Sanctum processes found | none | Report "none found" |
| Unrelated repo | `C:\Users\aviroop\Desktop\Sanctum` — ~2.1 GB source repo | user | Never touch; path-safety must reject it |

---

## 14. Open Questions (Resolve Before Coding `T-31`/`T-33`)

1. **Engine runtime for the standalone executable.** Recommended: one TypeScript engine in `packages/core/uninstall/`, bundled as a self-contained Windows executable (Node SEA or equivalent) so the daemon, NSIS uninstaller, and standalone cleanup tool share one code path. This adds roughly a Node runtime's size to the installer (~80 MB before compression) and needs Authenticode signing. Alternative: PowerShell 5.1 script (no added runtime, always present on Windows 10/11) with the daemon invoking the same script, but logic is harder to unit-test and review. **Recommendation: Node SEA, shared engine.**
2. **Where the primary uninstall UI runs.** Recommended: in-app full-screen flow launched by Settings and by the NSIS uninstaller (`--uninstall-page`), with a native NSIS fallback page if the app cannot launch. Alternative: build the checklist in NSIS dialogs only (smaller, but no backup export and poor accessibility).
3. **Keep-data and bot volumes.** Recommended: keep `sanctum-bot-<id>` named volumes under keep-data (they are bot files); remove containers/images regardless. Confirm this matches the user's expectation of "bot containers/images" vs "bots/chats/memory".
4. **Legacy `%LOCALAPPDATA%\Programs\Sanctum` and `%APPDATA%\Sanctum`.** Recommended: never auto-delete; the cleanup tool reports them separately and requires explicit selection. `%APPDATA%\Sanctum` is the migration source and must always be kept.
5. **WER ProgramData archives.** Recommended: attempt deletion, require Administrator for those specific items, report honestly if denied. Do not trigger UAC during the normal uninstall.

---

## 15. Unresolved Items & Assumptions Used

| Item | Assumption Used |
|---|---|
| Exact Electron `userData`/`cache`/`logs`/`crashDumps` paths in packaged builds | Resolved at runtime through Electron's `app.getPath()` and recorded in `install-manifest.json`/ledger; never hardcode a single guess. |
| Container labels on existing installs | Existing containers/images may predate labels; fallback is exact known name + expected image + install path with user confirmation, never prefix bulk deletion. |
| Reboot scheduling without Administrator | Use a per-user `RunOnce` resume job; use `PendingFileRenameOperations` only when already elevated. |
| WER deletion permissions | Per-user queue is best effort; ProgramData archive may require Administrator and is reported if denied. |
| Secure wipe | Out of scope; normal deletion only, with an explicit disclaimer. |
