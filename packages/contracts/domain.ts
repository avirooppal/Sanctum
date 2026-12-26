import { z } from 'zod';
import { RoleIdSchema, RoleSettingsSchema } from './roles.js';

export const IsoTimestampSchema = z.string().min(1);

// --- Bots ---
export const ProviderIdSchema = z.enum(['ollama', 'lmstudio', 'openai-local', 'mock']);
export type ProviderId = z.infer<typeof ProviderIdSchema>;

export const V14AutonomyLevelSchema = z.enum([
  'read_only',
  'ask_first',
  'auto_edits',
  'full_access',
]);
export type V14AutonomyLevel = z.infer<typeof V14AutonomyLevelSchema>;

export const AutonomyLevelSchema = z.enum([
  'read_only',
  'ask_first',
  'auto_edits',
  'full_access',
  'auto_read_only',
  'auto_safe',
]);
export type AutonomyLevel = z.infer<typeof AutonomyLevelSchema>;

export function normalizeAutonomyLevel(level: AutonomyLevel | string | undefined | null): V14AutonomyLevel {
  switch (level) {
    case 'read_only':
    case 'auto_read_only':
      return 'read_only';
    case 'ask_first':
      return 'ask_first';
    case 'auto_edits':
    case 'auto_safe':
      return 'auto_edits';
    case 'full_access':
      return 'full_access';
    default:
      return 'ask_first';
  }
}

export const WorkingFolderModeSchema = z.enum(['private', 'custom']);
export type WorkingFolderMode = z.infer<typeof WorkingFolderModeSchema>;

export const SendPolicySchema = z.enum(['never', 'ask_each_time', 'daily_limit']);
export type SendPolicy = z.infer<typeof SendPolicySchema>;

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

export const BotVoiceProviderSchema = z.enum(['none', 'browser', 'local_tts']);
export type BotVoiceProvider = z.infer<typeof BotVoiceProviderSchema>;

// --- v2.3 Memory Stack (Standard built-in notes or user-defined Custom stack) ---
export const MEMORY_LAYER_IDS = ['sanctum', 'custom'] as const;
export const MemoryLayerIdSchema = z.enum(MEMORY_LAYER_IDS);
export type MemoryLayerId = z.infer<typeof MemoryLayerIdSchema>;

export const CUSTOM_MEMORY_MODES = ['http_api', 'openai_proxy'] as const;
export const CustomMemoryModeSchema = z.enum(CUSTOM_MEMORY_MODES);
export type CustomMemoryMode = z.infer<typeof CustomMemoryModeSchema>;

export const MemoryLayerConfigSchema = z.object({
  includeSanctumNotes: z.boolean().default(false),
  customLabel: z.string().max(64).default('Custom memory'),
  customMode: CustomMemoryModeSchema.default('http_api'),
  baseUrl: z.string().max(300).default(''),
  healthEndpoint: z.string().max(200).default('/v1/health'),
  retrieveEndpoint: z.string().max(200).default('/v1/retrieve'),
  observeEndpoint: z.string().max(200).default('/v1/observe-turn'),
  consolidateEndpoint: z.string().max(200).default(''),
  exportEndpoint: z.string().max(200).default(''),
  clearEndpoint: z.string().max(200).default(''),
  authHeader: z.string().max(64).default('authorization'),
  authToken: z.string().max(512).default(''),
  publicModel: z.string().max(200).nullable().default(null),
  tokenBudget: z.number().int().min(64).max(8192).default(900),
  sessionHeader: z.string().max(64).default('x-session-id'),
  extraHeaders: z.record(z.string(), z.string()).default({}),
});
export type MemoryLayerConfig = z.infer<typeof MemoryLayerConfigSchema>;

export const DEFAULT_MEMORY_LAYER_CONFIG: MemoryLayerConfig = {
  includeSanctumNotes: false,
  customLabel: 'Custom memory',
  customMode: 'http_api',
  baseUrl: '',
  healthEndpoint: '/v1/health',
  retrieveEndpoint: '/v1/retrieve',
  observeEndpoint: '/v1/observe-turn',
  consolidateEndpoint: '',
  exportEndpoint: '',
  clearEndpoint: '',
  authHeader: 'authorization',
  authToken: '',
  publicModel: null,
  tokenBudget: 900,
  sessionHeader: 'x-session-id',
  extraHeaders: {},
};

export function parseMemoryLayerConfig(raw: string | null | undefined): MemoryLayerConfig {
  if (!raw) return { ...DEFAULT_MEMORY_LAYER_CONFIG };
  try {
    const parsed = JSON.parse(raw) as unknown;
    const res = MemoryLayerConfigSchema.safeParse(parsed);
    return res.success ? res.data : { ...DEFAULT_MEMORY_LAYER_CONFIG };
  } catch {
    return { ...DEFAULT_MEMORY_LAYER_CONFIG };
  }
}

export const MemoryLayerServiceStatusSchema = z.object({
  id: MemoryLayerIdSchema,
  label: z.string().min(1),
  available: z.boolean(),
  running: z.boolean(),
  installed: z.boolean().default(true),
  url: z.string().nullable().default(null),
  version: z.string().nullable().default(null),
  detail: z.string().nullable().default(null),
  models: z.array(z.string()).default([]),
  stats: z.record(z.string(), z.unknown()).default({}),
});
export type MemoryLayerServiceStatus = z.infer<typeof MemoryLayerServiceStatusSchema>;

export const MemoryConsolidationResultSchema = z.object({
  ok: z.boolean(),
  layer: MemoryLayerIdSchema,
  mode: z.string().default('default'),
  summary: z.string(),
  detail: z.record(z.string(), z.unknown()).default({}),
});
export type MemoryConsolidationResult = z.infer<typeof MemoryConsolidationResultSchema>;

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
  isChiefOfStaff: z.boolean().default(false),
  askBeforeContactingBots: z.boolean().default(true),
  workingFolderMode: WorkingFolderModeSchema.default('private'),
  workingFolderPath: z.string().nullable().default(null),
  sendPolicy: SendPolicySchema.default('ask_each_time'),
  sendDailyLimit: z.number().int().nonnegative().default(10),
  backupModelId: z.string().nullable().default(null),
  runtimeId: z.string().nullable().optional(),
  voiceEnabled: z.boolean().optional(),
  voiceProvider: BotVoiceProviderSchema.optional(),
  voiceId: z.string().nullable().optional(),
  voiceTtsUrl: z.string().nullable().optional(),
  voiceSttUrl: z.string().nullable().optional(),
  roleId: RoleIdSchema.optional(),
  roleVersion: z.number().int().nullable().optional(),
  roleSettings: RoleSettingsSchema.nullable().optional(),
  memoryLayer: MemoryLayerIdSchema.default('sanctum'),
  memoryLayerConfigJson: z.string().nullable().optional(),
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
  approvalLevelSnapshot: AutonomyLevelSchema.nullable().default(null),
  memoryLayerOverride: MemoryLayerIdSchema.nullable().default(null),
  rollingSummary: z.string().nullable().optional(),
  summaryUpToMsgId: z.string().nullable().optional(),
  summaryUpdatedAt: IsoTimestampSchema.nullable().optional(),
  summaryTainted: z.boolean().optional(),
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
  recalledContextJson: z.string().nullable().optional(),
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
  researchJobCount: z.number().int().nonnegative().default(0),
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
export const COMPANION_NAMES = [
  'docker',
  'searxng',
  'firecrawl',
  'bot_image',
] as const;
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

// --- v1.4 Settings, Allowlist, Daily Send, Skills, Chief of Staff ---
export const BotCommandAllowlistEntrySchema = z.object({
  id: z.string().min(1),
  botId: z.string().min(1),
  commandExact: z.string().min(1),
  createdAt: IsoTimestampSchema,
});
export type BotCommandAllowlistEntry = z.infer<typeof BotCommandAllowlistEntrySchema>;

export const BotSendUsageDailySchema = z.object({
  botId: z.string().min(1),
  dateUtc: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  usedCount: z.number().int().nonnegative(),
});
export type BotSendUsageDaily = z.infer<typeof BotSendUsageDailySchema>;

export const BotFirstAppUseSchema = z.object({
  botId: z.string().min(1),
  integrationId: z.string().min(1),
  approvedAt: IsoTimestampSchema,
});
export type BotFirstAppUse = z.infer<typeof BotFirstAppUseSchema>;

export const InstalledSkillSchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  sourceRepo: z.string().min(1),
  sourceCommit: z.string().min(1),
  licenseSpdx: z.string().nullable().optional(),
  osiApproved: z.boolean().default(false),
  skillMd: z.string(),
  scriptsJson: z.string().nullable().optional(),
  installedAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type InstalledSkill = z.infer<typeof InstalledSkillSchema>;

export const DelegatedTaskStatusSchema = z.enum([
  'queued',
  'running',
  'needs_approval',
  'completed',
  'failed',
  'stopped',
  'timed_out',
]);
export type DelegatedTaskStatus = z.infer<typeof DelegatedTaskStatusSchema>;

export const DelegatedTaskSchema = z.object({
  id: z.string().min(1),
  chiefBotId: z.string().min(1),
  chiefRunId: z.string().min(1),
  chiefThreadId: z.string().min(1),
  workerBotId: z.string().min(1),
  workerRunId: z.string().nullable().optional(),
  workerThreadId: z.string().nullable().optional(),
  taskPrompt: z.string().min(1),
  status: DelegatedTaskStatusSchema,
  resultSummary: z.string().nullable().optional(),
  createdAt: IsoTimestampSchema,
  finishedAt: IsoTimestampSchema.nullable().optional(),
});
export type DelegatedTask = z.infer<typeof DelegatedTaskSchema>;

export const NewBotDefaultsSchema = z.object({
  providerId: ProviderIdSchema.default('ollama'),
  modelId: z.string().min(1).default('qwen3:4b'),
  backupModelId: z.string().nullable().default(null),
  autonomyLevel: V14AutonomyLevelSchema.default('ask_first'),
  sendPolicy: SendPolicySchema.default('ask_each_time'),
  sendDailyLimit: z.number().int().nonnegative().default(10),
  workingFolderMode: WorkingFolderModeSchema.default('private'),
  workingFolderPath: z.string().nullable().default(null),
  askBeforeContactingBots: z.boolean().default(true),
  computerEnabled: z.boolean().default(true),
  memoryLayer: MemoryLayerIdSchema.default('sanctum'),
  memoryLayerConfig: MemoryLayerConfigSchema.optional(),
});
export type NewBotDefaults = z.infer<typeof NewBotDefaultsSchema>;

// --- v1.6 Universal Local Runtimes, Rooms, Pairing, SSH Tunnels & Interactive Choices ---
export const LocalRuntimeKindSchema = z.enum([
  'ollama',
  'lmstudio',
  'llamacpp',
  'vllm',
  'koboldcpp',
  'localai',
  'openai-compatible',
]);
export type LocalRuntimeKind = z.infer<typeof LocalRuntimeKindSchema>;

export const LocalRuntimeSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  kind: LocalRuntimeKindSchema,
  baseUrl: z.string().min(1),
  hasApiKey: z.boolean().default(false),
  enabled: z.boolean().default(true),
  isAutoDiscovered: z.boolean().default(false),
  defaultModelId: z.string().nullable().default(null),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type LocalRuntime = z.infer<typeof LocalRuntimeSchema>;

export const DiscoveredRuntimeModelSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  loaded: z.boolean().optional(),
  sizeBytes: z.number().nonnegative().optional(),
  parameterSize: z.string().optional(),
  quantization: z.string().optional(),
  family: z.string().optional(),
});
export type DiscoveredRuntimeModel = z.infer<typeof DiscoveredRuntimeModelSchema>;

export const DiscoveredRuntimeSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  kind: LocalRuntimeKindSchema,
  baseUrl: z.string().min(1),
  online: z.boolean(),
  latencyMs: z.number().nonnegative(),
  models: z.array(DiscoveredRuntimeModelSchema),
  loadedModels: z.array(z.string()),
  error: z.string().nullable().optional(),
});
export type DiscoveredRuntime = z.infer<typeof DiscoveredRuntimeSchema>;

export const PairingCodeInfoSchema = z.object({
  code: z.string().min(1),
  label: z.string().min(1),
  expiresAt: IsoTimestampSchema,
  createdAt: IsoTimestampSchema,
});
export type PairingCodeInfo = z.infer<typeof PairingCodeInfoSchema>;

export const PairedSessionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  createdAt: IsoTimestampSchema,
  expiresAt: IsoTimestampSchema,
  lastUsedAt: IsoTimestampSchema.nullable().default(null),
  revokedAt: IsoTimestampSchema.nullable().default(null),
});
export type PairedSession = z.infer<typeof PairedSessionSchema>;

export const SshTunnelConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  sshHost: z.string().min(1),
  sshPort: z.number().int().min(1).max(65535).default(22),
  sshUser: z.string().min(1),
  identityFile: z.string().nullable().default(null),
  remotePort: z.number().int().min(1).max(65535).default(8799),
  localPort: z.number().int().min(1024).max(65535).default(18799),
  autoConnect: z.boolean().default(false),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type SshTunnelConfig = z.infer<typeof SshTunnelConfigSchema>;

export const SshTunnelStateSchema = z.enum(['disconnected', 'connecting', 'connected', 'error']);
export type SshTunnelState = z.infer<typeof SshTunnelStateSchema>;

export const SshTunnelStatusSchema = z.object({
  id: z.string().min(1),
  state: SshTunnelStateSchema,
  pid: z.number().int().nullable().optional(),
  localUrl: z.string().min(1),
  remoteHealthy: z.boolean(),
  error: z.string().nullable().optional(),
  updatedAt: IsoTimestampSchema,
});
export type SshTunnelStatus = z.infer<typeof SshTunnelStatusSchema>;

export const RoomSummarySchema = ThreadSchema.extend({
  participantBotIds: z.array(z.string().min(1)),
  lastMessagePreview: z.string().nullable().optional(),
});
export type RoomSummary = z.infer<typeof RoomSummarySchema>;

export const AskUserChoicePayloadSchema = z.object({
  question: z.string().min(1),
  choices: z.array(z.string().min(1)).default([]),
  allowCustom: z.boolean().default(true),
});
export type AskUserChoicePayload = z.infer<typeof AskUserChoicePayloadSchema>;

// --- v2.1 Run Traces (prompt, reply, tool call, result, retries, duration) ---
export const RunTraceKindSchema = z.enum(['llm_turn', 'tool_call', 'retry']);
export type RunTraceKind = z.infer<typeof RunTraceKindSchema>;

export const RunTraceSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  botId: z.string().min(1),
  threadId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  kind: RunTraceKindSchema,
  stage: z.string().nullable().optional(),
  modelId: z.string().nullable().optional(),
  promptJson: z.string().nullable().optional(),
  replyText: z.string().nullable().optional(),
  thinkingText: z.string().nullable().optional(),
  toolName: z.string().nullable().optional(),
  toolArgsJson: z.string().nullable().optional(),
  toolResultText: z.string().nullable().optional(),
  retryCount: z.number().int().nonnegative().default(0),
  durationMs: z.number().int().nonnegative().default(0),
  ok: z.boolean().default(true),
  errorText: z.string().nullable().optional(),
  createdAt: IsoTimestampSchema,
});
export type RunTrace = z.infer<typeof RunTraceSchema>;

// --- v2.1 Shared User Profile & Persistent Task Progress ---
export const UserProfileEntrySchema = z.object({
  id: z.string().min(1),
  category: MemoryCategorySchema,
  content: z.string().min(1).max(MAX_MEMORY_CHARS),
  pinned: z.boolean().default(false),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type UserProfileEntry = z.infer<typeof UserProfileEntrySchema>;

export const TaskProgressStatusSchema = z.enum(['active', 'completed', 'needs_you']);
export type TaskProgressStatus = z.infer<typeof TaskProgressStatusSchema>;

export const TaskProgressSchema = z.object({
  id: z.string().min(1),
  threadId: z.string().min(1),
  botId: z.string().min(1),
  goal: z.string().min(1),
  completedSteps: z.array(z.string()),
  deadEnds: z.array(z.string()),
  status: TaskProgressStatusSchema,
  updatedAt: IsoTimestampSchema,
});
export type TaskProgress = z.infer<typeof TaskProgressSchema>;

// --- v2.1 Empirical Model Profiles (test-driven Basic / Standard / Advanced) ---
export const ModelProfileTierSchema = z.enum(['basic', 'standard', 'advanced']);
export type ModelProfileTier = z.infer<typeof ModelProfileTierSchema>;

export const ModelProfileSchema = z.object({
  providerId: ProviderIdSchema,
  modelId: z.string().min(1),
  contextLength: z.number().int().positive(),
  validJsonScore: z.number().min(0).max(1),
  toolChoiceScore: z.number().min(0).max(1),
  instructionScore: z.number().min(0).max(1),
  multiStepScore: z.number().min(0).max(1),
  tier: ModelProfileTierSchema,
  userOverrideTier: ModelProfileTierSchema.nullable().optional(),
  userOverrideContextLength: z.number().int().positive().nullable().optional(),
  testedAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type ModelProfile = z.infer<typeof ModelProfileSchema>;
