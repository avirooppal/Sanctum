import { contextBridge, ipcRenderer } from 'electron';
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
  RunTrace,
  RoleSettings,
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

export const DESKTOP_PRELOAD_PROTOCOL = 'v1' as const;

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
  readonly memoryLayer?: MemoryLayerId;
  readonly memoryLayerConfigJson?: string | null;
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

export interface SanctumBridgeApi {
  readonly getConfig: () => Promise<{
    protocolVersion: string;
    testMode: boolean;
    connected: boolean;
  }>;
  readonly getEgressStats: () => Promise<EgressStatsSnapshot>;
  readonly getHealth: () => Promise<DaemonIpcResponse<{ ok?: boolean; offlineMode?: boolean }>>;
  readonly getHardwareInfo: () => Promise<DaemonIpcResponse<HardwareInfoPayload & { message?: string }>>;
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
    DaemonIpcResponse<{ botIntegration?: BotIntegration; enabled?: boolean; ok?: boolean; message?: string }>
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
  readonly createBot: (input: CreateBotInput) => Promise<DaemonIpcResponse<{ bot?: Bot; message?: string }>>;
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
  readonly setWindowTheme: (theme: 'light' | 'dark') => Promise<{ ok: boolean }>;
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
    patch: {
      title?: string;
      tabOpen?: boolean;
      tabOrder?: number;
      workspaceSlot?: number | null;
      isActiveTab?: boolean;
    },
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
  ) => Promise<DaemonIpcResponse<{ message?: Message; run?: Run; deduplicated?: boolean; messageText?: string }>>;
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
  readonly searchMessages: (params: {
    query: string;
    sender?: 'all' | 'user';
    botId?: string | null;
    limit?: number;
  }) => Promise<DaemonIpcResponse<{ results?: SearchResult[]; message?: string }>>;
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
  readonly getMemoryLayersStatus: (
    botId?: string,
  ) => Promise<
    DaemonIpcResponse<{
      layers?: MemoryLayerServiceStatus[];
      message?: string;
    }>
  >;
  readonly testMemoryLayer: (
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
  readonly setBotMemoryLayer: (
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
  readonly setThreadMemoryLayer: (
    botId: string,
    threadId: string,
    memoryLayerOverride: MemoryLayerId | null,
  ) => Promise<
    DaemonIpcResponse<{
      thread?: Thread;
      message?: string;
    }>
  >;
  readonly consolidateMemoryLayer: (
    botId: string,
    layer?: MemoryLayerId,
    mode?: string,
  ) => Promise<DaemonIpcResponse<MemoryConsolidationResult & { message?: string }>>;
  readonly exportMemoryLayer: (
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
  readonly clearMemoryLayerData: (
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
  readonly listTraces: (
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
  readonly updateBotVoice?: (
    botId: string,
    patch: {
      voiceEnabled?: boolean;
      voiceProvider?: BotVoiceProvider;
      voiceId?: string | null;
      voiceTtsUrl?: string | null;
      voiceSttUrl?: string | null;
    },
  ) => Promise<DaemonIpcResponse<{ bot?: Bot; message?: string }>>;
}

const sanctumApi: SanctumBridgeApi = {
  getConfig: () => ipcRenderer.invoke('sanctum:get-config'),
  getEgressStats: () => ipcRenderer.invoke('sanctum:get-egress-stats'),
  getHealth: () => ipcRenderer.invoke('sanctum:health'),
  getHardwareInfo: () => ipcRenderer.invoke('sanctum:get-hardware-info'),
  setOfflineMode: (enabled) => ipcRenderer.invoke('sanctum:set-offline-mode', enabled),
  listSecrets: () => ipcRenderer.invoke('sanctum:list-secrets'),
  createSecret: (payload) => ipcRenderer.invoke('sanctum:create-secret', payload),
  deleteSecret: (secretId) => ipcRenderer.invoke('sanctum:delete-secret', secretId),
  grantSecret: (botId, secretId) => ipcRenderer.invoke('sanctum:grant-secret', botId, secretId),
  revokeSecret: (botId, secretId) => ipcRenderer.invoke('sanctum:revoke-secret', botId, secretId),
  listIntegrations: (botId) => ipcRenderer.invoke('sanctum:list-integrations', botId),
  createIntegration: (payload) => ipcRenderer.invoke('sanctum:create-integration', payload),
  deleteIntegration: (integrationId) =>
    ipcRenderer.invoke('sanctum:delete-integration', integrationId),
  testIntegration: (integrationId) =>
    ipcRenderer.invoke('sanctum:test-integration', integrationId),
  setBotIntegration: (botId, integrationId, payload) =>
    ipcRenderer.invoke('sanctum:set-bot-integration', botId, integrationId, payload),
  previewImport: (rawText, source = 'chatgpt') =>
    ipcRenderer.invoke('sanctum:preview-import', rawText, source),
  commitImport: (payload) => ipcRenderer.invoke('sanctum:commit-import', payload),
  exportBackup: (payload) => ipcRenderer.invoke('sanctum:export-backup', payload),
  restoreBackup: (payload) => ipcRenderer.invoke('sanctum:restore-backup', payload),
  migrateSanctum: (payload) => ipcRenderer.invoke('sanctum:migrate-sanctum', payload),
  eraseAllData: (confirm) => ipcRenderer.invoke('sanctum:erase-all-data', confirm),
  getUninstallPreview: () => ipcRenderer.invoke('sanctum:get-uninstall-preview'),
  uninstallEverything: (confirm) => ipcRenderer.invoke('sanctum:uninstall-everything', confirm),
  getCortexStatus: () => ipcRenderer.invoke('sanctum:cortex-status'),
  inspectGgufModel: (filePath) => ipcRenderer.invoke('sanctum:cortex-inspect-gguf', filePath),
  linkGgufModel: (payload) => ipcRenderer.invoke('sanctum:cortex-link-gguf', payload),
  removeGgufModel: (id) => ipcRenderer.invoke('sanctum:cortex-remove-gguf', id),
  pickGgufFile: () => ipcRenderer.invoke('sanctum:pick-gguf-file'),
  checkForUpdates: () => ipcRenderer.invoke('sanctum:check-for-updates'),
  listBots: () => ipcRenderer.invoke('sanctum:list-bots'),
  createBot: (input) => ipcRenderer.invoke('sanctum:create-bot', input),
  updateBot: (botId, patch) => ipcRenderer.invoke('sanctum:update-bot', botId, patch),
  deleteBot: (botId) => ipcRenderer.invoke('sanctum:delete-bot', botId),
  getBotDeletePreview: (botId) => ipcRenderer.invoke('sanctum:get-bot-delete-preview', botId),
  transferBotData: (sourceBotId, targetBotId) =>
    ipcRenderer.invoke('sanctum:transfer-bot-data', sourceBotId, targetBotId),
  setActiveWorkspaceSlot: (botId, activeSlot) =>
    ipcRenderer.invoke('sanctum:set-active-workspace-slot', botId, activeSlot),
  assignThreadToWorkspaceSlot: (botId, threadId, slot, displaceToHistory) =>
    ipcRenderer.invoke(
      'sanctum:assign-thread-workspace-slot',
      botId,
      threadId,
      slot,
      displaceToHistory,
    ),
  setWindowTheme: (theme) => ipcRenderer.invoke('sanctum:set-window-theme', theme),
  listThreads: (botId) => ipcRenderer.invoke('sanctum:list-threads', botId),
  createThread: (input) => ipcRenderer.invoke('sanctum:create-thread', input),
  updateThread: (threadId, patch) => ipcRenderer.invoke('sanctum:update-thread', threadId, patch),
  reorderThreads: (botId, orderedThreadIds) =>
    ipcRenderer.invoke('sanctum:reorder-threads', botId, orderedThreadIds),
  deleteThread: (threadId) => ipcRenderer.invoke('sanctum:delete-thread', threadId),
  listMessages: (threadId, afterSeq = 0) =>
    ipcRenderer.invoke('sanctum:list-messages', threadId, afterSeq),
  listToolInvocations: (threadId) =>
    ipcRenderer.invoke('sanctum:list-tool-invocations', threadId),
  rewindCheckpoint: (botId, checkpointId) =>
    ipcRenderer.invoke('sanctum:rewind-checkpoint', botId, checkpointId),
  openExternalSafe: (url) => ipcRenderer.invoke('sanctum:open-external-safe', url),
  sendMessage: (threadId, contentMd, idempotencyKey, roleOptions) =>
    ipcRenderer.invoke('sanctum:send-message', threadId, contentMd, idempotencyKey, roleOptions),
  listResearchJobs: (botId) => ipcRenderer.invoke('sanctum:list-research-jobs', botId),
  getResearchJob: (jobId) => ipcRenderer.invoke('sanctum:get-research-job', jobId),
  listInboxDigests: (botId) => ipcRenderer.invoke('sanctum:list-inbox-digests', botId),
  getInboxDigest: (botId, digestId) =>
    ipcRenderer.invoke('sanctum:get-inbox-digest', botId, digestId),
  getInboxVoiceProfile: (botId) => ipcRenderer.invoke('sanctum:get-inbox-voice-profile', botId),
  buildInboxVoiceProfile: (botId, includeInBackup) =>
    ipcRenderer.invoke('sanctum:build-inbox-voice-profile', botId, includeInBackup),
  deleteInboxVoiceProfile: (botId) =>
    ipcRenderer.invoke('sanctum:delete-inbox-voice-profile', botId),
  createDefaultInboxRoutine: (botId) =>
    ipcRenderer.invoke('sanctum:create-default-inbox-routine', botId),
  listCodeSessions: (botId) => ipcRenderer.invoke('sanctum:list-code-sessions', botId),
  getCodeSession: (botId, sessionId) =>
    ipcRenderer.invoke('sanctum:get-code-session', botId, sessionId),
  updateCodeFindingStatus: (botId, findingId, status) =>
    ipcRenderer.invoke('sanctum:update-code-finding-status', botId, findingId, status),
  editUserMessage: (threadId, messageId, contentMd) =>
    ipcRenderer.invoke('sanctum:edit-user-message', threadId, messageId, contentMd),
  deleteUserMessage: (threadId, messageId) =>
    ipcRenderer.invoke('sanctum:delete-user-message', threadId, messageId),
  rerunFromMessage: (threadId, messageId, contentMd) =>
    ipcRenderer.invoke('sanctum:rerun-from-message', threadId, messageId, contentMd),
  getGlobalBackground: () => ipcRenderer.invoke('sanctum:get-global-background'),
  setGlobalBackground: (background) =>
    ipcRenderer.invoke('sanctum:set-global-background', background),
  setBotBackground: (botId, background) =>
    ipcRenderer.invoke('sanctum:set-bot-background', botId, background),
  uploadBackgroundImage: (filename, dataBase64) =>
    ipcRenderer.invoke('sanctum:upload-background-image', filename, dataBase64),
  getBackgroundImageUrl: (filename) =>
    ipcRenderer.invoke('sanctum:get-background-image-url', filename),
  searchMessages: (params) => ipcRenderer.invoke('sanctum:search-messages', params),
  subscribeThread: (threadId, afterSeq = 0) =>
    ipcRenderer.invoke('sanctum:subscribe-thread', threadId, afterSeq),
  unsubscribeThread: (threadId) => ipcRenderer.invoke('sanctum:unsubscribe-thread', threadId),
  listApprovals: (botId) => ipcRenderer.invoke('sanctum:list-approvals', botId),
  resolveApproval: (approvalId, decision, editedArgs) =>
    ipcRenderer.invoke('sanctum:resolve-approval', approvalId, decision, editedArgs),
  stopRun: (runId) => ipcRenderer.invoke('sanctum:stop-run', runId),
  stopAll: () => ipcRenderer.invoke('sanctum:stop-all'),
  listModels: () => ipcRenderer.invoke('sanctum:list-models'),
  getComputerStatus: (botId) => ipcRenderer.invoke('sanctum:get-computer-status', botId),
  startComputer: (botId) => ipcRenderer.invoke('sanctum:start-computer', botId),
  takeoverComputer: (botId) => ipcRenderer.invoke('sanctum:takeover-computer', botId),
  handbackComputer: (botId) => ipcRenderer.invoke('sanctum:handback-computer', botId),
  stopComputer: (botId) => ipcRenderer.invoke('sanctum:stop-computer', botId),
  listRoutines: (botId) => ipcRenderer.invoke('sanctum:list-routines', botId),
  createRoutine: (input) => ipcRenderer.invoke('sanctum:create-routine', input),
  updateRoutine: (routineId, patch) =>
    ipcRenderer.invoke('sanctum:update-routine', routineId, patch),
  deleteRoutine: (routineId) => ipcRenderer.invoke('sanctum:delete-routine', routineId),
  listMemories: (botId) => ipcRenderer.invoke('sanctum:list-memories', botId),
  createMemory: (botId, input) => ipcRenderer.invoke('sanctum:create-memory', botId, input),
  updateMemory: (botId, memId, patch) =>
    ipcRenderer.invoke('sanctum:update-memory', botId, memId, patch),
  deleteMemory: (botId, memId) => ipcRenderer.invoke('sanctum:delete-memory', botId, memId),
  listSkills: (botId) => ipcRenderer.invoke('sanctum:list-skills', botId),
  setSkill: (botId, skillId, enabled, configJson) =>
    ipcRenderer.invoke('sanctum:set-skill', botId, skillId, enabled, configJson),
  duplicateBot: (botId) => ipcRenderer.invoke('sanctum:duplicate-bot', botId),
  deleteAllConversations: (botId) =>
    ipcRenderer.invoke('sanctum:delete-all-conversations', botId),
  setWorkingFolder: (botId, mode, path) =>
    ipcRenderer.invoke('sanctum:set-working-folder', botId, mode, path),
  updateBotPermissions: (botId, payload) =>
    ipcRenderer.invoke('sanctum:update-bot-permissions', botId, payload),
  applyApprovalToAllChats: (botId, autonomyLevel) =>
    ipcRenderer.invoke('sanctum:apply-approval-to-all-chats', botId, autonomyLevel),
  listAllowlist: (botId) => ipcRenderer.invoke('sanctum:list-allowlist', botId),
  addAllowlistCommand: (botId, commandExact) =>
    ipcRenderer.invoke('sanctum:add-allowlist-command', botId, commandExact),
  updateAllowlistCommand: (botId, entryId, commandExact) =>
    ipcRenderer.invoke('sanctum:update-allowlist-command', botId, entryId, commandExact),
  deleteAllowlistCommand: (botId, entryId) =>
    ipcRenderer.invoke('sanctum:delete-allowlist-command', botId, entryId),
  getSendUsage: (botId) => ipcRenderer.invoke('sanctum:get-send-usage', botId),
  setChiefOfStaff: (botId) => ipcRenderer.invoke('sanctum:set-chief-of-staff', botId),
  removeChiefOfStaff: (botId) => ipcRenderer.invoke('sanctum:remove-chief-of-staff', botId),
  getChiefMetadata: () => ipcRenderer.invoke('sanctum:get-chief-metadata'),
  getNewBotDefaults: () => ipcRenderer.invoke('sanctum:get-new-bot-defaults'),
  setNewBotDefaults: (defaults) => ipcRenderer.invoke('sanctum:set-new-bot-defaults', defaults),
  listInstalledSkills: () => ipcRenderer.invoke('sanctum:list-installed-skills'),
  searchSkillsDirectory: (query) => ipcRenderer.invoke('sanctum:search-skills-directory', query),
  previewSkill: (source) => ipcRenderer.invoke('sanctum:preview-skill', source),
  installSkill: (preview) => ipcRenderer.invoke('sanctum:install-skill', preview),
  checkSkillUpdate: (skillId) => ipcRenderer.invoke('sanctum:check-skill-update', skillId),
  applySkillUpdate: (skillId, preview) =>
    ipcRenderer.invoke('sanctum:apply-skill-update', skillId, preview),
  uninstallSkill: (skillId) => ipcRenderer.invoke('sanctum:uninstall-skill', skillId),
  listBotSkills: (botId) => ipcRenderer.invoke('sanctum:list-bot-skills', botId),
  setBotSkillEnabled: (botId, skillId, enabled) =>
    ipcRenderer.invoke('sanctum:set-bot-skill-enabled', botId, skillId, enabled),
  pickFolder: () => ipcRenderer.invoke('sanctum:pick-folder'),
  pickFiles: (botIds) => ipcRenderer.invoke('sanctum:pick-files', botIds),
  getWebToolsSettings: () => ipcRenderer.invoke('sanctum:get-web-tools-settings'),
  setWebToolsSettings: (patch) => ipcRenderer.invoke('sanctum:set-web-tools-settings', patch),
  listCompanions: () => ipcRenderer.invoke('sanctum:list-companions'),
  startCompanion: (name) => ipcRenderer.invoke('sanctum:start-companion', name),
  getMemoryLayersStatus: (botId) => ipcRenderer.invoke('sanctum:get-memory-layers-status', botId),
  testMemoryLayer: (config) => ipcRenderer.invoke('sanctum:test-memory-layer', config),
  setBotMemoryLayer: (botId, memoryLayer, config) =>
    ipcRenderer.invoke('sanctum:set-bot-memory-layer', botId, memoryLayer, config),
  setThreadMemoryLayer: (botId, threadId, memoryLayerOverride) =>
    ipcRenderer.invoke('sanctum:set-thread-memory-layer', botId, threadId, memoryLayerOverride),
  consolidateMemoryLayer: (botId, layer, mode) =>
    ipcRenderer.invoke('sanctum:consolidate-memory-layer', botId, layer, mode),
  exportMemoryLayer: (botId, layer) =>
    ipcRenderer.invoke('sanctum:export-memory-layer', botId, layer),
  clearMemoryLayerData: (botId, layer) =>
    ipcRenderer.invoke('sanctum:clear-memory-layer-data', botId, layer),
  listUsage: (botId) => ipcRenderer.invoke('sanctum:list-usage', botId),
  listActivity: (botId, limit = 100) => ipcRenderer.invoke('sanctum:list-activity', botId, limit),
  listTraces: (botId, limit = 100) => ipcRenderer.invoke('sanctum:list-traces', botId, limit),
  updateOverlay: (state) => ipcRenderer.invoke('sanctum:overlay-update', state),
  focusBot: (botId) => ipcRenderer.invoke('sanctum:focus-bot', botId),
  onProtocolEvent: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: ProtocolEvent) => {
      listener(payload);
    };
    ipcRenderer.on('sanctum:protocol-event', wrapped);
    return () => {
      ipcRenderer.removeListener('sanctum:protocol-event', wrapped);
    };
  },
  onGlobalStop: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: GlobalStopResult) => {
      listener(payload);
    };
    ipcRenderer.on('sanctum:global-stop', wrapped);
    return () => {
      ipcRenderer.removeListener('sanctum:global-stop', wrapped);
    };
  },
  onOverlayState: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: OverlayStateSnapshot) => {
      listener(payload);
    };
    ipcRenderer.on('sanctum:overlay-state', wrapped);
    return () => {
      ipcRenderer.removeListener('sanctum:overlay-state', wrapped);
    };
  },
  onSelectBot: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: { botId: string }) => {
      listener(payload);
    };
    ipcRenderer.on('sanctum:select-bot', wrapped);
    return () => {
      ipcRenderer.removeListener('sanctum:select-bot', wrapped);
    };
  },
  listRuntimes: () => ipcRenderer.invoke('sanctum:list-runtimes'),
  discoverRuntimes: () => ipcRenderer.invoke('sanctum:discover-runtimes'),
  upsertRuntime: (payload) => ipcRenderer.invoke('sanctum:upsert-runtime', payload),
  deleteRuntime: (runtimeId) => ipcRenderer.invoke('sanctum:delete-runtime', runtimeId),
  listRooms: () => ipcRenderer.invoke('sanctum:list-rooms'),
  createRoom: (payload) => ipcRenderer.invoke('sanctum:create-room', payload),
  updateRoom: (roomId, patch) => ipcRenderer.invoke('sanctum:update-room', roomId, patch),
  deleteRoom: (roomId) => ipcRenderer.invoke('sanctum:delete-room', roomId),
  sendRoomMessage: (roomId, contentMd) =>
    ipcRenderer.invoke('sanctum:send-room-message', roomId, contentMd),
  createPairingCode: (label) => ipcRenderer.invoke('sanctum:create-pairing-code', label),
  listPairedSessions: () => ipcRenderer.invoke('sanctum:list-paired-sessions'),
  revokePairedSession: (sessionId) =>
    ipcRenderer.invoke('sanctum:revoke-paired-session', sessionId),
  listSshTunnels: () => ipcRenderer.invoke('sanctum:list-ssh-tunnels'),
  createSshTunnel: (payload) => ipcRenderer.invoke('sanctum:create-ssh-tunnel', payload),
  deleteSshTunnel: (tunnelId) => ipcRenderer.invoke('sanctum:delete-ssh-tunnel', tunnelId),
  connectSshTunnel: (tunnelId) => ipcRenderer.invoke('sanctum:connect-ssh-tunnel', tunnelId),
  disconnectSshTunnel: (tunnelId) => ipcRenderer.invoke('sanctum:disconnect-ssh-tunnel', tunnelId),
  getComputerFrame: (botId) => ipcRenderer.invoke('sanctum:get-computer-frame', botId),
  getRunContext: (runId) => ipcRenderer.invoke('sanctum:get-run-context', runId),
  getThreadContext: (threadId) => ipcRenderer.invoke('sanctum:get-thread-context', threadId),
  listEntities: (botId, includeGlobal = true) =>
    ipcRenderer.invoke('sanctum:list-entities', botId, includeGlobal),
  deleteEntity: (entityId) => ipcRenderer.invoke('sanctum:delete-entity', entityId),
  getAttachmentDataUrl: (attachmentId) =>
    ipcRenderer.invoke('sanctum:get-attachment-data-url', attachmentId),
  getLockStatus: () => ipcRenderer.invoke('sanctum:get-lock-status'),
  configureLock: (payload) => ipcRenderer.invoke('sanctum:configure-lock', payload),
  lockApp: () => ipcRenderer.invoke('sanctum:lock-app'),
  unlockApp: (payload) => ipcRenderer.invoke('sanctum:unlock-app', payload),
  exportThread: (threadId, options) =>
    ipcRenderer.invoke('sanctum:export-thread', threadId, options),
  transcribeVoice: (payload) => ipcRenderer.invoke('sanctum:transcribe-voice', payload),
  sendMessageWithImages: (threadId, contentMd, images, idempotencyKey) =>
    ipcRenderer.invoke('sanctum:send-message', threadId, contentMd, idempotencyKey, { images }),
};

contextBridge.exposeInMainWorld('sanctum', sanctumApi);
