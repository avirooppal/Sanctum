import type Database from 'better-sqlite3';
import {
  VoiceProfileSchema,
  type InboxCategory,
  type InboxDigest,
  type InboxDigestStatus,
  type InboxDraft,
  type InboxDraftStatus,
  type InboxItem,
  type VoiceProfile,
} from '@sanctum/contracts';
import { generateId } from './repositories.js';

interface DigestRow {
  id: string;
  bot_id: string;
  thread_id: string | null;
  status: InboxDigestStatus;
  message_count: number;
  needs_you_count: number;
  draft_count: number;
  fyi_count: number;
  skipped_count: number;
  since_at: string | null;
  markdown: string;
  created_at: string;
  finished_at: string | null;
}

interface ItemRow {
  id: string;
  digest_id: string;
  bot_id: string;
  message_id: string;
  thread_id: string | null;
  from_raw: string;
  from_email: string;
  subject: string;
  received_at: string;
  category: InboxCategory;
  urgency: number;
  score: number;
  is_needs_you: number;
  rank_position: number | null;
  deadline: string | null;
  asks_user_decision: number;
  reason: string;
  summary: string;
  dismissed: number;
  snoozed_until: string | null;
}

interface DraftRow {
  id: string;
  digest_id: string;
  item_id: string;
  bot_id: string;
  message_id: string;
  to_addr: string;
  subject: string;
  body: string;
  remote_draft_id: string | null;
  status: InboxDraftStatus;
  created_at: string;
  updated_at: string;
}

interface VoiceProfileRow {
  bot_id: string;
  profile_json: string;
  include_in_backup: number;
  updated_at: string;
}

function mapDigest(r: DigestRow): InboxDigest {
  return {
    id: r.id,
    botId: r.bot_id,
    threadId: r.thread_id,
    status: r.status,
    messageCount: r.message_count,
    needsYouCount: r.needs_you_count,
    draftCount: r.draft_count,
    fyiCount: r.fyi_count,
    skippedCount: r.skipped_count,
    sinceAt: r.since_at,
    markdown: r.markdown,
    createdAt: r.created_at,
    finishedAt: r.finished_at,
  };
}

function mapItem(r: ItemRow): InboxItem {
  return {
    id: r.id,
    digestId: r.digest_id,
    botId: r.bot_id,
    messageId: r.message_id,
    threadId: r.thread_id,
    fromRaw: r.from_raw,
    fromEmail: r.from_email,
    subject: r.subject,
    receivedAt: r.received_at,
    category: r.category,
    urgency: r.urgency,
    score: r.score,
    isNeedsYou: r.is_needs_you === 1,
    rankPosition: r.rank_position,
    deadline: r.deadline,
    asksUserDecision: r.asks_user_decision === 1,
    reason: r.reason,
    summary: r.summary,
    dismissed: r.dismissed === 1,
    snoozedUntil: r.snoozed_until,
  };
}

function mapDraft(r: DraftRow): InboxDraft {
  return {
    id: r.id,
    digestId: r.digest_id,
    itemId: r.item_id,
    botId: r.bot_id,
    messageId: r.message_id,
    toAddr: r.to_addr,
    subject: r.subject,
    body: r.body,
    remoteDraftId: r.remote_draft_id,
    status: r.status,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export interface UpsertInboxItemInput {
  readonly digestId: string;
  readonly botId: string;
  readonly messageId: string;
  readonly threadId?: string | null;
  readonly fromRaw: string;
  readonly fromEmail: string;
  readonly subject: string;
  readonly receivedAt: string;
  readonly category: InboxCategory;
  readonly urgency: number;
  readonly score: number;
  readonly isNeedsYou: boolean;
  readonly rankPosition?: number | null;
  readonly deadline?: string | null;
  readonly asksUserDecision: boolean;
  readonly reason: string;
  readonly summary: string;
}

export interface UpsertInboxDraftInput {
  readonly digestId: string;
  readonly itemId: string;
  readonly botId: string;
  readonly messageId: string;
  readonly toAddr: string;
  readonly subject: string;
  readonly body: string;
  readonly remoteDraftId?: string | null;
}

/** Persistence for Inbox Helper digests, items, drafts, and local voice profiles. */
export class InboxRepository {
  constructor(private readonly db: Database.Database) {}

  public createDigest(input: {
    botId: string;
    threadId?: string | null;
    sinceAt?: string | null;
  }): InboxDigest {
    const id = generateId('idig');
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO inbox_digests (id, bot_id, thread_id, status, since_at, created_at)
         VALUES (?, ?, ?, 'running', ?, ?)`,
      )
      .run(id, input.botId, input.threadId ?? null, input.sinceAt ?? null, now);
    return this.getDigest(id)!;
  }

  public getDigest(id: string): InboxDigest | null {
    const row = this.db.prepare('SELECT * FROM inbox_digests WHERE id = ?').get(id) as
      | DigestRow
      | undefined;
    return row ? mapDigest(row) : null;
  }

  public listDigestsByBot(botId: string, limit = 30): InboxDigest[] {
    const rows = this.db
      .prepare('SELECT * FROM inbox_digests WHERE bot_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(botId, limit) as DigestRow[];
    return rows.map(mapDigest);
  }

  public getLatestCompletedDigest(botId: string): InboxDigest | null {
    const row = this.db
      .prepare(
        "SELECT * FROM inbox_digests WHERE bot_id = ? AND status = 'completed' ORDER BY finished_at DESC LIMIT 1",
      )
      .get(botId) as DigestRow | undefined;
    return row ? mapDigest(row) : null;
  }

  public finishDigest(
    id: string,
    patch: {
      status: InboxDigestStatus;
      messageCount?: number;
      needsYouCount?: number;
      draftCount?: number;
      fyiCount?: number;
      skippedCount?: number;
      markdown?: string;
    },
  ): InboxDigest {
    const cur = this.getDigest(id);
    if (!cur) throw new Error(`Inbox digest ${id} not found.`);
    this.db
      .prepare(
        `UPDATE inbox_digests
         SET status = ?, message_count = ?, needs_you_count = ?, draft_count = ?,
             fyi_count = ?, skipped_count = ?, markdown = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.status,
        patch.messageCount ?? cur.messageCount,
        patch.needsYouCount ?? cur.needsYouCount,
        patch.draftCount ?? cur.draftCount,
        patch.fyiCount ?? cur.fyiCount,
        patch.skippedCount ?? cur.skippedCount,
        patch.markdown ?? cur.markdown,
        new Date().toISOString(),
        id,
      );
    return this.getDigest(id)!;
  }

  /** Idempotent upsert keyed by `(bot_id, message_id)` so re-runs never duplicate items. */
  public upsertItem(input: UpsertInboxItemInput): InboxItem {
    const existing = this.getItemByMessage(input.botId, input.messageId);
    if (existing) {
      this.db
        .prepare(
          `UPDATE inbox_items
           SET digest_id = ?, category = ?, urgency = ?, score = ?,
               is_needs_you = ?, rank_position = ?, deadline = ?,
               asks_user_decision = ?, reason = ?, summary = ?
           WHERE id = ?`,
        )
        .run(
          input.digestId,
          input.category,
          input.urgency,
          input.score,
          input.isNeedsYou ? 1 : 0,
          input.rankPosition ?? null,
          input.deadline ?? null,
          input.asksUserDecision ? 1 : 0,
          input.reason,
          input.summary,
          existing.id,
        );
      return this.getItem(existing.id)!;
    }
    const id = generateId('iitm');
    this.db
      .prepare(
        `INSERT INTO inbox_items (
           id, digest_id, bot_id, message_id, thread_id, from_raw, from_email, subject,
           received_at, category, urgency, score, is_needs_you, rank_position,
           deadline, asks_user_decision, reason, summary
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.digestId,
        input.botId,
        input.messageId,
        input.threadId ?? null,
        input.fromRaw,
        input.fromEmail,
        input.subject,
        input.receivedAt,
        input.category,
        input.urgency,
        input.score,
        input.isNeedsYou ? 1 : 0,
        input.rankPosition ?? null,
        input.deadline ?? null,
        input.asksUserDecision ? 1 : 0,
        input.reason,
        input.summary,
      );
    return this.getItem(id)!;
  }

  public getItem(id: string): InboxItem | null {
    const row = this.db.prepare('SELECT * FROM inbox_items WHERE id = ?').get(id) as
      | ItemRow
      | undefined;
    return row ? mapItem(row) : null;
  }

  public getItemByMessage(botId: string, messageId: string): InboxItem | null {
    const row = this.db
      .prepare('SELECT * FROM inbox_items WHERE bot_id = ? AND message_id = ?')
      .get(botId, messageId) as ItemRow | undefined;
    return row ? mapItem(row) : null;
  }

  public listItemsByDigest(digestId: string): InboxItem[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM inbox_items WHERE digest_id = ? ORDER BY is_needs_you DESC, score DESC, received_at DESC',
      )
      .all(digestId) as ItemRow[];
    return rows.map(mapItem);
  }

  public setItemFeedback(
    itemId: string,
    patch: { dismissed?: boolean; snoozedUntil?: string | null },
  ): InboxItem | null {
    const cur = this.getItem(itemId);
    if (!cur) return null;
    this.db
      .prepare(
        'UPDATE inbox_items SET dismissed = ?, snoozed_until = ?, is_needs_you = ? WHERE id = ?',
      )
      .run(
        (patch.dismissed ?? cur.dismissed) ? 1 : 0,
        patch.snoozedUntil !== undefined ? patch.snoozedUntil : cur.snoozedUntil,
        patch.dismissed ? 0 : cur.isNeedsYou ? 1 : 0,
        itemId,
      );
    return this.getItem(itemId);
  }

  public getDraftByMessage(botId: string, messageId: string): InboxDraft | null {
    const row = this.db
      .prepare('SELECT * FROM inbox_drafts WHERE bot_id = ? AND message_id = ?')
      .get(botId, messageId) as DraftRow | undefined;
    return row ? mapDraft(row) : null;
  }

  public createDraftIfMissing(input: UpsertInboxDraftInput): { draft: InboxDraft; created: boolean } {
    const existing = this.getDraftByMessage(input.botId, input.messageId);
    if (existing) return { draft: existing, created: false };
    const id = generateId('idrf');
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO inbox_drafts (
           id, digest_id, item_id, bot_id, message_id, to_addr, subject, body,
           remote_draft_id, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
      )
      .run(
        id,
        input.digestId,
        input.itemId,
        input.botId,
        input.messageId,
        input.toAddr,
        input.subject,
        input.body,
        input.remoteDraftId ?? null,
        now,
        now,
      );
    return { draft: this.getDraft(id)!, created: true };
  }

  public getDraft(id: string): InboxDraft | null {
    const row = this.db.prepare('SELECT * FROM inbox_drafts WHERE id = ?').get(id) as
      | DraftRow
      | undefined;
    return row ? mapDraft(row) : null;
  }

  public listDraftsByDigest(digestId: string): InboxDraft[] {
    const rows = this.db
      .prepare('SELECT * FROM inbox_drafts WHERE digest_id = ? ORDER BY created_at ASC')
      .all(digestId) as DraftRow[];
    return rows.map(mapDraft);
  }

  public listDraftsByBot(botId: string): InboxDraft[] {
    const rows = this.db
      .prepare('SELECT * FROM inbox_drafts WHERE bot_id = ? ORDER BY created_at DESC')
      .all(botId) as DraftRow[];
    return rows.map(mapDraft);
  }

  public getVoiceProfile(botId: string): VoiceProfile | null {
    const row = this.db.prepare('SELECT * FROM voice_profiles WHERE bot_id = ?').get(botId) as
      | VoiceProfileRow
      | undefined;
    if (!row) return null;
    const parsed = VoiceProfileSchema.parse(JSON.parse(row.profile_json));
    return { ...parsed, includeInBackup: row.include_in_backup === 1, updatedAt: row.updated_at };
  }

  public saveVoiceProfile(profile: VoiceProfile): VoiceProfile {
    const now = new Date().toISOString();
    const normalized: VoiceProfile = VoiceProfileSchema.parse({ ...profile, updatedAt: now });
    this.db
      .prepare(
        `INSERT INTO voice_profiles (bot_id, profile_json, include_in_backup, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(bot_id) DO UPDATE SET
           profile_json = excluded.profile_json,
           include_in_backup = excluded.include_in_backup,
           updated_at = excluded.updated_at`,
      )
      .run(
        normalized.botId,
        JSON.stringify(normalized),
        normalized.includeInBackup ? 1 : 0,
        now,
      );
    return this.getVoiceProfile(normalized.botId)!;
  }

  public deleteVoiceProfile(botId: string): boolean {
    const res = this.db.prepare('DELETE FROM voice_profiles WHERE bot_id = ?').run(botId);
    return res.changes > 0;
  }
}
