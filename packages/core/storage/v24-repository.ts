import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type {
  AppLockMode,
  ContextBreakdown,
  ContextSlotUsage,
  EntityScope,
  ImageAttachment,
  MemoryEntity,
  MemoryRelation,
  RecalledMemoryRef,
  SupportedImageMime,
} from '@sanctum/contracts';

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

export interface ThreadSummaryRecord {
  readonly threadId: string;
  readonly rollingSummary: string | null;
  readonly summaryUpToMsgId: string | null;
  readonly summaryUpdatedAt: string | null;
  readonly summaryTainted: boolean;
}

export interface EmbeddingRow {
  readonly id: string;
  readonly targetKind: 'bot_memory' | 'user_profile' | 'entity';
  readonly targetId: string;
  readonly scopeBotId: string | null;
  readonly modelId: string;
  readonly dimensions: number;
  readonly vector: Float32Array;
  readonly updatedAt: string;
}

export interface AppLockConfigRow {
  readonly enabled: boolean;
  readonly mode: AppLockMode;
  readonly passphraseHash: string | null;
  readonly passphraseSalt: string | null;
  readonly idleTimeoutMinutes: number;
  readonly failedAttempts: number;
  readonly lockoutUntil: string | null;
  readonly updatedAt: string;
}

interface RawEntityRow {
  id: string;
  scope: EntityScope;
  bot_id: string | null;
  name: string;
  canonical_name: string;
  entity_type: string;
  summary: string;
  provenance: string;
  tainted: number;
  mention_count: number;
  last_seen_at: string;
  created_at: string;
}

interface RawRelationRow {
  id: string;
  scope: EntityScope;
  bot_id: string | null;
  source_entity_id: string;
  relation: string;
  target_entity_id: string;
  tainted: number;
  updated_at: string;
}

interface RawAttachmentRow {
  id: string;
  message_id: string;
  thread_id: string;
  bot_id: string;
  kind: 'image';
  mime_type: SupportedImageMime;
  filename: string;
  storage_rel_path: string;
  byte_size: number;
  width: number | null;
  height: number | null;
  ocr_text: string | null;
  created_at: string;
}

function mapEntity(r: RawEntityRow): MemoryEntity {
  return {
    id: r.id,
    scope: r.scope,
    botId: r.bot_id,
    name: r.name,
    canonicalName: r.canonical_name,
    entityType: r.entity_type,
    summary: r.summary,
    provenance: r.provenance,
    tainted: r.tainted === 1,
    mentionCount: r.mention_count,
    lastSeenAt: r.last_seen_at,
    createdAt: r.created_at,
  };
}

function mapRelation(r: RawRelationRow): MemoryRelation {
  return {
    id: r.id,
    scope: r.scope,
    botId: r.bot_id,
    sourceEntityId: r.source_entity_id,
    relation: r.relation,
    targetEntityId: r.target_entity_id,
    tainted: r.tainted === 1,
    updatedAt: r.updated_at,
  };
}

function mapAttachment(r: RawAttachmentRow): ImageAttachment {
  return {
    id: r.id,
    messageId: r.message_id,
    threadId: r.thread_id,
    botId: r.bot_id,
    kind: r.kind,
    mimeType: r.mime_type,
    filename: r.filename,
    storageRelPath: r.storage_rel_path,
    byteSize: r.byte_size,
    width: r.width,
    height: r.height,
    ocrText: r.ocr_text,
    createdAt: r.created_at,
  };
}

export class V24Repository {
  constructor(private readonly db: Database.Database) {}

  // --- Rolling Summary ---
  public getThreadSummary(threadId: string): ThreadSummaryRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, rolling_summary, summary_up_to_msg_id, summary_updated_at, summary_tainted
         FROM threads WHERE id = ?`,
      )
      .get(threadId) as
      | {
          id: string;
          rolling_summary: string | null;
          summary_up_to_msg_id: string | null;
          summary_updated_at: string | null;
          summary_tainted: number | null;
        }
      | undefined;
    if (!row) return null;
    return {
      threadId: row.id,
      rollingSummary: row.rolling_summary ?? null,
      summaryUpToMsgId: row.summary_up_to_msg_id ?? null,
      summaryUpdatedAt: row.summary_updated_at ?? null,
      summaryTainted: row.summary_tainted === 1,
    };
  }

  public updateThreadSummary(
    threadId: string,
    summary: string,
    upToMsgId: string,
    tainted: boolean,
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE threads
         SET rolling_summary = ?, summary_up_to_msg_id = ?, summary_updated_at = ?,
             summary_tainted = CASE WHEN summary_tainted = 1 OR ? = 1 THEN 1 ELSE 0 END
         WHERE id = ?`,
      )
      .run(summary, upToMsgId, now, tainted ? 1 : 0, threadId);
  }

  public clearThreadSummary(threadId: string): void {
    this.db
      .prepare(
        `UPDATE threads
         SET rolling_summary = NULL, summary_up_to_msg_id = NULL, summary_updated_at = NULL, summary_tainted = 0
         WHERE id = ?`,
      )
      .run(threadId);
  }

  // --- Recalled Context on Messages ---
  public setMessageRecalledContext(messageId: string, recalled: readonly RecalledMemoryRef[]): void {
    const json = recalled.length > 0 ? JSON.stringify(recalled) : null;
    this.db
      .prepare(`UPDATE messages SET recalled_context_json = ? WHERE id = ?`)
      .run(json, messageId);
  }

  // --- Run Context Breakdowns ---
  public saveContextBreakdown(breakdown: ContextBreakdown): void {
    this.db
      .prepare(
        `INSERT INTO run_context_breakdowns
          (run_id, thread_id, bot_id, context_limit_tokens, slots_json, recalled_items_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET
          context_limit_tokens = excluded.context_limit_tokens,
          slots_json = excluded.slots_json,
          recalled_items_json = excluded.recalled_items_json,
          created_at = excluded.created_at`,
      )
      .run(
        breakdown.runId,
        breakdown.threadId,
        breakdown.botId,
        breakdown.contextLimitTokens,
        JSON.stringify(breakdown.slots),
        JSON.stringify(breakdown.recalledItems),
        breakdown.createdAt,
      );
  }

  public getContextBreakdownByRun(runId: string): ContextBreakdown | null {
    const row = this.db
      .prepare(`SELECT * FROM run_context_breakdowns WHERE run_id = ?`)
      .get(runId) as
      | {
          run_id: string;
          thread_id: string;
          bot_id: string;
          context_limit_tokens: number;
          slots_json: string;
          recalled_items_json: string;
          created_at: string;
        }
      | undefined;
    if (!row) return null;
    return this.hydrateBreakdown(row);
  }

  public getLatestContextBreakdownForThread(threadId: string): ContextBreakdown | null {
    const row = this.db
      .prepare(
        `SELECT * FROM run_context_breakdowns
         WHERE thread_id = ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(threadId) as
      | {
          run_id: string;
          thread_id: string;
          bot_id: string;
          context_limit_tokens: number;
          slots_json: string;
          recalled_items_json: string;
          created_at: string;
        }
      | undefined;
    if (!row) return null;
    return this.hydrateBreakdown(row);
  }

  private hydrateBreakdown(row: {
    run_id: string;
    thread_id: string;
    bot_id: string;
    context_limit_tokens: number;
    slots_json: string;
    recalled_items_json: string;
    created_at: string;
  }): ContextBreakdown {
    const slots = JSON.parse(row.slots_json) as ContextSlotUsage[];
    const recalledItems = JSON.parse(row.recalled_items_json) as RecalledMemoryRef[];
    const totalUsedTokens = slots.reduce((acc, s) => acc + s.usedTokens, 0);
    return {
      runId: row.run_id,
      threadId: row.thread_id,
      botId: row.bot_id,
      contextLimitTokens: row.context_limit_tokens,
      totalUsedTokens,
      slots,
      recalledItems,
      createdAt: row.created_at,
    };
  }

  // --- Embeddings ---
  public upsertEmbedding(input: {
    targetKind: 'bot_memory' | 'user_profile' | 'entity';
    targetId: string;
    scopeBotId: string | null;
    modelId: string;
    vector: readonly number[];
  }): void {
    const now = new Date().toISOString();
    const f32 = Float32Array.from(input.vector);
    const buf = Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
    this.db
      .prepare(
        `INSERT INTO memory_embeddings
          (id, target_kind, target_id, scope_bot_id, model_id, dimensions, vector_blob, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(target_kind, target_id, model_id) DO UPDATE SET
          dimensions = excluded.dimensions,
          vector_blob = excluded.vector_blob,
          updated_at = excluded.updated_at`,
      )
      .run(
        makeId('emb'),
        input.targetKind,
        input.targetId,
        input.scopeBotId,
        input.modelId,
        f32.length,
        buf,
        now,
      );
  }

  public listEmbeddingsForScope(
    targetKind: 'bot_memory' | 'user_profile' | 'entity',
    scopeBotId: string | null,
    modelId: string,
  ): EmbeddingRow[] {
    const rows = (
      scopeBotId === null
        ? this.db
            .prepare(
              `SELECT * FROM memory_embeddings
               WHERE target_kind = ? AND scope_bot_id IS NULL AND model_id = ?`,
            )
            .all(targetKind, modelId)
        : this.db
            .prepare(
              `SELECT * FROM memory_embeddings
               WHERE target_kind = ? AND scope_bot_id = ? AND model_id = ?`,
            )
            .all(targetKind, scopeBotId, modelId)
    ) as Array<{
      id: string;
      target_kind: 'bot_memory' | 'user_profile' | 'entity';
      target_id: string;
      scope_bot_id: string | null;
      model_id: string;
      dimensions: number;
      vector_blob: Buffer;
      updated_at: string;
    }>;

    return rows.map((r) => {
      const aligned = Buffer.from(r.vector_blob);
      const vector = new Float32Array(
        aligned.buffer,
        aligned.byteOffset,
        Math.floor(aligned.byteLength / 4),
      );
      return {
        id: r.id,
        targetKind: r.target_kind,
        targetId: r.target_id,
        scopeBotId: r.scope_bot_id,
        modelId: r.model_id,
        dimensions: r.dimensions,
        vector,
        updatedAt: r.updated_at,
      };
    });
  }

  public deleteEmbeddingsForTarget(
    targetKind: 'bot_memory' | 'user_profile' | 'entity',
    targetId: string,
  ): void {
    this.db
      .prepare(`DELETE FROM memory_embeddings WHERE target_kind = ? AND target_id = ?`)
      .run(targetKind, targetId);
  }

  // --- Entity-Relation Graph ---
  public upsertEntity(input: {
    scope: EntityScope;
    botId: string | null;
    name: string;
    entityType: string;
    summary: string;
    provenance?: string;
    tainted: boolean;
  }): MemoryEntity {
    const now = new Date().toISOString();
    const canonicalName = input.name.trim().toLowerCase();
    const existing = (
      input.botId === null
        ? this.db
            .prepare(
              `SELECT * FROM memory_entities
               WHERE scope = ? AND bot_id IS NULL AND canonical_name = ?`,
            )
            .get(input.scope, canonicalName)
        : this.db
            .prepare(
              `SELECT * FROM memory_entities
               WHERE scope = ? AND bot_id = ? AND canonical_name = ?`,
            )
            .get(input.scope, input.botId, canonicalName)
    ) as RawEntityRow | undefined;

    if (existing) {
      // Taint protection: a tainted run NEVER overwrites a trusted (tainted=0) entity's summary.
      const keepExistingSummary = existing.tainted === 0 && input.tainted;
      const nextSummary = keepExistingSummary ? existing.summary : input.summary.trim() || existing.summary;
      const nextTainted = existing.tainted === 0 && input.tainted ? 0 : input.tainted ? 1 : existing.tainted;
      this.db
        .prepare(
          `UPDATE memory_entities
           SET summary = ?, entity_type = ?, tainted = ?, mention_count = mention_count + 1, last_seen_at = ?
           WHERE id = ?`,
        )
        .run(nextSummary, input.entityType || existing.entity_type, nextTainted, now, existing.id);
      const updated = this.db
        .prepare(`SELECT * FROM memory_entities WHERE id = ?`)
        .get(existing.id) as RawEntityRow;
      return mapEntity(updated);
    }

    const id = makeId('ent');
    this.db
      .prepare(
        `INSERT INTO memory_entities
          (id, scope, bot_id, name, canonical_name, entity_type, summary, provenance, tainted, mention_count, last_seen_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(
        id,
        input.scope,
        input.botId,
        input.name.trim(),
        canonicalName,
        input.entityType.trim() || 'concept',
        input.summary.trim(),
        input.provenance ?? 'conversation',
        input.tainted ? 1 : 0,
        now,
        now,
      );
    const created = this.db
      .prepare(`SELECT * FROM memory_entities WHERE id = ?`)
      .get(id) as RawEntityRow;
    return mapEntity(created);
  }

  public upsertRelation(input: {
    scope: EntityScope;
    botId: string | null;
    sourceEntityId: string;
    relation: string;
    targetEntityId: string;
    tainted: boolean;
  }): MemoryRelation {
    const now = new Date().toISOString();
    const relNorm = input.relation.trim().toLowerCase().replace(/\s+/g, '_');
    const existing = this.db
      .prepare(
        `SELECT * FROM memory_relations
         WHERE source_entity_id = ? AND relation = ? AND target_entity_id = ?`,
      )
      .get(input.sourceEntityId, relNorm, input.targetEntityId) as RawRelationRow | undefined;

    if (existing) {
      const nextTainted = existing.tainted === 0 && input.tainted ? 0 : input.tainted ? 1 : existing.tainted;
      this.db
        .prepare(`UPDATE memory_relations SET tainted = ?, updated_at = ? WHERE id = ?`)
        .run(nextTainted, now, existing.id);
      return mapRelation(
        this.db.prepare(`SELECT * FROM memory_relations WHERE id = ?`).get(existing.id) as RawRelationRow,
      );
    }

    const id = makeId('rel');
    this.db
      .prepare(
        `INSERT INTO memory_relations
          (id, scope, bot_id, source_entity_id, relation, target_entity_id, tainted, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.scope,
        input.botId,
        input.sourceEntityId,
        relNorm,
        input.targetEntityId,
        input.tainted ? 1 : 0,
        now,
      );
    return mapRelation(
      this.db.prepare(`SELECT * FROM memory_relations WHERE id = ?`).get(id) as RawRelationRow,
    );
  }

  public listEntities(botId: string | null, includeGlobal = true): MemoryEntity[] {
    const rows = (
      botId === null
        ? this.db
            .prepare(`SELECT * FROM memory_entities WHERE scope = 'global' ORDER BY mention_count DESC, last_seen_at DESC`)
            .all()
        : includeGlobal
          ? this.db
              .prepare(
                `SELECT * FROM memory_entities
                 WHERE (scope = 'bot' AND bot_id = ?) OR scope = 'global'
                 ORDER BY mention_count DESC, last_seen_at DESC`,
              )
              .all(botId)
          : this.db
              .prepare(
                `SELECT * FROM memory_entities
                 WHERE scope = 'bot' AND bot_id = ?
                 ORDER BY mention_count DESC, last_seen_at DESC`,
              )
              .all(botId)
    ) as RawEntityRow[];
    return rows.map(mapEntity);
  }

  public listRelationsForEntities(entityIds: readonly string[]): MemoryRelation[] {
    if (entityIds.length === 0) return [];
    const placeholders = entityIds.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_relations
         WHERE source_entity_id IN (${placeholders}) OR target_entity_id IN (${placeholders})`,
      )
      .all(...entityIds, ...entityIds) as RawRelationRow[];
    return rows.map(mapRelation);
  }

  public deleteEntity(entityId: string): boolean {
    this.deleteEmbeddingsForTarget('entity', entityId);
    const info = this.db.prepare(`DELETE FROM memory_entities WHERE id = ?`).run(entityId);
    return info.changes > 0;
  }

  // --- Message Attachments ---
  public insertAttachment(input: {
    id?: string;
    messageId: string;
    threadId: string;
    botId: string;
    mimeType: SupportedImageMime;
    filename: string;
    storageRelPath: string;
    byteSize: number;
    width?: number | null;
    height?: number | null;
    ocrText?: string | null;
  }): ImageAttachment {
    const id = input.id ?? makeId('att');
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO message_attachments
          (id, message_id, thread_id, bot_id, kind, mime_type, filename, storage_rel_path, byte_size, width, height, ocr_text, created_at)
         VALUES (?, ?, ?, ?, 'image', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.messageId,
        input.threadId,
        input.botId,
        input.mimeType,
        input.filename,
        input.storageRelPath,
        input.byteSize,
        input.width ?? null,
        input.height ?? null,
        input.ocrText ?? null,
        now,
      );
    return mapAttachment(
      this.db.prepare(`SELECT * FROM message_attachments WHERE id = ?`).get(id) as RawAttachmentRow,
    );
  }

  public listAttachmentsByMessage(messageId: string): ImageAttachment[] {
    const rows = this.db
      .prepare(`SELECT * FROM message_attachments WHERE message_id = ? ORDER BY created_at ASC`)
      .all(messageId) as RawAttachmentRow[];
    return rows.map(mapAttachment);
  }

  public listAttachmentsByThread(threadId: string): ImageAttachment[] {
    const rows = this.db
      .prepare(`SELECT * FROM message_attachments WHERE thread_id = ? ORDER BY created_at ASC`)
      .all(threadId) as RawAttachmentRow[];
    return rows.map(mapAttachment);
  }

  public getAttachmentById(attachmentId: string): ImageAttachment | null {
    const row = this.db
      .prepare(`SELECT * FROM message_attachments WHERE id = ?`)
      .get(attachmentId) as RawAttachmentRow | undefined;
    return row ? mapAttachment(row) : null;
  }

  public updateAttachmentOcrText(attachmentId: string, ocrText: string): void {
    this.db
      .prepare(`UPDATE message_attachments SET ocr_text = ? WHERE id = ?`)
      .run(ocrText, attachmentId);
  }

  // --- App Lock Config ---
  public getAppLockConfig(): AppLockConfigRow {
    const row = this.db
      .prepare(`SELECT * FROM app_lock_config WHERE id = 1`)
      .get() as
      | {
          enabled: number;
          mode: AppLockMode;
          passphrase_hash: string | null;
          passphrase_salt: string | null;
          idle_timeout_minutes: number;
          failed_attempts: number;
          lockout_until: string | null;
          updated_at: string;
        }
      | undefined;
    if (!row) {
      return {
        enabled: false,
        mode: 'passphrase',
        passphraseHash: null,
        passphraseSalt: null,
        idleTimeoutMinutes: 15,
        failedAttempts: 0,
        lockoutUntil: null,
        updatedAt: new Date(0).toISOString(),
      };
    }
    return {
      enabled: row.enabled === 1,
      mode: row.mode,
      passphraseHash: row.passphrase_hash,
      passphraseSalt: row.passphrase_salt,
      idleTimeoutMinutes: row.idle_timeout_minutes,
      failedAttempts: row.failed_attempts,
      lockoutUntil: row.lockout_until,
      updatedAt: row.updated_at,
    };
  }

  public saveAppLockConfig(patch: {
    enabled: boolean;
    mode: AppLockMode;
    passphraseHash: string | null;
    passphraseSalt: string | null;
    idleTimeoutMinutes: number;
    failedAttempts: number;
    lockoutUntil: string | null;
  }): AppLockConfigRow {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO app_lock_config
          (id, enabled, mode, passphrase_hash, passphrase_salt, idle_timeout_minutes, failed_attempts, lockout_until, updated_at)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
          enabled = excluded.enabled,
          mode = excluded.mode,
          passphrase_hash = excluded.passphrase_hash,
          passphrase_salt = excluded.passphrase_salt,
          idle_timeout_minutes = excluded.idle_timeout_minutes,
          failed_attempts = excluded.failed_attempts,
          lockout_until = excluded.lockout_until,
          updated_at = excluded.updated_at`,
      )
      .run(
        patch.enabled ? 1 : 0,
        patch.mode,
        patch.passphraseHash,
        patch.passphraseSalt,
        patch.idleTimeoutMinutes,
        patch.failedAttempts,
        patch.lockoutUntil,
        now,
      );
    return this.getAppLockConfig();
  }
}
