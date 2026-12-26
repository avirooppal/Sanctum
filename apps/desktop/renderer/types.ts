import type {
  ActivityEvent,
  AppLockConfigureRequest,
  AppLockStatus,
  Approval,
  AutonomyLevel,
  Bot,
  BotCommandAllowlistEntry,
  BotDeletePreview,
  BotIntegration,
  BotMemory,
  BotSkill,
  BotVoiceProvider,
  ChatBackground,
  ChatImageInput,
  CodeRunOptions,
  CodeSession,
  CompanionName,
  CompanionStatus,
  ComputerSession,
  ContextBreakdown,
  DiscoveredRuntime,
  GgufModelMetadata,
  HardwareTopology,
  InboxDigest,
  InboxDraft,
  InboxItem,
  InboxRunOptions,
  InstalledSkill,
  Integration,
  IntegrationKind,
  IntegrationProvider,
  LocalRuntime,
  LocalRuntimeKind,
  MemoryCategory,
  MemoryConsolidationResult,
  MemoryEntity,
  MemoryLayerConfig,
  MemoryLayerId,
  MemoryLayerServiceStatus,
  MemoryProvenance,
  MemoryRelation,
  Message,
  ModelFitEstimate,
  ModelInfo,
  NewBotDefaults,
  PairedSession,
  PairingCodeInfo,
  ProtocolEvent,
  ProviderId,
  ResearchClaim,
  ResearchJob,
  ResearchRunOptions,
  ResearchSource,
  ReviewFinding,
  ReviewFindingStatus,
  RoleId,
  RoleSettings,
  RunTrace,
  RoomSummary,
  Routine,
  RoutineTriggerType,
  Run,
  SearchResult,
  SecretKind,
  SecretMetadata,
  SendPolicy,
  SshTunnelConfig,
  SshTunnelStatus,
  Thread,
  ToolInvocation,
  UninstallPreview,
  UsageDaily,
  VoiceProfile,
  WorkingFolderMode,
} from '@sanctum/contracts';

export type ThemeMode = 'light' | 'dark';

export type BotAccentName =
  | 'cobalt'
  | 'berry'
  | 'violet'
  | 'emerald'
  | 'terracotta'
  | 'slate';

export const BOT_ACCENTS: ReadonlyArray<{
  readonly id: BotAccentName;
  readonly label: string;
  readonly hexLight: string;
  readonly hexDark: string;
}> = [
  { id: 'cobalt', label: 'Cobalt', hexLight: '#1967D2', hexDark: '#2563EB' },
  { id: 'berry', label: 'Berry', hexLight: '#BC1E6C', hexDark: '#C62473' },
  { id: 'violet', label: 'Violet', hexLight: '#6B35CE', hexDark: '#7C52D8' },
  { id: 'emerald', label: 'Emerald', hexLight: '#0F7652', hexDark: '#0F7652' },
  { id: 'terracotta', label: 'Terracotta', hexLight: '#C0481D', hexDark: '#C2410C' },
  { id: 'slate', label: 'Slate', hexLight: '#475569', hexDark: '#475569' },
];

export type BotAvatarId = 'cat-playing' | 'cat-sleeping' | 'golden-retriever' | 'toad' | 'koala';

export const BOT_AVATARS: ReadonlyArray<{
  readonly id: BotAvatarId;
  readonly label: string;
}> = [
  { id: 'cat-playing', label: 'Playful cat' },
  { id: 'cat-sleeping', label: 'Sleepy cat' },
  { id: 'golden-retriever', label: 'Golden retriever' },
  { id: 'toad', label: 'Toad' },
  { id: 'koala', label: 'Koala' },
];

export function encodeBotAvatar(accent: BotAccentName, avatarId: BotAvatarId): string {
  return `${accent}:${avatarId}`;
}

export function getBotAccent(bot: Pick<Bot, 'name' | 'avatar'>): BotAccentName {
  if (bot.avatar) {
    const [rawAccent] = bot.avatar.split(':');
    const match = BOT_ACCENTS.find((a) => a.id === rawAccent);
    if (match) return match.id;
  }
  const lower = bot.name.toLowerCase();
  if (lower === 'sanctum') return 'cobalt';
  let hash = 0;
  for (let i = 0; i < lower.length; i += 1) {
    hash = (hash * 31 + lower.charCodeAt(i)) >>> 0;
  }
  return BOT_ACCENTS[hash % BOT_ACCENTS.length]?.id ?? 'cobalt';
}

export function getBotAvatarId(bot: Pick<Bot, 'name' | 'avatar'>): BotAvatarId {
  if (bot.avatar) {
    const parts = bot.avatar.split(':');
    const candidate = parts.length > 1 ? parts[1] : parts[0];
    const match = BOT_AVATARS.find((a) => a.id === candidate);
    if (match) return match.id;
  }
  const lower = bot.name.toLowerCase();
  let hash = 0;
  for (let i = 0; i < lower.length; i += 1) {
    hash = (hash * 31 + lower.charCodeAt(i)) >>> 0;
  }
  return BOT_AVATARS[hash % BOT_AVATARS.length]?.id ?? 'cat-playing';
}

export function getBotAccentHex(accent: BotAccentName, theme: ThemeMode): string {
  const entry = BOT_ACCENTS.find((a) => a.id === accent) ?? BOT_ACCENTS[0]!;
  return theme === 'dark' ? entry.hexDark : entry.hexLight;
}

export interface DaemonIpcResponse<T = Record<string, unknown>> {
  readonly status: number;
  readonly ok: boolean;
  readonly data: T;
}

export interface EgressStatsSnapshot {
  readonly blockedCount: number;
  readonly allowedCount: number;
  readonly blockedUrls: ReadonlyArray<{
    readonly url: string;
    readonly resourceType: string;
    readonly timestamp: string;
  }>;
}

export interface OverlayStateSnapshot {
  readonly visible: boolean;
  readonly botId: string | null;
  readonly botName: string;
  readonly status: 'working' | 'needs_you' | 'idle';
  readonly text: string;
}

export interface GlobalStopResult {
  readonly ok: boolean;
  readonly stoppedRunIds: string[];
  readonly elapsedMs: number;
}

export interface CreateBotInput {
  readonly memoryLayer?: MemoryLayerId;
  readonly memoryLayerConfigJson?: string | null;
  readonly name: string;
  readonly job?: string;
  readonly instructions?: string;
  readonly avatar?: string | null;
  readonly providerId: ProviderId;
  readonly modelId: string;
  readonly autonomyLevel?: AutonomyLevel;
  readonly allowSendAsUser?: boolean;
  readonly computerEnabled?: boolean;
  readonly backupModelId?: string | null;
  readonly runtimeId?: string | null;
  readonly voiceEnabled?: boolean;
  readonly voiceProvider?: BotVoiceProvider;
  readonly voiceId?: string | null;
  readonly voiceTtsUrl?: string | null;
  readonly voiceSttUrl?: string | null;
  readonly roleId?: RoleId;
  readonly roleSettings?: RoleSettings | null;
  readonly workingFolderMode?: WorkingFolderMode;
  readonly workingFolderPath?: string | null;
}

export interface SkillScriptFile {
  readonly path: string;
  readonly content: string;
}

export interface SkillPreviewPayload {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly sourceRepo: string;
  readonly sourceCommit: string;
  readonly licenseSpdx: string | null;
  readonly osiApproved: boolean;
  readonly licenseWarning: string | null;
  readonly skillMd: string;
  readonly scripts: readonly SkillScriptFile[];
}

export interface SkillDirectoryItemPayload {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly sourceRepo: string;
  readonly installs?: number;
}

export interface SkillUpdateCheckPayload {
  readonly skillId: string;
  readonly hasUpdate: boolean;
  readonly currentCommit: string;
  readonly latestCommit: string;
  readonly diffText: string;
  readonly preview: SkillPreviewPayload;
}

export interface TransferBotDataResult {
  readonly sourceBotId: string;
  readonly targetBotId: string;
  readonly movedThreads: number;
  readonly movedMemories: number;
  readonly droppedMemories: number;
  readonly copiedFiles: number;
}

export interface ComputerStatusPayload {
  readonly available?: boolean;
  readonly session?: ComputerSession | null;
  readonly status?: 'running' | 'paused_for_human' | 'stopped';
  readonly message?: string;
}

export interface CreateRoutineInput {
  readonly botId: string;
  readonly name: string;
  readonly prompt: string;
  readonly triggerType: RoutineTriggerType;
  readonly schedule?: Record<string, unknown>;
  readonly scheduleJson?: string;
  readonly keepAwakeAc?: boolean;
  readonly catchupLimitHours?: number;
  readonly enabled?: boolean;
}

export interface UpdateRoutineInput {
  readonly name?: string;
  readonly prompt?: string;
  readonly triggerType?: RoutineTriggerType;
  readonly schedule?: Record<string, unknown>;
  readonly scheduleJson?: string;
  readonly keepAwakeAc?: boolean;
  readonly catchupLimitHours?: number;
  readonly enabled?: boolean;
}

export interface CreateMemoryInput {
  readonly category: MemoryCategory;
  readonly content: string;
  readonly pinned?: boolean;
  readonly provenance?: MemoryProvenance;
}

export interface UpdateMemoryInput {
  readonly category?: MemoryCategory;
  readonly content?: string;
  readonly pinned?: boolean;
}

export interface HardwareInfoPayload {
  readonly cpuCores: number;
  readonly totalRamGb: number;
  readonly freeRamGb: number;
  readonly recommendedTier: 'minimum' | 'recommended';
  readonly recommendedModel: string;
  readonly containerRuntimeAvailable: boolean;
  readonly platform: string;
  readonly arch: string;
}

export interface CreateSecretInput {
  readonly label: string;
  readonly kind: SecretKind;
  readonly originDomain: string;
  readonly username?: string | null;
  readonly value: string;
}

export interface CreateIntegrationInput {
  readonly kind: IntegrationKind;
  readonly provider: IntegrationProvider;
  readonly name: string;
  readonly config?: Record<string, unknown>;
  readonly configJson?: string;
  readonly secretId?: string | null;
  readonly enabled?: boolean;
}

export interface SetBotIntegrationInput {
  readonly enabled: boolean;
  readonly allowedTools?: string[] | null;
}

export type MoveInSource = 'chatgpt' | 'claude';

export interface MoveInMemoryItem {
  readonly category: MemoryCategory;
  readonly content: string;
}

export interface MoveInPreviewPayload {
  readonly source: MoveInSource;
  readonly name: string;
  readonly job: string;
  readonly instructions: string;
  readonly memories: MoveInMemoryItem[];
  readonly warnings: string[];
}

export interface CommitImportInput {
  readonly preview?: MoveInPreviewPayload;
  readonly rawText?: string;
  readonly source?: MoveInSource;
  readonly providerId?: ProviderId;
  readonly modelId?: string;
  readonly avatar?: string | null;
}

export interface ExportBackupInput {
  readonly outputPath: string;
  readonly password: string;
  readonly includeSecrets?: boolean;
  readonly dataDir?: string;
}

export interface RestoreBackupInput {
  readonly backupPath: string;
  readonly targetDataDir?: string;
  readonly password: string;
  readonly overwrite?: boolean;
}

export interface MigrateSanctumInput {
  readonly sourceDir: string;
  readonly targetDataDir?: string;
  readonly providerId?: ProviderId;
  readonly modelId?: string;
}

export interface UpdateCheckResult {
  readonly currentVersion: string;
  readonly latestVersion?: string;
  readonly updateAvailable: boolean;
  readonly checkedAt: string;
  readonly mode: 'offline' | 'manual_verified';
  readonly message: string;
}

export type SettingsTabId =
  | 'runtimes'
  | 'apps'
  | 'bots'
  | 'memory'
  | 'appearance'
  | 'secrets'
  | 'remote'
  | 'move_in'
  | 'backup'
  | 'privacy';

export interface UpdateThreadInput {
  readonly title?: string;
  readonly tabOpen?: boolean;
  readonly tabOrder?: number;
  readonly workspaceSlot?: number | null;
  readonly isActiveTab?: boolean;
}

export interface SearchMessagesInput {
  readonly query: string;
  readonly sender?: 'all' | 'user';
  readonly botId?: string | null;
  readonly limit?: number;
}

export interface SanctumBridgeApi {
  readonly getConfig: () => Promise<{
    protocolVersion: string;
    testMode: boolean;
    connected: boolean;
  }>;
  readonly getEgressStats: () => Promise<EgressStatsSnapshot>;
  readonly getHealth: () => Promise<DaemonIpcResponse<{ ok?: boolean; offlineMode?: boolean }>>;
  readonly getHardwareInfo: () => Promise<
    DaemonIpcResponse<HardwareInfoPayload & { message?: string }>
  >;
  readonly setOfflineMode: (
    enabled: boolean,
  ) => Promise<DaemonIpcResponse<{ ok?: boolean; offlineMode?: boolean; message?: string }>>;
  readonly listSecrets: () => Promise<
    DaemonIpcResponse<{ secrets?: SecretMetadata[]; message?: string }>
  >;
  readonly createSecret: (
    payload: CreateSecretInput,
  ) => Promise<DaemonIpcResponse<{ secret?: SecretMetadata; message?: string }>>;
  readonly deleteSecret: (
    secretId: string,
  ) => Promise<DaemonIpcResponse<{ ok?: boolean; message?: string }>>;
  readonly grantSecret: (
    botId: string,
    secretId: string,
  ) => Promise<DaemonIpcResponse<{ ok?: boolean; message?: string }>>;
  readonly revokeSecret: (
    botId: string,
    secretId: string,
  ) => Promise<DaemonIpcResponse<{ ok?: boolean; message?: string }>>;
  readonly listIntegrations: (botId?: string) => Promise<
    DaemonIpcResponse<{
      integrations?: Integration[];
      botIntegrations?: BotIntegration[];
      message?: string;
    }>
  >;
  readonly createIntegration: (
    payload: CreateIntegrationInput,
  ) => Promise<DaemonIpcResponse<{ integration?: Integration; message?: string }>>;
  readonly deleteIntegration: (
    integrationId: string,
  ) => Promise<DaemonIpcResponse<{ ok?: boolean; message?: string }>>;
  readonly testIntegration: (
    integrationId: string,
  ) => Promise<
    DaemonIpcResponse<{
      ok?: boolean;
      tools?: Array<{ name: string; description?: string }>;
      hasSecret?: boolean;
      error?: string;
      message?: string;
    }>
  >;
  readonly setBotIntegration: (
    botId: string,
    integrationId: string,
    payload: SetBotIntegrationInput,
  ) => Promise<
    DaemonIpcResponse<{
      botIntegration?: BotIntegration;
      enabled?: boolean;
      ok?: boolean;
      message?: string;
    }>
  >;
  readonly previewImport: (
    rawText: string,
    source?: MoveInSource,
  ) => Promise<
    DaemonIpcResponse<{
      preview?: MoveInPreviewPayload;
      exportPrompt?: string;
      message?: string;
    }>
  >;
  readonly commitImport: (
    payload: CommitImportInput,
  ) => Promise<
    DaemonIpcResponse<{
      bot?: Bot;
      memories?: BotMemory[];
      skippedMemories?: number;
      message?: string;
    }>
  >;
  readonly exportBackup: (
    payload: ExportBackupInput,
  ) => Promise<
    DaemonIpcResponse<{
      outputPath?: string;
      fileCount?: number;
      totalBytes?: number;
      includeSecrets?: boolean;
      message?: string;
    }>
  >;
  readonly restoreBackup: (
    payload: RestoreBackupInput,
  ) => Promise<
    DaemonIpcResponse<{
      targetDataDir?: string;
      restoredFiles?: string[];
      includeSecrets?: boolean;
      message?: string;
    }>
  >;
  readonly migrateSanctum: (
    payload: MigrateSanctumInput,
  ) => Promise<
    DaemonIpcResponse<{
      bot?: Bot;
      migratedThreads?: number;
      migratedMessages?: number;
      migratedMemories?: number;
      migratedVaultFiles?: string[];
      warnings?: string[];
      message?: string;
    }>
  >;
  readonly checkForUpdates: () => Promise<DaemonIpcResponse<UpdateCheckResult>>;
  readonly eraseAllData: (
    confirm: string,
  ) => Promise<
    DaemonIpcResponse<{
      ok?: boolean;
      erasedAt?: string;
      clearedTables?: number;
      removedPaths?: string[];
      message?: string;
    }>
  >;
  readonly getUninstallPreview: () => Promise<
    DaemonIpcResponse<{
      preview?: UninstallPreview;
      message?: string;
    }>
  >;
  readonly uninstallEverything: (
    confirm: string,
  ) => Promise<
    DaemonIpcResponse<{
      launched?: boolean;
      mode?: string;
      error?: string;
      message?: string;
    }>
  >;
  readonly getCortexStatus: () => Promise<
    DaemonIpcResponse<{
      topology?: HardwareTopology | null;
      models?: Array<{
        id: string;
        filePath: string;
        owner: 'sanctum' | 'user';
        sizeBytes: number;
        metadata: GgufModelMetadata;
      }>;
      kvCache?: { pageCount: number; totalBytes: number; maxBytes: number; hits: number; misses: number };
      offlineMode?: boolean;
      message?: string;
    }>
  >;
  readonly inspectGgufModel: (
    filePath: string,
  ) => Promise<
    DaemonIpcResponse<{
      metadata?: GgufModelMetadata;
      fit?: ModelFitEstimate;
      topology?: HardwareTopology;
      message?: string;
    }>
  >;
  readonly linkGgufModel: (payload: {
    id: string;
    filePath: string;
  }) => Promise<
    DaemonIpcResponse<{
      model?: {
        id: string;
        filePath: string;
        owner: 'sanctum' | 'user';
        sizeBytes: number;
        metadata: GgufModelMetadata;
      };
      message?: string;
    }>
  >;
  readonly removeGgufModel: (
    id: string,
  ) => Promise<DaemonIpcResponse<{ removed?: boolean; deletedFromDisk?: boolean; message?: string }>>;
  readonly pickGgufFile: () => Promise<{ canceled: boolean; filePath: string | null }>;
  readonly listBots: () => Promise<DaemonIpcResponse<{ bots?: Bot[] }>>;
  readonly createBot: (
    input: CreateBotInput,
  ) => Promise<DaemonIpcResponse<{ bot?: Bot; message?: string }>>;
  readonly updateBot: (
    botId: string,
    patch: Partial<CreateBotInput>,
  ) => Promise<DaemonIpcResponse<{ bot?: Bot; message?: string }>>;
  readonly deleteBot: (botId: string) => Promise<DaemonIpcResponse<{ ok?: boolean }>>;
  readonly getBotDeletePreview: (
    botId: string,
  ) => Promise<DaemonIpcResponse<{ preview?: BotDeletePreview; message?: string }>>;
  readonly transferBotData: (
    sourceBotId: string,
    targetBotId: string,
  ) => Promise<DaemonIpcResponse<TransferBotDataResult & { message?: string }>>;
  readonly setActiveWorkspaceSlot: (
    botId: string,
    activeSlot: number,
  ) => Promise<DaemonIpcResponse<{ bot?: Bot; message?: string }>>;
  readonly assignThreadToWorkspaceSlot: (
    botId: string,
    threadId: string,
    slot: number,
    displaceToHistory?: boolean,
  ) => Promise<
    DaemonIpcResponse<{
      thread?: Thread;
      displacedThread?: Thread | null;
      code?: string;
      message?: string;
    }>
  >;
  readonly setWindowTheme: (theme: ThemeMode) => Promise<{ ok: boolean }>;
  readonly listThreads: (botId?: string) => Promise<DaemonIpcResponse<{ threads?: Thread[] }>>;
  readonly createThread: (input: {
    title: string;
    primaryBotId: string | null;
    kind?: 'direct' | 'room';
    tabOpen?: boolean;
    tabOrder?: number;
    workspaceSlot?: number | null;
    isActiveTab?: boolean;
  }) => Promise<DaemonIpcResponse<{ thread?: Thread }>>;
  readonly updateThread: (
    threadId: string,
    patch: UpdateThreadInput,
  ) => Promise<DaemonIpcResponse<{ thread?: Thread; message?: string }>>;
  readonly reorderThreads: (
    botId: string,
    orderedThreadIds: string[],
  ) => Promise<DaemonIpcResponse<{ threads?: Thread[]; message?: string }>>;
  readonly deleteThread: (
    threadId: string,
  ) => Promise<DaemonIpcResponse<{ ok?: boolean; message?: string }>>;
  readonly listMessages: (
    threadId: string,
    afterSeq?: number,
  ) => Promise<DaemonIpcResponse<{ messages?: Message[] }>>;
  readonly listToolInvocations: (
    threadId: string,
  ) => Promise<DaemonIpcResponse<{ invocations?: ToolInvocation[]; message?: string }>>;
  readonly rewindCheckpoint: (
    botId: string,
    checkpointId: string,
  ) => Promise<
    DaemonIpcResponse<{
      result?: { checkpointId: string; restoredPath: string; deletedNewFile: boolean };
      message?: string;
    }>
  >;
  readonly openExternalSafe: (
    url: string,
  ) => Promise<{ ok: boolean; opened: boolean; url?: string; message?: string }>;
  readonly sendMessage: (
    threadId: string,
    contentMd: string,
    idempotencyKey?: string,
    roleOptions?: {
      research?: ResearchRunOptions;
      inbox?: InboxRunOptions;
      coding?: CodeRunOptions;
    },
  ) => Promise<DaemonIpcResponse<{ message?: Message; run?: Run; deduplicated?: boolean }>>;
  readonly listResearchJobs?: (botId: string) => Promise<DaemonIpcResponse<{ jobs?: ResearchJob[] }>>;
  readonly getResearchJob?: (jobId: string) => Promise<
    DaemonIpcResponse<{
      job?: ResearchJob;
      sources?: ResearchSource[];
      claims?: ResearchClaim[];
      reportMarkdown?: string | null;
    }>
  >;
  readonly listInboxDigests?: (botId: string) => Promise<DaemonIpcResponse<{ digests?: InboxDigest[] }>>;
  readonly getInboxDigest?: (
    botId: string,
    digestId: string,
  ) => Promise<DaemonIpcResponse<{ digest?: InboxDigest; items?: InboxItem[]; drafts?: InboxDraft[] }>>;
  readonly getInboxVoiceProfile?: (
    botId: string,
  ) => Promise<DaemonIpcResponse<{ profile?: VoiceProfile | null }>>;
  readonly buildInboxVoiceProfile?: (
    botId: string,
    includeInBackup?: boolean,
  ) => Promise<DaemonIpcResponse<{ profile?: VoiceProfile; message?: string }>>;
  readonly deleteInboxVoiceProfile?: (
    botId: string,
  ) => Promise<DaemonIpcResponse<{ deleted?: boolean }>>;
  readonly createDefaultInboxRoutine?: (
    botId: string,
  ) => Promise<DaemonIpcResponse<{ routine?: Routine; message?: string }>>;
  readonly listCodeSessions?: (botId: string) => Promise<DaemonIpcResponse<{ sessions?: CodeSession[] }>>;
  readonly getCodeSession?: (
    botId: string,
    sessionId: string,
  ) => Promise<DaemonIpcResponse<{ session?: CodeSession; findings?: ReviewFinding[] }>>;
  readonly updateCodeFindingStatus?: (
    botId: string,
    findingId: string,
    status: ReviewFindingStatus,
  ) => Promise<DaemonIpcResponse<{ finding?: ReviewFinding }>>;
  readonly editUserMessage: (
    threadId: string,
    messageId: string,
    contentMd: string,
  ) => Promise<DaemonIpcResponse<{ message?: Message; messageText?: string }>>;
  readonly deleteUserMessage: (
    threadId: string,
    messageId: string,
  ) => Promise<DaemonIpcResponse<{ ok?: boolean; message?: string }>>;
  readonly rerunFromMessage: (
    threadId: string,
    messageId: string,
    contentMd?: string,
  ) => Promise<
    DaemonIpcResponse<{
      message?: Message;
      run?: Run;
      deletedMessages?: number;
      priorSideEffectsCount?: number;
    }>
  >;
  readonly getGlobalBackground: () => Promise<
    DaemonIpcResponse<{ background?: ChatBackground; message?: string }>
  >;
  readonly setGlobalBackground: (
    background: ChatBackground,
  ) => Promise<DaemonIpcResponse<{ background?: ChatBackground; message?: string }>>;
  readonly setBotBackground: (
    botId: string,
    background: ChatBackground | null,
  ) => Promise<
    DaemonIpcResponse<{ bot?: Bot; background?: ChatBackground | null; message?: string }>
  >;
  readonly uploadBackgroundImage: (
    filename: string,
    dataBase64: string,
  ) => Promise<
    DaemonIpcResponse<{
      filename?: string;
      mimeType?: string;
      bytes?: number;
      message?: string;
    }>
  >;
  readonly getBackgroundImageUrl: (
    filename: string,
  ) => Promise<DaemonIpcResponse<{ dataUrl?: string; mimeType?: string; message?: string }>>;
  readonly searchMessages: (
    params: SearchMessagesInput,
  ) => Promise<DaemonIpcResponse<{ results?: SearchResult[]; message?: string }>>;
  readonly subscribeThread: (threadId: string, afterSeq?: number) => Promise<{ ok: boolean }>;
  readonly unsubscribeThread: (threadId: string) => Promise<{ ok: boolean }>;
  readonly listApprovals: (botId: string) => Promise<DaemonIpcResponse<{ approvals?: Approval[] }>>;
  readonly resolveApproval: (
    approvalId: string,
    decision: 'approved' | 'edited_approved' | 'denied' | 'expired',
    editedArgs?: Record<string, unknown>,
  ) => Promise<DaemonIpcResponse<{ approval?: Approval; message?: string }>>;
  readonly stopRun: (runId: string) => Promise<DaemonIpcResponse<{ ok?: boolean }>>;
  readonly stopAll: () => Promise<GlobalStopResult>;
  readonly listModels: () => Promise<DaemonIpcResponse<{ models?: ModelInfo[]; message?: string }>>;
  readonly getComputerStatus: (botId: string) => Promise<DaemonIpcResponse<ComputerStatusPayload>>;
  readonly startComputer: (
    botId: string,
  ) => Promise<DaemonIpcResponse<{ session?: ComputerSession; message?: string }>>;
  readonly takeoverComputer: (
    botId: string,
  ) => Promise<DaemonIpcResponse<{ ok?: boolean; status?: 'paused_for_human'; message?: string }>>;
  readonly handbackComputer: (
    botId: string,
  ) => Promise<DaemonIpcResponse<{ ok?: boolean; status?: 'running'; message?: string }>>;
  readonly stopComputer: (
    botId: string,
  ) => Promise<DaemonIpcResponse<{ ok?: boolean; status?: 'stopped'; message?: string }>>;
  readonly listRoutines: (
    botId: string,
  ) => Promise<DaemonIpcResponse<{ routines?: Routine[]; message?: string }>>;
  readonly createRoutine: (
    input: CreateRoutineInput,
  ) => Promise<DaemonIpcResponse<{ routine?: Routine; message?: string }>>;
  readonly updateRoutine: (
    routineId: string,
    patch: UpdateRoutineInput,
  ) => Promise<DaemonIpcResponse<{ routine?: Routine; message?: string }>>;
  readonly deleteRoutine: (
    routineId: string,
  ) => Promise<DaemonIpcResponse<{ ok?: boolean; message?: string }>>;
  readonly listMemories: (
    botId: string,
  ) => Promise<DaemonIpcResponse<{ memories?: BotMemory[]; message?: string }>>;
  readonly createMemory: (
    botId: string,
    input: CreateMemoryInput,
  ) => Promise<DaemonIpcResponse<{ memory?: BotMemory; message?: string }>>;
  readonly updateMemory: (
    botId: string,
    memId: string,
    patch: UpdateMemoryInput,
  ) => Promise<DaemonIpcResponse<{ memory?: BotMemory; message?: string }>>;
  readonly deleteMemory: (
    botId: string,
    memId: string,
  ) => Promise<DaemonIpcResponse<{ ok?: boolean; message?: string }>>;
  readonly listSkills: (
    botId: string,
  ) => Promise<DaemonIpcResponse<{ skills?: BotSkill[]; message?: string }>>;
  readonly setSkill: (
    botId: string,
    skillId: string,
    enabled: boolean,
    configJson?: string | Record<string, unknown>,
  ) => Promise<DaemonIpcResponse<{ skill?: BotSkill; message?: string }>>;
  readonly duplicateBot: (
    botId: string,
  ) => Promise<DaemonIpcResponse<{ bot?: Bot; message?: string }>>;
  readonly deleteAllConversations: (
    botId: string,
  ) => Promise<DaemonIpcResponse<{ ok?: boolean; deletedThreads?: number; message?: string }>>;
  readonly setWorkingFolder: (
    botId: string,
    mode: WorkingFolderMode,
    path?: string | null,
  ) => Promise<DaemonIpcResponse<{ bot?: Bot; message?: string }>>;
  readonly updateBotPermissions: (
    botId: string,
    payload: {
      autonomyLevel?: AutonomyLevel;
      askBeforeContactingBots?: boolean;
      sendPolicy?: SendPolicy;
      sendDailyLimit?: number;
      backupModelId?: string | null;
    },
  ) => Promise<DaemonIpcResponse<{ bot?: Bot; message?: string }>>;
  readonly applyApprovalToAllChats: (
    botId: string,
    autonomyLevel?: AutonomyLevel,
  ) => Promise<
    DaemonIpcResponse<{
      botId?: string;
      autonomyLevel?: AutonomyLevel;
      updatedThreads?: number;
      message?: string;
    }>
  >;
  readonly listAllowlist: (
    botId: string,
  ) => Promise<DaemonIpcResponse<{ entries?: BotCommandAllowlistEntry[]; message?: string }>>;
  readonly addAllowlistCommand: (
    botId: string,
    commandExact: string,
  ) => Promise<DaemonIpcResponse<{ entry?: BotCommandAllowlistEntry; message?: string }>>;
  readonly updateAllowlistCommand: (
    botId: string,
    entryId: string,
    commandExact: string,
  ) => Promise<DaemonIpcResponse<{ entry?: BotCommandAllowlistEntry; message?: string }>>;
  readonly deleteAllowlistCommand: (
    botId: string,
    entryId: string,
  ) => Promise<DaemonIpcResponse<{ deleted?: boolean; message?: string }>>;
  readonly getSendUsage: (
    botId: string,
  ) => Promise<
    DaemonIpcResponse<{
      policy?: SendPolicy;
      limit?: number;
      usedToday?: number;
      dateUtc?: string;
      message?: string;
    }>
  >;
  readonly setChiefOfStaff: (
    botId: string,
  ) => Promise<
    DaemonIpcResponse<{
      chiefBot?: Bot;
      previousChiefBotId?: string | null;
      message?: string;
    }>
  >;
  readonly removeChiefOfStaff: (
    botId: string,
  ) => Promise<DaemonIpcResponse<{ bot?: Bot; message?: string }>>;
  readonly getChiefMetadata: () => Promise<
    DaemonIpcResponse<{
      minRecommendedParamsB?: number;
      chiefBotId?: string | null;
      measuredModels?: unknown[];
      message?: string;
    }>
  >;
  readonly getNewBotDefaults: () => Promise<
    DaemonIpcResponse<{ defaults?: NewBotDefaults; message?: string }>
  >;
  readonly setNewBotDefaults: (
    defaults: Partial<NewBotDefaults>,
  ) => Promise<DaemonIpcResponse<{ defaults?: NewBotDefaults; message?: string }>>;
  readonly listInstalledSkills: () => Promise<
    DaemonIpcResponse<{ skills?: InstalledSkill[]; message?: string }>
  >;
  readonly searchSkillsDirectory: (
    query: string,
  ) => Promise<DaemonIpcResponse<{ items?: SkillDirectoryItemPayload[]; message?: string }>>;
  readonly previewSkill: (
    source: string,
  ) => Promise<DaemonIpcResponse<{ preview?: SkillPreviewPayload; message?: string }>>;
  readonly installSkill: (
    preview: SkillPreviewPayload,
  ) => Promise<DaemonIpcResponse<{ skill?: InstalledSkill; message?: string }>>;
  readonly checkSkillUpdate: (
    skillId: string,
  ) => Promise<DaemonIpcResponse<SkillUpdateCheckPayload & { message?: string }>>;
  readonly applySkillUpdate: (
    skillId: string,
    preview: SkillPreviewPayload,
  ) => Promise<DaemonIpcResponse<{ skill?: InstalledSkill; message?: string }>>;
  readonly uninstallSkill: (
    skillId: string,
  ) => Promise<DaemonIpcResponse<{ ok?: boolean; skillId?: string; message?: string }>>;
  readonly listBotSkills: (
    botId: string,
  ) => Promise<DaemonIpcResponse<{ skills?: BotSkill[]; message?: string }>>;
  readonly setBotSkillEnabled: (
    botId: string,
    skillId: string,
    enabled: boolean,
  ) => Promise<DaemonIpcResponse<{ skill?: BotSkill; botSkill?: BotSkill; message?: string }>>;
  readonly pickFolder: () => Promise<{ canceled: boolean; folderPath: string | null }>;
  readonly pickFiles: (botIds?: readonly string[]) => Promise<{
    canceled: boolean;
    files: Array<{
      readonly name: string;
      readonly path: string;
      readonly workspaceRelPath?: string | null;
      readonly sizeBytes: number;
      readonly isText: boolean;
      readonly textExcerpt: string | null;
      readonly truncated: boolean;
    }>;
  }>;
  readonly getWebToolsSettings: () => Promise<
    DaemonIpcResponse<{
      searxngUrl?: string;
      firecrawlLocalUrl?: string;
      message?: string;
    }>
  >;
  readonly setWebToolsSettings: (patch: {
    searxngUrl?: string;
    firecrawlLocalUrl?: string;
  }) => Promise<
    DaemonIpcResponse<{
      searxngUrl?: string;
      firecrawlLocalUrl?: string;
      message?: string;
    }>
  >;
  readonly listCompanions: () => Promise<
    DaemonIpcResponse<{
      companions?: CompanionStatus[];
      message?: string;
    }>
  >;
  readonly startCompanion: (
    name: CompanionName,
  ) => Promise<
    DaemonIpcResponse<{
      companion?: CompanionStatus;
      message?: string;
    }>
  >;
  readonly getMemoryLayersStatus?: (
    botId?: string,
  ) => Promise<
    DaemonIpcResponse<{
      layers?: MemoryLayerServiceStatus[];
      message?: string;
    }>
  >;
  readonly testMemoryLayer?: (
    config: Partial<MemoryLayerConfig>,
  ) => Promise<
    DaemonIpcResponse<{
      ok?: boolean;
      version?: string | null;
      models?: string[];
      detail?: string | null;
      message?: string;
    }>
  >;
  readonly setBotMemoryLayer?: (
    botId: string,
    memoryLayer: MemoryLayerId,
    config?: Partial<MemoryLayerConfig>,
  ) => Promise<
    DaemonIpcResponse<{
      bot?: Bot;
      config?: MemoryLayerConfig;
      message?: string;
    }>
  >;
  readonly setThreadMemoryLayer?: (
    botId: string,
    threadId: string,
    memoryLayerOverride: MemoryLayerId | null,
  ) => Promise<
    DaemonIpcResponse<{
      thread?: Thread;
      message?: string;
    }>
  >;
  readonly consolidateMemoryLayer?: (
    botId: string,
    layer?: MemoryLayerId,
    mode?: string,
  ) => Promise<DaemonIpcResponse<MemoryConsolidationResult & { message?: string }>>;
  readonly exportMemoryLayer?: (
    botId: string,
    layer?: MemoryLayerId,
  ) => Promise<
    DaemonIpcResponse<{
      ok?: boolean;
      layer?: string;
      filePath?: string | null;
      markdown?: string;
      itemCount?: number;
      message?: string;
    }>
  >;
  readonly clearMemoryLayerData?: (
    botId: string,
    layer?: MemoryLayerId,
  ) => Promise<DaemonIpcResponse<{ ok?: boolean; layer?: string; message?: string }>>;
  readonly listUsage: (
    botId: string,
  ) => Promise<DaemonIpcResponse<{ usage?: UsageDaily[]; message?: string }>>;
  readonly listActivity: (
    botId: string,
    limit?: number,
  ) => Promise<DaemonIpcResponse<{ events?: ActivityEvent[]; message?: string }>>;
  readonly listTraces?: (
    botId: string,
    limit?: number,
  ) => Promise<DaemonIpcResponse<{ traces?: RunTrace[]; message?: string }>>;
  readonly updateOverlay: (state: OverlayStateSnapshot) => Promise<{ ok: boolean }>;
  readonly focusBot: (botId: string | null) => Promise<{ ok: boolean }>;
  readonly onProtocolEvent: (listener: (event: ProtocolEvent) => void) => () => void;
  readonly onGlobalStop: (listener: (result: GlobalStopResult) => void) => () => void;
  readonly onOverlayState: (listener: (state: OverlayStateSnapshot) => void) => () => void;
  readonly onSelectBot: (listener: (payload: { botId: string }) => void) => () => void;
  readonly listRuntimes: () => Promise<
    DaemonIpcResponse<{ runtimes?: LocalRuntime[]; message?: string }>
  >;
  readonly discoverRuntimes: () => Promise<
    DaemonIpcResponse<{
      discovered?: DiscoveredRuntime[];
      runtimes?: LocalRuntime[];
      message?: string;
    }>
  >;
  readonly upsertRuntime: (payload: {
    id?: string;
    name: string;
    kind: LocalRuntimeKind;
    baseUrl: string;
    enabled?: boolean;
    defaultModelId?: string | null;
  }) => Promise<DaemonIpcResponse<{ runtime?: LocalRuntime; message?: string }>>;
  readonly deleteRuntime: (
    runtimeId: string,
  ) => Promise<DaemonIpcResponse<{ ok?: boolean; message?: string }>>;
  readonly listRooms: () => Promise<
    DaemonIpcResponse<{ rooms?: RoomSummary[]; message?: string }>
  >;
  readonly createRoom: (payload: {
    title: string;
    participantBotIds: string[];
  }) => Promise<DaemonIpcResponse<{ room?: RoomSummary; message?: string }>>;
  readonly updateRoom: (
    roomId: string,
    patch: { title?: string; participantBotIds?: string[] },
  ) => Promise<DaemonIpcResponse<{ room?: RoomSummary; message?: string }>>;
  readonly deleteRoom: (
    roomId: string,
  ) => Promise<DaemonIpcResponse<{ ok?: boolean; message?: string }>>;
  readonly sendRoomMessage: (
    roomId: string,
    contentMd: string,
  ) => Promise<DaemonIpcResponse<{ message?: Message; runs?: Run[]; error?: string }>>;
  readonly createPairingCode: (
    label?: string,
  ) => Promise<DaemonIpcResponse<{ pairing?: PairingCodeInfo; message?: string }>>;
  readonly listPairedSessions: () => Promise<
    DaemonIpcResponse<{ sessions?: PairedSession[]; message?: string }>
  >;
  readonly revokePairedSession: (
    sessionId: string,
  ) => Promise<DaemonIpcResponse<{ ok?: boolean; message?: string }>>;
  readonly listSshTunnels: () => Promise<
    DaemonIpcResponse<{
      tunnels?: SshTunnelConfig[];
      statuses?: SshTunnelStatus[];
      commands?: Record<string, string>;
      message?: string;
    }>
  >;
  readonly createSshTunnel: (payload: {
    name: string;
    sshHost: string;
    sshPort?: number;
    sshUser: string;
    identityFile?: string | null;
    remotePort?: number;
    localPort?: number;
    autoConnect?: boolean;
  }) => Promise<DaemonIpcResponse<{ tunnel?: SshTunnelConfig; command?: string; message?: string }>>;
  readonly deleteSshTunnel: (
    tunnelId: string,
  ) => Promise<DaemonIpcResponse<{ ok?: boolean; message?: string }>>;
  readonly connectSshTunnel: (
    tunnelId: string,
  ) => Promise<DaemonIpcResponse<{ status?: SshTunnelStatus; message?: string }>>;
  readonly disconnectSshTunnel: (
    tunnelId: string,
  ) => Promise<DaemonIpcResponse<{ status?: SshTunnelStatus; message?: string }>>;
  readonly getComputerFrame: (
    botId: string,
  ) => Promise<{ ok: boolean; dataUrl: string | null }>;
  readonly getRunContext: (
    runId: string,
  ) => Promise<DaemonIpcResponse<{ breakdown?: ContextBreakdown; message?: string }>>;
  readonly getThreadContext: (
    threadId: string,
  ) => Promise<DaemonIpcResponse<{ breakdown?: ContextBreakdown | null; message?: string }>>;
  readonly listEntities: (
    botId: string,
    includeGlobal?: boolean,
  ) => Promise<DaemonIpcResponse<{ entities?: MemoryEntity[]; relations?: MemoryRelation[]; message?: string }>>;
  readonly deleteEntity: (
    entityId: string,
  ) => Promise<DaemonIpcResponse<{ deleted?: boolean; message?: string }>>;
  readonly getAttachmentDataUrl: (
    attachmentId: string,
  ) => Promise<{ ok: boolean; dataUrl: string | null }>;
  readonly getLockStatus: () => Promise<DaemonIpcResponse<{ status?: AppLockStatus; message?: string }>>;
  readonly configureLock: (
    payload: AppLockConfigureRequest,
  ) => Promise<DaemonIpcResponse<{ status?: AppLockStatus; message?: string }>>;
  readonly lockApp: () => Promise<DaemonIpcResponse<{ status?: AppLockStatus; message?: string }>>;
  readonly unlockApp: (payload: {
    method: 'passphrase' | 'windows_hello';
    passphrase?: string;
  }) => Promise<DaemonIpcResponse<{ status?: AppLockStatus; message?: string }>>;
  readonly exportThread: (
    threadId: string,
    options: { format: 'markdown' | 'html'; includeTools?: boolean; includeCitations?: boolean },
  ) => Promise<{ ok: boolean; savedPath: string | null; canceled?: boolean; content?: string; message?: string }>;
  readonly transcribeVoice: (payload: {
    audioBase64: string;
    mimeType?: string;
    language?: string;
  }) => Promise<DaemonIpcResponse<{ text?: string; language?: string; durationSeconds?: number; message?: string }>>;
  readonly sendMessageWithImages?: (
    threadId: string,
    contentMd: string,
    images: readonly ChatImageInput[],
    idempotencyKey?: string,
  ) => Promise<DaemonIpcResponse<{ message?: Message; run?: Run; error?: string }>>;
}

declare global {
  interface Window {
    sanctum: SanctumBridgeApi;
  }
}
