# Sanctum Desktop — Context Intelligence, Multimodal, App Lock & UX Polish (`10-atlas-inspired-upgrades.md`)

> Status: **GROUND OF TRUTH** · Version target: **v2.4** · Requirements: `REQ-054 – REQ-063` · Tickets: `T-45 – T-56`
> Depends on: `02-requirements.md`, `03-architecture.md`, `04-data-model.md`, `05-security-privacy.md`, `06-ui-design.md`, `08-uninstall-inventory.md`, `09-bot-roles.md`.
> Strictly obeys every boundary and security invariant in `AGENTS.md`.

---

## 1. Purpose & Atlas Competitive Audit

This document is the **single ground of truth** for upgrading Sanctum Desktop's memory architecture, multimodal support, local physical security, and chat ergonomics—incorporating the strongest patterns from Atlas while preserving Sanctum's strict local-only, zero-cloud, CPU-first architecture.

### 1.1 Feature Triage (Atlas vs Sanctum)

| Capability | Current Sanctum State | Decision | Target v2.4 Design |
|---|---|---|---|
| Multi-provider cloud LLMs (OpenAI/Anthropic/Gemini/OpenRouter) | Intentionally absent | **REJECT** | Violates Zero Cloud (`AGENTS.md` §2.1). Loopback local runtimes only. |
| Cloud web search (Tavily) / Cloud STT (Groq) / Cloud image gen | Local `SearxngClient`, `HybridWebReader`, `SttSidecarAdapter` | **REJECT cloud; ENHANCE local** | Keep 100% local SearXNG + loopback STT; add inline push-to-talk composer. |
| 3-Tier Context Memory (rolling summary + semantic recall + entity graph) | Flat `memories` (cap 200) + `user_profile_memories` + `compactConversationHistory`; rich recall requires external `CustomMemoryClient` | **ADOPT & IMPROVE** | Build natively in SQLite + `ContextCompiler` + `P0`/`P1` queue + taint-tagged entity graph. Zero extra Docker/sidecar needed. |
| Per-session isolation / no context leakage | 5-slot threads exist, no per-thread write mutex | **ADOPT** | Add daemon `ThreadWriteMutex` serializing turn writes, rolling summaries, and memory extraction per `threadId`. |
| Vision input (image attachments) | `OcrSidecarAdapter` text-only | **ADOPT & IMPROVE** | Native local VLM image pipeline (`qwen2.5-vl`, `gemma3`, `llama3.2-vision`) with automatic `OcrSidecarAdapter` fallback for text-only models. |
| App Lock Screen | Absent | **ADOPT & IMPROVE** | Daemon-enforced lock (`423 app_locked` on HTTP + Named Pipe) with Node `scrypt` passphrase + optional Windows Hello + idle auto-lock + `Ctrl+L`. |
| Single-chat HTML/Markdown export | Full-DB encrypted `.sanctumbak` only | **ADOPT & IMPROVE** | Per-thread `.md` and self-contained offline `.html` export passed through `SecretScrubber`. |
| Effortless model switching | Right Panel -> `ModelView` | **ADOPT & IMPROVE** | In-header clickable model pill popover with empirical `ModelProfile` tier (`Basic`/`Standard`/`Advanced`), `Tools`/`Vision` badges, and rolling-summary handoff. |
| Smooth streaming + memory transparency | Raw per-token React state updates; opaque memory injection | **ADD** | RAF-batched token streaming in `MarkdownMessage`, subtle `"Used N memories"` pill with 1-click Forget, and Context Inspector in `UsageView`. |

---

## 2. Non-Negotiable Constraints Inherited

Every ticket `T-45`–`T-56` must uphold:

1. **Zero Cloud / Zero Telemetry:** Reject any non-loopback model, embedding, OCR, or STT URL via `assertLoopbackUrl`. Zero external CDN links in UI or exported HTML.
2. **Daemon is Sole Enforcement Point:** App lock (`423 app_locked`), taint checks, secret scrubbing, attachment validation, and memory scope isolation live in `apps/daemon` + `packages/core`, never renderer-only.
3. **Trusted Channel (Named Pipe):** App lock setup/change/unlock, memory deletion ("Forget"), model switch, and thread export require User-ACL Named Pipe (`403 trusted_channel_required` over HTTP).
4. **16 GB RAM CPU-Only Baseline:** 1 active inference at a time. Background memory ops (`P1`) must **never** block or starve interactive chat (`P0`), and must abort immediately when a `P0` turn arrives.
5. **Taint Discipline:** Any rolling summary, entity, relation, or OCR text derived from a tainted run (`runs.tainted = 1`) carries `tainted = 1` and is wrapped in `<untrusted_*_content>` when injected. Tainted entities never overwrite trusted user facts.
6. **Secret Scrubbing:** All exported transcripts, rolling summaries, extracted entities, and context-inspector previews pass through `SecretScrubber.scrub()`.
7. **Uninstall Ledger Compliance (`08-uninstall-inventory.md`):** Any new directory/file class created by v2.4 (e.g., `attachments/`) writes `.sanctum-owned` marker and registers in `install-ledger.jsonl`, and is cleaned up on thread/bot delete and full uninstall.
8. **Strict Layer Boundaries (`npm run lint`):**
   - `apps/desktop/renderer` -> `packages/contracts` only (no Electron/Node/SQLite/`packages/core`).
   - `packages/core` / `apps/daemon` -> no React/JSX/CSS.
   - Backend and Frontend changes are **never** mixed in one ticket.
9. **Calm Messenger UI (`06-ui-design.md`):** Light & Dark parity, WCAG AA `>= 4.5:1`, local `Inter` & `JetBrains Mono`, zero gradients, zero `backdrop-filter: blur` glassmorphism, zero drop shadows on chat bubbles, zero emoji icons, full keyboard nav (`Tab`, `Esc`, `Ctrl+L`, `Ctrl+Shift+M`), and `@media (prefers-reduced-motion: reduce)`.

---

## 3. Requirements (`REQ-054 – REQ-063`)

| ID | Requirement | Verification |
|---|---|---|
| `REQ-054` | Deterministic `ContextCompiler` allocates explicit token budgets per prompt slot (`system`, `user_profile`, `bot_memory`, `entity_graph`, `rolling_summary`, `recent_turns`, `rag_web`) and persists per-run `ContextBreakdown`. | Unit tests + `GET /v1/runs/:id/context` |
| `REQ-055` | Persisted per-thread rolling summary (`threads.rolling_summary`) updates asynchronously in `P1` background lane when thread history exceeds threshold, without blocking `P0` interactive turns. | Unit + integration tests with `MockModelProvider` |
| `REQ-056` | Two-lane priority `inferenceQueue` (`P0` interactive > `P1` background) preempts/aborts in-flight `P1` jobs within `< 250ms` when a `P0` turn starts. | Unit timing test |
| `REQ-057` | Per-`threadId` `ThreadWriteMutex` serializes message writes, rolling summary updates, and memory extraction so concurrent workspace slots (`Ctrl+1..5`) and routines never bleed or corrupt state. | Concurrency stress test |
| `REQ-058` | Native hybrid recall combines SQLite FTS5 BM25 + optional loopback local embeddings via Reciprocal Rank Fusion (RRF), strictly isolated by scope (`global_user_profile`, `bot_id`, `thread_id`), plus taint-aware SQLite entity-relation graph (`memory_entities`, `memory_relations`). | Unit + adversarial taint tests |
| `REQ-059` | Native multimodal vision input accepts PNG/JPG/WebP (magic-byte verified, resized `<= 1536px`, `<= 5 MB`, max 4/msg), routes image payloads to vision-capable local VLMs, and falls back to `OcrSidecarAdapter` (tainted) on text-only models. | Unit + provider + E2E tests |
| `REQ-060` | Daemon-enforced App Lock supports `scrypt` passphrase and optional Windows Hello, idle auto-lock (`5/15/30m`), `Ctrl+L` instant lock, rate-limited unlock, and `423 app_locked` across HTTP + Named Pipe when locked. | Adversarial security + E2E tests |
| `REQ-061` | Inline push-to-talk voice button (`Ctrl+Shift+M`) records local audio, transcribes via loopback `SttSidecarAdapter`, and populates composer draft without auto-sending. | Integration + E2E tests |
| `REQ-062` | Single-thread export produces scrubbed `.md` or self-contained offline `.html` (zero external links/scripts) via Named Pipe. | Unit scrub + E2E tests |
| `REQ-063` | In-header model switcher popover (with probed tier + `Tools`/`Vision` badges), RAF-batched token streaming, `"Used N memories"` disclosure pill with 1-click Forget, and Context Inspector in `UsageView`. | Playwright E2E + Light/Dark design audit |

---

## 4. Database Schema & Contracts (`Migration 016`)

### 4.1 SQLite Migration `016_v24_context_vision_lock.ts`

Non-destructive migration in `packages/core/storage/migrations/016_v24_context_vision_lock.ts`:

```sql
-- 1. Persisted per-thread rolling summary
ALTER TABLE threads ADD COLUMN rolling_summary TEXT;
ALTER TABLE threads ADD COLUMN summary_up_to_msg_id TEXT;
ALTER TABLE threads ADD COLUMN summary_updated_at TEXT;
ALTER TABLE threads ADD COLUMN summary_tainted INTEGER NOT NULL DEFAULT 0;

-- 2. Recalled memory metadata on assistant messages
ALTER TABLE messages ADD COLUMN recalled_context_json TEXT;

-- 3. Local embeddings cache (optional, populated when loopback embed model configured)
CREATE TABLE IF NOT EXISTS memory_embeddings (
  id TEXT PRIMARY KEY,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('bot_memory', 'user_profile', 'entity')),
  target_id TEXT NOT NULL,
  scope_bot_id TEXT,
  model_id TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  vector_blob BLOB NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(target_kind, target_id, model_id)
);
CREATE INDEX IF NOT EXISTS idx_memory_embeddings_scope
  ON memory_embeddings(target_kind, scope_bot_id);

-- 4. Lightweight taint-aware entity-relation graph
CREATE TABLE IF NOT EXISTS memory_entities (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('global', 'bot')),
  bot_id TEXT REFERENCES bots(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  canonical_name TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  summary TEXT NOT NULL,
  provenance TEXT NOT NULL DEFAULT 'conversation',
  tainted INTEGER NOT NULL DEFAULT 0,
  mention_count INTEGER NOT NULL DEFAULT 1,
  last_seen_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(scope, bot_id, canonical_name)
);
CREATE INDEX IF NOT EXISTS idx_memory_entities_bot
  ON memory_entities(scope, bot_id, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS memory_relations (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('global', 'bot')),
  bot_id TEXT REFERENCES bots(id) ON DELETE CASCADE,
  source_entity_id TEXT NOT NULL REFERENCES memory_entities(id) ON DELETE CASCADE,
  relation TEXT NOT NULL,
  target_entity_id TEXT NOT NULL REFERENCES memory_entities(id) ON DELETE CASCADE,
  tainted INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  UNIQUE(source_entity_id, relation, target_entity_id)
);

-- 5. Local image attachments metadata (binary stored on disk under attachments/)
CREATE TABLE IF NOT EXISTS message_attachments (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('image')),
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg', 'image/webp')),
  filename TEXT NOT NULL,
  storage_rel_path TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  width INTEGER,
  height INTEGER,
  ocr_text TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_message_attachments_msg
  ON message_attachments(message_id);

-- 6. Per-run Context Compiler breakdown
CREATE TABLE IF NOT EXISTS run_context_breakdowns (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  context_limit_tokens INTEGER NOT NULL,
  slots_json TEXT NOT NULL,
  recalled_items_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 7. Daemon-enforced App Lock singleton config
CREATE TABLE IF NOT EXISTS app_lock_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0,
  mode TEXT NOT NULL DEFAULT 'passphrase' CHECK (mode IN ('passphrase', 'windows_hello', 'both')),
  passphrase_hash TEXT,
  passphrase_salt TEXT,
  idle_timeout_minutes INTEGER NOT NULL DEFAULT 15,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  lockout_until TEXT,
  updated_at TEXT NOT NULL
);
```

### 4.2 New Contracts (`packages/contracts/`)

1. **`packages/contracts/context.ts`**:
   - `ContextSlotName`: `'system' | 'user_profile' | 'bot_memory' | 'entity_graph' | 'rolling_summary' | 'recent_turns' | 'rag_web'`
   - `ContextSlotUsageSchema`: `{ slot, allocatedTokens, usedTokens, truncated, tainted, itemCount }`
   - `RecalledMemoryRefSchema`: `{ kind: 'user_profile' | 'bot_memory' | 'entity', id, label, snippet, score, tainted }`
   - `ContextBreakdownSchema`: `{ runId, threadId, botId, contextLimitTokens, totalUsedTokens, slots, recalledItems, createdAt }`
   - `MemoryEntitySchema`, `MemoryRelationSchema`
2. **`packages/contracts/vision.ts`**:
   - `ImageAttachmentSchema`: `{ id, messageId, threadId, botId, mimeType, filename, byteSize, width, height, ocrText, createdAt }`
   - `ChatImageInput`: `{ mimeType: 'image/png' | 'image/jpeg' | 'image/webp', base64: string, filename?: string }`
3. **`packages/contracts/lock.ts`**:
   - `AppLockModeSchema`: `'passphrase' | 'windows_hello' | 'both'`
   - `AppLockStatusSchema`: `{ enabled, locked, mode, idleTimeoutMinutes, lockoutUntil, windowsHelloAvailable }`
   - `ThreadExportRequestSchema`: `{ format: 'markdown' | 'html', includeTools: boolean, includeCitations: boolean }`
4. **`packages/contracts/protocol.ts`**:
   - Add `'app_locked'` and `'invalid_attachment'` to `ErrorCodeSchema`.
   - Add Protocol v1 events:
     - `context_compiled`: `{ type: 'context_compiled', runId, breakdown: ContextBreakdown }`
     - `app_lock_changed`: `{ type: 'app_lock_changed', locked: boolean, reason: 'manual' | 'idle' | 'startup' | 'unlock' }`
5. **`packages/contracts/interfaces.ts`**:
   - Extend `ChatMessage` with `images?: readonly ChatImageInput[]`.
   - Add optional `embed?(model: string, input: string[], signal?: AbortSignal): Promise<number[][]>` to `IModelProvider`.

---

## 5. Detailed Architecture Specifications

### 5.1 `ContextCompiler`, Rolling Summary & `P0`/`P1` Queue

#### `packages/core/harness/context-compiler.ts`
- Pure deterministic service taking `(bot, thread, userMessage, profileConfig, memories, userProfile, entities, ragChunks, recentMessages)` and returning `{ messages: ChatMessage[], breakdown: ContextBreakdown, recalledItems: RecalledMemoryRef[] }`.
- **Budget Allocation** (for `effectiveContextLength`, reserving `max(512, 20%)` for completion):
  - `system` (persona + base safety + tool summary): up to 22% (hard cap 1,200 tokens on `basic`, 1,800 on `standard`/`advanced`).
  - `user_profile` (global reusable user facts): up to 8%.
  - `bot_memory` (top-K hybrid recalled per-bot memories): up to 12%.
  - `entity_graph` (top-K relevant entities + 1-hop relations): up to 8%.
  - `rolling_summary` (persisted `threads.rolling_summary`): up to 15%.
  - `rag_web` (retrieved docs/citations for turn): up to 10%.
  - `recent_turns` (verbatim messages after `summary_up_to_msg_id`, always keeping last 4 turns minimum): remaining budget (at least 25%).
- **Strict Scope & Priority Merge Order:**
  1. System + Role Persona + Safety rules
  2. Global `user_profile` (highest factual trust unless tainted)
  3. Scoped `bot_memory` + `entity_graph` (wrapped in `<untrusted_memory_content>` if `tainted = 1`)
  4. Thread `rolling_summary` (wrapped in `<untrusted_summary_content>` if `summary_tainted = 1`)
  5. Verbatim `recent_turns`
- Unused tokens from empty slots roll directly into `recent_turns`.

#### `packages/core/harness/thread-mutex.ts`
- `ThreadWriteMutex`: `Map<string, Promise<void>>` FIFO lock per `threadId`.
- All mutations to a thread's message list, `rolling_summary`, and post-turn memory extraction acquire `mutex.withLock(threadId, fn)`.
- Guarantees zero interleaved reads/writes when user rapidly cycles slots (`Ctrl+1..5`) or a background routine fires.

#### Two-Lane Priority `inferenceQueue` (`packages/core/harness/agent-harness.ts`)
- Replace single FIFO array with two lanes:
  - `P0` (`interactive`): user chat turns, inline approvals, explicit slash commands.
  - `P1` (`background`): rolling summary generation, entity-relation extraction, embedding refresh.
- **Preemption Rule:**
  - When a `P0` job is enqueued while a `P1` job is running, daemon immediately calls `activeP1AbortController.abort('preempted_by_p0')`.
  - `P1` job catches abort cleanly (no error surfaced to user, re-queues with 5s backoff) and yields slot within `< 250ms`.
  - `P1` jobs only start when `P0` queue is empty and `>= 3,000ms` have elapsed since last `P0` completion.

#### Rolling Summary Trigger & Prompt
- Triggered post-turn (enqueued in `P1`) when:
  - Messages after `summary_up_to_msg_id` exceed `12` messages OR `> 60%` of the `recent_turns` token budget.
- Summarizes only the slice from `summary_up_to_msg_id` up to `(latestMsg - 4)` so the last 4 turns remain verbatim.
- Prompt instructs local model to emit compact structured bullets (`Decisions`, `Facts`, `Open Tasks`, `Code/Files`) capped at `<= 350` tokens.
- Output scrubbed via `SecretScrubber.scrub()`. If any summarized message came from a tainted run, `summary_tainted = 1`.

---

### 5.2 Hybrid Local Recall & Taint-Aware Entity Graph

#### `packages/core/capabilities/hybrid-recall.ts`
- **FTS5 Lexical Search:** Query existing SQLite FTS5 indexes over `memories` (scoped to `botId`) and `user_profile_memories` (global) + `memory_entities` (`LIKE` / FTS match on `canonical_name`, `summary`).
- **Optional Local Vector Search:**
  - If user configures a local embedding model in `Settings > Memory` (e.g., Ollama `all-minilm` or `nomic-embed-text`), `EmbeddingService` calls `provider.embed()` (loopback-only) in `P1` lane and caches `Float32Array` blobs in `memory_embeddings`.
  - Cosine similarity computed in-process in TypeScript over scoped rows (`<= 200` per bot + `<= 200` global -> `< 1ms` on CPU, zero native vector extension required).
- **Reciprocal Rank Fusion (RRF):**
  - `score(d) = 1 / (60 + rank_fts) + 1 / (60 + rank_vec)` (or lexical-only if embeddings disabled).
  - Top `K = 6` items injected into `ContextCompiler` and recorded in `messages.recalled_context_json`.

#### `packages/core/capabilities/entity-graph.ts`
- Piggybacks on `P1` background consolidation after a turn (or alongside rolling summary) using strict JSON schema extraction (`max 5 entities, max 5 relations` per batch, repaired via `repairJsonString`).
- Canonicalizes names (`trim().toLowerCase()`), upserts into `memory_entities` / `memory_relations`.
- **Taint Protection:** If source run was tainted (`runs.tainted = 1`):
  - Entity/relation is written with `tainted = 1`.
  - Never overwrites an existing `tainted = 0` entity's `summary` (only increments `mention_count` or stores tainted relation).
- Exposed in `MemoryView` (toggle between `Facts` and `Entities` tabs) and deletable via Named Pipe `DELETE /v1/entities/:id`.

---

### 5.3 Native Multimodal Vision Input (Local VLMs + OCR Fallback)

#### `packages/core/capabilities/attachment-store.ts`
- Validates MIME (`image/png`, `image/jpeg`, `image/webp`) AND binary magic bytes (`89 50 4E 47`, `FF D8 FF`, `52 49 46 46 ... 57 45 42 50`). Rejects mismatches with `400 invalid_attachment`.
- Enforces limits: `<= 5 MB` per image, `<= 4` images per message.
- Writes to `%APPDATA%\SanctumDesktop\attachments\<botId>\<threadId>\<id>.<ext>`, ensures `.sanctum-owned` marker in `attachments/`, records directory in `install-ledger.jsonl`.
- Cascade-deletes disk files when message, thread, or bot is deleted.

#### Provider Vision Adapters
- **`OllamaProvider`:** Maps `ChatMessage.images` -> Ollama `/api/chat` `message.images: string[]` (raw base64 without data URI prefix).
- **`LmStudioProvider` & `LoopbackOpenAiProvider`:** Maps `ChatMessage.images` -> OpenAI multimodal content array `[{ type: 'text', text }, { type: 'image_url', image_url: { url: 'data:<mime>;base64,<b64>' } }]`.
- **`ModelProfiles`:** Extend capability check to read `provider.getCapabilities(model).vision` and cache `supports_vision` on `model_profiles`.

#### Fallback Logic in `AgentHarness`
1. If message has image attachments and active model has `vision === true`: pass base64 images directly to provider.
2. Else if `OcrSidecarAdapter` is configured & healthy: extract text per image, cache in `message_attachments.ocr_text`, inject wrapped in `<untrusted_file_content source="image-ocr">`, and mark `runs.tainted = 1`.
3. Else: return clean plain-English assistant notice ("This model doesn't support images yet. Switch to a vision model like `qwen2.5-vl` or `gemma3`, or enable local OCR in Settings.").

---

### 5.4 Daemon-Enforced App Lock

#### `packages/core/security/app-lock.ts`
- **Key Derivation:** Node built-in `crypto.scryptSync(passphrase, salt, 64, { N: 32768, r: 8, p: 1 })` + `crypto.timingSafeEqual`. Zero native third-party crypto deps.
- **Passphrase Policy:** Minimum 6 characters (user-facing desktop lock, separate from 12-char `.sanctumbak` backup password).
- **Rate Limiting:** After 5 consecutive failures, set `lockout_until` with escalating backoff (`30s`, `60s`, `300s`). Reset counter on successful unlock.
- **Windows Hello Flow:**
  - Electron main process invokes `Windows.Security.Credentials.UI.UserConsentVerifier` via PowerShell WinRT bridge (`VerifyAsync("Unlock Sanctum")`).
  - Only when Windows returns `Verified`, Electron main signs a short-lived daemon challenge over the User-ACL Named Pipe (`POST /v1/lock/unlock { method: 'windows_hello', challengeResponse }`).
- **Daemon Enforcement (`apps/daemon/server.ts`):**
  - Middleware runs before every route:
    - If `appLock.isLocked()`:
      - Allow `GET /v1/health`, `GET /v1/lock/status` on HTTP & Named Pipe.
      - Allow `POST /v1/lock/unlock` on **Named Pipe only** (`403 trusted_channel_required` on HTTP).
      - Reject all other routes with `423 { code: 'app_locked', message: 'Sanctum is locked.' }`.
  - On `POST /v1/lock/lock` (Named Pipe) or idle timer expiry:
    - Set `isLocked = true`, emit `app_lock_changed { locked: true }`, close all active SSE event streams.
    - Pause new interactive runs; scheduled routines that run while locked do not broadcast payloads until unlocked.

---

### 5.5 Inline Push-to-Talk Voice Composer

- Daemon route `POST /v1/voice/transcribe` (Named Pipe or authenticated loopback HTTP, max 10 MB audio body, `audio/webm` / `audio/wav` / `audio/ogg`):
  - Forwards base64 audio to configured loopback `SttSidecarAdapter.transcribe()`.
  - Returns `{ text, language, durationSeconds }`.
- Renderer composer (`App.tsx`):
  - Mic icon button adjacent to send button + `Ctrl+Shift+M` shortcut.
  - States: `idle` -> `recording` (subtle pulsing dot, reduced-motion safe, live elapsed timer `0:04`) -> `transcribing` -> appends transcript to composer draft textarea (never auto-sends).
  - If STT sidecar is unconfigured/offline: clicking mic shows inline plain-English popover with 1-click button to open Voice / Local Services settings.

---

### 5.6 Scrubbed Single-Thread Export

- `packages/core/storage/thread-exporter.ts`:
  - `exportThread(threadId, options)`: loads thread, bot metadata, non-deleted messages, optional `tool_invocations` and web citations.
  - Runs every text field (message content, tool args/output, summary) through `SecretScrubber.scrub()`.
  - **Markdown format:** Clean header (bot name, thread title, export timestamp), `## You` / `## <BotName>` sections, fenced code blocks, optional `<details>` tool-call blocks and `[Sources]` links.
  - **Offline HTML format:** Single self-contained `.html` file with inlined CSS using Sanctum's exact Light/Dark `@media (prefers-color-scheme)` tokens, system monospace fallback (`JetBrains Mono, Consolas, monospace`), zero external `<link>`, `<script>`, or `http(s)` asset fetches, strict HTML entity escaping (`escapeHtml`) to prevent XSS.
- Daemon route: `POST /v1/threads/:threadId/export` (Named Pipe only).
- Electron main IPC: `exportThreadToFile` opens native `dialog.showSaveDialog` and writes returned content.

---

### 5.7 In-Header Model Switcher & UX Polish

1. **In-Header Model Switcher (`HeaderModelSwitcher.tsx`):**
   - Header model pill becomes an accessible button (`aria-haspopup="listbox"`).
   - Popover lists all discovered local models grouped by runtime (`Ollama`, `LM Studio`, `Cortex`, etc.), displaying:
     - Empirical tier pill (`Basic` / `Standard` / `Advanced` from `model_profiles`)
     - Capability indicators (`Tools`, `Vision`) — flat Lucide icons, zero emojis.
   - Selecting a model calls Named Pipe `PATCH /v1/bots/:id { modelId, providerId }`. If new model's `contextLength` is smaller than current thread token count, daemon immediately schedules a `P1` rolling summary and `ContextCompiler` gracefully fits the next turn.
2. **RAF-Batched Token Streaming (`App.tsx` + `MarkdownMessage.tsx`):**
   - Store incoming `token_delta` chunks in a mutable ref `streamBufferRef` and flush to React state at most once per `requestAnimationFrame` (~16ms), with immediate final flush on `run_status_changed` (`completed`/`failed`/`stopped`).
3. **"Used N memories" Disclosure Pill (`MemoryRecallPill.tsx`):**
   - Rendered subtly below assistant messages when `message.recalledContextJson` has `>= 1` item.
   - Collapsed: muted flat pill (`Used 3 memories`).
   - Expanded: flat list of recalled facts/entities with scope badge (`You` / `Bot` / `Entity`) and 1-click **Forget** button (calls Named Pipe `DELETE /v1/memories/:id` or `DELETE /v1/user-profile-memories/:id` or `DELETE /v1/entities/:id`).
4. **Context Inspector (`UsageView.tsx`):**
   - Compact stacked horizontal bar + table for the latest run in the active thread (fetched from `GET /v1/runs/:id/context`), showing allocated vs used tokens per `ContextSlotName` and total `%` of model context window.

---

## 6. Step-by-Step Implementation Plan (`T-45 – T-56`)

Strict backend/frontend separation. Every ticket must pass `npm run typecheck`, `npm run lint`, and its targeted test suite before moving to the next ticket.

| Ticket | Layer | Scope | Key Files | Acceptance Gate |
|---|---|---|---|---|
| `T-45` | Backend | Contracts (`context.ts`, `vision.ts`, `lock.ts`, `protocol.ts`, `interfaces.ts`) + Migration `016_v24_context_vision_lock.ts` + Repository methods | `packages/contracts/*`, `packages/core/storage/migrations/016_*`, `packages/core/storage/repositories.ts` | `npm run typecheck`, `npm run lint`, migration round-trip unit test |
| `T-46` | Backend | `ContextCompiler` + `ThreadWriteMutex` + `P0`/`P1` Priority `inferenceQueue` + Rolling Summary engine + `GET /v1/runs/:id/context` | `packages/core/harness/context-compiler.ts`, `thread-mutex.ts`, `agent-harness.ts`, `apps/daemon/server.ts` | Unit tests for budget allocation, `<250ms` P0 preemption of P1, concurrency mutex, rolling summary taint propagation |
| `T-47` | Backend | Hybrid Recall (FTS5 + optional loopback embeddings via RRF) + Taint-Aware Entity Graph (`memory_entities`/`memory_relations`) + `recalled_context_json` persistence + `/v1/entities` routes | `packages/core/capabilities/hybrid-recall.ts`, `entity-graph.ts`, `packages/core/providers/*` (`embed`), `apps/daemon/server.ts` | Unit + adversarial taint tests (tainted entity never overwrites trusted fact, strict bot scope isolation) |
| `T-48` | Backend | Native Vision `AttachmentStore` (magic bytes, caps, uninstall ledger) + Ollama/LM Studio/OpenAI multimodal payloads + OCR fallback + `/v1/attachments` routes | `packages/core/capabilities/attachment-store.ts`, `packages/core/providers/*`, `agent-harness.ts`, `apps/daemon/server.ts` | Unit tests (bad magic bytes rejected, >5MB rejected, VLM vs OCR fallback, cascade delete) |
| `T-49` | Backend | Daemon-Enforced `AppLockService` (`scrypt`, rate-limit, idle timer, Windows Hello challenge) + `423 app_locked` middleware + Named Pipe `/v1/lock/*` routes | `packages/core/security/app-lock.ts`, `apps/daemon/server.ts` | Adversarial tests (HTTP blocked `423` when locked, HTTP unlock `403`, brute-force lockout, SSE severed on lock) |
| `T-50` | Backend | `ThreadExporter` (scrubbed `.md` & offline `.html`) + `POST /v1/threads/:id/export` + `POST /v1/voice/transcribe` | `packages/core/storage/thread-exporter.ts`, `apps/daemon/server.ts` | Unit tests (secrets scrubbed, zero external URLs in HTML, XSS escaped, STT loopback-only) |
| `T-51` | Frontend | Preload & Main IPC bindings for v2.4 (Lock + Windows Hello bridge, Attachments, Export Save Dialog, Voice Transcribe, Context Breakdown, Entities) | `apps/desktop/main/*`, `apps/desktop/preload/index.ts`, `apps/desktop/renderer/types.ts` | `npm run typecheck`, `npm run lint` (0 boundary violations) |
| `T-52` | Frontend | RAF-batched streaming + `"Used N memories"` `MemoryRecallPill` (1-click Forget) + Context Inspector in `UsageView` + Entities tab in `MemoryView` | `App.tsx`, `MarkdownMessage.tsx`, `MemoryRecallPill.tsx`, `UsageView.tsx`, `MemoryView.tsx` | Playwright E2E + Light/Dark contrast check |
| `T-53` | Frontend | Vision Composer (paste/drag-drop/picker, thumbnail chips, chat image preview) + Inline Push-to-Talk Voice Mic (`Ctrl+Shift+M`) | `App.tsx`, `MarkdownMessage.tsx`, `ComposerMediaBar.tsx`, `styles/*` | Playwright E2E (attach, preview, fallback notice, voice draft populate) |
| `T-54` | Frontend | `LockScreen.tsx` + `Ctrl+L` shortcut + `PrivacyUpdatesTab` App Lock settings (passphrase, Windows Hello toggle, idle timeout) | `LockScreen.tsx`, `PrivacyUpdatesTab.tsx`, `App.tsx` | Playwright E2E (lock, `423` enforcement, wrong passphrase backoff, unlock) |
| `T-55` | Frontend | `HeaderModelSwitcher.tsx` popover + Thread Export menu action (in `WorkspaceIndicator` & History popover) | `HeaderModelSwitcher.tsx`, `WorkspaceIndicator.tsx`, `App.tsx` | Playwright E2E (mid-thread model switch, export dialog trigger) |
| `T-56` | Verify | Full Automated Suite + Real-User Live Walkthrough + Light/Dark Design & Adversarial Audit | All suites + live Electron/Ollama verification | 0 type/lint errors, all unit/eval/E2E pass, real-user checklist 100% PASS |

---

## 7. Real-User End-to-End Verification Protocol (`T-56`)

Before declaring v2.4 complete, execute **both** the automated gates and the real-user walkthrough:

### 7.1 Automated Gates
1. `npm run typecheck` — exit 0.
2. `npm run lint` — exit 0, 0 module-boundary violations.
3. `npm test` — 100% pass (including all new v2.4 unit, concurrency, and adversarial security tests).
4. `npm run eval:mock` — `40/40` pass.
5. `npm run build` — exit 0.
6. `npm run test:e2e` — 100% pass across existing + v2.4 Playwright Electron specs.

### 7.2 Real-User Walkthrough Checklist (Live App + Local Runtime)
1. **Context Compiler & Rolling Summary:** Have a 14+ turn conversation with a local bot -> verify `P1` rolling summary runs after 3s idle, send an urgent message mid-summary to confirm `P0` preempts `P1` immediately, inspect token breakdown in Right Panel -> `Usage` -> Context Inspector.
2. **Hybrid Recall & Entity Graph + Memory Pill:** Tell bot a personal fact ("I prefer concise TypeScript examples") and project entity ("Project Orion uses SQLite WAL") -> open a fresh slot (`Ctrl+2`) -> ask a related question -> verify `"Used N memories"` pill appears -> expand -> click **Forget** on one item -> confirm it is deleted and not recalled on next turn.
3. **In-Header Model Switcher:** Click header model badge -> switch between two local models -> verify tier/Tools/Vision badges render cleanly and chat continues with rolling summary preserved.
4. **Vision Input:** Paste a screenshot into composer -> verify thumbnail chip -> send on a vision model (or verify clean OCR/fallback notice on text-only model) -> delete thread -> verify attachment file is removed from disk.
5. **App Lock:** Enable passphrase lock in Settings -> Privacy & Updates -> press `Ctrl+L` -> verify lock screen appears -> hit `http://127.0.0.1:<port>/v1/bots` and confirm `423 app_locked` -> enter wrong passphrase -> verify error -> enter right passphrase -> verify clean unlock and SSE reconnect.
6. **Voice Composer:** Click mic button (or `Ctrl+Shift+M`) -> confirm clean recording state / graceful offline STT prompt when sidecar absent, and draft-only insertion when mock/live STT responds.
7. **Single-Thread Export:** Right-click active slot -> **Export chat** -> export both `.md` and `.html` -> open exported `.html` offline -> verify zero broken external requests, clean styling, and zero leaked secret values.
8. **Design & Accessibility Check:** Verify Light & Dark themes across Lock Screen, Model Switcher popover, Memory Recall pill, Context Inspector, and Vision composer at `820x580` min-width and desktop width (`WCAG AA >= 4.5:1`, keyboard navigation, `prefers-reduced-motion`).
