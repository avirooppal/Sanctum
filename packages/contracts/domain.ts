import { z } from 'zod';

export const IsoTimestampSchema = z.string().min(1);

// --- Bots ---
export const ProviderIdSchema = z.enum(['ollama', 'lmstudio', 'openai-local', 'mock']);
export type ProviderId = z.infer<typeof ProviderIdSchema>;

export const AutonomyLevelSchema = z.enum([
  'ask_first',
  'auto_read_only',
  'auto_safe',
  'full_access',
]);
export type AutonomyLevel = z.infer<typeof AutonomyLevelSchema>;

export const BotStatusSchema = z.enum([
  'idle',
  'working',
  'needs_you',
  'failed',
  'offline',
]);
export type BotStatus = z.infer<typeof BotStatusSchema>;

export const ChatBackgroundKindSchema = z.enum(['none', 'preset', 'image']);
export type ChatBackgroundKind = z.infer<typeof ChatBackgroundKindSchema>;

export const ChatBackgroundSchema = z.object({
  kind: ChatBackgroundKindSchema,
  presetId: z.string().nullable().optional(),
  imageFilename: z.string().nullable().optional(),
  dim: z.number().min(0).max(80).default(0),
});
export type ChatBackground = z.infer<typeof ChatBackgroundSchema>;

export const BotSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  job: z.string(),
  instructions: z.string(),
  avatar: z.string().nullable().optional(),
  providerId: ProviderIdSchema,
  modelId: z.string().min(1),
  autonomyLevel: AutonomyLevelSchema,
  allowSendAsUser: z.boolean(),
  status: BotStatusSchema,
  computerEnabled: z.boolean(),
  backgroundJson: z.string().nullable().optional(),
  activeWorkspaceSlot: z.number().int().min(1).max(5).default(1),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type Bot = z.infer<typeof BotSchema>;

// --- Threads & Participants ---
export const ThreadKindSchema = z.enum(['direct', 'room']);
export type ThreadKind = z.infer<typeof ThreadKindSchema>;

export const ThreadSchema = z.object({
  id: z.string().min(1),
  kind: ThreadKindSchema,
  title: z.string().min(1),
  primaryBotId: z.string().nullable().optional(),
  tabOpen: z.boolean().default(true),
  tabOrder: z.number().int().nonnegative().default(0),
  workspaceSlot: z.number().int().min(1).max(5).nullable().default(null),
  isActiveTab: z.boolean().default(false),
  maxTurnsPerMsg: z.number().int().positive().default(8),
  maxPingPong: z.number().int().positive().default(2),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type Thread = z.infer<typeof ThreadSchema>;

export const ThreadParticipantSchema = z.object({
  threadId: z.string().min(1),
  botId: z.string().min(1),
});
export type ThreadParticipant = z.infer<typeof ThreadParticipantSchema>;

// --- Messages ---
export const SenderTypeSchema = z.enum(['user', 'bot', 'system']);
export type SenderType = z.infer<typeof SenderTypeSchema>;

export const MessageSchema = z.object({
  id: z.string().min(1),
  threadId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  runId: z.string().nullable().optional(),
  senderType: SenderTypeSchema,
  senderBotId: z.string().nullable().optional(),
  contentMd: z.string(),
  attachmentsJson: z.string().nullable().optional(),
  createdAt: IsoTimestampSchema,
});
export type Message = z.infer<typeof MessageSchema>;

// --- Runs ---
export const TriggerKindSchema = z.enum(['chat', 'routine', 'catchup', 'webhook', 'handoff']);
export type TriggerKind = z.infer<typeof TriggerKindSchema>;

export const RunStatusSchema = z.enum([
  'queued',
  'running',
  'waiting_approval',
  'waiting_takeover',
  'completed',
  'stopped',
  'failed',
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const RunSchema = z.object({
  id: z.string().min(1),
  threadId: z.string().min(1),
  botId: z.string().min(1),
  triggerKind: TriggerKindSchema,
  status: RunStatusSchema,
  tainted: z.boolean(),
  modelId: z.string().min(1),
  stepCount: z.number().int().nonnegative(),
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  errorMessage: z.string().nullable().optional(),
  startedAt: IsoTimestampSchema.nullable().optional(),
  finishedAt: IsoTimestampSchema.nullable().optional(),
});
export type Run = z.infer<typeof RunSchema>;

// --- Approvals ---
export const RiskCategorySchema = z.enum([
  'question',
  'signin',
  'send',
  'buy',
  'delete',
  'run',
  'publish',
  'permission',
  'memory',
]);
export type RiskCategory = z.infer<typeof RiskCategorySchema>;

export const ApprovalStatusSchema = z.enum([
  'pending',
  'approved',
  'edited_approved',
  'denied',
  'expired',
]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const ApprovalSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  botId: z.string().min(1),
  callId: z.string().min(1),
  riskCategory: RiskCategorySchema,
  toolName: z.string().min(1),
  argsJson: z.string(),
  argsSha256: z.string().min(1),
  summaryText: z.string().min(1),
  status: ApprovalStatusSchema,
  expiresAt: IsoTimestampSchema.nullable().optional(),
  resolvedAt: IsoTimestampSchema.nullable().optional(),
});
export type Approval = z.infer<typeof ApprovalSchema>;

// --- Bot Memories ---
export const MemoryCategorySchema = z.enum(['preference', 'person', 'fact']);
export type MemoryCategory = z.infer<typeof MemoryCategorySchema>;

export const MemoryProvenanceSchema = z.enum([
  'user',
  'bot_approved',
  'imported',
  'sanctum_migrated',
]);
export type MemoryProvenance = z.infer<typeof MemoryProvenanceSchema>;

export const MAX_MEMORY_CHARS = 500;
export const MAX_MEMORIES_PER_BOT = 200;

export const BotMemorySchema = z.object({
  id: z.string().min(1),
  botId: z.string().min(1),
  category: MemoryCategorySchema,
  content: z.string().min(1).max(MAX_MEMORY_CHARS),
  pinned: z.boolean(),
  provenance: MemoryProvenanceSchema,
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type BotMemory = z.infer<typeof BotMemorySchema>;

// --- Routines & Routine Runs ---
export const RoutineTriggerTypeSchema = z.enum([
  'once',
  'daily_weekdays',
  'interval_window',
  'cron',
  'app_event',
  'webhook',
]);
export type RoutineTriggerType = z.infer<typeof RoutineTriggerTypeSchema>;

export const RoutineSchema = z.object({
  id: z.string().min(1),
  botId: z.string().min(1),
  name: z.string().min(1),
  prompt: z.string().min(1),
  triggerType: RoutineTriggerTypeSchema,
  scheduleJson: z.string(),
  keepAwakeAc: z.boolean(),
  catchupLimitHours: z.number().int().nonnegative().default(12),
  enabled: z.boolean(),
  nextRunAt: IsoTimestampSchema.nullable().optional(),
  lastRunAt: IsoTimestampSchema.nullable().optional(),
  createdAt: IsoTimestampSchema,
});
export type Routine = z.infer<typeof RoutineSchema>;

export const RoutineRunOutcomeSchema = z.enum([
  'completed',
  'catchup_completed',
  'skipped_missed',
  'expired_unanswered',
  'failed',
  'stopped',
]);
export type RoutineRunOutcome = z.infer<typeof RoutineRunOutcomeSchema>;

export const RoutineRunSchema = z.object({
  id: z.string().min(1),
  routineId: z.string().min(1),
  runId: z.string().nullable().optional(),
  scheduledFor: IsoTimestampSchema,
  outcome: RoutineRunOutcomeSchema,
  createdAt: IsoTimestampSchema,
});
export type RoutineRun = z.infer<typeof RoutineRunSchema>;

// --- Secrets (Metadata Only; never exposes ciphertext or plaintext) ---
export const SecretKindSchema = z.enum([
  'login',
  'api_key',
  'app_password',
  'onepassword_ref',
]);
export type SecretKind = z.infer<typeof SecretKindSchema>;

export const SecretMetadataSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  kind: SecretKindSchema,
  originDomain: z.string().min(1),
  username: z.string().nullable().optional(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type SecretMetadata = z.infer<typeof SecretMetadataSchema>;

// --- Integrations ---
export const IntegrationKindSchema = z.enum(['builtin_app', 'mcp_stdio', 'mcp_url']);
export type IntegrationKind = z.infer<typeof IntegrationKindSchema>;

export const IntegrationProviderSchema = z.enum(['github', 'linear', 'gmail', 'mcp']);
export type IntegrationProvider = z.infer<typeof IntegrationProviderSchema>;

export const IntegrationSchema = z.object({
  id: z.string().min(1),
  kind: IntegrationKindSchema,
  provider: IntegrationProviderSchema,
  name: z.string().min(1),
  configJson: z.string(),
  secretId: z.string().nullable().optional(),
  enabled: z.boolean(),
  createdAt: IsoTimestampSchema,
});
export type Integration = z.infer<typeof IntegrationSchema>;

export const BotIntegrationSchema = z.object({
  botId: z.string().min(1),
  integrationId: z.string().min(1),
  allowedToolsJson: z.string().nullable().optional(),
});
export type BotIntegration = z.infer<typeof BotIntegrationSchema>;

// --- Activity Events & Usage ---
export const ActivityEventKindSchema = z.enum([
  'tool_call',
  'approval',
  'egress',
  'takeover',
  'routine',
  'global_stop',
  'error',
]);
export type ActivityEventKind = z.infer<typeof ActivityEventKindSchema>;

export const ActivityEventSchema = z.object({
  id: z.string().min(1),
  botId: z.string().min(1),
  runId: z.string().nullable().optional(),
  kind: ActivityEventKindSchema,
  summary: z.string().min(1),
  detailJson: z.string().nullable().optional(),
  createdAt: IsoTimestampSchema,
});
export type ActivityEvent = z.infer<typeof ActivityEventSchema>;

export const UsageDailySchema = z.object({
  botId: z.string().min(1),
  dateUtc: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  modelId: z.string().min(1),
  runsCount: z.number().int().nonnegative(),
  toolCallsCount: z.number().int().nonnegative(),
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  containerSeconds: z.number().int().nonnegative(),
});
export type UsageDaily = z.infer<typeof UsageDailySchema>;

// --- Bot Skills & Settings ---
export const BotSkillSchema = z.object({
  botId: z.string().min(1),
  skillId: z.string().min(1),
  enabled: z.boolean(),
  configJson: z.string().nullable().optional(),
});
export type BotSkill = z.infer<typeof BotSkillSchema>;

export const SettingSchema = z.object({
  key: z.string().min(1),
  valueJson: z.string(),
  updatedAt: IsoTimestampSchema,
});
export type Setting = z.infer<typeof SettingSchema>;

// --- Executed Side Effects (Safe Rerun Guard) ---
export const ExecutedSideEffectSchema = z.object({
  id: z.string().min(1),
  threadId: z.string().min(1),
  runId: z.string().min(1),
  messageSeq: z.number().int().nonnegative(),
  toolName: z.string().min(1),
  riskClass: z.string().min(1),
  argsSha256: z.string().min(1),
  createdAt: IsoTimestampSchema,
});
export type ExecutedSideEffect = z.infer<typeof ExecutedSideEffectSchema>;

// --- Universal Search & Bot Delete Preview ---
export const SearchResultSchema = z.object({
  messageId: z.string().min(1),
  threadId: z.string().min(1),
  threadTitle: z.string().min(1),
  botId: z.string().min(1),
  botName: z.string().min(1),
  botAvatar: z.string().nullable().optional(),
  senderType: SenderTypeSchema,
  snippet: z.string(),
  createdAt: IsoTimestampSchema,
});
export type SearchResult = z.infer<typeof SearchResultSchema>;

export const BotDeletePreviewSchema = z.object({
  botId: z.string().min(1),
  threadCount: z.number().int().nonnegative(),
  messageCount: z.number().int().nonnegative(),
  memoryCount: z.number().int().nonnegative(),
  routineCount: z.number().int().nonnegative(),
});
export type BotDeletePreview = z.infer<typeof BotDeletePreviewSchema>;

// --- v1.3 Bot Superpowers, Host Folder Grants & Tool Invocations ---
export const SUPERPOWER_IDS = [
  'read_files',
  'write_files',
  'delete_files',
  'run_commands',
  'web_search',
  'web_read',
  'browser_control',
  'documents',
  'memory',
  'routines',
  'apps_mcp',
] as const;

export const SuperpowerIdSchema = z.enum(SUPERPOWER_IDS);
export type SuperpowerId = z.infer<typeof SuperpowerIdSchema>;

export const SuperpowerModeSchema = z.enum(['off', 'ask', 'allow']);
export type SuperpowerMode = z.infer<typeof SuperpowerModeSchema>;

export const BotSuperpowerSchema = z.object({
  botId: z.string().min(1),
  powerId: SuperpowerIdSchema,
  mode: SuperpowerModeSchema,
  configJson: z.string().nullable().optional(),
  updatedAt: IsoTimestampSchema,
});
export type BotSuperpower = z.infer<typeof BotSuperpowerSchema>;

export const SuperpowerStatusSchema = z.object({
  powerId: SuperpowerIdSchema,
  mode: SuperpowerModeSchema,
  maxMode: z.enum(['ask', 'allow']),
  available: z.boolean(),
  unavailableReason: z.string().optional(),
  configJson: z.string().nullable().optional(),
});
export type SuperpowerStatus = z.infer<typeof SuperpowerStatusSchema>;

export const BotFolderGrantSchema = z.object({
  id: z.string().min(1),
  botId: z.string().min(1),
  folderPath: z.string().min(1),
  createdAt: IsoTimestampSchema,
});
export type BotFolderGrant = z.infer<typeof BotFolderGrantSchema>;

export const ToolInvocationStatusSchema = z.enum([
  'running',
  'completed',
  'failed',
  'denied',
  'stopped',
]);
export type ToolInvocationStatus = z.infer<typeof ToolInvocationStatusSchema>;

export const SourceCitationSchema = z.object({
  title: z.string().optional(),
  url: z.string().min(1),
  snippet: z.string().optional(),
});
export type SourceCitation = z.infer<typeof SourceCitationSchema>;

export const ToolInvocationSchema = z.object({
  id: z.string().min(1),
  callId: z.string().min(1),
  runId: z.string().min(1),
  threadId: z.string().min(1),
  botId: z.string().min(1),
  toolName: z.string().min(1),
  powerId: z.string().min(1),
  summary: z.string(),
  status: ToolInvocationStatusSchema,
  detailJson: z.string().nullable().optional(),
  diffText: z.string().nullable().optional(),
  checkpointId: z.string().nullable().optional(),
  citationsJson: z.string().nullable().optional(),
  createdAt: IsoTimestampSchema,
  finishedAt: IsoTimestampSchema.nullable().optional(),
});
export type ToolInvocation = z.infer<typeof ToolInvocationSchema>;

// --- v1.3.1 Auto-Managed Local Companions ---
export const COMPANION_NAMES = ['docker', 'searxng', 'firecrawl', 'bot_image'] as const;
export const CompanionNameSchema = z.enum(COMPANION_NAMES);
export type CompanionName = z.infer<typeof CompanionNameSchema>;

export const CompanionStateSchema = z.enum([
  'running',
  'starting',
  'stopped',
  'unavailable',
  'error',
]);
export type CompanionState = z.infer<typeof CompanionStateSchema>;

export const CompanionStatusSchema = z.object({
  name: CompanionNameSchema,
  status: CompanionStateSchema,
  detail: z.string().optional(),
  url: z.string().optional(),
});
export type CompanionStatus = z.infer<typeof CompanionStatusSchema>;
