import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import {
  MAX_MEMORIES_PER_BOT,
  MAX_MEMORY_CHARS,
  SuperpowerIdSchema,
  SuperpowerModeSchema,
  type ActivityEvent,
  type ActivityEventKind,
  type Approval,
  type ApprovalStatus,
  type AutonomyLevel,
  type Bot,
  type BotDeletePreview,
  type BotFolderGrant,
  type BotIntegration,
  type BotMemory,
  type BotSkill,
  type BotStatus,
  type BotSuperpower,
  type ErrorCode,
  type ExecutedSideEffect,
  type Integration,
  type IntegrationKind,
  type IntegrationProvider,
  type MemoryCategory,
  type MemoryProvenance,
  type Message,
  type ProviderId,
  type RiskCategory,
  type Routine,
  type RoutineRun,
  type RoutineRunOutcome,
  type RoutineTriggerType,
  type Run,
  type RunStatus,
  type SearchResult,
  type SenderType,
  type Setting,
  type SuperpowerId,
  type SuperpowerMode,
  type Thread,
  type ThreadKind,
  type ToolInvocation,
  type ToolInvocationStatus,
  type TriggerKind,
  type UsageDaily,
} from '@sanctum/contracts';

export class StorageError extends Error {
  public readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
  }
}

export function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function tokenizeKeywords(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3);
  return new Set(tokens);
}

// --- Row mappers ---

interface BotRow {
  id: string;
  name: string;
  job: string;
  instructions: string;
  avatar: string | null;
  provider_id: ProviderId;
  model_id: string;
  autonomy_level: AutonomyLevel;
  allow_send_as_user: number;
  status: BotStatus;
  computer_enabled: number;
  background_json?: string | null;
  active_workspace_slot?: number;
  created_at: string;
  updated_at: string;
}

function mapBot(row: BotRow): Bot {
  return {
    id: row.id,
    name: row.name,
    job: row.job,
    instructions: row.instructions,
    avatar: row.avatar,
    providerId: row.provider_id,
    modelId: row.model_id,
    autonomyLevel: row.autonomy_level,
    allowSendAsUser: row.allow_send_as_user === 1,
    status: row.status,
    computerEnabled: row.computer_enabled === 1,
    backgroundJson: row.background_json ?? null,
    activeWorkspaceSlot: row.active_workspace_slot ?? 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface ThreadRow {
  id: string;
  kind: ThreadKind;
  title: string;
  primary_bot_id: string | null;
  tab_open?: number;
  tab_order?: number;
  workspace_slot?: number | null;
  is_active_tab?: number;
  max_turns_per_msg: number;
  max_ping_pong: number;
  created_at: string;
  updated_at: string;
}

function mapThread(row: ThreadRow): Thread {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    primaryBotId: row.primary_bot_id,
    tabOpen: row.tab_open !== undefined ? row.tab_open === 1 : true,
    tabOrder: row.tab_order ?? 0,
    workspaceSlot: row.workspace_slot ?? null,
    isActiveTab: row.is_active_tab !== undefined ? row.is_active_tab === 1 : false,
    maxTurnsPerMsg: row.max_turns_per_msg,
    maxPingPong: row.max_ping_pong,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface MessageRow {
  id: string;
  thread_id: string;
  seq: number;
  run_id: string | null;
  sender_type: SenderType;
  sender_bot_id: string | null;
  content_md: string;
  attachments_json: string | null;
  created_at: string;
}

function mapMessage(row: MessageRow): Message {
  return {
    id: row.id,
    threadId: row.thread_id,
    seq: row.seq,
    runId: row.run_id,
    senderType: row.sender_type,
    senderBotId: row.sender_bot_id,
    contentMd: row.content_md,
    attachmentsJson: row.attachments_json,
    createdAt: row.created_at,
  };
}

interface RunRow {
  id: string;
  thread_id: string;
  bot_id: string;
  trigger_kind: TriggerKind;
  status: RunStatus;
  tainted: number;
  model_id: string;
  step_count: number;
  prompt_tokens: number;
  completion_tokens: number;
  error_message: string | null;
  started_at: string | null;
  finished_at: string | null;
}

function mapRun(row: RunRow): Run {
  return {
    id: row.id,
    threadId: row.thread_id,
    botId: row.bot_id,
    triggerKind: row.trigger_kind,
    status: row.status,
    tainted: row.tainted === 1,
    modelId: row.model_id,
    stepCount: row.step_count,
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
    errorMessage: row.error_message,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

interface ApprovalRow {
  id: string;
  run_id: string;
  bot_id: string;
  call_id: string;
  risk_category: RiskCategory;
  tool_name: string;
  args_json: string;
  args_sha256: string;
  summary_text: string;
  status: ApprovalStatus;
  expires_at: string | null;
  resolved_at: string | null;
}

function mapApproval(row: ApprovalRow): Approval {
  return {
    id: row.id,
    runId: row.run_id,
    botId: row.bot_id,
    callId: row.call_id,
    riskCategory: row.risk_category,
    toolName: row.tool_name,
    argsJson: row.args_json,
    argsSha256: row.args_sha256,
    summaryText: row.summary_text,
    status: row.status,
    expiresAt: row.expires_at,
    resolvedAt: row.resolved_at,
  };
}

interface BotMemoryRow {
  id: string;
  bot_id: string;
  category: MemoryCategory;
  content: string;
  pinned: number;
  provenance: MemoryProvenance;
  created_at: string;
  updated_at: string;
}

function mapMemory(row: BotMemoryRow): BotMemory {
  return {
    id: row.id,
    botId: row.bot_id,
    category: row.category,
    content: row.content,
    pinned: row.pinned === 1,
    provenance: row.provenance,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface ActivityEventRow {
  id: string;
  bot_id: string;
  run_id: string | null;
  kind: ActivityEventKind;
  summary: string;
  detail_json: string | null;
  created_at: string;
}

function mapActivityEvent(row: ActivityEventRow): ActivityEvent {
  return {
    id: row.id,
    botId: row.bot_id,
    runId: row.run_id,
    kind: row.kind,
    summary: row.summary,
    detailJson: row.detail_json,
    createdAt: row.created_at,
  };
}

interface UsageDailyRow {
  bot_id: string;
  date_utc: string;
  model_id: string;
  runs_count: number;
  tool_calls_count: number;
  prompt_tokens: number;
  completion_tokens: number;
  container_seconds: number;
}

function mapUsageDaily(row: UsageDailyRow): UsageDaily {
  return {
    botId: row.bot_id,
    dateUtc: row.date_utc,
    modelId: row.model_id,
    runsCount: row.runs_count,
    toolCallsCount: row.tool_calls_count,
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
    containerSeconds: row.container_seconds,
  };
}

interface RoutineRow {
  id: string;
  bot_id: string;
  name: string;
  prompt: string;
  trigger_type: RoutineTriggerType;
  schedule_json: string;
  keep_awake_ac: number;
  catchup_limit_hours: number;
  enabled: number;
  next_run_at: string | null;
  last_run_at: string | null;
  created_at: string;
}

function mapRoutine(row: RoutineRow): Routine {
  return {
    id: row.id,
    botId: row.bot_id,
    name: row.name,
    prompt: row.prompt,
    triggerType: row.trigger_type,
    scheduleJson: row.schedule_json,
    keepAwakeAc: row.keep_awake_ac === 1,
    catchupLimitHours: row.catchup_limit_hours,
    enabled: row.enabled === 1,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    createdAt: row.created_at,
  };
}

interface RoutineRunRow {
  id: string;
  routine_id: string;
  run_id: string | null;
  scheduled_for: string;
  outcome: RoutineRunOutcome;
  created_at: string;
}

function mapRoutineRun(row: RoutineRunRow): RoutineRun {
  return {
    id: row.id,
    routineId: row.routine_id,
    runId: row.run_id,
    scheduledFor: row.scheduled_for,
    outcome: row.outcome,
    createdAt: row.created_at,
  };
}

interface IntegrationRow {
  id: string;
  kind: IntegrationKind;
  provider: IntegrationProvider;
  name: string;
  config_json: string;
  secret_id: string | null;
  enabled: number;
  created_at: string;
}

function mapIntegration(row: IntegrationRow): Integration {
  return {
    id: row.id,
    kind: row.kind,
    provider: row.provider,
    name: row.name,
    configJson: row.config_json,
    secretId: row.secret_id,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
  };
}

interface BotIntegrationRow {
  bot_id: string;
  integration_id: string;
  allowed_tools_json: string | null;
}

function mapBotIntegration(row: BotIntegrationRow): BotIntegration {
  return {
    botId: row.bot_id,
    integrationId: row.integration_id,
    allowedToolsJson: row.allowed_tools_json,
  };
}

interface BotSkillRow {
  bot_id: string;
  skill_id: string;
  enabled: number;
  config_json: string | null;
}

function mapBotSkill(row: BotSkillRow): BotSkill {
  return {
    botId: row.bot_id,
    skillId: row.skill_id,
    enabled: row.enabled === 1,
    configJson: row.config_json,
  };
}

interface ExecutedSideEffectRow {
  id: string;
  thread_id: string;
  run_id: string;
  message_seq: number;
  tool_name: string;
  risk_class: string;
  args_sha256: string;
  created_at: string;
}

function mapExecutedSideEffect(row: ExecutedSideEffectRow): ExecutedSideEffect {
  return {
    id: row.id,
    threadId: row.thread_id,
    runId: row.run_id,
    messageSeq: row.message_seq,
    toolName: row.tool_name,
    riskClass: row.risk_class,
    argsSha256: row.args_sha256,
    createdAt: row.created_at,
  };
}

interface SearchResultRow {
  message_id: string;
  thread_id: string;
  thread_title: string;
  bot_id: string;
  bot_name: string;
  bot_avatar: string | null;
  sender_type: SenderType;
  snippet: string;
  created_at: string;
}

function mapSearchResult(row: SearchResultRow): SearchResult {
  return {
    messageId: row.message_id,
    threadId: row.thread_id,
    threadTitle: row.thread_title,
    botId: row.bot_id,
    botName: row.bot_name,
    botAvatar: row.bot_avatar,
    senderType: row.sender_type,
    snippet: row.snippet,
    createdAt: row.created_at,
  };
}

function sanitizeFts5Query(raw: string): string | null {
  const tokens = raw
    .trim()
    .replace(/["'()*^:]/g, ' ')
    .split(/\s+/)
    .map((t) => t.replace(/[^\p{L}\p{N}_-]/gu, ''))
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t}"*`).join(' ');
}

function validateWorkspaceSlot(slot: unknown, allowNull: boolean): number | null {
  if (slot === null) {
    if (allowNull) return null;
    throw new StorageError('validation_error', 'Workspace slot must be an integer between 1 and 5.');
  }
  if (typeof slot !== 'number' || !Number.isInteger(slot) || slot < 1 || slot > 5) {
    throw new StorageError('validation_error', 'Workspace slot must be an integer between 1 and 5.');
  }
  return slot;
}

interface BotSuperpowerRow {
  bot_id: string;
  power_id: SuperpowerId;
  mode: SuperpowerMode;
  config_json: string | null;
  updated_at: string;
}

function mapBotSuperpower(row: BotSuperpowerRow): BotSuperpower {
  return {
    botId: row.bot_id,
    powerId: row.power_id,
    mode: row.mode,
    configJson: row.config_json,
    updatedAt: row.updated_at,
  };
}

interface BotFolderGrantRow {
  id: string;
  bot_id: string;
  folder_path: string;
  created_at: string;
}

function mapBotFolderGrant(row: BotFolderGrantRow): BotFolderGrant {
  return {
    id: row.id,
    botId: row.bot_id,
    folderPath: row.folder_path,
    createdAt: row.created_at,
  };
}

interface ToolInvocationRow {
  id: string;
  call_id: string;
  run_id: string;
  thread_id: string;
  bot_id: string;
  tool_name: string;
  power_id: string;
  summary: string;
  status: ToolInvocationStatus;
  detail_json: string | null;
  diff_text: string | null;
  checkpoint_id: string | null;
  citations_json: string | null;
  created_at: string;
  finished_at: string | null;
}

function mapToolInvocation(row: ToolInvocationRow): ToolInvocation {
  return {
    id: row.id,
    callId: row.call_id,
    runId: row.run_id,
    threadId: row.thread_id,
    botId: row.bot_id,
    toolName: row.tool_name,
    powerId: row.power_id,
    summary: row.summary,
    status: row.status,
    detailJson: row.detail_json,
    diffText: row.diff_text,
    checkpointId: row.checkpoint_id,
    citationsJson: row.citations_json,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
  };
}

function isForbiddenSystemFolder(canonicalPath: string): boolean {
  const parsedRoot = path.parse(canonicalPath).root;
  if (
    parsedRoot &&
    canonicalPath.replace(/[\\/]+$/, '').toLowerCase() ===
      parsedRoot.replace(/[\\/]+$/, '').toLowerCase()
  ) {
    return true;
  }

  if (process.platform === 'win32') {
    const lower = canonicalPath.toLowerCase().replace(/\//g, '\\').replace(/\\+$/, '');
    if (/^[a-z]:$/.test(lower)) return true;
    if (/^[a-z]:\\users$/.test(lower)) return true;
    if (
      /^[a-z]:\\(windows|program files|program files \(x86\)|recovery|system volume information|boot)($|\\)/.test(
        lower,
      )
    ) {
      return true;
    }
    const sysRoot = process.env.SystemRoot
      ? path.resolve(process.env.SystemRoot).toLowerCase().replace(/\\+$/, '')
      : null;
    if (sysRoot && (lower === sysRoot || lower.startsWith(`${sysRoot}\\`))) {
      return true;
    }
    return false;
  }

  const posixNorm = canonicalPath.replace(/\/+$/, '') || '/';
  if (posixNorm === '/') return true;
  return /^\/(bin|sbin|etc|usr|lib|lib64|sys|proc|dev|boot|root|System|Library)($|\/)/.test(
    posixNorm,
  );
}

// --- Input Types ---

export interface CreateBotInput {
  readonly id?: string;
  readonly name: string;
  readonly job: string;
  readonly instructions: string;
  readonly avatar?: string | null;
  readonly providerId: ProviderId;
  readonly modelId: string;
  readonly autonomyLevel?: AutonomyLevel;
  readonly allowSendAsUser?: boolean;
  readonly computerEnabled?: boolean;
  readonly backgroundJson?: string | null;
}

export interface UpdateBotInput {
  readonly name?: string;
  readonly job?: string;
  readonly instructions?: string;
  readonly avatar?: string | null;
  readonly providerId?: ProviderId;
  readonly modelId?: string;
  readonly autonomyLevel?: AutonomyLevel;
  readonly allowSendAsUser?: boolean;
  readonly status?: BotStatus;
  readonly computerEnabled?: boolean;
  readonly backgroundJson?: string | null;
}

export interface TransferBotResult {
  readonly sourceBotId: string;
  readonly targetBotId: string;
  readonly movedThreads: number;
  readonly movedMemories: number;
  readonly droppedMemories: number;
  readonly copiedFiles: number;
}

export interface CreateThreadInput {
  readonly id?: string;
  readonly kind?: ThreadKind;
  readonly title: string;
  readonly primaryBotId?: string | null;
  readonly tabOpen?: boolean;
  readonly tabOrder?: number;
  readonly workspaceSlot?: number | null;
  readonly isActiveTab?: boolean;
  readonly maxTurnsPerMsg?: number;
  readonly maxPingPong?: number;
  readonly createdAt?: string;
}

export interface UpdateThreadInput {
  readonly title?: string;
  readonly tabOpen?: boolean;
  readonly tabOrder?: number;
  readonly workspaceSlot?: number | null;
  readonly isActiveTab?: boolean;
}

export interface AssignThreadToSlotResult {
  readonly thread: Thread;
  readonly displacedThread: Thread | null;
}

export interface RecordSideEffectInput {
  readonly id?: string;
  readonly threadId: string;
  readonly runId: string;
  readonly messageSeq: number;
  readonly toolName: string;
  readonly riskClass: string;
  readonly argsSha256: string;
}

export interface SearchMessagesOptions {
  readonly query: string;
  readonly sender?: 'all' | 'user';
  readonly botId?: string | null;
  readonly limit?: number;
}

export interface AppendMessageInput {
  readonly id?: string;
  readonly threadId: string;
  readonly runId?: string | null;
  readonly senderType: SenderType;
  readonly senderBotId?: string | null;
  readonly contentMd: string;
  readonly attachmentsJson?: string | null;
  readonly createdAt?: string;
}

export interface CreateRunInput {
  readonly id?: string;
  readonly threadId: string;
  readonly botId: string;
  readonly triggerKind: TriggerKind;
  readonly modelId: string;
  readonly status?: RunStatus;
  readonly tainted?: boolean;
}

export interface CreateApprovalInput {
  readonly id?: string;
  readonly runId: string;
  readonly botId: string;
  readonly callId: string;
  readonly riskCategory: RiskCategory;
  readonly toolName: string;
  readonly argsJson: string;
  readonly argsSha256: string;
  readonly summaryText: string;
  readonly expiresAt?: string | null;
}

export interface CreateMemoryInput {
  readonly id?: string;
  readonly botId: string;
  readonly category: MemoryCategory;
  readonly content: string;
  readonly pinned?: boolean;
  readonly provenance: MemoryProvenance;
  readonly createdAt?: string;
}

export interface UpdateMemoryInput {
  readonly category?: MemoryCategory;
  readonly content?: string;
  readonly pinned?: boolean;
}

export interface AppendActivityInput {
  readonly id?: string;
  readonly botId: string;
  readonly runId?: string | null;
  readonly kind: ActivityEventKind;
  readonly summary: string;
  readonly detailJson?: string | null;
}

export interface UpsertRoutineRecordInput {
  readonly id?: string;
  readonly botId: string;
  readonly name: string;
  readonly prompt: string;
  readonly triggerType: RoutineTriggerType;
  readonly scheduleJson: string;
  readonly keepAwakeAc?: boolean;
  readonly catchupLimitHours?: number;
  readonly enabled?: boolean;
  readonly nextRunAt?: string | null;
  readonly lastRunAt?: string | null;
  readonly createdAt?: string;
}

export interface CreateRoutineRunInput {
  readonly id?: string;
  readonly routineId: string;
  readonly runId?: string | null;
  readonly scheduledFor: string;
  readonly outcome: RoutineRunOutcome;
  readonly createdAt?: string;
}

export interface RecordUsageDeltaInput {
  readonly botId: string;
  readonly dateUtc?: string;
  readonly modelId: string;
  readonly runsCount?: number;
  readonly toolCallsCount?: number;
  readonly promptTokens?: number;
  readonly completionTokens?: number;
  readonly containerSeconds?: number;
}

export interface CreateIntegrationInput {
  readonly id?: string;
  readonly kind: IntegrationKind;
  readonly provider: IntegrationProvider;
  readonly name: string;
  readonly configJson?: string;
  readonly secretId?: string | null;
  readonly enabled?: boolean;
}

export interface UpdateIntegrationInput {
  readonly name?: string;
  readonly configJson?: string;
  readonly secretId?: string | null;
  readonly enabled?: boolean;
}

export interface UpsertBotIntegrationInput {
  readonly botId: string;
  readonly integrationId: string;
  readonly allowedTools?: readonly string[] | null;
  readonly allowedToolsJson?: string | null;
}

export interface UpsertBotSkillInput {
  readonly botId: string;
  readonly skillId: string;
  readonly enabled?: boolean;
  readonly configJson?: string | null;
}

export interface CreateToolInvocationInput {
  readonly id?: string;
  readonly callId: string;
  readonly runId: string;
  readonly threadId: string;
  readonly botId: string;
  readonly toolName: string;
  readonly powerId: string;
  readonly summary: string;
  readonly status?: ToolInvocationStatus;
  readonly detailJson?: string | null;
  readonly diffText?: string | null;
  readonly checkpointId?: string | null;
  readonly citationsJson?: string | null;
  readonly createdAt?: string;
  readonly finishedAt?: string | null;
}

export interface CompleteToolInvocationInput {
  readonly status: ToolInvocationStatus;
  readonly summary?: string;
  readonly detailJson?: string | null;
  readonly diffText?: string | null;
  readonly checkpointId?: string | null;
  readonly citationsJson?: string | null;
  readonly finishedAt?: string;
}

// --- Repository Bundle ---

export class StorageRepositories {
  public readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
  }

  // --- Bots ---
  public readonly bots = {
    create: (input: CreateBotInput): Bot => {
      const now = new Date().toISOString();
      const id = input.id ?? generateId('bot');
      this.db
        .prepare(
          `INSERT INTO bots (
            id, name, job, instructions, avatar, provider_id, model_id,
            autonomy_level, allow_send_as_user, status, computer_enabled, background_json,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.name,
          input.job,
          input.instructions,
          input.avatar ?? null,
          input.providerId,
          input.modelId,
          input.autonomyLevel ?? 'auto_read_only',
          input.allowSendAsUser ? 1 : 0,
          input.computerEnabled === false ? 0 : 1,
          input.backgroundJson ?? null,
          now,
          now,
        );
      return this.bots.getById(id)!;
    },

    getById: (id: string): Bot | null => {
      const row = this.db.prepare('SELECT * FROM bots WHERE id = ?').get(id) as BotRow | undefined;
      return row ? mapBot(row) : null;
    },

    list: (): Bot[] => {
      const rows = this.db
        .prepare('SELECT * FROM bots ORDER BY created_at ASC')
        .all() as BotRow[];
      return rows.map(mapBot);
    },

    update: (id: string, patch: UpdateBotInput): Bot | null => {
      const existing = this.bots.getById(id);
      if (!existing) return null;
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE bots SET
            name = ?, job = ?, instructions = ?, avatar = ?,
            provider_id = ?, model_id = ?, autonomy_level = ?,
            allow_send_as_user = ?, status = ?, computer_enabled = ?, background_json = ?,
            updated_at = ?
          WHERE id = ?`,
        )
        .run(
          patch.name ?? existing.name,
          patch.job ?? existing.job,
          patch.instructions ?? existing.instructions,
          patch.avatar !== undefined ? patch.avatar : (existing.avatar ?? null),
          patch.providerId ?? existing.providerId,
          patch.modelId ?? existing.modelId,
          patch.autonomyLevel ?? existing.autonomyLevel,
          (patch.allowSendAsUser ?? existing.allowSendAsUser) ? 1 : 0,
          patch.status ?? existing.status,
          (patch.computerEnabled ?? existing.computerEnabled) ? 1 : 0,
          patch.backgroundJson !== undefined
            ? patch.backgroundJson
            : (existing.backgroundJson ?? null),
          now,
          id,
        );
      return this.bots.getById(id);
    },

    setActiveWorkspaceSlot: (botId: string, slot: number): Bot | null => {
      const validSlot = validateWorkspaceSlot(slot, false)!;
      const tx = this.db.transaction(() => {
        const existing = this.bots.getById(botId);
        if (!existing) return null;
        const now = new Date().toISOString();
        this.db
          .prepare('UPDATE bots SET active_workspace_slot = ?, updated_at = ? WHERE id = ?')
          .run(validSlot, now, botId);
        this.db
          .prepare(
            `UPDATE threads
             SET is_active_tab = CASE WHEN workspace_slot = ? THEN 1 ELSE 0 END
             WHERE primary_bot_id = ?`,
          )
          .run(validSlot, botId);
        return this.bots.getById(botId)!;
      });
      return tx();
    },

    getDeletePreview: (botId: string): BotDeletePreview | null => {
      const existing = this.bots.getById(botId);
      if (!existing) return null;
      const threadCount = (
        this.db
          .prepare('SELECT COUNT(*) AS cnt FROM threads WHERE primary_bot_id = ?')
          .get(botId) as { cnt: number }
      ).cnt;
      const messageCount = (
        this.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM messages
             WHERE thread_id IN (SELECT id FROM threads WHERE primary_bot_id = ?)`,
          )
          .get(botId) as { cnt: number }
      ).cnt;
      const memoryCount = (
        this.db
          .prepare('SELECT COUNT(*) AS cnt FROM bot_memories WHERE bot_id = ?')
          .get(botId) as { cnt: number }
      ).cnt;
      const routineCount = (
        this.db
          .prepare('SELECT COUNT(*) AS cnt FROM routines WHERE bot_id = ?')
          .get(botId) as { cnt: number }
      ).cnt;
      return {
        botId,
        threadCount,
        messageCount,
        memoryCount,
        routineCount,
      };
    },

    transferData: (
      sourceBotId: string,
      targetBotId: string,
      dataDir?: string,
    ): TransferBotResult => {
      if (sourceBotId === targetBotId) {
        throw new StorageError('validation_error', 'Cannot transfer a bot to itself.');
      }
      const source = this.bots.getById(sourceBotId);
      if (!source) {
        throw new StorageError('not_found', `Source bot ${sourceBotId} not found.`);
      }
      const target = this.bots.getById(targetBotId);
      if (!target) {
        throw new StorageError('not_found', `Target bot ${targetBotId} not found.`);
      }

      const txResult = this.db.transaction(() => {
        const now = new Date().toISOString();

        // 1. Move threads to target bot, assigning up to remaining free slots 1..5
        // and moving any overflow / closed threads to History without violating uniqueness.
        const maxOrderRow = this.db
          .prepare(
            'SELECT COALESCE(MAX(tab_order), -1) AS maxOrder FROM threads WHERE primary_bot_id = ?',
          )
          .get(targetBotId) as { maxOrder: number };
        let nextOrder = Math.max(5, maxOrderRow.maxOrder + 1);

        const occupiedRows = this.db
          .prepare(
            'SELECT workspace_slot FROM threads WHERE primary_bot_id = ? AND workspace_slot IS NOT NULL',
          )
          .all(targetBotId) as Array<{ workspace_slot: number }>;
        const occupied = new Set(occupiedRows.map((r) => r.workspace_slot));
        const freeSlots = [1, 2, 3, 4, 5].filter((s) => !occupied.has(s));

        const sourceThreads = this.db
          .prepare(
            `SELECT id, tab_open, workspace_slot
             FROM threads
             WHERE primary_bot_id = ?
             ORDER BY
               CASE WHEN workspace_slot IS NOT NULL THEN 0 WHEN tab_open = 1 THEN 1 ELSE 2 END ASC,
               workspace_slot ASC,
               updated_at DESC,
               tab_order ASC,
               created_at ASC`,
          )
          .all(sourceBotId) as Array<{
          id: string;
          tab_open: number;
          workspace_slot: number | null;
        }>;

        const moveToSlotStmt = this.db.prepare(
          `UPDATE threads
           SET primary_bot_id = ?, workspace_slot = ?, tab_open = 1, tab_order = ?, is_active_tab = 0, updated_at = ?
           WHERE id = ?`,
        );
        const moveToHistoryStmt = this.db.prepare(
          `UPDATE threads
           SET primary_bot_id = ?, workspace_slot = NULL, tab_open = 0, tab_order = ?, is_active_tab = 0, updated_at = ?
           WHERE id = ?`,
        );
        for (const thr of sourceThreads) {
          const isOpen = thr.workspace_slot !== null || thr.tab_open === 1;
          if (isOpen && freeSlots.length > 0) {
            const slot = freeSlots.shift()!;
            moveToSlotStmt.run(targetBotId, slot, slot - 1, now, thr.id);
          } else {
            moveToHistoryStmt.run(targetBotId, nextOrder, now, thr.id);
            nextOrder += 1;
          }
        }

        // Keep is_active_tab consistent with targetBot's persisted active_workspace_slot
        this.db
          .prepare(
            `UPDATE threads
             SET is_active_tab = CASE WHEN workspace_slot = ? THEN 1 ELSE 0 END
             WHERE primary_bot_id = ?`,
          )
          .run(target.activeWorkspaceSlot, targetBotId);

        // 2. Re-attribute messages sent by sourceBotId to targetBotId
        this.db
          .prepare('UPDATE messages SET sender_bot_id = ? WHERE sender_bot_id = ?')
          .run(targetBotId, sourceBotId);

        // 3. Re-attribute runs of moved threads so deleting sourceBotId doesn't cascade-delete runs
        this.db
          .prepare('UPDATE runs SET bot_id = ? WHERE bot_id = ?')
          .run(targetBotId, sourceBotId);
        this.db
          .prepare('UPDATE approvals SET bot_id = ? WHERE bot_id = ?')
          .run(targetBotId, sourceBotId);
        this.db
          .prepare('UPDATE tool_invocations SET bot_id = ? WHERE bot_id = ?')
          .run(targetBotId, sourceBotId);

        // 4. Move memories respecting MAX_MEMORIES_PER_BOT cap on target
        const targetMemCount = this.memories.countByBot(targetBotId);
        const remainingCapacity = Math.max(0, MAX_MEMORIES_PER_BOT - targetMemCount);
        const sourceMemories = this.db
          .prepare(
            'SELECT id FROM bot_memories WHERE bot_id = ? ORDER BY pinned DESC, updated_at DESC',
          )
          .all(sourceBotId) as Array<{ id: string }>;

        const toMove = sourceMemories.slice(0, remainingCapacity);
        const toDrop = sourceMemories.slice(remainingCapacity);

        const moveMemStmt = this.db.prepare(
          'UPDATE bot_memories SET bot_id = ?, updated_at = ? WHERE id = ?',
        );
        for (const mem of toMove) {
          moveMemStmt.run(targetBotId, now, mem.id);
        }

        const deleteMemStmt = this.db.prepare('DELETE FROM bot_memories WHERE id = ?');
        for (const mem of toDrop) {
          deleteMemStmt.run(mem.id);
        }

        // 5. Delete source bot cleanly (threads & messages already moved)
        this.db.prepare('DELETE FROM routines WHERE bot_id = ?').run(sourceBotId);
        this.db.prepare('DELETE FROM bots WHERE id = ?').run(sourceBotId);

        return {
          movedThreads: sourceThreads.length,
          movedMemories: toMove.length,
          droppedMemories: toDrop.length,
        };
      })();

      // 6. Copy bot workspace files if dataDir provided
      let copiedFiles = 0;
      if (dataDir) {
        const srcFilesDir = path.join(dataDir, 'bots', sourceBotId, 'files');
        const dstFilesDir = path.join(dataDir, 'bots', targetBotId, 'files');
        if (fs.existsSync(srcFilesDir)) {
          fs.mkdirSync(dstFilesDir, { recursive: true });
          const copyRecursive = (srcDir: string, dstDir: string) => {
            for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
              const srcPath = path.join(srcDir, entry.name);
              const dstPath = path.join(dstDir, entry.name);
              if (entry.isDirectory()) {
                fs.mkdirSync(dstPath, { recursive: true });
                copyRecursive(srcPath, dstPath);
              } else if (entry.isFile() && !fs.existsSync(dstPath)) {
                fs.copyFileSync(srcPath, dstPath);
                copiedFiles += 1;
              }
            }
          };
          copyRecursive(srcFilesDir, dstFilesDir);
        }
      }

      return {
        sourceBotId,
        targetBotId,
        movedThreads: txResult.movedThreads,
        movedMemories: txResult.movedMemories,
        droppedMemories: txResult.droppedMemories,
        copiedFiles,
      };
    },

    delete: (id: string): boolean => {
      const tx = this.db.transaction(() => {
        // Explicitly delete messages & memories so FTS5 triggers ALWAYS purge deleted content
        this.db
          .prepare(
            `DELETE FROM messages
             WHERE thread_id IN (SELECT id FROM threads WHERE primary_bot_id = ?)`,
          )
          .run(id);
        this.db
          .prepare(
            `DELETE FROM executed_side_effects
             WHERE thread_id IN (SELECT id FROM threads WHERE primary_bot_id = ?)`,
          )
          .run(id);
        this.db
          .prepare(
            `DELETE FROM tool_invocations
             WHERE bot_id = ?
                OR thread_id IN (SELECT id FROM threads WHERE primary_bot_id = ?)`,
          )
          .run(id, id);
        this.db
          .prepare(
            `DELETE FROM approvals
             WHERE bot_id = ?
                OR run_id IN (
                  SELECT id FROM runs
                  WHERE bot_id = ?
                     OR thread_id IN (SELECT id FROM threads WHERE primary_bot_id = ?)
                )`,
          )
          .run(id, id, id);
        this.db
          .prepare(
            `DELETE FROM runs
             WHERE bot_id = ?
                OR thread_id IN (SELECT id FROM threads WHERE primary_bot_id = ?)`,
          )
          .run(id, id);
        this.db.prepare('DELETE FROM threads WHERE primary_bot_id = ?').run(id);
        this.db.prepare('DELETE FROM bot_memories WHERE bot_id = ?').run(id);
        this.db.prepare('DELETE FROM routines WHERE bot_id = ?').run(id);
        const info = this.db.prepare('DELETE FROM bots WHERE id = ?').run(id);
        return info.changes > 0;
      });
      return tx();
    },
  };

  private findFreeWorkspaceSlot(botId: string): number | null {
    const rows = this.db
      .prepare(
        'SELECT workspace_slot FROM threads WHERE primary_bot_id = ? AND workspace_slot IS NOT NULL',
      )
      .all(botId) as Array<{ workspace_slot: number }>;
    const used = new Set(rows.map((r) => r.workspace_slot));
    for (let slot = 1; slot <= 5; slot += 1) {
      if (!used.has(slot)) return slot;
    }
    return null;
  }

  // --- Threads ---
  public readonly threads = {
    create: (input: CreateThreadInput): Thread => {
      if (input.workspaceSlot !== undefined) {
        validateWorkspaceSlot(input.workspaceSlot, true);
      }
      if (
        input.workspaceSlot !== undefined &&
        input.workspaceSlot !== null &&
        input.tabOpen === false
      ) {
        throw new StorageError(
          'validation_error',
          'Cannot assign a workspace slot to a closed history thread.',
        );
      }

      const tx = this.db.transaction(() => {
        const now = input.createdAt ?? new Date().toISOString();
        const id = input.id ?? generateId('thr');
        const primaryBotId = input.primaryBotId ?? null;

        let workspaceSlot: number | null = null;
        let tabOpen = input.tabOpen !== false;
        let tabOrder = input.tabOrder;
        let isActiveTab = input.isActiveTab;

        if (primaryBotId) {
          const targetBot = this.bots.getById(primaryBotId);
          if (!targetBot) {
            throw new StorageError('not_found', `Bot ${primaryBotId} not found.`);
          }

          const stats = this.db
            .prepare(
              `SELECT
                 COUNT(*) AS cnt,
                 SUM(CASE WHEN workspace_slot IS NOT NULL THEN 1 ELSE 0 END) AS slottedCnt,
                 COALESCE(MAX(tab_order), -1) AS maxOrder
               FROM threads WHERE primary_bot_id = ?`,
            )
            .get(primaryBotId) as { cnt: number; slottedCnt: number | null; maxOrder: number };

          if (input.workspaceSlot !== undefined && input.workspaceSlot !== null) {
            const occupant = this.db
              .prepare(
                'SELECT id FROM threads WHERE primary_bot_id = ? AND workspace_slot = ?',
              )
              .get(primaryBotId, input.workspaceSlot) as { id: string } | undefined;
            if (occupant) {
              throw new StorageError('conflict', 'Workspace slot is already occupied.');
            }
            workspaceSlot = input.workspaceSlot;
            tabOpen = true;
            tabOrder = workspaceSlot - 1;
          } else if (input.workspaceSlot === null || input.tabOpen === false) {
            workspaceSlot = null;
            tabOpen = false;
            isActiveTab = false;
            if (tabOrder === undefined) {
              tabOrder = stats.maxOrder + 1;
            }
          } else {
            const freeSlot = this.findFreeWorkspaceSlot(primaryBotId);
            if (freeSlot !== null) {
              workspaceSlot = freeSlot;
              tabOpen = true;
              tabOrder = freeSlot - 1;
            } else {
              workspaceSlot = null;
              tabOpen = false;
              isActiveTab = false;
              if (tabOrder === undefined) {
                tabOrder = stats.maxOrder + 1;
              }
            }
          }

          if (workspaceSlot !== null) {
            const existingSlotted = stats.slottedCnt ?? 0;
            if (isActiveTab === undefined) {
              isActiveTab = existingSlotted === 0 || targetBot.activeWorkspaceSlot === workspaceSlot;
            }
            if (isActiveTab) {
              this.db
                .prepare('UPDATE threads SET is_active_tab = 0 WHERE primary_bot_id = ?')
                .run(primaryBotId);
              this.db
                .prepare('UPDATE bots SET active_workspace_slot = ?, updated_at = ? WHERE id = ?')
                .run(workspaceSlot, now, primaryBotId);
            }
          } else {
            isActiveTab = false;
          }
        } else {
          if (input.workspaceSlot !== undefined && input.workspaceSlot !== null) {
            throw new StorageError(
              'validation_error',
              'Threads without primaryBotId cannot be assigned a workspace slot.',
            );
          }
          workspaceSlot = null;
          isActiveTab = isActiveTab ?? false;
          if (tabOrder === undefined) {
            tabOrder = 0;
          }
        }

        this.db
          .prepare(
            `INSERT INTO threads (
              id, kind, title, primary_bot_id, tab_open, tab_order, workspace_slot, is_active_tab,
              max_turns_per_msg, max_ping_pong, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            input.kind ?? 'direct',
            input.title,
            primaryBotId,
            tabOpen ? 1 : 0,
            Math.max(0, tabOrder ?? 0),
            workspaceSlot,
            isActiveTab ? 1 : 0,
            input.maxTurnsPerMsg ?? 8,
            input.maxPingPong ?? 2,
            now,
            now,
          );
        return this.threads.getById(id)!;
      });
      return tx();
    },

    getById: (id: string): Thread | null => {
      const row = this.db
        .prepare('SELECT * FROM threads WHERE id = ?')
        .get(id) as ThreadRow | undefined;
      return row ? mapThread(row) : null;
    },

    listAll: (): Thread[] => {
      const rows = this.db
        .prepare('SELECT * FROM threads ORDER BY updated_at DESC')
        .all() as ThreadRow[];
      return rows.map(mapThread);
    },

    listByBot: (botId: string): Thread[] => {
      const rows = this.db
        .prepare(
          'SELECT * FROM threads WHERE primary_bot_id = ? ORDER BY tab_order ASC, created_at ASC',
        )
        .all(botId) as ThreadRow[];
      return rows.map(mapThread);
    },

    update: (id: string, patch: UpdateThreadInput): Thread | null => {
      if (patch.workspaceSlot !== undefined) {
        validateWorkspaceSlot(patch.workspaceSlot, true);
      }
      if (
        patch.workspaceSlot !== undefined &&
        patch.workspaceSlot !== null &&
        patch.tabOpen === false
      ) {
        throw new StorageError(
          'validation_error',
          'Cannot assign a workspace slot while closing a thread to History.',
        );
      }

      const tx = this.db.transaction(() => {
        const existing = this.threads.getById(id);
        if (!existing) return null;

        if (!existing.primaryBotId && patch.workspaceSlot !== undefined && patch.workspaceSlot !== null) {
          throw new StorageError(
            'validation_error',
            'Threads without primaryBotId cannot be assigned a workspace slot.',
          );
        }

        const now = new Date().toISOString();
        const nextTitle = patch.title !== undefined ? patch.title.trim() : existing.title;
        if (!nextTitle) {
          throw new StorageError('validation_error', 'Thread title cannot be empty.');
        }

        let nextWorkspaceSlot = existing.workspaceSlot ?? null;
        let nextTabOpen = patch.tabOpen !== undefined ? patch.tabOpen : existing.tabOpen;
        let nextTabOrder =
          patch.tabOrder !== undefined ? Math.max(0, Math.floor(patch.tabOrder)) : existing.tabOrder;
        let nextIsActiveTab =
          patch.isActiveTab !== undefined ? patch.isActiveTab : existing.isActiveTab;

        if (existing.primaryBotId) {
          if (patch.workspaceSlot !== undefined) {
            if (patch.workspaceSlot === null) {
              nextWorkspaceSlot = null;
              nextTabOpen = false;
              nextIsActiveTab = false;
            } else {
              const occupant = this.db
                .prepare(
                  'SELECT id FROM threads WHERE primary_bot_id = ? AND workspace_slot = ? AND id != ?',
                )
                .get(existing.primaryBotId, patch.workspaceSlot, id) as { id: string } | undefined;
              if (occupant) {
                throw new StorageError('conflict', 'Workspace slot is already occupied.');
              }
              nextWorkspaceSlot = patch.workspaceSlot;
              nextTabOpen = true;
              if (patch.tabOrder === undefined) {
                nextTabOrder = patch.workspaceSlot - 1;
              }
            }
          } else if (patch.tabOpen === false) {
            nextWorkspaceSlot = null;
            nextTabOpen = false;
            nextIsActiveTab = false;
          } else if (patch.tabOpen === true && nextWorkspaceSlot === null) {
            const freeSlot = this.findFreeWorkspaceSlot(existing.primaryBotId);
            if (freeSlot === null) {
              throw new StorageError('conflict', 'All 5 workspace slots are full.');
            }
            nextWorkspaceSlot = freeSlot;
            nextTabOpen = true;
            if (patch.tabOrder === undefined) {
              nextTabOrder = freeSlot - 1;
            }
          }

          if (nextWorkspaceSlot === null) {
            nextIsActiveTab = false;
          } else if (nextIsActiveTab) {
            this.db
              .prepare('UPDATE threads SET is_active_tab = 0 WHERE primary_bot_id = ? AND id != ?')
              .run(existing.primaryBotId, id);
            this.db
              .prepare('UPDATE bots SET active_workspace_slot = ?, updated_at = ? WHERE id = ?')
              .run(nextWorkspaceSlot, now, existing.primaryBotId);
          }
        }

        this.db
          .prepare(
            `UPDATE threads
             SET title = ?, tab_open = ?, tab_order = ?, workspace_slot = ?, is_active_tab = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            nextTitle,
            nextTabOpen ? 1 : 0,
            nextTabOrder,
            nextWorkspaceSlot,
            nextIsActiveTab ? 1 : 0,
            now,
            id,
          );

        return this.threads.getById(id);
      });
      return tx();
    },

    assignToSlot: (
      botId: string,
      threadId: string,
      slot: number,
      displaceToHistory = false,
    ): AssignThreadToSlotResult => {
      const validSlot = validateWorkspaceSlot(slot, false)!;
      const tx = this.db.transaction(() => {
        const bot = this.bots.getById(botId);
        if (!bot) {
          throw new StorageError('not_found', `Bot ${botId} not found.`);
        }
        const thread = this.threads.getById(threadId);
        if (!thread) {
          throw new StorageError('not_found', `Thread ${threadId} not found.`);
        }
        if (thread.primaryBotId !== botId) {
          throw new StorageError(
            'validation_error',
            `Thread ${threadId} does not belong to bot ${botId}.`,
          );
        }

        const occupant = this.db
          .prepare(
            'SELECT id FROM threads WHERE primary_bot_id = ? AND workspace_slot = ? AND id != ?',
          )
          .get(botId, validSlot, threadId) as { id: string } | undefined;

        const now = new Date().toISOString();
        let displacedThread: Thread | null = null;

        if (occupant) {
          if (!displaceToHistory) {
            throw new StorageError('conflict', 'Workspace slot is occupied.');
          }
          this.db
            .prepare(
              `UPDATE threads
               SET workspace_slot = NULL, tab_open = 0, is_active_tab = 0, updated_at = ?
               WHERE id = ?`,
            )
            .run(now, occupant.id);
          displacedThread = this.threads.getById(occupant.id)!;
        }

        this.db
          .prepare('UPDATE threads SET is_active_tab = 0 WHERE primary_bot_id = ? AND id != ?')
          .run(botId, threadId);

        this.db
          .prepare(
            `UPDATE threads
             SET workspace_slot = ?, tab_open = 1, tab_order = ?, is_active_tab = 1, updated_at = ?
             WHERE id = ?`,
          )
          .run(validSlot, validSlot - 1, now, threadId);

        this.db
          .prepare('UPDATE bots SET active_workspace_slot = ?, updated_at = ? WHERE id = ?')
          .run(validSlot, now, botId);

        return {
          thread: this.threads.getById(threadId)!,
          displacedThread,
        };
      });
      return tx();
    },

    reorderForBot: (botId: string, orderedThreadIds: readonly string[]): Thread[] => {
      const tx = this.db.transaction(() => {
        const existing = this.threads.listByBot(botId);
        const existingById = new Map(existing.map((t) => [t.id, t]));
        const seen = new Set<string>();
        const updateOrder = this.db.prepare(
          'UPDATE threads SET tab_order = ? WHERE id = ? AND primary_bot_id = ?',
        );

        let order = 0;
        for (const tid of orderedThreadIds) {
          if (existingById.has(tid) && !seen.has(tid)) {
            updateOrder.run(order, tid, botId);
            seen.add(tid);
            order += 1;
          }
        }
        for (const t of existing) {
          if (!seen.has(t.id)) {
            updateOrder.run(order, t.id, botId);
            order += 1;
          }
        }
        return this.threads.listByBot(botId);
      });
      return tx();
    },

    delete: (id: string): boolean => {
      const tx = this.db.transaction(() => {
        // Explicitly delete messages first so messages_ad trigger purges messages_fts
        this.db.prepare('DELETE FROM messages WHERE thread_id = ?').run(id);
        this.db.prepare('DELETE FROM tool_invocations WHERE thread_id = ?').run(id);
        this.db.prepare('DELETE FROM executed_side_effects WHERE thread_id = ?').run(id);
        this.db
          .prepare('DELETE FROM approvals WHERE run_id IN (SELECT id FROM runs WHERE thread_id = ?)')
          .run(id);
        this.db.prepare('DELETE FROM runs WHERE thread_id = ?').run(id);
        const info = this.db.prepare('DELETE FROM threads WHERE id = ?').run(id);
        return info.changes > 0;
      });
      return tx();
    },

    getOrCreateDirectThread: (botId: string, title?: string): Thread => {
      const existing = this.db
        .prepare(
          `SELECT * FROM threads WHERE kind = 'direct' AND primary_bot_id = ? ORDER BY tab_order ASC, created_at ASC LIMIT 1`,
        )
        .get(botId) as ThreadRow | undefined;
      if (existing) return mapThread(existing);
      const bot = this.bots.getById(botId);
      return this.threads.create({
        kind: 'direct',
        title: title ?? bot?.name ?? 'Direct Chat',
        primaryBotId: botId,
      });
    },
  };

  // --- Messages ---
  public readonly messages = {
    append: (input: AppendMessageInput): Message => {
      const tx = this.db.transaction(() => {
        const now = input.createdAt ?? new Date().toISOString();
        const id = input.id ?? generateId('msg');
        const seqRow = this.db
          .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS nextSeq FROM messages WHERE thread_id = ?')
          .get(input.threadId) as { nextSeq: number };
        const seq = seqRow.nextSeq;

        this.db
          .prepare(
            `INSERT INTO messages (
              id, thread_id, seq, run_id, sender_type, sender_bot_id, content_md, attachments_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            input.threadId,
            seq,
            input.runId ?? null,
            input.senderType,
            input.senderBotId ?? null,
            input.contentMd,
            input.attachmentsJson ?? null,
            now,
          );

        this.db
          .prepare('UPDATE threads SET updated_at = ? WHERE id = ?')
          .run(now, input.threadId);

        const row = this.db
          .prepare('SELECT * FROM messages WHERE id = ?')
          .get(id) as MessageRow;
        return mapMessage(row);
      });
      return tx();
    },

    listByThread: (threadId: string, afterSeq = 0): Message[] => {
      const rows = this.db
        .prepare('SELECT * FROM messages WHERE thread_id = ? AND seq > ? ORDER BY seq ASC')
        .all(threadId, afterSeq) as MessageRow[];
      return rows.map(mapMessage);
    },

    getById: (id: string): Message | null => {
      const row = this.db
        .prepare('SELECT * FROM messages WHERE id = ?')
        .get(id) as MessageRow | undefined;
      return row ? mapMessage(row) : null;
    },

    updateContent: (messageId: string, newContentMd: string): Message => {
      const existing = this.messages.getById(messageId);
      if (!existing) {
        throw new StorageError('not_found', `Message ${messageId} not found.`);
      }
      if (existing.senderType !== 'user') {
        throw new StorageError('forbidden', 'Only user messages can be edited.');
      }
      const trimmed = newContentMd.trim();
      if (!trimmed) {
        throw new StorageError('validation_error', 'Message content cannot be empty.');
      }
      this.db
        .prepare('UPDATE messages SET content_md = ? WHERE id = ?')
        .run(trimmed, messageId);
      return this.messages.getById(messageId)!;
    },

    delete: (messageId: string): boolean => {
      const existing = this.messages.getById(messageId);
      if (!existing) return false;
      if (existing.senderType !== 'user') {
        throw new StorageError('forbidden', 'Only user messages can be deleted.');
      }
      const info = this.db.prepare('DELETE FROM messages WHERE id = ?').run(messageId);
      return info.changes > 0;
    },

    deleteAfterSeq: (threadId: string, seq: number): number => {
      const info = this.db
        .prepare('DELETE FROM messages WHERE thread_id = ? AND seq > ?')
        .run(threadId, seq);
      return info.changes;
    },
  };

  // --- Executed Side Effects (Safe Rerun Guard) ---
  public readonly executedSideEffects = {
    record: (input: RecordSideEffectInput): ExecutedSideEffect => {
      const id = input.id ?? generateId('sfx');
      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO executed_side_effects (
            id, thread_id, run_id, message_seq, tool_name, risk_class, args_sha256, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.threadId,
          input.runId,
          Math.max(0, Math.floor(input.messageSeq)),
          input.toolName,
          input.riskClass,
          input.argsSha256,
          now,
        );
      const row = this.db
        .prepare('SELECT * FROM executed_side_effects WHERE id = ?')
        .get(id) as ExecutedSideEffectRow;
      return mapExecutedSideEffect(row);
    },

    listByThreadFromSeq: (threadId: string, fromSeq: number): ExecutedSideEffect[] => {
      const rows = this.db
        .prepare(
          `SELECT * FROM executed_side_effects
           WHERE thread_id = ? AND message_seq >= ?
           ORDER BY message_seq ASC, created_at ASC`,
        )
        .all(threadId, Math.max(0, Math.floor(fromSeq))) as ExecutedSideEffectRow[];
      return rows.map(mapExecutedSideEffect);
    },
  };

  // --- Universal Local FTS5 Search ---
  public readonly search = {
    messages: (options: SearchMessagesOptions): SearchResult[] => {
      const sanitized = sanitizeFts5Query(options.query);
      if (!sanitized) return [];

      const sender = options.sender === 'user' ? 'user' : 'all';
      const botId = options.botId && options.botId.trim() ? options.botId.trim() : null;
      const rawLimit = options.limit ?? 50;
      const limit = Math.min(200, Math.max(1, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 50));

      const rows = this.db
        .prepare(
          `SELECT
            m.id AS message_id,
            m.thread_id AS thread_id,
            t.title AS thread_title,
            b.id AS bot_id,
            b.name AS bot_name,
            b.avatar AS bot_avatar,
            m.sender_type AS sender_type,
            snippet(messages_fts, 0, '<mark>', '</mark>', '...', 24) AS snippet,
            m.created_at AS created_at
          FROM messages_fts
          JOIN messages m ON m.rowid = messages_fts.rowid
          JOIN threads t ON t.id = m.thread_id
          JOIN bots b ON b.id = COALESCE(t.primary_bot_id, m.sender_bot_id)
          WHERE messages_fts MATCH ?
            AND (? = 'all' OR m.sender_type = 'user')
            AND (? IS NULL OR b.id = ?)
          ORDER BY bm25(messages_fts), m.created_at DESC
          LIMIT ?`,
        )
        .all(sanitized, sender, botId, botId, limit) as SearchResultRow[];

      return rows.map(mapSearchResult);
    },
  };

  // --- Runs ---
  public readonly runs = {
    create: (input: CreateRunInput): Run => {
      const id = input.id ?? generateId('run');
      const status = input.status ?? 'queued';
      const tainted = input.tainted ? 1 : 0;
      const startedAt = status === 'running' ? new Date().toISOString() : null;
      this.db
        .prepare(
          `INSERT INTO runs (
            id, thread_id, bot_id, trigger_kind, status, tainted, model_id,
            step_count, prompt_tokens, completion_tokens, started_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?)`,
        )
        .run(
          id,
          input.threadId,
          input.botId,
          input.triggerKind,
          status,
          tainted,
          input.modelId,
          startedAt,
        );
      return this.runs.getById(id)!;
    },

    getById: (id: string): Run | null => {
      const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRow | undefined;
      return row ? mapRun(row) : null;
    },

    listByThread: (threadId: string): Run[] => {
      const rows = this.db
        .prepare('SELECT * FROM runs WHERE thread_id = ? ORDER BY rowid DESC')
        .all(threadId) as RunRow[];
      return rows.map(mapRun);
    },

    listActive: (): Run[] => {
      const rows = this.db
        .prepare(
          `SELECT * FROM runs WHERE status IN ('queued', 'running', 'waiting_approval', 'waiting_takeover')`,
        )
        .all() as RunRow[];
      return rows.map(mapRun);
    },

    updateStatus: (id: string, status: RunStatus, errorMessage?: string | null): Run | null => {
      const existing = this.runs.getById(id);
      if (!existing) return null;
      const now = new Date().toISOString();
      const startedAt =
        existing.startedAt ?? (status === 'running' ? now : null);
      const finishedAt =
        status === 'completed' || status === 'stopped' || status === 'failed'
          ? now
          : existing.finishedAt ?? null;

      this.db
        .prepare(
          `UPDATE runs SET status = ?, error_message = ?, started_at = ?, finished_at = ? WHERE id = ?`,
        )
        .run(
          status,
          errorMessage !== undefined ? errorMessage : (existing.errorMessage ?? null),
          startedAt,
          finishedAt,
          id,
        );
      return this.runs.getById(id);
    },

    markTainted: (id: string): void => {
      this.db.prepare('UPDATE runs SET tainted = 1 WHERE id = ?').run(id);
    },

    incrementStep: (id: string, promptTokens: number, completionTokens: number): void => {
      this.db
        .prepare(
          `UPDATE runs
           SET step_count = step_count + 1,
               prompt_tokens = prompt_tokens + ?,
               completion_tokens = completion_tokens + ?
           WHERE id = ?`,
        )
        .run(Math.max(0, promptTokens), Math.max(0, completionTokens), id);
    },
  };

  // --- Approvals ---
  public readonly approvals = {
    create: (input: CreateApprovalInput): Approval => {
      const id = input.id ?? generateId('apr');
      this.db
        .prepare(
          `INSERT INTO approvals (
            id, run_id, bot_id, call_id, risk_category, tool_name,
            args_json, args_sha256, summary_text, status, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        )
        .run(
          id,
          input.runId,
          input.botId,
          input.callId,
          input.riskCategory,
          input.toolName,
          input.argsJson,
          input.argsSha256,
          input.summaryText,
          input.expiresAt ?? null,
        );
      return this.approvals.getById(id)!;
    },

    getById: (id: string): Approval | null => {
      const row = this.db
        .prepare('SELECT * FROM approvals WHERE id = ?')
        .get(id) as ApprovalRow | undefined;
      return row ? mapApproval(row) : null;
    },

    listByRun: (runId: string): Approval[] => {
      const rows = this.db
        .prepare('SELECT * FROM approvals WHERE run_id = ? ORDER BY rowid ASC')
        .all(runId) as ApprovalRow[];
      return rows.map(mapApproval);
    },

    listPendingByBot: (botId: string): Approval[] => {
      const rows = this.db
        .prepare(`SELECT * FROM approvals WHERE bot_id = ? AND status = 'pending' ORDER BY rowid ASC`)
        .all(botId) as ApprovalRow[];
      return rows.map(mapApproval);
    },

    resolve: (
      id: string,
      status: Exclude<ApprovalStatus, 'pending'>,
      edited?: { argsJson: string; argsSha256: string },
    ): Approval | null => {
      const now = new Date().toISOString();
      if (edited) {
        this.db
          .prepare(
            `UPDATE approvals SET status = ?, args_json = ?, args_sha256 = ?, resolved_at = ? WHERE id = ? AND status = 'pending'`,
          )
          .run(status, edited.argsJson, edited.argsSha256, now, id);
      } else {
        this.db
          .prepare(
            `UPDATE approvals SET status = ?, resolved_at = ? WHERE id = ? AND status = 'pending'`,
          )
          .run(status, now, id);
      }
      return this.approvals.getById(id);
    },

    setExpiresAt: (id: string, expiresAt: string | null): Approval | null => {
      this.db
        .prepare(`UPDATE approvals SET expires_at = ? WHERE id = ? AND status = 'pending'`)
        .run(expiresAt, id);
      return this.approvals.getById(id);
    },

    listExpiredPending: (nowIso: string): Approval[] => {
      const rows = this.db
        .prepare(
          `SELECT * FROM approvals
           WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?
           ORDER BY expires_at ASC`,
        )
        .all(nowIso) as ApprovalRow[];
      return rows.map(mapApproval);
    },

    expire: (id: string, resolvedAtIso: string): Approval | null => {
      this.db
        .prepare(
          `UPDATE approvals SET status = 'expired', resolved_at = ? WHERE id = ? AND status = 'pending'`,
        )
        .run(resolvedAtIso, id);
      return this.approvals.getById(id);
    },
  };

  // --- Bot Memories (200-note cap, 500-char cap, <=1500-token ranked prompt selection) ---
  public readonly memories = {
    countByBot: (botId: string): number => {
      const row = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM bot_memories WHERE bot_id = ?')
        .get(botId) as { cnt: number };
      return row.cnt;
    },

    create: (input: CreateMemoryInput): BotMemory => {
      const trimmed = input.content.trim();
      if (!trimmed || trimmed.length > MAX_MEMORY_CHARS) {
        throw new StorageError(
          'validation_error',
          `Memory content must be 1..${MAX_MEMORY_CHARS} characters (got ${trimmed.length}).`,
        );
      }
      const count = this.memories.countByBot(input.botId);
      if (count >= MAX_MEMORIES_PER_BOT) {
        throw new StorageError(
          'memory_cap_exceeded',
          `Bot ${input.botId} has reached the maximum of ${MAX_MEMORIES_PER_BOT} memories.`,
        );
      }
      const now = input.createdAt ?? new Date().toISOString();
      const id = input.id ?? generateId('mem');
      this.db
        .prepare(
          `INSERT INTO bot_memories (
            id, bot_id, category, content, pinned, provenance, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.botId,
          input.category,
          trimmed,
          input.pinned ? 1 : 0,
          input.provenance,
          now,
          now,
        );
      return this.memories.getById(id)!;
    },

    getById: (id: string): BotMemory | null => {
      const row = this.db
        .prepare('SELECT * FROM bot_memories WHERE id = ?')
        .get(id) as BotMemoryRow | undefined;
      return row ? mapMemory(row) : null;
    },

    listByBot: (botId: string): BotMemory[] => {
      const rows = this.db
        .prepare(
          'SELECT * FROM bot_memories WHERE bot_id = ? ORDER BY pinned DESC, updated_at DESC',
        )
        .all(botId) as BotMemoryRow[];
      return rows.map(mapMemory);
    },

    update: (id: string, patch: UpdateMemoryInput): BotMemory | null => {
      const existing = this.memories.getById(id);
      if (!existing) return null;
      const nextContent =
        patch.content !== undefined ? patch.content.trim() : existing.content;
      if (!nextContent || nextContent.length > MAX_MEMORY_CHARS) {
        throw new StorageError(
          'validation_error',
          `Memory content must be 1..${MAX_MEMORY_CHARS} characters (got ${nextContent.length}).`,
        );
      }
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE bot_memories SET category = ?, content = ?, pinned = ?, updated_at = ? WHERE id = ?`,
        )
        .run(
          patch.category ?? existing.category,
          nextContent,
          (patch.pinned ?? existing.pinned) ? 1 : 0,
          now,
          id,
        );
      return this.memories.getById(id);
    },

    delete: (id: string): boolean => {
      const info = this.db.prepare('DELETE FROM bot_memories WHERE id = ?').run(id);
      return info.changes > 0;
    },

    /**
     * Rank bot memories by `pinned DESC`, keyword overlap with `queryText`, `updated_at DESC`,
     * and return as many as fit within `maxTokens` (default 1,500 tokens).
     */
    selectForPrompt: (
      botId: string,
      queryText: string,
      maxTokens = 1500,
    ): { memories: BotMemory[]; estimatedTokens: number } => {
      const all = this.memories.listByBot(botId);
      const queryTokens = tokenizeKeywords(queryText);

      const scored = all.map((mem) => {
        let overlap = 0;
        if (queryTokens.size > 0) {
          const memTokens = tokenizeKeywords(mem.content);
          for (const t of queryTokens) {
            if (memTokens.has(t)) overlap += 1;
          }
        }
        return { mem, overlap };
      });

      scored.sort((a, b) => {
        if (a.mem.pinned !== b.mem.pinned) return a.mem.pinned ? -1 : 1;
        if (a.overlap !== b.overlap) return b.overlap - a.overlap;
        return b.mem.updatedAt.localeCompare(a.mem.updatedAt);
      });

      const selected: BotMemory[] = [];
      let usedTokens = 0;
      for (const { mem } of scored) {
        const line = `- [${mem.category}] ${mem.content}`;
        const cost = estimateTokens(line);
        if (usedTokens + cost > maxTokens) {
          continue;
        }
        selected.push(mem);
        usedTokens += cost;
      }

      return { memories: selected, estimatedTokens: usedTokens };
    },
  };

  // --- Activity Events ---
  public readonly activityEvents = {
    append: (input: AppendActivityInput): ActivityEvent => {
      const id = input.id ?? generateId('act');
      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO activity_events (id, bot_id, run_id, kind, summary, detail_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.botId,
          input.runId ?? null,
          input.kind,
          input.summary,
          input.detailJson ?? null,
          now,
        );
      const row = this.db
        .prepare('SELECT * FROM activity_events WHERE id = ?')
        .get(id) as ActivityEventRow;
      return mapActivityEvent(row);
    },

    listByBot: (botId: string, limit = 100): ActivityEvent[] => {
      const rows = this.db
        .prepare(
          'SELECT * FROM activity_events WHERE bot_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
        )
        .all(botId, limit) as ActivityEventRow[];
      return rows.map(mapActivityEvent);
    },
  };

  // --- Usage Daily ---
  public readonly usageDaily = {
    recordDelta: (input: RecordUsageDeltaInput): void => {
      const dateUtc = input.dateUtc ?? new Date().toISOString().slice(0, 10);
      this.db
        .prepare(
          `INSERT INTO usage_daily (
            bot_id, date_utc, model_id, runs_count, tool_calls_count,
            prompt_tokens, completion_tokens, container_seconds
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(bot_id, date_utc, model_id) DO UPDATE SET
            runs_count = runs_count + excluded.runs_count,
            tool_calls_count = tool_calls_count + excluded.tool_calls_count,
            prompt_tokens = prompt_tokens + excluded.prompt_tokens,
            completion_tokens = completion_tokens + excluded.completion_tokens,
            container_seconds = container_seconds + excluded.container_seconds`,
        )
        .run(
          input.botId,
          dateUtc,
          input.modelId,
          Math.max(0, input.runsCount ?? 0),
          Math.max(0, input.toolCallsCount ?? 0),
          Math.max(0, input.promptTokens ?? 0),
          Math.max(0, input.completionTokens ?? 0),
          Math.max(0, input.containerSeconds ?? 0),
        );
    },

    listByBot: (botId: string): UsageDaily[] => {
      const rows = this.db
        .prepare('SELECT * FROM usage_daily WHERE bot_id = ? ORDER BY date_utc DESC')
        .all(botId) as UsageDailyRow[];
      return rows.map(mapUsageDaily);
    },
  };

  // --- Settings ---
  public readonly settings = {
    get: (key: string): Setting | null => {
      const row = this.db
        .prepare('SELECT key, value_json, updated_at FROM settings WHERE key = ?')
        .get(key) as { key: string; value_json: string; updated_at: string } | undefined;
      if (!row) return null;
      return { key: row.key, valueJson: row.value_json, updatedAt: row.updated_at };
    },

    set: (key: string, value: unknown): Setting => {
      const now = new Date().toISOString();
      const valueJson = JSON.stringify(value);
      this.db
        .prepare(
          `INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        )
        .run(key, valueJson, now);
      return { key, valueJson, updatedAt: now };
    },

    getBoolean: (key: string, defaultValue = false): boolean => {
      const setting = this.settings.get(key);
      if (!setting) return defaultValue;
      try {
        return JSON.parse(setting.valueJson) === true;
      } catch {
        return defaultValue;
      }
    },

    getString: (key: string, defaultValue: string): string => {
      const setting = this.settings.get(key);
      if (!setting) return defaultValue;
      try {
        const parsed: unknown = JSON.parse(setting.valueJson);
        return typeof parsed === 'string' && parsed.trim() ? parsed.trim() : defaultValue;
      } catch {
        return defaultValue;
      }
    },
  };

  // --- Routines ---
  public readonly routines = {
    upsert: (input: UpsertRoutineRecordInput): Routine => {
      const id = input.id ?? generateId('rtn');
      const existing = this.routines.getById(id);
      const createdAt = existing?.createdAt ?? input.createdAt ?? new Date().toISOString();
      const keepAwakeAc = input.keepAwakeAc ?? existing?.keepAwakeAc ?? false;
      const catchupLimitHours = input.catchupLimitHours ?? existing?.catchupLimitHours ?? 12;
      const enabled = input.enabled ?? existing?.enabled ?? true;
      const nextRunAt = input.nextRunAt !== undefined ? input.nextRunAt : (existing?.nextRunAt ?? null);
      const lastRunAt = input.lastRunAt !== undefined ? input.lastRunAt : (existing?.lastRunAt ?? null);

      this.db
        .prepare(
          `INSERT INTO routines (
            id, bot_id, name, prompt, trigger_type, schedule_json,
            keep_awake_ac, catchup_limit_hours, enabled, next_run_at, last_run_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            bot_id = excluded.bot_id,
            name = excluded.name,
            prompt = excluded.prompt,
            trigger_type = excluded.trigger_type,
            schedule_json = excluded.schedule_json,
            keep_awake_ac = excluded.keep_awake_ac,
            catchup_limit_hours = excluded.catchup_limit_hours,
            enabled = excluded.enabled,
            next_run_at = excluded.next_run_at,
            last_run_at = excluded.last_run_at`,
        )
        .run(
          id,
          input.botId,
          input.name,
          input.prompt,
          input.triggerType,
          input.scheduleJson,
          keepAwakeAc ? 1 : 0,
          Math.max(0, Math.floor(catchupLimitHours)),
          enabled ? 1 : 0,
          nextRunAt,
          lastRunAt,
          createdAt,
        );
      return this.routines.getById(id)!;
    },

    getById: (id: string): Routine | null => {
      const row = this.db
        .prepare('SELECT * FROM routines WHERE id = ?')
        .get(id) as RoutineRow | undefined;
      return row ? mapRoutine(row) : null;
    },

    listAll: (): Routine[] => {
      const rows = this.db
        .prepare('SELECT * FROM routines ORDER BY created_at ASC')
        .all() as RoutineRow[];
      return rows.map(mapRoutine);
    },

    listByBot: (botId: string): Routine[] => {
      const rows = this.db
        .prepare('SELECT * FROM routines WHERE bot_id = ? ORDER BY created_at ASC')
        .all(botId) as RoutineRow[];
      return rows.map(mapRoutine);
    },

    listEnabled: (): Routine[] => {
      const rows = this.db
        .prepare('SELECT * FROM routines WHERE enabled = 1 ORDER BY created_at ASC')
        .all() as RoutineRow[];
      return rows.map(mapRoutine);
    },

    setEnabled: (id: string, enabled: boolean, nextRunAt?: string | null): Routine | null => {
      const existing = this.routines.getById(id);
      if (!existing) return null;
      const resolvedNextRunAt = nextRunAt !== undefined ? nextRunAt : existing.nextRunAt ?? null;
      this.db
        .prepare('UPDATE routines SET enabled = ?, next_run_at = ? WHERE id = ?')
        .run(enabled ? 1 : 0, resolvedNextRunAt, id);
      return this.routines.getById(id);
    },

    updateScheduleState: (
      id: string,
      patch: { nextRunAt?: string | null; lastRunAt?: string | null },
    ): Routine | null => {
      const existing = this.routines.getById(id);
      if (!existing) return null;
      const nextRunAt = patch.nextRunAt !== undefined ? patch.nextRunAt : (existing.nextRunAt ?? null);
      const lastRunAt = patch.lastRunAt !== undefined ? patch.lastRunAt : (existing.lastRunAt ?? null);
      this.db
        .prepare('UPDATE routines SET next_run_at = ?, last_run_at = ? WHERE id = ?')
        .run(nextRunAt, lastRunAt, id);
      return this.routines.getById(id);
    },

    delete: (id: string): boolean => {
      const info = this.db.prepare('DELETE FROM routines WHERE id = ?').run(id);
      return info.changes > 0;
    },
  };

  // --- Routine Runs ---
  public readonly routineRuns = {
    create: (input: CreateRoutineRunInput): RoutineRun => {
      const id = input.id ?? generateId('rrun');
      const createdAt = input.createdAt ?? new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO routine_runs (id, routine_id, run_id, scheduled_for, outcome, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(id, input.routineId, input.runId ?? null, input.scheduledFor, input.outcome, createdAt);
      return this.routineRuns.getById(id)!;
    },

    getById: (id: string): RoutineRun | null => {
      const row = this.db
        .prepare('SELECT * FROM routine_runs WHERE id = ?')
        .get(id) as RoutineRunRow | undefined;
      return row ? mapRoutineRun(row) : null;
    },

    getByRunId: (runId: string): RoutineRun | null => {
      const row = this.db
        .prepare('SELECT * FROM routine_runs WHERE run_id = ?')
        .get(runId) as RoutineRunRow | undefined;
      return row ? mapRoutineRun(row) : null;
    },

    listByRoutine: (routineId: string, limit = 100): RoutineRun[] => {
      const rows = this.db
        .prepare(
          'SELECT * FROM routine_runs WHERE routine_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
        )
        .all(routineId, limit) as RoutineRunRow[];
      return rows.map(mapRoutineRun);
    },

    updateOutcome: (id: string, outcome: RoutineRunOutcome): RoutineRun | null => {
      this.db.prepare('UPDATE routine_runs SET outcome = ? WHERE id = ?').run(outcome, id);
      return this.routineRuns.getById(id);
    },

    updateOutcomeByRunId: (runId: string, outcome: RoutineRunOutcome): RoutineRun | null => {
      this.db.prepare('UPDATE routine_runs SET outcome = ? WHERE run_id = ?').run(outcome, runId);
      return this.routineRuns.getByRunId(runId);
    },
  };

  // --- Integrations ---
  public readonly integrations = {
    create: (input: CreateIntegrationInput): Integration => {
      const id = input.id ?? generateId('int');
      const now = new Date().toISOString();
      const configJson = input.configJson ?? '{}';
      this.db
        .prepare(
          `INSERT INTO integrations (
            id, kind, provider, name, config_json, secret_id, enabled, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.kind,
          input.provider,
          input.name,
          configJson,
          input.secretId ?? null,
          input.enabled ? 1 : 0,
          now,
        );
      return this.integrations.getById(id)!;
    },

    getById: (id: string): Integration | null => {
      const row = this.db
        .prepare('SELECT * FROM integrations WHERE id = ?')
        .get(id) as IntegrationRow | undefined;
      return row ? mapIntegration(row) : null;
    },

    listAll: (): Integration[] => {
      const rows = this.db
        .prepare('SELECT * FROM integrations ORDER BY created_at ASC')
        .all() as IntegrationRow[];
      return rows.map(mapIntegration);
    },

    listByProvider: (provider: IntegrationProvider): Integration[] => {
      const rows = this.db
        .prepare('SELECT * FROM integrations WHERE provider = ? ORDER BY created_at ASC')
        .all(provider) as IntegrationRow[];
      return rows.map(mapIntegration);
    },

    update: (id: string, patch: UpdateIntegrationInput): Integration | null => {
      const existing = this.integrations.getById(id);
      if (!existing) return null;
      this.db
        .prepare(
          `UPDATE integrations SET name = ?, config_json = ?, secret_id = ?, enabled = ? WHERE id = ?`,
        )
        .run(
          patch.name ?? existing.name,
          patch.configJson ?? existing.configJson,
          patch.secretId !== undefined ? patch.secretId : (existing.secretId ?? null),
          (patch.enabled ?? existing.enabled) ? 1 : 0,
          id,
        );
      return this.integrations.getById(id);
    },

    setEnabled: (id: string, enabled: boolean): Integration | null => {
      return this.integrations.update(id, { enabled });
    },

    delete: (id: string): boolean => {
      const info = this.db.prepare('DELETE FROM integrations WHERE id = ?').run(id);
      return info.changes > 0;
    },
  };

  // --- Bot Integrations (per-bot opt-in & tool allowlist) ---
  public readonly botIntegrations = {
    upsert: (input: UpsertBotIntegrationInput): BotIntegration => {
      const allowedToolsJson =
        input.allowedTools !== undefined
          ? input.allowedTools === null
            ? null
            : JSON.stringify(input.allowedTools)
          : (input.allowedToolsJson ?? null);
      this.db
        .prepare(
          `INSERT INTO bot_integrations (bot_id, integration_id, allowed_tools_json)
           VALUES (?, ?, ?)
           ON CONFLICT(bot_id, integration_id) DO UPDATE SET
             allowed_tools_json = excluded.allowed_tools_json`,
        )
        .run(input.botId, input.integrationId, allowedToolsJson);
      return this.botIntegrations.get(input.botId, input.integrationId)!;
    },

    get: (botId: string, integrationId: string): BotIntegration | null => {
      const row = this.db
        .prepare('SELECT * FROM bot_integrations WHERE bot_id = ? AND integration_id = ?')
        .get(botId, integrationId) as BotIntegrationRow | undefined;
      return row ? mapBotIntegration(row) : null;
    },

    listByBot: (botId: string): BotIntegration[] => {
      const rows = this.db
        .prepare('SELECT * FROM bot_integrations WHERE bot_id = ? ORDER BY integration_id ASC')
        .all(botId) as BotIntegrationRow[];
      return rows.map(mapBotIntegration);
    },

    listByIntegration: (integrationId: string): BotIntegration[] => {
      const rows = this.db
        .prepare('SELECT * FROM bot_integrations WHERE integration_id = ? ORDER BY bot_id ASC')
        .all(integrationId) as BotIntegrationRow[];
      return rows.map(mapBotIntegration);
    },

    remove: (botId: string, integrationId: string): boolean => {
      const info = this.db
        .prepare('DELETE FROM bot_integrations WHERE bot_id = ? AND integration_id = ?')
        .run(botId, integrationId);
      return info.changes > 0;
    },
  };

  // --- Bot Skills ---
  public readonly botSkills = {
    upsert: (input: UpsertBotSkillInput): BotSkill => {
      const existing = this.botSkills.get(input.botId, input.skillId);
      const enabled = input.enabled ?? existing?.enabled ?? true;
      const configJson =
        input.configJson !== undefined ? input.configJson : (existing?.configJson ?? null);
      this.db
        .prepare(
          `INSERT INTO bot_skills (bot_id, skill_id, enabled, config_json)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(bot_id, skill_id) DO UPDATE SET
             enabled = excluded.enabled,
             config_json = excluded.config_json`,
        )
        .run(input.botId, input.skillId, enabled ? 1 : 0, configJson);
      return this.botSkills.get(input.botId, input.skillId)!;
    },

    get: (botId: string, skillId: string): BotSkill | null => {
      const row = this.db
        .prepare('SELECT * FROM bot_skills WHERE bot_id = ? AND skill_id = ?')
        .get(botId, skillId) as BotSkillRow | undefined;
      return row ? mapBotSkill(row) : null;
    },

    listByBot: (botId: string): BotSkill[] => {
      const rows = this.db
        .prepare('SELECT * FROM bot_skills WHERE bot_id = ? ORDER BY skill_id ASC')
        .all(botId) as BotSkillRow[];
      return rows.map(mapBotSkill);
    },

    setEnabled: (botId: string, skillId: string, enabled: boolean): BotSkill | null => {
      const existing = this.botSkills.get(botId, skillId);
      if (!existing) return null;
      return this.botSkills.upsert({
        botId,
        skillId,
        enabled,
        configJson: existing.configJson ?? null,
      });
    },

    remove: (botId: string, skillId: string): boolean => {
      const info = this.db
        .prepare('DELETE FROM bot_skills WHERE bot_id = ? AND skill_id = ?')
        .run(botId, skillId);
      return info.changes > 0;
    },
  };

  // --- v1.3 Bot Superpowers ---
  public readonly superpowers = {
    listByBot: (botId: string): BotSuperpower[] => {
      const rows = this.db
        .prepare('SELECT * FROM bot_superpowers WHERE bot_id = ? ORDER BY power_id ASC')
        .all(botId) as BotSuperpowerRow[];
      return rows.map(mapBotSuperpower);
    },

    get: (botId: string, powerId: SuperpowerId): BotSuperpower | null => {
      const row = this.db
        .prepare('SELECT * FROM bot_superpowers WHERE bot_id = ? AND power_id = ?')
        .get(botId, powerId) as BotSuperpowerRow | undefined;
      return row ? mapBotSuperpower(row) : null;
    },

    getMode: (botId: string, powerId: SuperpowerId): SuperpowerMode => {
      const row = this.db
        .prepare('SELECT mode FROM bot_superpowers WHERE bot_id = ? AND power_id = ?')
        .get(botId, powerId) as { mode: SuperpowerMode } | undefined;
      return row?.mode ?? 'off';
    },

    setMode: (
      botId: string,
      powerId: SuperpowerId,
      mode: SuperpowerMode,
      configJson?: string | null,
    ): BotSuperpower => {
      const parsedPower = SuperpowerIdSchema.safeParse(powerId);
      if (!parsedPower.success) {
        throw new StorageError('validation_error', `Unknown superpower "${String(powerId)}".`);
      }
      const parsedMode = SuperpowerModeSchema.safeParse(mode);
      if (!parsedMode.success) {
        throw new StorageError('validation_error', `Invalid superpower mode "${String(mode)}".`);
      }
      if (parsedPower.data === 'delete_files' && parsedMode.data === 'allow') {
        throw new StorageError('validation_error', 'Delete files cannot exceed Ask first.');
      }
      const bot = this.bots.getById(botId);
      if (!bot) {
        throw new StorageError('not_found', `Bot ${botId} not found.`);
      }

      const existing = this.superpowers.get(botId, parsedPower.data);
      const nextConfig =
        configJson !== undefined ? configJson : (existing?.configJson ?? null);
      const now = new Date().toISOString();

      this.db
        .prepare(
          `INSERT INTO bot_superpowers (bot_id, power_id, mode, config_json, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(bot_id, power_id) DO UPDATE SET
             mode = excluded.mode,
             config_json = excluded.config_json,
             updated_at = excluded.updated_at`,
        )
        .run(botId, parsedPower.data, parsedMode.data, nextConfig, now);

      return this.superpowers.get(botId, parsedPower.data)!;
    },
  };

  // --- v1.3 Host Folder Grants ---
  public readonly folders = {
    listByBot: (botId: string): BotFolderGrant[] => {
      const rows = this.db
        .prepare('SELECT * FROM bot_folder_grants WHERE bot_id = ? ORDER BY created_at ASC, id ASC')
        .all(botId) as BotFolderGrantRow[];
      return rows.map(mapBotFolderGrant);
    },

    getById: (folderId: string): BotFolderGrant | null => {
      const row = this.db
        .prepare('SELECT * FROM bot_folder_grants WHERE id = ?')
        .get(folderId) as BotFolderGrantRow | undefined;
      return row ? mapBotFolderGrant(row) : null;
    },

    add: (botId: string, rawPath: string): BotFolderGrant => {
      const bot = this.bots.getById(botId);
      if (!bot) {
        throw new StorageError('not_found', `Bot ${botId} not found.`);
      }
      const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
      if (!trimmed || trimmed.includes('\0')) {
        throw new StorageError('validation_error', 'Folder path must be a non-empty string.');
      }
      if (
        trimmed.startsWith('\\\\') ||
        trimmed.startsWith('//') ||
        /^[a-zA-Z]:(?![\\/])/.test(trimmed) ||
        !path.isAbsolute(trimmed)
      ) {
        throw new StorageError(
          'validation_error',
          'Folder path must be an absolute local directory (UNC, device, and drive-relative paths are rejected).',
        );
      }

      let canonicalPath: string;
      try {
        const stat = fs.statSync(trimmed);
        if (!stat.isDirectory()) {
          throw new StorageError('validation_error', `Path "${trimmed}" is not a directory.`);
        }
        canonicalPath = fs.realpathSync(trimmed);
        const realStat = fs.statSync(canonicalPath);
        if (!realStat.isDirectory()) {
          throw new StorageError('validation_error', `Path "${trimmed}" is not a directory.`);
        }
      } catch (err) {
        if (err instanceof StorageError) throw err;
        throw new StorageError(
          'validation_error',
          `Folder "${trimmed}" does not exist or cannot be accessed.`,
        );
      }

      if (isForbiddenSystemFolder(canonicalPath)) {
        throw new StorageError(
          'validation_error',
          `OS system or drive root "${canonicalPath}" cannot be granted to a bot.`,
        );
      }

      const existing = this.db
        .prepare('SELECT * FROM bot_folder_grants WHERE bot_id = ? AND folder_path = ?')
        .get(botId, canonicalPath) as BotFolderGrantRow | undefined;
      if (existing) {
        return mapBotFolderGrant(existing);
      }

      const id = generateId('fld');
      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO bot_folder_grants (id, bot_id, folder_path, created_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(id, botId, canonicalPath, now);
      return this.folders.getById(id)!;
    },

    remove: (botId: string, folderId: string): boolean => {
      const info = this.db
        .prepare('DELETE FROM bot_folder_grants WHERE id = ? AND bot_id = ?')
        .run(folderId, botId);
      return info.changes > 0;
    },
  };

  // --- v1.3 Persistent Tool Invocations ---
  public readonly toolInvocations = {
    create: (input: CreateToolInvocationInput): ToolInvocation => {
      const id = input.id ?? generateId('tinv');
      const createdAt = input.createdAt ?? new Date().toISOString();
      const status = input.status ?? 'running';
      this.db
        .prepare(
          `INSERT INTO tool_invocations (
            id, call_id, run_id, thread_id, bot_id, tool_name, power_id, summary,
            status, detail_json, diff_text, checkpoint_id, citations_json, created_at, finished_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.callId,
          input.runId,
          input.threadId,
          input.botId,
          input.toolName,
          input.powerId,
          input.summary,
          status,
          input.detailJson ?? null,
          input.diffText ?? null,
          input.checkpointId ?? null,
          input.citationsJson ?? null,
          createdAt,
          input.finishedAt ?? null,
        );
      return this.toolInvocations.getById(id)!;
    },

    getById: (id: string): ToolInvocation | null => {
      const row = this.db
        .prepare('SELECT * FROM tool_invocations WHERE id = ?')
        .get(id) as ToolInvocationRow | undefined;
      return row ? mapToolInvocation(row) : null;
    },

    complete: (
      id: string,
      patch: CompleteToolInvocationInput,
    ): ToolInvocation | null => {
      const existing = this.toolInvocations.getById(id);
      if (!existing) return null;
      const finishedAt = patch.finishedAt ?? new Date().toISOString();
      this.db
        .prepare(
          `UPDATE tool_invocations
           SET status = ?,
               summary = ?,
               detail_json = ?,
               diff_text = ?,
               checkpoint_id = ?,
               citations_json = ?,
               finished_at = ?
           WHERE id = ?`,
        )
        .run(
          patch.status,
          patch.summary !== undefined ? patch.summary : existing.summary,
          patch.detailJson !== undefined ? patch.detailJson : existing.detailJson,
          patch.diffText !== undefined ? patch.diffText : existing.diffText,
          patch.checkpointId !== undefined ? patch.checkpointId : existing.checkpointId,
          patch.citationsJson !== undefined ? patch.citationsJson : existing.citationsJson,
          finishedAt,
          id,
        );
      return this.toolInvocations.getById(id);
    },

    listByThread: (threadId: string): ToolInvocation[] => {
      const rows = this.db
        .prepare('SELECT * FROM tool_invocations WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC')
        .all(threadId) as ToolInvocationRow[];
      return rows.map(mapToolInvocation);
    },

    listByRun: (runId: string): ToolInvocation[] => {
      const rows = this.db
        .prepare('SELECT * FROM tool_invocations WHERE run_id = ? ORDER BY created_at ASC, rowid ASC')
        .all(runId) as ToolInvocationRow[];
      return rows.map(mapToolInvocation);
    },
  };
}

export function createRepositories(db: Database.Database): StorageRepositories {
  return new StorageRepositories(db);
}
