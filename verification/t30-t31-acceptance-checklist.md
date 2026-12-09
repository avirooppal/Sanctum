# T-30 / T-31 — Independent Acceptance Verification Checklist

> **Purpose.** A mechanical, evidence-first checklist for an **independent** verifier to confirm
> `T-30` (Install Ledger, Ownership Markers/Labels, Inventory Scanner & Reconciliation) and
> `T-31` (Uninstall Engine, NSIS Hooks, Silent/Keep-Data, Update Safety & Locked-File Handling)
> meet their acceptance criteria, so the coordinating agent can move them `in review` → `done`.
>
> **Who runs this.** A fresh agent that did **not** author `T-30`/`T-31` code (same rule as `T-34`).
> The author drafting this checklist cannot sign it off.
>
> **Scope of this document.** Automated, offline verification only (tests + static gates + git
> hygiene). It does **not** include `npm run package:win` or any manual install/uninstall on a real
> machine — those are acceptance criterion `T-31 #4` and are **deferred to `T-34`** (throwaway VM or
> dedicated local account; never the user's real profile). See Part D.
>
> **Hard safety rules while verifying (from `AGENTS.md` / `08` §2).**
> - Never delete, stop, or modify anything on the user's real PC. All tests run in temp sandboxes.
> - Never edit `reference/sanctum/` (read-only reference).
> - Do not edit `state.md` (coordinating agent only).
> - No secrets or temporary files may appear in `git status`.

---

## Part 0 — Pre-flight (repository state)

| # | Check | Command | Expected | Pass |
|---|-------|---------|----------|------|
| 0.1 | On the T-31 branch | `git branch --show-current` | `feat/t31-uninstall-engine` | ☐ |
| 0.2 | T-30 + T-31 commits present | `git log --oneline -3` | T-30 (`install ledger…`) and T-31 (`feat(uninstall): T-31 …`) commits visible | ☐ |
| 0.3 | Clean working tree | `git status --short` | Empty (no unstaged/untracked files) | ☐ |
| 0.4 | No `reference/` edits | `git status --short reference/` | Empty | ☐ |
| 0.5 | Dependencies installed | `node -v` | Node `v24.x` (matches baseline) | ☐ |

---

## Part A — T-30 acceptance criteria

### A1. Ledger (`tests/integration/uninstall_ledger.test.ts` — 9 tests)
**Criterion:** create/adopt/delete/keep round-trip; survives daemon restart; torn last line ignored;
compaction keeps one live entry per artifact and never drops an existing item; corrupt/forged entries
flagged; no secret/content fields written.

Run: `npm test -- tests/integration/uninstall_ledger.test.ts`

| Required coverage (must exist & pass) | Test |
|---|---|
| Round-trip + restart survival | `round-trips create/adopt/delete/keep events and survives a restart` |
| Install-id reuse / UUID generation | `reuses an existing install id and generates a UUID when none exists` |
| Torn last line ignored; corrupt complete line flagged | `ignores a torn final line but flags a corrupt complete line` |
| Forged / schema-invalid entries → conflicts | `flags forged or schema-invalid entries as conflicts instead of trusting them` |
| Compaction: one live entry per artifact, keeps owner + first adoption | `compacts to one live entry per artifact while keeping owner and first adoption` |
| Auto-compact at line cap | `auto-compacts when the line cap is exceeded` |
| Refuses secret-like fields; never writes secret values | `refuses secret-like fields and never writes secret values` |
| Ownership markers + installer manifest | `writes and reads ownership markers and the installer manifest` |
| Stable per-artifact identity | `uses a stable identity per artifact kind and target` |

**Result:** ☐ 9/9 pass ☐ Fail (note which)

### A2. Inventory scanner (`tests/unit/uninstall_inventory.test.ts` — 9 tests)
**Criterion:** scanner finds every fixture artifact class from `08` §4, computes sizes, marks
pre-existing/user/windows correctly, reports ledger-vs-scan conflicts without deleting anything.

Run: `npm test -- tests/unit/uninstall_inventory.test.ts`

| Required coverage | Test |
|---|---|
| Finds every artifact class + sizes | `finds every fixture artifact class and computes sizes` |
| Legacy unlabeled by exact name; never `prune` | `resolves legacy unlabeled resources by exact name and never issues prune` |
| Pre-existing/user/Windows marked kept | `marks pre-existing, user, and Windows-owned items as kept` |
| Sanctum containers/volumes/images resolved; other apps untouched | `resolves Sanctum containers, volumes, and images without touching other apps` |
| Ledger merge + conflicts, no deletion | `merges the ledger and reports ledger-vs-scan conflicts without deleting anything` |
| Preview: delete-all checks all groups | `checks every removable group by default in delete-all mode` |
| Preview: keep-data / data-only behaviour | `keeps your data in keep-data mode and leaves the app alone in data-only mode` |
| Path safety refusals | `refuses OS roots, the user-profile roots, UNC paths, and relative paths` |
| Path containment boundary-aware | `allows Sanctum folders and keeps path containment boundary-aware` |

**Result:** ☐ 9/9 pass ☐ Fail (note which)

### A3. Ownership labels (`tests/integration/uninstall_ownership_labels.test.ts` — 4 tests)
**Criterion:** labels present on new bot/SearXNG/Firecrawl resources; legacy unlabeled fixtures still
resolve by exact name + expected image, never by prefix or `prune`.

Run: `npm test -- tests/integration/uninstall_ownership_labels.test.ts`

| Required coverage | Test |
|---|---|
| Label pairs for Docker + Podman | `builds label pairs for both Docker and Podman` |
| Bot container labels + container/volume ownership recorded | `adds bot container labels and records container + volume ownership` |
| Companion labels; pulled vs pre-existing images | `labels companion containers and records pulled images vs pre-existing ones` |
| Fallback when no ledger active | `falls back to an unregistered install id when no ledger is active` |

**Result:** ☐ 4/4 pass ☐ Fail (note which)

### A4. Reconciliation (`tests/unit/uninstall_reconcile.test.ts` — 1 test)
**Criterion (scope):** first-run adoption only when proof is strong; pre-existing dependencies recorded
as `preexisting`; **no deletion**.

Run: `npm test -- tests/unit/uninstall_reconcile.test.ts`

| Required coverage | Test |
|---|---|
| Adopts only proven Sanctum artifacts + pre-existing deps | `adopts only proven Sanctum artifacts and pre-existing dependencies` |

**Result:** ☐ 1/1 pass ☐ Fail (note which)

### A5. Trusted-channel routes (`tests/integration/uninstall_routes.test.ts` — T-30 subset)
**Criterion:** `GET /v1/uninstall/inventory` and `/preview` return `403 trusted_channel_required` over
loopback HTTP and succeed over Named Pipe.

Run: `npm test -- tests/integration/uninstall_routes.test.ts` (the two **T-30** cases below)

| Required coverage | Test |
|---|---|
| 403 over loopback HTTP; 200 over pipe (inventory + preview) | `rejects loopback HTTP with trusted_channel_required` and `serves inventory and preview over the Named Pipe` |

**Result:** ☐ pass ☐ Fail (note which)

---

## Part B — T-31 acceptance criteria

### B1. Engine (`tests/integration/uninstall_engine.test.ts` — 7 tests)
**Criterion:** delete-all removes only Sanctum-owned fixtures; keep-data keeps `B1`–`B4` + bot volumes
+ backups + working folders; user-owned items / Ollama models / other containers / WSL untouched;
pre-existing `searxng/searxng:latest` kept; traversal/UNC/root/user-profile/reparse refused; no
`prune` ever issued; second run is a clean no-op; partial failure returns `2` and lists exact paths.

Run: `npm test -- tests/integration/uninstall_engine.test.ts`

| Required coverage | Test |
|---|---|
| Delete-all removes only Sanctum-owned; never prunes; models only if ledger-proven | `delete_all removes only Sanctum-owned artifacts and never prunes` |
| Keep-data keeps B1–B4, volumes, backups, working folders | `keep_data preserves data, volumes, backups, and working folders` |
| Data-only removes data/containers/caches; app stays | `data_only removes data/containers/caches only and keeps the app installed` |
| Refuses traversal / UNC / drive root / profile root / reparse at plan time | `refuses traversal, UNC, drive roots, profile roots, and reparse points at plan time` |
| Install-shell-managed paths kept for NSIS | `installShellManaged keeps install-dir paths for the NSIS shell` |
| Elevation-required → partial (exit 2), exact paths | `reports partial (exit 2) when elevation is required and missing` |
| Second run is a clean no-op | `a second run against the same inventory is a clean no-op` |

**Result:** ☐ 7/7 pass ☐ Fail (note which)

### B2. Locked files (`tests/integration/uninstall_locked_files.test.ts` — 5 tests)
**Criterion:** hold a file, run apply, verify retries, `pending-cleanup` job + RunOnce created,
`--resume` removes it, result reports `couldNotRemove` with the exact path and **never** claims success
before removal.

> **Note for the verifier:** Windows opens files with `FILE_SHARE_DELETE`, so an in-process open handle
> does **not** block `rmSync`. The lock is therefore simulated through the engine's injectable
> `removePath` seam (the deterministic seam the engine exposes for exactly this). Confirm the test uses
> that seam and still exercises job-file + RunOnce + resume end-to-end on the real temp filesystem.

Run: `npm test -- tests/integration/uninstall_locked_files.test.ts`

| Required coverage | Test |
|---|---|
| Defers to RunOnce resume job; never success while locked | `defers locked files to a RunOnce resume job and never reports success` |
| PFRO only when already elevated | `only attempts PendingFileRenameOperations when already elevated` |
| Resume stays partial while locked; succeeds after unlock; job + RunOnce cleared | `resume retries: stays partial while locked, succeeds after unlock` |
| Resume validates job id + job file | `resume validates the job id and the job file` |
| Exit-code mapping 0 (success) / 2 (partial) | `maps results to exit codes 0 (success) and 2 (partial)` |

**Result:** ☐ 5/5 pass ☐ Fail (note which)

### B3. Update preserves data (`tests/integration/update_preserves_data.test.ts` — 4 tests)
**Criterion:** an upgrade path (`--updated` / `${isUpdated}`) performs zero cleanup; data, routines,
containers, images, ledger, and startup/registry survive; no `delete` events; new manifest points to v2.

Run: `npm test -- tests/integration/update_preserves_data.test.ts`

| Required coverage | Test |
|---|---|
| NSIS engine runs only for non-update uninstalls (`${ifNot} ${isUpdated}` guard) | `NSIS hooks run the engine only for non-update uninstalls` |
| Update records no ledger delete events; data stays owned | `an update records no ledger delete events and data stays owned` |
| Manifest keeps installId + installedAt across version bump | `writeDesktopInstallManifest keeps identity and install time across upgrades` |
| Ledger events + compaction survive a simulated update | `InstallLedger keeps events across a simulated update and compaction` |

**Result:** ☐ 4/4 pass ☐ Fail (note which)

### B4. Packaging (`npm run package:win` + manual clean-account checks)
**Deferred to `T-34`.** This criterion requires building the NSIS installer and running manual
clean-account scenarios (UI uninstall, `/S`, `/S --keep-data`, double uninstall, clean reinstall).
NSIS compilation cannot be verified on the authoring machine, and no uninstall may be run on the user's
real PC. **Mark as deferred; do not attempt here.** See Part D.

**Result:** ☐ Deferred to T-34 (expected)

### B5. Apply route (`tests/integration/uninstall_routes.test.ts` — T-31 subset)
**Criterion (scope):** `POST /v1/uninstall/apply` is Named-Pipe-only (`403 trusted_channel_required`
over HTTP), validates mode/groups, honours `dataDir`/`resultPath` overrides, and offers a pre-removal
backup through the existing backup path.

Run: `npm test -- tests/integration/uninstall_routes.test.ts` (the five **T-31** cases below)

| Required coverage | Test |
|---|---|
| 403 over loopback HTTP | `rejects loopback HTTP with trusted_channel_required` (apply) |
| Mode + group validation → 400 | `validates mode and groups over the trusted pipe` |
| Items outside approved roots kept; nothing real deleted | `keeps inventory items outside the approved roots (nothing real is deleted)` |
| Real removal under overridden temp `dataDir`; result written there | `removes real data under an overridden dataDir and writes the result there` |
| Encrypted backup before removal; weak password rejected | `exports an encrypted backup before removal when requested` |

**Result:** ☐ pass ☐ Fail (note which)

---

## Part C — Shared gates (both tickets)

| # | Gate | Command | Expected | Pass |
|---|------|---------|----------|------|
| C1 | Typecheck | `npm run typecheck` | Exit 0, no errors | ☐ |
| C2 | Lint + boundaries | `npm run lint` | Exit 0; `Layer boundary check passed (0 violations)` | ☐ |
| C3 | Full unit + integration suite | `npm test` | All pass (baseline before T-31 was 39 files / 291 tests; after T-31: **42 files / 312 tests**) | ☐ |
| C4 | Uninstall-only subset | `npx vitest run tests/integration/uninstall_ledger.test.ts tests/unit/uninstall_inventory.test.ts tests/integration/uninstall_ownership_labels.test.ts tests/integration/uninstall_routes.test.ts tests/unit/uninstall_reconcile.test.ts tests/integration/uninstall_engine.test.ts tests/integration/uninstall_locked_files.test.ts tests/integration/update_preserves_data.test.ts` | **8 files / 46 tests** pass | ☐ |
| C5 | No secrets / temp files in git | `git status --short` | No `.env`, `*.db`, `*.sanctumbak`, temp dirs, or stray artifacts | ☐ |
| C6 | `reference/` untouched | `git status --short reference/` | Empty | ☐ |

---

## Part D — Explicitly deferred to T-34 (do NOT run here)

These require a **throwaway Windows 11 VM or dedicated local account** and a **fresh agent** (per
`08` §2 and §11). They are out of scope for this offline checklist:

1. `npm run package:win` producing the installer with the bundled SEA engine
   (`apps/uninstaller` → `resources/uninstaller/sanctum-uninstaller.exe`).
2. All 14 scenarios in `08-uninstall-inventory.md` §11 (UI uninstall, running app + container + wake
   timer, silent `/S`, `/S --keep-data`, upgrade v1→v2, clean reinstall, double uninstall, locked file,
   partial failure, standalone cleanup, user-owned guard, Settings > Advanced data deletion, zero
   network, no Admin).
3. `scripts/uninstall-snapshot.ps1 -Label before/after` snapshot diff with zero `sanctum-created`
   entries except explicitly-kept items.
4. Honest-reporting checks (no "success" while `couldNotRemove` non-empty; exact paths; secure-wipe
   disclaimer; result JSON matches UI).

> **Known local limitation (recorded during T-31):** the electron-builder NSIS cache on the authoring
> machine lacks `StringLibrary`/`StrRep`, so NSIS compilation could not be verified locally. This is
> expected and is exactly why `T-31 #4` is deferred to `T-34`.

---

## Sign-off

- Verifier (name/agent id): ______________________
- Confirmed independent of T-30/T-31 authorship: ☐ Yes
- Part A (T-30): ☐ PASS ☐ FAIL
- Part B (T-31, automated portion): ☐ PASS ☐ FAIL ☐ Deferred (B4)
- Part C (shared gates): ☐ PASS ☐ FAIL
- Date: ____________
- Notes / failures (reopen owning ticket, do not waive):

__________________________________________________________
__________________________________________________________
__________________________________________________________

> On PASS for Parts A–C, the coordinating agent may move `T-30` → `done` and `T-31` → `done`
> (with `T-31 #4` explicitly tracked as deferred to `T-34`), unblocking `T-32` and `T-33`.