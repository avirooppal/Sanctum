import type Database from 'better-sqlite3';
import type { z } from 'zod';
import {
  isToolAllowedForBot,
  SUPERPOWER_IDS,
  parseMemoryLayerConfig,
  type ActivityEvent,
  type Approval,
  type AutonomyLevel,
  type Bot,
  type BotDeletePreview,
  type BotFolderGrant,
  type BotMemory,
  type BotSuperpower,
  type ChatMessage,
  type ExecutedSideEffect,
  type IContainerRuntime,
  type IModelProvider,
  type Message,
  type ModelInfo,
  type ModelProfile,
  type ModelProfileTier,
  type ProtocolEvent,
  type ProviderId,
  type Run,
  type RunTrace,
  type SearchResult,
  type SourceCitation,
  type SuperpowerId,
  type SuperpowerMode,
  type SuperpowerStatus,
  type TaskProgress,
  type Thread,
  type ToolDefinition,
  type ToolInvocation,
  type ToolInvocationStatus,
  type TriggerKind,
  type UsageDaily,
  type UserProfileEntry,
  type MemoryCategory,
} from '@sanctum/contracts';
import {
  extractAndPersistEntities,
  formatCustomMemoryBlock,
  formatSkillSummarySection,
  type CheckpointStore,
  type CustomMemoryClient,
  type AttachmentStore,
  type OcrSidecarAdapter,
  type HostFolderSandbox,
  type RewindResult,
} from '../capabilities/index.js';
import {
  StorageError,
  StorageRepositories,
  type AssignThreadToSlotResult,
  type CreateBotInput,
  type CreateMemoryInput,
  type CreateThreadInput,
  type SearchMessagesOptions,
  type TransferBotResult,
  type UpdateBotInput,
  type UpdateMemoryInput,
  type UpdateThreadInput,
} from '../storage/index.js';
import {
  type AuditLog,
  EXTERNAL_SIDE_EFFECT_RISK_CLASSES,
  type SecretScrubber,
  SecurityGate,
  canonicalArgsSha256,
  wrapUntrustedContent,
  type ToolRiskClass,
  type UntrustedContentKind,
} from '../security/index.js';
import { MAX_ACTIVE_TOOLS_PER_TURN, selectModelTier } from './model-tiering.js';
import {
  assessModelSuitabilityForBot,
  effectiveProfileConfig,
  probeModelCapabilities,
} from './model-profiles.js';
import { UniversalLocalProvider, type LocalRuntimeRegistry } from '../providers/index.js';
import {
  createThinkingStreamFilter,
  parseAndValidateToolCall,
  stripThinkingTags,
  truncateToolResult,
} from './tool-call-parser.js';
import {
  buildTaskContract,
  defaultDoneCheck,
  formatStructuredError,
  formatTaskContractBlock,
  isProtectedTestOrCheckPath,
  type DoneCheckFn,
  type ExecutedToolEvidence,
} from './task-loop.js';
import { isToolInfrastructureError } from './tool-errors.js';
import { composeBotPersona } from './role-persona.js';
import {
  ResearchPipeline,
  type ResearchComplete,
  type ResearchServices,
} from './research-pipeline.js';
import {
  InboxPipeline,
  buildVoiceProfileFromSent,
  type InboxComplete,
  type MailSource,
} from './inbox-pipeline.js';
import {
  CodingPipeline,
  type CodingComplete,
  type CodingServices,
} from './coding-pipeline.js';
import {
  buildAssistantModePrompt,
  compactConversationHistory,
  detectMemorySuggestion,
  isAssistantToolAllowed,
} from './assistant-role.js';
import { compileContext } from './context-compiler.js';
import { PriorityInferenceQueue } from './priority-inference-queue.js';
import { ThreadWriteMutex } from './thread-mutex.js';
import type {
  ChatImageInput,
  CodeRunOptions,
  InboxRunOptions,
  ResearchRunOptions,
  VoiceProfile,
} from '@sanctum/contracts';
import { CHIEF_OF_STAFF_INSTRUCTIONS, DelegationManager } from './delegation-manager.js';

export interface ToolInvocationMeta {
  readonly diffText?: string;
  readonly checkpointId?: string;
  readonly citations?: SourceCitation[];
  readonly detail?: Record<string, unknown>;
}

export interface ToolExecutionContext {
  readonly bot: Bot;
  readonly threadId: string;
  readonly runId: string;
  readonly callId: string;
  readonly signal: AbortSignal;
  readonly setInvocationMeta?: (meta: ToolInvocationMeta) => void;
  readonly requestTakeover?: (reason: string) => Promise<void>;
}

export interface HarnessTool {
  readonly name: string;
  readonly powerId?: SuperpowerId;
  readonly integrationId?: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly zodSchema?: z.ZodType<Record<string, unknown>>;
  readonly riskClass: ToolRiskClass;
  readonly untrustedOutput?: UntrustedContentKind;
  readonly summarize?: (args: Record<string, unknown>) => string;
  readonly execute: (
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ) => Promise<string>;
}

export interface BotToolResolver {
  resolveToolsForBot(
    botId: string,
    maxTools?: number,
    signal?: AbortSignal,
  ): Promise<HarnessTool[]>;
}

export type SuperpowerAvailabilityMap = Partial<
  Record<SuperpowerId, { available: boolean; unavailableReason?: string }>
>;

export type SuperpowerAvailabilityProvider = () =>
  | SuperpowerAvailabilityMap
  | Promise<SuperpowerAvailabilityMap>;

export interface RunHandle {
  readonly run: Run;
  readonly done: Promise<Run>;
}

export interface RerunResult {
  readonly message: Message;
  readonly runHandle: RunHandle;
  readonly deletedMessages: number;
  readonly priorSideEffectsCount: number;
}

export interface AgentHarnessOptions {
  readonly db: Database.Database;
  readonly providers: Map<ProviderId, IModelProvider>;
  readonly auditLog: AuditLog;
  readonly containerRuntime?: IContainerRuntime;
  readonly tools?: HarnessTool[];
  readonly connectorRegistry?: BotToolResolver;
  readonly dynamicToolProviders?: readonly BotToolResolver[];
  readonly checkpointStore?: CheckpointStore;
  readonly folderSandbox?: HostFolderSandbox;
  readonly superpowerAvailabilityProvider?: SuperpowerAvailabilityProvider;
  readonly securityGate?: SecurityGate;
  readonly secretScrubber?: SecretScrubber;
  readonly maxToolRepairRetries?: number;
  readonly memoryPromptBudgetTokens?: number;
  readonly maxConcurrentInferences?: number;
  readonly runTimeoutMs?: number;
  readonly toolTimeoutMs?: number;
  readonly delegationTimeoutMs?: number;
  readonly onOfflineModeChanged?: (enabled: boolean) => void;
  readonly runtimeRegistry?: LocalRuntimeRegistry;
  /** Local search + reader for the Researcher role (spec/09 §4). Without it, Scout falls back to plain chat. */
  readonly researchServices?: ResearchServices;
  /** Per-bot MailSource resolver for the Inbox Helper role (spec/09 §5). */
  readonly resolveMailSource?: (botId: string) => MailSource | null;
  /** Sandbox command runner + read-only git diff for the Coding Buddy role (spec/09 §6). */
  readonly codingServices?: CodingServices;
  /** Optional universal loopback client for `memoryLayer === 'custom'`. */
  readonly customMemoryClient?: CustomMemoryClient;
  /** Optional local image attachment store (v2.4). */
  readonly attachmentStore?: AttachmentStore;
  /** Optional loopback OCR sidecar adapter for text-only model image fallback (v2.4). */
  readonly ocrAdapter?: OcrSidecarAdapter;
}

interface PendingApprovalWaiter {
  readonly approvalId: string;
  readonly runId: string;
  readonly resolve: (result: {
    decision: 'approved' | 'edited_approved' | 'denied' | 'expired' | 'aborted';
    editedArgs?: Record<string, unknown>;
  }) => void;
}

interface PendingTakeoverWaiter {
  readonly botId: string;
  readonly runId: string;
  readonly threadId: string;
  readonly resolve: (resumed: boolean) => void;
}

interface ActiveRunState {
  readonly runId: string;
  readonly threadId: string;
  readonly botId: string;
  readonly controller: AbortController;
  readonly donePromise: Promise<Run>;
}

type EventListener = (event: ProtocolEvent) => void;

const RESEARCH_QUICK_TIMEOUT_MS = 10 * 60_000;
const RESEARCH_DEEP_TIMEOUT_MS = 45 * 60_000;

export class AgentHarness {
  public readonly repos: StorageRepositories;
  public readonly auditLog: AuditLog;
  public readonly securityGate: SecurityGate;
  public readonly delegationManager: DelegationManager;

  private readonly providers: Map<ProviderId, IModelProvider>;
  private containerRuntime?: IContainerRuntime;
  private readonly secretScrubber?: SecretScrubber;
  private readonly tools = new Map<string, HarnessTool>();
  private connectorRegistry?: BotToolResolver;
  private readonly dynamicToolProviders: BotToolResolver[] = [];
  private checkpointStore?: CheckpointStore;
  private folderSandbox?: HostFolderSandbox;
  private superpowerAvailabilityProvider?: SuperpowerAvailabilityProvider;
  private onOfflineModeChanged?: (enabled: boolean) => void;
  private readonly runtimeRegistry?: LocalRuntimeRegistry;
  private readonly researchServices?: ResearchServices;
  private readonly resolveMailSource?: (botId: string) => MailSource | null;
  private readonly codingServices?: CodingServices;
  private readonly customMemoryClient?: CustomMemoryClient;
  private readonly attachmentStore?: AttachmentStore;
  private readonly ocrAdapter?: OcrSidecarAdapter;
  private readonly maxToolRepairRetries: number;
  private readonly memoryPromptBudgetTokens: number;
  private readonly maxConcurrentInferences: number;
  private readonly runTimeoutMs: number;
  private readonly toolTimeoutMs: number;

  // Serialized two-lane priority inference queue (P0 interactive > P1 background)
  private readonly priorityQueue: PriorityInferenceQueue;
  private readonly threadMutex = new ThreadWriteMutex();
  private readonly p1RollingSummaryPending = new Set<string>();

  private readonly activeRuns = new Map<string, ActiveRunState>();
  private readonly pendingApprovals = new Map<string, PendingApprovalWaiter>();
  private readonly pendingTakeovers = new Map<string, PendingTakeoverWaiter>();
  private readonly idempotencyCache = new Map<string, { message: Message; run: Run }>();

  // Per-thread replayable event log
  private readonly threadEventSeq = new Map<string, number>();
  private readonly threadEventLog = new Map<string, ProtocolEvent[]>();
  private readonly threadListeners = new Map<string, Set<EventListener>>();
  private readonly globalListeners = new Set<EventListener>();
  private globalSeq = 0;

  constructor(options: AgentHarnessOptions) {
    this.repos = new StorageRepositories(options.db);
    this.providers = options.providers;
    this.auditLog = options.auditLog;
    this.containerRuntime = options.containerRuntime;
    this.securityGate = options.securityGate ?? new SecurityGate();
    this.secretScrubber = options.secretScrubber;
    if (this.secretScrubber) {
      this.auditLog.setRedactor(this.secretScrubber.createRedactor());
    }
    this.maxToolRepairRetries = options.maxToolRepairRetries ?? 2;
    this.memoryPromptBudgetTokens = options.memoryPromptBudgetTokens ?? 1500;
    this.maxConcurrentInferences = options.maxConcurrentInferences ?? 1;
    this.priorityQueue = new PriorityInferenceQueue({
      maxConcurrent: this.maxConcurrentInferences,
      p1IdleDelayMs: 3_000,
    });
    this.runTimeoutMs = options.runTimeoutMs ?? 120_000;
    this.toolTimeoutMs = options.toolTimeoutMs ?? 30_000;
    this.delegationManager = new DelegationManager(this, {
      ...(options.delegationTimeoutMs !== undefined
        ? { delegationTimeoutMs: options.delegationTimeoutMs }
        : {}),
    });
    this.connectorRegistry = options.connectorRegistry;
    if (options.dynamicToolProviders) {
      this.dynamicToolProviders.push(...options.dynamicToolProviders);
    }
    this.checkpointStore = options.checkpointStore;
    this.folderSandbox = options.folderSandbox;
    this.superpowerAvailabilityProvider = options.superpowerAvailabilityProvider;
    this.onOfflineModeChanged = options.onOfflineModeChanged;
    this.runtimeRegistry = options.runtimeRegistry;
    this.researchServices = options.researchServices;
    this.resolveMailSource = options.resolveMailSource;
    this.codingServices = options.codingServices;
    this.customMemoryClient = options.customMemoryClient;
    this.attachmentStore = options.attachmentStore;
    this.ocrAdapter = options.ocrAdapter;

    for (const tool of options.tools ?? []) {
      this.tools.set(tool.name, tool);
    }
  }

  public setContainerRuntime(runtime: IContainerRuntime | undefined): void {
    this.containerRuntime = runtime;
  }

  public setOfflineModeChangedListener(listener: (enabled: boolean) => void): void {
    this.onOfflineModeChanged = listener;
  }

  public setConnectorRegistry(registry: BotToolResolver): void {
    this.connectorRegistry = registry;
  }

  public addDynamicToolProvider(provider: BotToolResolver): void {
    this.dynamicToolProviders.push(provider);
  }

  public setSuperpowerAvailabilityProvider(provider: SuperpowerAvailabilityProvider): void {
    this.superpowerAvailabilityProvider = provider;
  }

  public registerTool(tool: HarnessTool): void {
    this.tools.set(tool.name, tool);
  }

  public listTools(): HarnessTool[] {
    return [...this.tools.values()];
  }

  // --- v1.3 Superpowers, Folders, Tool Invocations & Checkpoints ---

  private buildSuperpowerStatuses(
    botId: string,
    overrides: SuperpowerAvailabilityMap,
  ): SuperpowerStatus[] {
    const bot = this.repos.bots.getById(botId);
    if (!bot) {
      throw new StorageError('not_found', `Bot ${botId} not found.`);
    }
    const stored = new Map(
      this.repos.superpowers.listByBot(botId).map((row) => [row.powerId, row]),
    );

    return SUPERPOWER_IDS.map((powerId) => {
      const saved = stored.get(powerId);
      const maxMode: 'ask' | 'allow' = powerId === 'delete_files' ? 'ask' : 'allow';
      let available = true;
      let unavailableReason: string | undefined;

      if (overrides[powerId]) {
        available = overrides[powerId]!.available;
        unavailableReason = overrides[powerId]!.unavailableReason;
      } else if (powerId === 'run_commands') {
        available = Boolean(this.containerRuntime);
        if (!available) {
          unavailableReason = 'Install Podman or start Docker Desktop in WSL2 to unlock.';
        }
      } else if (powerId === 'web_search') {
        available = false;
        unavailableReason = 'Local SearXNG not running on 127.0.0.1:8080.';
      } else if (powerId === 'web_read') {
        available = false;
        unavailableReason =
          'External Firecrawl Local companion not running on 127.0.0.1:3002 (FIRECRAWL_CLOUD=off).';
      } else if (powerId === 'browser_control') {
        available = Boolean(this.containerRuntime);
        if (!available) {
          unavailableReason = 'Install Podman or start Docker Desktop in WSL2 to unlock.';
        }
      }

      return {
        powerId,
        mode: saved?.mode ?? 'off',
        maxMode,
        available,
        ...(unavailableReason ? { unavailableReason } : {}),
        configJson: saved?.configJson ?? null,
      };
    });
  }

  public listSuperpowers(botId: string): SuperpowerStatus[] {
    const raw = this.superpowerAvailabilityProvider?.();
    const overrides =
      raw && typeof (raw as Promise<unknown>).then !== 'function'
        ? (raw as SuperpowerAvailabilityMap)
        : {};
    return this.buildSuperpowerStatuses(botId, overrides);
  }

  public async listSuperpowersAsync(botId: string): Promise<SuperpowerStatus[]> {
    const overrides = (await this.superpowerAvailabilityProvider?.()) ?? {};
    return this.buildSuperpowerStatuses(botId, overrides);
  }

  public setBotSuperpower(
    botId: string,
    powerId: SuperpowerId,
    mode: SuperpowerMode,
    configJson?: string | null,
  ): BotSuperpower {
    const updated = this.repos.superpowers.setMode(botId, powerId, mode, configJson);
    this.auditLog.append(
      'bot_superpower_updated',
      { powerId, mode },
      { botId },
    );
    return updated;
  }

  public listBotFolders(botId: string): BotFolderGrant[] {
    const bot = this.repos.bots.getById(botId);
    if (!bot) {
      throw new StorageError('not_found', `Bot ${botId} not found.`);
    }
    return this.repos.folders.listByBot(botId);
  }

  public addBotFolder(botId: string, folderPath: string): BotFolderGrant {
    const grant = this.repos.folders.add(botId, folderPath);
    this.auditLog.append(
      'bot_folder_granted',
      { folderId: grant.id, folderPath: grant.folderPath },
      { botId },
    );
    return grant;
  }

  public removeBotFolder(botId: string, folderId: string): boolean {
    const removed = this.repos.folders.remove(botId, folderId);
    if (removed) {
      this.auditLog.append('bot_folder_revoked', { folderId }, { botId });
    }
    return removed;
  }

  public listToolInvocations(threadId: string): ToolInvocation[] {
    return this.repos.toolInvocations.listByThread(threadId);
  }

  public rewindCheckpoint(botId: string, checkpointId: string): RewindResult {
    const bot = this.repos.bots.getById(botId);
    if (!bot) {
      throw new StorageError('not_found', `Bot ${botId} not found.`);
    }
    if (!this.checkpointStore) {
      throw new StorageError('validation_error', 'CheckpointStore is not configured.');
    }
    const result = this.checkpointStore.rewind(botId, checkpointId, this.folderSandbox);
    this.auditLog.append(
      'checkpoint_rewound',
      { checkpointId, restoredPath: result.restoredPath, deletedNewFile: result.deletedNewFile },
      { botId },
    );
    return result;
  }

  public setProvider(provider: IModelProvider): void {
    this.providers.set(provider.providerId, provider);
  }

  public listModelProfiles(): ModelProfile[] {
    return this.repos.modelProfiles.list();
  }

  public getModelProfile(providerId: ProviderId, modelId: string): ModelProfile | null {
    return this.repos.modelProfiles.get(providerId, modelId);
  }

  public overrideModelProfile(
    providerId: ProviderId,
    modelId: string,
    override: {
      userOverrideTier?: ModelProfileTier | null;
      userOverrideContextLength?: number | null;
    },
  ): ModelProfile | null {
    return this.repos.modelProfiles.setOverride(providerId, modelId, override);
  }

  public getBotModelWarning(botId: string): string | null {
    const bot = this.repos.bots.getById(botId);
    if (!bot) return null;
    const profile = this.repos.modelProfiles.get(bot.providerId, bot.modelId);
    if (!profile) return null;
    return assessModelSuitabilityForBot(profile, bot.roleId ?? 'custom');
  }

  /**
   * Run the empirical 4-check capability test for a model using the SAME single-job
   * inference queue as all bot runs, then save the profile.
   */
  public async testAndSaveModelProfile(
    providerId: ProviderId,
    modelId: string,
    signal?: AbortSignal,
  ): Promise<ModelProfile> {
    const provider = this.providers.get(providerId);
    if (!provider) {
      throw new StorageError('not_found', `Model provider "${providerId}" is not configured.`);
    }
    const controller = new AbortController();
    const effectiveSignal = signal ?? controller.signal;
    const probeId = `probe_${crypto.randomUUID().slice(0, 12)}`;
    const acquired = await this.acquireInferenceSlot(probeId, effectiveSignal);
    if (!acquired || effectiveSignal.aborted) {
      throw new StorageError('conflict', 'Model capability probe aborted before starting.');
    }
    try {
      const measured = await probeModelCapabilities(provider, providerId, modelId, effectiveSignal);
      const saved = this.repos.modelProfiles.upsert(measured);
      this.auditLog.append('model_profile_tested', {
        providerId,
        modelId,
        tier: saved.tier,
        contextLength: saved.contextLength,
        scores: {
          validJson: saved.validJsonScore,
          toolChoice: saved.toolChoiceScore,
          instruction: saved.instructionScore,
          multiStep: saved.multiStepScore,
        },
      });
      return saved;
    } finally {
      this.releaseInferenceSlot();
    }
  }

  public async listModels(): Promise<ModelInfo[]> {
    const all: ModelInfo[] = [];
    for (const provider of this.providers.values()) {
      try {
        const models = await provider.listModels();
        all.push(...models);
      } catch {
        // Ignore unavailable local provider during discovery
      }
    }
    return all;
  }

  private scrubText(text: string): string {
    return this.secretScrubber ? this.secretScrubber.scrubText(text) : text;
  }

  private scrubChatMessages(msgs: readonly ChatMessage[]): ChatMessage[] {
    if (!this.secretScrubber) return [...msgs];
    const scrubber = this.secretScrubber;
    return msgs.map((m) => ({
      ...m,
      content: scrubber.scrubText(m.content),
      ...(m.toolCalls
        ? {
            toolCalls: m.toolCalls.map((tc) => ({
              ...tc,
              arguments: scrubber.scrubObject(tc.arguments),
              ...(tc.rawArguments !== undefined
                ? { rawArguments: scrubber.scrubText(tc.rawArguments) }
                : {}),
            })),
          }
        : {}),
    }));
  }

  // --- Bot CRUD & Model Switching (REQ-001, REQ-002) ---

  public createBot(input: CreateBotInput): Bot {
    const bot = this.repos.bots.create(input);
    this.auditLog.append('bot_created', {
      name: bot.name,
      providerId: bot.providerId,
      modelId: bot.modelId,
      autonomyLevel: bot.autonomyLevel,
    }, { botId: bot.id });
    return bot;
  }

  public getBot(botId: string): Bot | null {
    return this.repos.bots.getById(botId);
  }

  public listBots(): Bot[] {
    return this.repos.bots.list();
  }

  public updateBot(botId: string, patch: UpdateBotInput): Bot | null {
    const updated = this.repos.bots.update(botId, patch);
    if (updated) {
      this.auditLog.append('bot_updated', { patch }, { botId });
      if (patch.status) {
        this.emitGlobalEvent({
          type: 'bot_status_changed',
          botId: updated.id,
          status: updated.status,
        });
      }
    }
    return updated;
  }

  /**
   * Switch a bot's model/provider while preserving 100% of chat history,
   * memories, files, routines, and permissions (REQ-002).
   */
  public switchBotModel(
    botId: string,
    providerId: ProviderId,
    modelId: string,
  ): Bot | null {
    const existing = this.repos.bots.getById(botId);
    if (!existing) return null;
    const updated = this.repos.bots.update(botId, { providerId, modelId });
    if (updated) {
      this.auditLog.append(
        'bot_model_switched',
        {
          fromProviderId: existing.providerId,
          fromModelId: existing.modelId,
          toProviderId: providerId,
          toModelId: modelId,
        },
        { botId },
      );
    }
    return updated;
  }

  public getBotDeletePreview(botId: string): BotDeletePreview | null {
    return this.repos.bots.getDeletePreview(botId);
  }

  public async transferBotData(
    sourceBotId: string,
    targetBotId: string,
    dataDir?: string,
  ): Promise<TransferBotResult> {
    await this.stopActiveRunsForBot(sourceBotId);
    const result = this.repos.bots.transferData(sourceBotId, targetBotId, dataDir);
    this.auditLog.append(
      'bot_transferred',
      {
        sourceBotId,
        targetBotId,
        movedThreads: result.movedThreads,
        movedMemories: result.movedMemories,
        droppedMemories: result.droppedMemories,
        copiedFiles: result.copiedFiles,
      },
      { botId: targetBotId },
    );
    return result;
  }

  public async deleteBot(botId: string): Promise<boolean> {
    await this.stopActiveRunsForBot(botId);
    const deleted = this.repos.bots.delete(botId);
    if (deleted) {
      this.attachmentStore?.deleteBotAttachments(botId);
      this.auditLog.append('bot_deleted', {}, { botId });
    }
    return deleted;
  }

  public setActiveWorkspaceSlot(botId: string, slot: number): Bot | null {
    const updated = this.repos.bots.setActiveWorkspaceSlot(botId, slot);
    if (updated) {
      this.auditLog.append('bot_workspace_slot_changed', { activeWorkspaceSlot: slot }, { botId });
    }
    return updated;
  }

  // --- Threads & Messages ---

  public createThread(input: CreateThreadInput): Thread {
    return this.repos.threads.create(input);
  }

  public getThread(threadId: string): Thread | null {
    return this.repos.threads.getById(threadId);
  }

  public listThreads(botId?: string): Thread[] {
    return botId ? this.repos.threads.listByBot(botId) : this.repos.threads.listAll();
  }

  public updateThread(threadId: string, patch: UpdateThreadInput): Thread | null {
    return this.repos.threads.update(threadId, patch);
  }

  public assignThreadToSlot(
    botId: string,
    threadId: string,
    slot: number,
    displaceToHistory = false,
  ): AssignThreadToSlotResult {
    const result = this.repos.threads.assignToSlot(botId, threadId, slot, displaceToHistory);
    this.auditLog.append(
      'thread_slot_assigned',
      {
        threadId,
        slot,
        displacedThreadId: result.displacedThread?.id ?? null,
      },
      { botId },
    );
    return result;
  }

  public reorderThreads(botId: string, orderedThreadIds: readonly string[]): Thread[] {
    return this.repos.threads.reorderForBot(botId, orderedThreadIds);
  }

  public async deleteThread(threadId: string): Promise<boolean> {
    await this.stopActiveRunsForThread(threadId);
    const existing = this.repos.threads.getById(threadId);
    const deleted = this.repos.threads.delete(threadId);
    if (deleted) {
      if (existing?.primaryBotId) {
        this.attachmentStore?.deleteThreadAttachments(existing.primaryBotId, threadId);
      }
      this.auditLog.append('thread_deleted', { threadId });
    }
    return deleted;
  }

  public listMessages(threadId: string, afterSeq = 0): Message[] {
    return this.repos.messages.listByThread(threadId, afterSeq);
  }

  public async editUserMessage(
    threadId: string,
    messageId: string,
    newContentMd: string,
  ): Promise<Message> {
    const thread = this.repos.threads.getById(threadId);
    if (!thread) {
      throw new StorageError('not_found', `Thread ${threadId} not found.`);
    }
    const existing = this.repos.messages.getById(messageId);
    if (!existing || existing.threadId !== threadId) {
      throw new StorageError('not_found', `Message ${messageId} not found in thread ${threadId}.`);
    }
    if (existing.senderType !== 'user') {
      throw new StorageError('forbidden', 'Only user messages can be edited.');
    }
    if (!newContentMd.trim()) {
      throw new StorageError('validation_error', 'Message content cannot be empty.');
    }

    await this.stopActiveRunsForThread(threadId);
    const updated = this.repos.messages.updateContent(messageId, this.scrubText(newContentMd));
    this.auditLog.append(
      'message_edited',
      { threadId, messageId },
      { botId: thread.primaryBotId ?? undefined },
    );
    return updated;
  }

  public async deleteUserMessage(threadId: string, messageId: string): Promise<boolean> {
    const thread = this.repos.threads.getById(threadId);
    if (!thread) {
      throw new StorageError('not_found', `Thread ${threadId} not found.`);
    }
    const existing = this.repos.messages.getById(messageId);
    if (!existing || existing.threadId !== threadId) {
      throw new StorageError('not_found', `Message ${messageId} not found in thread ${threadId}.`);
    }
    if (existing.senderType !== 'user') {
      throw new StorageError('forbidden', 'Only user messages can be deleted.');
    }

    await this.stopActiveRunsForThread(threadId);
    const deleted = this.repos.messages.delete(messageId);
    if (deleted) {
      this.auditLog.append(
        'message_deleted',
        { threadId, messageId },
        { botId: thread.primaryBotId ?? undefined },
      );
    }
    return deleted;
  }

  public async rerunFromUserMessage(
    threadId: string,
    messageId: string,
    newContentMd?: string,
  ): Promise<RerunResult> {
    const thread = this.repos.threads.getById(threadId);
    if (!thread) {
      throw new StorageError('not_found', `Thread ${threadId} not found.`);
    }
    const targetMsg = this.repos.messages.getById(messageId);
    if (!targetMsg || targetMsg.threadId !== threadId) {
      throw new StorageError('not_found', `Message ${messageId} not found in thread ${threadId}.`);
    }
    if (targetMsg.senderType !== 'user') {
      throw new StorageError('forbidden', 'Only user messages can be rerun.');
    }
    if (newContentMd !== undefined && !newContentMd.trim()) {
      throw new StorageError('validation_error', 'Message content cannot be empty.');
    }

    const botId = thread.primaryBotId;
    if (!botId) {
      throw new StorageError('validation_error', `Thread ${threadId} has no primary bot.`);
    }
    const bot = this.repos.bots.getById(botId);
    if (!bot) {
      throw new StorageError('not_found', `Bot ${botId} not found.`);
    }

    await this.stopActiveRunsForThread(threadId);

    const updatedMsg =
      newContentMd !== undefined
        ? this.repos.messages.updateContent(messageId, this.scrubText(newContentMd))
        : targetMsg;

    const priorSideEffects = this.repos.executedSideEffects.listByThreadFromSeq(
      threadId,
      targetMsg.seq,
    );
    const deletedMessages = this.repos.messages.deleteAfterSeq(threadId, targetMsg.seq);

    const runHandle = await this.startRun(botId, threadId, updatedMsg.contentMd, 'chat', {
      triggerMessageSeq: updatedMsg.seq,
      priorSideEffects,
    });

    this.auditLog.append(
      'message_rerun',
      {
        threadId,
        messageId,
        deletedMessages,
        priorSideEffectsCount: priorSideEffects.length,
      },
      { botId, runId: runHandle.run.id },
    );

    return {
      message: updatedMsg,
      runHandle,
      deletedMessages,
      priorSideEffectsCount: priorSideEffects.length,
    };
  }

  public searchMessages(options: SearchMessagesOptions): SearchResult[] {
    return this.repos.search.messages(options);
  }

  // --- Memories (REQ-012) ---

  public createMemory(input: CreateMemoryInput): BotMemory {
    const mem = this.repos.memories.create(input);
    this.auditLog.append(
      'memory_created',
      { memoryId: mem.id, category: mem.category, provenance: mem.provenance },
      { botId: mem.botId },
    );
    return mem;
  }

  public listMemories(botId: string): BotMemory[] {
    return this.repos.memories.listByBot(botId);
  }

  public updateMemory(memoryId: string, patch: UpdateMemoryInput): BotMemory | null {
    const updated = this.repos.memories.update(memoryId, patch);
    if (updated) {
      this.auditLog.append('memory_updated', { memoryId }, { botId: updated.botId });
    }
    return updated;
  }

  public deleteMemory(memoryId: string): boolean {
    return this.repos.memories.delete(memoryId);
  }

  // --- Shared User Profile & Task Progress (v2.1) ---

  public createUserProfileMemory(input: {
    category: MemoryCategory;
    content: string;
    pinned?: boolean;
  }): UserProfileEntry {
    const entry = this.repos.userProfile.create({
      category: input.category,
      content: this.scrubText(input.content),
      pinned: input.pinned,
    });
    this.auditLog.append('user_profile_created', { id: entry.id, category: entry.category });
    return entry;
  }

  public listUserProfileMemories(): UserProfileEntry[] {
    return this.repos.userProfile.list();
  }

  public deleteUserProfileMemory(id: string): boolean {
    return this.repos.userProfile.delete(id);
  }

  public getTaskProgress(threadId: string, botId: string): TaskProgress | null {
    return this.repos.taskProgress.get(threadId, botId);
  }

  public getContextLengthOverride(): number | null {
    const row = this.repos.settings.get('context_length_override');
    if (!row) return null;
    try {
      const parsed: unknown = JSON.parse(row.valueJson);
      return typeof parsed === 'number' && Number.isFinite(parsed) && parsed >= 1024
        ? Math.floor(parsed)
        : null;
    } catch {
      return null;
    }
  }

  public setContextLengthOverride(contextLength: number | null): void {
    if (contextLength === null) {
      this.repos.settings.set('context_length_override', null);
      return;
    }
    const clamped = Math.max(1024, Math.min(262_144, Math.floor(contextLength)));
    this.repos.settings.set('context_length_override', clamped);
  }

  private resolveEffectiveContextLength(modelContextLength: number): number {
    const override = this.getContextLengthOverride();
    const detected =
      Number.isFinite(modelContextLength) && modelContextLength > 0 ? modelContextLength : 8192;
    return override ? Math.min(override, detected) : detected;
  }

  // --- Activity & Usage ---

  public listActivityEvents(botId: string, limit = 100): ActivityEvent[] {
    return this.repos.activityEvents.listByBot(botId, limit);
  }

  public listRunTraces(botId: string, limit = 100): RunTrace[] {
    return this.repos.runTraces.listByBot(botId, limit);
  }

  public listRunTracesByRun(runId: string): RunTrace[] {
    return this.repos.runTraces.listByRun(runId);
  }

  public listUsageDaily(botId: string): UsageDaily[] {
    return this.repos.usageDaily.listByBot(botId);
  }

  public getRun(runId: string): Run | null {
    return this.repos.runs.getById(runId);
  }

  public getApproval(approvalId: string): Approval | null {
    return this.repos.approvals.getById(approvalId);
  }

  public listPendingApprovals(botId: string): Approval[] {
    return this.repos.approvals.listPendingByBot(botId);
  }

  // --- Offline Setting ---

  public getBotWorkspaceRoots(botId: string): string[] {
    return this.folderSandbox ? this.folderSandbox.getGrantedRoots(botId) : [];
  }

  public isOfflineMode(): boolean {
    return this.repos.settings.getBoolean('offline_mode', false);
  }

  public setOfflineMode(enabled: boolean): void {
    this.repos.settings.set('offline_mode', enabled);
    this.auditLog.append('offline_mode_changed', { enabled });
    this.onOfflineModeChanged?.(enabled);
  }

  // --- Send Message + Start Run ---

  public appendAndEmitUserMessage(threadId: string, contentMd: string): Message {
    const scrubbed = this.scrubText(contentMd);
    const message = this.repos.messages.append({
      threadId,
      senderType: 'user',
      contentMd: scrubbed,
    });
    this.emitThreadEvent(threadId, {
      type: 'message_created',
      threadId,
      message,
    });
    return message;
  }

  public async triggerBotTurnOnThread(
    botId: string,
    threadId: string,
    queryText: string,
    triggerKind: TriggerKind = 'handoff',
    initialTainted = false,
  ): Promise<RunHandle> {
    return this.startRun(botId, threadId, this.scrubText(queryText), triggerKind, {
      initialTainted,
    });
  }

  public async sendUserMessage(
    threadId: string,
    contentMd: string,
    options?: {
      idempotencyKey?: string;
      triggerKind?: TriggerKind;
      botId?: string;
      initialTainted?: boolean;
      research?: ResearchRunOptions;
      inbox?: InboxRunOptions;
      coding?: CodeRunOptions;
      doneCheck?: DoneCheckFn;
      protectTestFiles?: boolean;
      images?: readonly ChatImageInput[];
    },
  ): Promise<{ message: Message; runHandle: RunHandle; deduplicated: boolean }> {
    const idempKey = options?.idempotencyKey
      ? `${threadId}:${options.idempotencyKey}`
      : undefined;

    if (idempKey) {
      const cached = this.idempotencyCache.get(idempKey);
      if (cached) {
        const active = this.activeRuns.get(cached.run.id);
        const currentRun = this.repos.runs.getById(cached.run.id) ?? cached.run;
        return {
          message: cached.message,
          runHandle: {
            run: currentRun,
            done: active ? active.donePromise : Promise.resolve(currentRun),
          },
          deduplicated: true,
        };
      }
    }

    const thread = this.repos.threads.getById(threadId);
    if (!thread) {
      throw new StorageError('not_found', `Thread ${threadId} not found.`);
    }

    const botId = options?.botId ?? thread.primaryBotId;
    if (!botId) {
      throw new StorageError('validation_error', `Thread ${threadId} has no primary bot.`);
    }

    const bot = this.repos.bots.getById(botId);
    if (!bot) {
      throw new StorageError('not_found', `Bot ${botId} not found.`);
    }

    // Validate image attachments up-front before writing message row
    const incomingImages = options?.images ?? [];
    if (incomingImages.length > 0 && this.attachmentStore) {
      this.attachmentStore.validateImages(incomingImages);
    }

    const safeContentMd = this.scrubText(contentMd);
    const savedAttachmentsMeta: Array<{
      id: string;
      kind: 'image';
      mimeType: string;
      filename: string;
      byteSize: number;
    }> = [];
    const message = this.repos.messages.append({
      threadId,
      senderType: 'user',
      contentMd: safeContentMd,
    });

    if (incomingImages.length > 0 && this.attachmentStore) {
      for (const img of incomingImages) {
        const stored = this.attachmentStore.saveImage(botId, threadId, img);
        this.repos.v24.insertAttachment({
          id: stored.id,
          messageId: message.id,
          threadId,
          botId,
          mimeType: stored.mimeType,
          filename: stored.filename,
          storageRelPath: stored.storageRelPath,
          byteSize: stored.byteSize,
          width: stored.width,
          height: stored.height,
        });
        savedAttachmentsMeta.push({
          id: stored.id,
          kind: 'image',
          mimeType: stored.mimeType,
          filename: stored.filename,
          byteSize: stored.byteSize,
        });
      }
      const attJson = JSON.stringify(savedAttachmentsMeta);
      this.repos.db
        .prepare('UPDATE messages SET attachments_json = ? WHERE id = ?')
        .run(attJson, message.id);
      message.attachmentsJson = attJson;
    }

    this.emitThreadEvent(threadId, {
      type: 'message_created',
      threadId,
      botId,
      message,
    });

    const runHandle = await this.startRun(
      botId,
      threadId,
      safeContentMd,
      options?.triggerKind ?? 'chat',
      {
        initialTainted: options?.initialTainted,
        triggerMessageSeq: message.seq,
        research: options?.research,
        inbox: options?.inbox,
        coding: options?.coding,
        doneCheck: options?.doneCheck,
        protectTestFiles: options?.protectTestFiles,
      },
    );

    if (idempKey) {
      this.idempotencyCache.set(idempKey, { message, run: runHandle.run });
    }

    return { message, runHandle, deduplicated: false };
  }

  public async startRun(
    botId: string,
    threadId: string,
    input: string,
    trigger: TriggerKind = 'chat',
    options?: {
      initialTainted?: boolean;
      triggerMessageSeq?: number;
      priorSideEffects?: readonly ExecutedSideEffect[];
      runTimeoutMs?: number;
      toolTimeoutMs?: number;
      research?: ResearchRunOptions & { jobId?: string };
      inbox?: InboxRunOptions;
      coding?: CodeRunOptions;
      doneCheck?: DoneCheckFn;
      protectTestFiles?: boolean;
      images?: readonly ChatImageInput[];
    },
  ): Promise<RunHandle> {
    const bot = this.repos.bots.getById(botId);
    if (!bot) {
      throw new StorageError('not_found', `Bot ${botId} not found.`);
    }
    const thread = this.repos.threads.getById(threadId);
    if (!thread) {
      throw new StorageError('not_found', `Thread ${threadId} not found.`);
    }

    let triggerMessageSeq = options?.triggerMessageSeq;
    if (triggerMessageSeq === undefined) {
      const msgs = this.repos.messages.listByThread(threadId);
      const lastUser = [...msgs].reverse().find((m) => m.senderType === 'user');
      triggerMessageSeq = lastUser?.seq ?? msgs[msgs.length - 1]?.seq ?? 0;
    }

    const run = this.repos.runs.create({
      threadId,
      botId,
      triggerKind: trigger,
      modelId: bot.modelId,
      status: 'queued',
      tainted: Boolean(options?.initialTainted || trigger === 'webhook'),
    });

    this.emitThreadEvent(threadId, {
      type: 'run_status_changed',
      threadId,
      botId,
      runId: run.id,
      status: 'queued',
    });

    const controller = new AbortController();
    const donePromise = this.executeRunLifecycle(
      run.id,
      botId,
      threadId,
      input,
      controller.signal,
      triggerMessageSeq,
      options?.priorSideEffects ?? [],
      {
        runTimeoutMs:
          options?.runTimeoutMs ??
          (bot.roleId === 'researcher' && this.researchServices
            ? options?.research?.depth === 'deep' || /^\s*\/?deep\b/i.test(input)
              ? RESEARCH_DEEP_TIMEOUT_MS
              : RESEARCH_QUICK_TIMEOUT_MS
            : this.runTimeoutMs),
        toolTimeoutMs: options?.toolTimeoutMs ?? this.toolTimeoutMs,
      },
      options?.research,
      options?.inbox,
      options?.coding,
      options?.doneCheck,
      options?.protectTestFiles,
    );

    this.activeRuns.set(run.id, {
      runId: run.id,
      threadId,
      botId,
      controller,
      donePromise,
    });

    void donePromise.finally(() => {
      this.activeRuns.delete(run.id);
    });

    return { run, done: donePromise };
  }

  // --- Approvals (Trusted Channel resolves) ---

  public async resolveApproval(
    approvalId: string,
    decision: 'approved' | 'edited_approved' | 'denied' | 'expired',
    editedArgs?: Record<string, unknown>,
  ): Promise<Approval> {
    const existing = this.repos.approvals.getById(approvalId);
    if (!existing) {
      throw new StorageError('not_found', `Approval ${approvalId} not found.`);
    }
    if (existing.status !== 'pending') {
      throw new StorageError('conflict', `Approval ${approvalId} is already ${existing.status}.`);
    }

    let edited: { argsJson: string; argsSha256: string } | undefined;
    if (decision === 'edited_approved' && editedArgs) {
      edited = {
        argsJson: JSON.stringify(editedArgs),
        argsSha256: canonicalArgsSha256(editedArgs),
      };
    }

    const resolved = this.repos.approvals.resolve(approvalId, decision, edited);
    if (!resolved) {
      throw new StorageError('conflict', `Approval ${approvalId} could not be resolved.`);
    }

    const run = this.repos.runs.getById(existing.runId);
    this.auditLog.append(
      'approval_resolved',
      { approvalId, decision, toolName: existing.toolName },
      { botId: existing.botId, runId: existing.runId },
    );

    this.repos.activityEvents.append({
      botId: existing.botId,
      runId: existing.runId,
      kind: 'approval',
      summary: `Approval ${decision}: ${existing.summaryText}`,
      detailJson: JSON.stringify({ approvalId, decision, toolName: existing.toolName }),
    });

    if (run) {
      this.emitThreadEvent(run.threadId, {
        type: 'approval_resolved',
        threadId: run.threadId,
        botId: existing.botId,
        runId: existing.runId,
        approvalId,
        decision,
      });
    }

    const waiter = this.pendingApprovals.get(approvalId);
    if (waiter) {
      this.pendingApprovals.delete(approvalId);
      waiter.resolve({ decision, editedArgs });
    }

    return resolved;
  }

  // --- Stop & Global Stop (< 500 ms SLA) ---

  public async stopRun(runId: string): Promise<boolean> {
    const active = this.activeRuns.get(runId);
    if (!active) {
      const existing = this.repos.runs.getById(runId);
      if (
        existing &&
        (existing.status === 'queued' ||
          existing.status === 'running' ||
          existing.status === 'waiting_approval' ||
          existing.status === 'waiting_takeover')
      ) {
        this.repos.runs.updateStatus(runId, 'stopped');
        this.repos.bots.update(existing.botId, { status: 'idle' });
        return true;
      }
      return false;
    }

    active.controller.abort();
    this.cancelPendingApprovalsForRun(runId);
    this.cancelPendingTakeoversForRun(runId);
    this.removeFromInferenceQueue(runId);

    this.repos.runs.updateStatus(runId, 'stopped');
    this.repos.bots.update(active.botId, { status: 'idle' });

    this.emitThreadEvent(active.threadId, {
      type: 'run_status_changed',
      threadId: active.threadId,
      botId: active.botId,
      runId,
      status: 'stopped',
    });
    this.emitThreadEvent(active.threadId, {
      type: 'bot_status_changed',
      threadId: active.threadId,
      botId: active.botId,
      status: 'idle',
    });

    return true;
  }

  public async stopActiveRunsForThread(threadId: string): Promise<void> {
    const promises: Promise<unknown>[] = [];
    for (const active of this.activeRuns.values()) {
      if (active.threadId === threadId) {
        promises.push(this.stopRun(active.runId));
        promises.push(active.donePromise.catch(() => undefined));
      }
    }
    for (const run of this.repos.runs.listByThread(threadId)) {
      if (
        run.status === 'queued' ||
        run.status === 'running' ||
        run.status === 'waiting_approval' ||
        run.status === 'waiting_takeover'
      ) {
        promises.push(this.stopRun(run.id));
      }
    }
    if (promises.length > 0) {
      await Promise.all(promises);
    }
  }

  private async stopActiveRunsForBot(botId: string): Promise<void> {
    const promises: Promise<unknown>[] = [];
    for (const active of this.activeRuns.values()) {
      if (active.botId === botId) {
        promises.push(this.stopRun(active.runId));
        promises.push(active.donePromise.catch(() => undefined));
      }
    }
    for (const run of this.repos.runs.listActive()) {
      if (run.botId === botId) {
        promises.push(this.stopRun(run.id));
      }
    }
    if (promises.length > 0) {
      await Promise.all(promises);
    }
  }

  public async stopAll(
    reason: 'user_global_stop' = 'user_global_stop',
  ): Promise<{ stoppedRunIds: string[]; elapsedMs: number }> {
    const startMs = Date.now();
    const stoppedIds = new Set<string>();
    const affectedBots = new Set<string>();
    const affectedThreads = new Set<string>();

    // 1. Abort all active controllers immediately
    for (const [runId, active] of this.activeRuns.entries()) {
      stoppedIds.add(runId);
      affectedBots.add(active.botId);
      affectedThreads.add(active.threadId);
      active.controller.abort();
      this.cancelPendingApprovalsForRun(runId);
      this.cancelPendingTakeoversForRun(runId);
      this.removeFromInferenceQueue(runId);
    }

    // 2. Also mark any DB-active runs as stopped
    for (const run of this.repos.runs.listActive()) {
      stoppedIds.add(run.id);
      affectedBots.add(run.botId);
      affectedThreads.add(run.threadId);
      this.repos.runs.updateStatus(run.id, 'stopped');
    }

    // 3. Freeze all containers if runtime wired
    if (this.containerRuntime) {
      await this.containerRuntime.freezeAll();
    }

    // 4. Reset affected bots to idle and record activity
    for (const botId of affectedBots) {
      this.repos.bots.update(botId, { status: 'idle' });
      this.repos.activityEvents.append({
        botId,
        kind: 'global_stop',
        summary: 'Global Stop triggered by user.',
        detailJson: JSON.stringify({ reason, stoppedRunIds: [...stoppedIds] }),
      });
    }

    const stoppedRunIds = [...stoppedIds];

    // 5. Append HMAC audit log entry for user_global_stop
    this.auditLog.append(reason, { stoppedRunIds });

    // 6. Broadcast global_stop event
    for (const threadId of affectedThreads) {
      this.emitThreadEvent(threadId, {
        type: 'global_stop',
        threadId,
        reason,
        stoppedRunIds,
      });
    }
    this.emitGlobalEvent({
      type: 'global_stop',
      reason,
      stoppedRunIds,
    });

    return { stoppedRunIds, elapsedMs: Date.now() - startMs };
  }

  // --- Event Subscription & Replay (?after=<seq>) ---

  public getThreadEventsAfter(threadId: string, afterSeq = 0): ProtocolEvent[] {
    const log = this.threadEventLog.get(threadId) ?? [];
    return log.filter((ev) => ev.seq > afterSeq);
  }

  public addThreadEventListener(threadId: string, listener: EventListener): () => void {
    let set = this.threadListeners.get(threadId);
    if (!set) {
      set = new Set();
      this.threadListeners.set(threadId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  }

  public addGlobalEventListener(listener: EventListener): () => void {
    this.globalListeners.add(listener);
    return () => {
      this.globalListeners.delete(listener);
    };
  }

  public async *subscribeEvents(
    threadId: string,
    afterSeq = 0,
    signal?: AbortSignal,
  ): AsyncIterable<ProtocolEvent> {
    const backlog = this.getThreadEventsAfter(threadId, afterSeq);
    let lastYielded = afterSeq;
    for (const ev of backlog) {
      if (signal?.aborted) return;
      lastYielded = ev.seq;
      yield ev;
    }

    const queue: ProtocolEvent[] = [];
    let wake: (() => void) | null = null;

    const unsubscribe = this.addThreadEventListener(threadId, (ev) => {
      if (ev.seq <= lastYielded) return;
      queue.push(ev);
      if (wake) {
        const fn = wake;
        wake = null;
        fn();
      }
    });

    const onAbort = () => {
      if (wake) {
        const fn = wake;
        wake = null;
        fn();
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      while (!signal?.aborted) {
        if (queue.length > 0) {
          const next = queue.shift()!;
          lastYielded = next.seq;
          yield next;
        } else {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      }
    } finally {
      unsubscribe();
      signal?.removeEventListener('abort', onAbort);
    }
  }

  // --- Internal Execution Engine ---

  private async acquireInferenceSlot(runId: string, signal: AbortSignal): Promise<boolean> {
    const res = await this.priorityQueue.acquire(runId, signal, 'p0');
    return res.acquired;
  }

  private releaseInferenceSlot(runId = 'p0'): void {
    this.priorityQueue.release(runId, 'p0');
  }

  public async acquireBackgroundInferenceSlot(
    jobId: string,
    signal: AbortSignal,
  ): Promise<{ acquired: boolean; preemptSignal?: AbortSignal }> {
    return this.priorityQueue.acquire(jobId, signal, 'p1');
  }

  public releaseBackgroundInferenceSlot(jobId: string): void {
    this.priorityQueue.release(jobId, 'p1');
  }

  public getRunContextBreakdown(runId: string) {
    return this.repos.v24.getContextBreakdownByRun(runId);
  }

  public getLatestThreadContextBreakdown(threadId: string) {
    return this.repos.v24.getLatestContextBreakdownForThread(threadId);
  }

  public listEntities(botId: string, includeGlobal = true) {
    const entities = this.repos.v24.listEntities(botId, includeGlobal);
    const relations = this.repos.v24.listRelationsForEntities(entities.map((e) => e.id));
    return { entities, relations };
  }

  public deleteEntity(entityId: string): boolean {
    const ok = this.repos.v24.deleteEntity(entityId);
    if (ok) {
      this.auditLog.append('entity_deleted', { entityId }, {});
    }
    return ok;
  }

  public getAttachmentBinary(attachmentId: string): { mimeType: string; filename: string; data: Buffer } | null {
    const rec = this.repos.v24.getAttachmentById(attachmentId);
    if (!rec || !this.attachmentStore) return null;
    const data = this.attachmentStore.readImageBuffer(rec.storageRelPath);
    if (!data) return null;
    return { mimeType: rec.mimeType, filename: rec.filename, data };
  }

  public listMessageAttachments(messageId: string) {
    return this.repos.v24.listAttachmentsByMessage(messageId);
  }

  public scrubExternalText(text: string): string {
    return this.scrubText(text);
  }

  public async runWithThreadLock<T>(threadId: string, fn: () => Promise<T> | T): Promise<T> {
    return this.threadMutex.withLock(threadId, fn);
  }

  /**
   * Schedule an async P1 rolling summary for a thread when unsummarized history
   * grows beyond 12 messages (leaving the last 4 turns verbatim).
   * Preempted immediately if a P0 interactive turn arrives.
   */
  public scheduleRollingSummaryIfNeeded(
    threadId: string,
    botId: string,
    modelId: string,
    provider: IModelProvider,
  ): void {
    if (this.p1RollingSummaryPending.has(threadId)) return;
    const allMsgs = this.repos.messages.listByThread(threadId);
    const existing = this.repos.v24.getThreadSummary(threadId);
    let startIdx = 0;
    if (existing?.summaryUpToMsgId) {
      const idx = allMsgs.findIndex((m) => m.id === existing.summaryUpToMsgId);
      if (idx !== -1) startIdx = idx + 1;
    }
    const unsummarized = allMsgs.slice(startIdx);
    if (unsummarized.length < 12) return;

    this.p1RollingSummaryPending.add(threadId);
    const jobId = `p1_sum_${threadId}_${Date.now()}`;
    const extCtrl = new AbortController();

    void (async () => {
      try {
        const slot = await this.priorityQueue.acquire(jobId, extCtrl.signal, 'p1');
        if (!slot.acquired || slot.preemptSignal?.aborted) return;
        try {
          await this.summarizeThreadSlice(
            threadId,
            botId,
            modelId,
            provider,
            slot.preemptSignal ?? extCtrl.signal,
          );
        } finally {
          this.priorityQueue.release(jobId, 'p1');
        }
      } catch {
        // Background P1 summarization errors are non-fatal and never surface to chat
      } finally {
        this.p1RollingSummaryPending.delete(threadId);
      }
    })();
  }

  public scheduleEntityExtractionIfNeeded(
    threadId: string,
    botId: string,
    modelId: string,
    provider: IModelProvider,
    userText: string,
    assistantText: string,
    tainted: boolean,
  ): void {
    if (userText.trim().length < 24 || assistantText.trim().length < 24) return;
    const jobId = `p1_ent_${threadId}_${Date.now()}`;
    const extCtrl = new AbortController();

    void (async () => {
      try {
        const slot = await this.priorityQueue.acquire(jobId, extCtrl.signal, 'p1');
        if (!slot.acquired || slot.preemptSignal?.aborted) return;
        try {
          await this.threadMutex.withLock(threadId, () =>
            extractAndPersistEntities({
              v24: this.repos.v24,
              provider,
              modelId,
              scope: 'bot',
              botId,
              userText,
              assistantText,
              tainted,
              scrubText: (s) => this.scrubText(s),
              signal: slot.preemptSignal ?? extCtrl.signal,
            }),
          );
        } finally {
          this.priorityQueue.release(jobId, 'p1');
        }
      } catch {
        // Background P1 entity extraction errors are non-fatal
      }
    })();
  }

  public async summarizeThreadSlice(
    threadId: string,
    _botId: string,
    modelId: string,
    provider: IModelProvider,
    signal: AbortSignal,
  ): Promise<boolean> {
    return this.threadMutex.withLock(threadId, async () => {
      const allMsgs = this.repos.messages.listByThread(threadId);
      if (allMsgs.length <= 4) return false;
      const existing = this.repos.v24.getThreadSummary(threadId);
      let startIdx = 0;
      if (existing?.summaryUpToMsgId) {
        const idx = allMsgs.findIndex((m) => m.id === existing.summaryUpToMsgId);
        if (idx !== -1) startIdx = idx + 1;
      }
      const cutoffIdx = allMsgs.length - 4;
      if (cutoffIdx <= startIdx) return false;
      const toSummarize = allMsgs.slice(startIdx, cutoffIdx);
      const upToMsg = toSummarize[toSummarize.length - 1];
      if (!upToMsg) return false;

      let sliceTainted = existing?.summaryTainted ?? false;
      for (const m of toSummarize) {
        if (m.runId) {
          const r = this.repos.runs.getById(m.runId);
          if (r?.tainted) sliceTainted = true;
        }
      }

      const transcript = toSummarize
        .map((m) => `${m.senderType === 'user' ? 'User' : 'Assistant'}: ${m.contentMd.slice(0, 600)}`)
        .join('\n');

      const promptMessages: ChatMessage[] = [
        {
          role: 'system',
          content:
            'Summarize the conversation below into compact bullet points covering Decisions, Key Facts, Open Tasks, and Files/Code. Maximum 250 words. Do not include secrets.',
        },
        {
          role: 'user',
          content: existing?.rollingSummary
            ? `Previous summary:\n${existing.rollingSummary}\n\nNew messages to merge:\n${transcript}`
            : `Messages to summarize:\n${transcript}`,
        },
      ];

      const result = await provider.streamChat(
        {
          model: modelId,
          messages: promptMessages,
          temperature: 0.1,
          maxTokens: 350,
          think: false,
        },
        () => undefined,
        signal,
      );
      if (signal.aborted || !result.content.trim()) return false;
      const scrubbed = this.scrubText(stripThinkingTags(result.content).trim());
      if (!scrubbed) return false;
      this.repos.v24.updateThreadSummary(threadId, scrubbed, upToMsg.id, sliceTainted);
      return true;
    });
  }

  /**
   * Temporarily releases this run's inference slot while waiting on a nested
   * delegated worker run, then re-acquires it before resuming. Prevents deadlock
   * on baseline tier (`maxConcurrentInferences === 1`) while keeping workers
   * strictly serialized through the same queue.
   */
  public async withReleasedInferenceSlot<T>(
    runId: string,
    signal: AbortSignal,
    fn: () => Promise<T>,
  ): Promise<T> {
    this.releaseInferenceSlot();
    try {
      return await fn();
    } finally {
      if (!signal.aborted) {
        await this.acquireInferenceSlot(runId, signal);
      }
    }
  }

  private removeFromInferenceQueue(runId: string): void {
    this.priorityQueue.remove(runId);
  }

  private cancelPendingApprovalsForRun(runId: string): void {
    for (const [approvalId, waiter] of this.pendingApprovals.entries()) {
      if (waiter.runId === runId) {
        this.pendingApprovals.delete(approvalId);
        waiter.resolve({ decision: 'aborted' });
      }
    }
  }

  private cancelPendingTakeoversForRun(runId: string): void {
    for (const [botId, waiter] of this.pendingTakeovers.entries()) {
      if (waiter.runId === runId) {
        this.pendingTakeovers.delete(botId);
        waiter.resolve(false);
      }
    }
  }

  public async resumeTakeover(botId: string): Promise<boolean> {
    if (this.containerRuntime) {
      await this.containerRuntime.resumeFromHuman(botId);
    }
    const waiter = this.pendingTakeovers.get(botId);
    if (!waiter) {
      return false;
    }
    this.pendingTakeovers.delete(botId);
    this.repos.runs.updateStatus(waiter.runId, 'running');
    this.repos.bots.update(botId, { status: 'working' });
    this.repos.activityEvents.append({
      botId,
      runId: waiter.runId,
      kind: 'takeover',
      summary: 'Human handed back browser control.',
    });
    this.auditLog.append('takeover_resumed', {}, { botId, runId: waiter.runId });
    this.emitThreadEvent(waiter.threadId, {
      type: 'takeover_resumed',
      threadId: waiter.threadId,
      botId,
      runId: waiter.runId,
    });
    this.emitThreadEvent(waiter.threadId, {
      type: 'run_status_changed',
      threadId: waiter.threadId,
      botId,
      runId: waiter.runId,
      status: 'running',
    });
    this.emitThreadEvent(waiter.threadId, {
      type: 'bot_status_changed',
      threadId: waiter.threadId,
      botId,
      status: 'working',
    });
    waiter.resolve(true);
    return true;
  }

  private async resolveToolsForBotRun(
    botId: string,
    maxTools: number,
    signal: AbortSignal,
  ): Promise<{
    activeTools: HarnessTool[];
    allKnownTools: Map<string, HarnessTool>;
  }> {
    // Chief of Staff isolation (REQ-036 / T-25): Chief gets ONLY the 5 delegation tools.
    // Zero file, command, browser, web, skill, or app tools are ever exposed to the Chief.
    const bot = this.repos.bots.getById(botId);
    if (bot?.isChiefOfStaff) {
      const chiefTools = this.delegationManager.getChiefTools();
      const allKnownTools = new Map<string, HarnessTool>();
      for (const tool of chiefTools) {
        allKnownTools.set(tool.name, tool);
      }
      return {
        activeTools: chiefTools,
        allKnownTools,
      };
    }

    const allKnownTools = new Map<string, HarnessTool>();
    const prioritizedTools: HarnessTool[] = [];

    // Prioritize explicitly enabled MCP servers & connected apps first so they
    // are never sliced off by the local-model maxTools (<= 10) budget.
    if (this.connectorRegistry) {
      const connectorTools = await this.connectorRegistry.resolveToolsForBot(
        botId,
        maxTools,
        signal,
      );
      for (const tool of connectorTools) {
        if (!allKnownTools.has(tool.name)) {
          allKnownTools.set(tool.name, tool);
          prioritizedTools.push(tool);
        }
      }
    }

    for (const tool of this.tools.values()) {
      if (!allKnownTools.has(tool.name)) {
        allKnownTools.set(tool.name, tool);
        prioritizedTools.push(tool);
      }
    }

    for (const provider of this.dynamicToolProviders) {
      const dynTools = await provider.resolveToolsForBot(botId, maxTools, signal);
      for (const tool of dynTools) {
        if (!allKnownTools.has(tool.name)) {
          allKnownTools.set(tool.name, tool);
          prioritizedTools.push(tool);
        }
      }
    }

    // Lazy-loaded skills: expose read_skill only when the bot has >= 1 enabled added skill.
    const enabledInstalledSkills = this.repos.botSkills.listEnabledInstalledForBot(botId);
    if (enabledInstalledSkills.length > 0 && !allKnownTools.has('read_skill')) {
      const readSkillTool: HarnessTool = {
        name: 'read_skill',
        description:
          'Load the full SKILL.md instructions for one of this bot\'s enabled skills on demand.',
        parameters: {
          type: 'object',
          properties: {
            slug: {
              type: 'string',
              description: 'The slug (or id) of an enabled skill listed in the system prompt.',
            },
          },
          required: ['slug'],
          additionalProperties: false,
        },
        riskClass: 'read',
        untrustedOutput: 'skill',
        summarize: (args) => `Read skill "${String(args.slug ?? '')}"`,
        execute: async (args, ctx) => {
          const requested = String(args.slug ?? '').trim();
          if (!requested) {
            return 'Error: slug is required.';
          }
          const allowed = this.repos.botSkills.listEnabledInstalledForBot(ctx.bot.id);
          const match = allowed.find(
            (s) => s.slug === requested || s.id === requested || s.name === requested,
          );
          if (!match) {
            return `Error: Skill "${requested}" is not enabled for this bot.`;
          }
          return match.skillMd;
        },
      };
      allKnownTools.set(readSkillTool.name, readSkillTool);
      prioritizedTools.unshift(readSkillTool);
    }

    const roleId = bot?.roleId ?? 'custom';
    const filteredTools = prioritizedTools.filter((t) =>
      roleId === 'assistant'
        ? isAssistantToolAllowed(t.name, bot?.roleSettings) ||
          isToolAllowedForBot(roleId, t.name, bot?.roleSettings, t.riskClass)
        : isToolAllowedForBot(roleId, t.name, bot?.roleSettings, t.riskClass),
    );
    const allowedKnownTools = new Map<string, HarnessTool>();
    for (const t of filteredTools) {
      allowedKnownTools.set(t.name, t);
    }

    return {
      activeTools: filteredTools.slice(0, maxTools),
      allKnownTools: allowedKnownTools,
    };
  }

  private async executeRunLifecycle(
    runId: string,
    botId: string,
    threadId: string,
    queryText: string,
    externalSignal: AbortSignal,
    triggerMessageSeq: number,
    priorSideEffects: readonly ExecutedSideEffect[],
    timeouts: { runTimeoutMs: number; toolTimeoutMs: number } = {
      runTimeoutMs: this.runTimeoutMs,
      toolTimeoutMs: this.toolTimeoutMs,
    },
    researchOptions?: ResearchRunOptions & { jobId?: string },
    inboxOptions?: InboxRunOptions,
    codingOptions?: CodeRunOptions,
    doneCheck?: DoneCheckFn,
    protectTestFiles?: boolean,
  ): Promise<Run> {
    const acquired = await this.acquireInferenceSlot(runId, externalSignal);
    if (!acquired || externalSignal.aborted) {
      const stopped = this.repos.runs.updateStatus(runId, 'stopped')!;
      this.repos.bots.update(botId, { status: 'idle' });
      return stopped;
    }

    const runAbortController = new AbortController();
    const runSignal = runAbortController.signal;
    let timedOut = false;
    let remainingMs = timeouts.runTimeoutMs;
    let timerStartedAt = 0;
    let runTimer: NodeJS.Timeout | undefined;

    const onExternalAbort = () => {
      runAbortController.abort();
    };
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });

    const startRunTimer = () => {
      if (timeouts.runTimeoutMs <= 0 || !Number.isFinite(timeouts.runTimeoutMs)) return;
      if (remainingMs <= 0) {
        timedOut = true;
        runAbortController.abort();
        return;
      }
      timerStartedAt = Date.now();
      runTimer = setTimeout(() => {
        timedOut = true;
        runAbortController.abort();
      }, remainingMs);
    };

    const pauseRunTimer = () => {
      if (runTimer) {
        clearTimeout(runTimer);
        runTimer = undefined;
        remainingMs = Math.max(0, remainingMs - (Date.now() - timerStartedAt));
      }
    };

    const clearRunTimer = () => {
      if (runTimer) {
        clearTimeout(runTimer);
        runTimer = undefined;
      }
    };

    startRunTimer();

    try {
      const bot = this.repos.bots.getById(botId);
      if (!bot) {
        return this.repos.runs.updateStatus(runId, 'failed', 'Bot not found.')!;
      }

      const threadForMemory = this.repos.threads.getById(threadId);
      const activeMemoryLayer = threadForMemory?.memoryLayerOverride ?? bot.memoryLayer ?? 'sanctum';
      const memoryLayerConfig = parseMemoryLayerConfig(bot.memoryLayerConfigJson);

      let provider =
        this.runtimeRegistry?.resolveForBot(bot, Object.fromEntries(this.providers)) ??
        this.providers.get(bot.providerId);
      if (
        activeMemoryLayer === 'custom' &&
        memoryLayerConfig.customMode === 'openai_proxy' &&
        memoryLayerConfig.baseUrl.trim()
      ) {
        provider = new UniversalLocalProvider({
          runtimeId: 'custom_memory_proxy',
          kind: 'openai-compatible',
          baseUrl: memoryLayerConfig.baseUrl.trim().replace(/\/+$/, ''),
        });
      }
      if (!provider) {
        this.repos.bots.update(botId, { status: 'failed' });
        return this.repos.runs.updateStatus(
          runId,
          'failed',
          `Model provider "${bot.providerId}" is not configured.`,
        )!;
      }

      this.repos.runs.updateStatus(runId, 'running');
      this.repos.bots.update(botId, { status: 'working' });
      this.emitThreadEvent(threadId, {
        type: 'run_status_changed',
        threadId,
        botId,
        runId,
        status: 'running',
      });
      this.emitThreadEvent(threadId, {
        type: 'bot_status_changed',
        threadId,
        botId,
        status: 'working',
      });

      this.repos.usageDaily.recordDelta({
        botId,
        modelId: bot.modelId,
        runsCount: 1,
      });

      if (
        this.researchServices &&
        (bot.roleId === 'researcher' || researchOptions?.jobId) &&
        !queryText.trimStart().startsWith('/')
      ) {
        return await this.runResearchRun({
          runId,
          bot,
          threadId,
          queryText,
          provider,
          signal: runSignal,
          options: researchOptions,
          wasTimedOut: () => timedOut,
          runTimeoutMs: timeouts.runTimeoutMs,
        });
      }

      if (
        this.resolveMailSource &&
        bot.roleId === 'inbox_helper' &&
        !queryText.trimStart().startsWith('/')
      ) {
        return await this.runInboxRun({
          runId,
          bot,
          threadId,
          provider,
          signal: runSignal,
          options: inboxOptions,
          wasTimedOut: () => timedOut,
          runTimeoutMs: timeouts.runTimeoutMs,
        });
      }

      if (
        bot.roleId === 'coding_buddy' &&
        (codingOptions || bot.workingFolderPath) &&
        !queryText.trimStart().startsWith('/')
      ) {
        return await this.runCodingRun({
          runId,
          bot,
          threadId,
          queryText,
          provider,
          signal: runSignal,
          options: codingOptions,
          wasTimedOut: () => timedOut,
          runTimeoutMs: timeouts.runTimeoutMs,
          pauseRunTimer,
          startRunTimer,
        });
      }

      let activeModelId = bot.modelId;
      if (
        activeMemoryLayer === 'custom' &&
        memoryLayerConfig.customMode === 'openai_proxy' &&
        memoryLayerConfig.baseUrl.trim()
      ) {
        if (this.customMemoryClient) {
          activeModelId = await this.customMemoryClient
            .resolveModelId(memoryLayerConfig, bot.modelId)
            .catch(() => memoryLayerConfig.publicModel ?? bot.modelId);
        } else if (memoryLayerConfig.publicModel) {
          activeModelId = memoryLayerConfig.publicModel;
        }
      }
      let usedBackupModel = false;
      const canFallbackToBackup = (): boolean =>
        !usedBackupModel && Boolean(bot.backupModelId) && bot.backupModelId !== activeModelId;
      const activateBackupModel = (err: unknown): void => {
        const primaryModel = activeModelId;
        const backupModel = bot.backupModelId!;
        activeModelId = backupModel;
        usedBackupModel = true;
        const reason = err instanceof Error ? err.message : String(err);
        this.repos.activityEvents.append({
          botId,
          runId,
          kind: 'error',
          summary: `Primary model "${primaryModel}" failed; fell back to backup model "${backupModel}".`,
          detailJson: JSON.stringify({ primaryModel, backupModel, reason }),
        });
        this.auditLog.append(
          'backup_model_fallback',
          { primaryModel, backupModel, reason },
          { botId, runId },
        );
      };

      let caps;
      try {
        caps = await provider.getCapabilities(activeModelId);
      } catch (capErr) {
        if (!runSignal.aborted && canFallbackToBackup()) {
          activateBackupModel(capErr);
          caps = await provider.getCapabilities(activeModelId);
        } else {
          throw capErr;
        }
      }
      const savedProfile = this.repos.modelProfiles.get(bot.providerId, activeModelId);
      const profileCfg = savedProfile ? effectiveProfileConfig(savedProfile) : null;
      const effectiveContextLength = this.resolveEffectiveContextLength(
        profileCfg ? profileCfg.contextLength : caps.contextLength,
      );
      const fallbackTier = selectModelTier({ ...caps, contextLength: effectiveContextLength });
      const maxSteps = profileCfg ? profileCfg.maxSteps : fallbackTier.maxSteps;
      const maxTools = Math.min(
        profileCfg ? profileCfg.maxTools : fallbackTier.maxTools,
        MAX_ACTIVE_TOOLS_PER_TURN,
      );
      const profileGuidance =
        profileCfg?.promptStyle === 'code_driven_blanks'
          ? '\n\nExecution Mode (Basic): Take one small step at a time and fill in only the requested fields.'
          : profileCfg?.promptStyle === 'single_step_tools'
            ? '\n\nExecution Mode (Standard): Pick one tool at a time and verify its output before the next step.'
            : '';
      const { activeTools, allKnownTools } = await this.resolveToolsForBotRun(
        botId,
        maxTools,
        runSignal,
      );
      const toolDefs: ToolDefinition[] = activeTools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
      const forceJsonToolFallback = !caps.tools && toolDefs.length > 0;

      // Build system prompt with ranked per-bot memories (<= 1,500 tokens) + shared user profile
      // When a custom memory stack is active, bypass Sanctum's built-in bot_memories
      // by default unless includeSanctumNotes is explicitly enabled.
      const includeSanctumNotes =
        activeMemoryLayer === 'sanctum' || memoryLayerConfig.includeSanctumNotes;
      const { memories } = includeSanctumNotes
        ? this.repos.memories.selectForPrompt(
            botId,
            queryText,
            this.memoryPromptBudgetTokens,
          )
        : { memories: [] };
      const sharedProfile = includeSanctumNotes
        ? this.repos.userProfile.selectForPrompt(queryText, 500)
        : [];
      let customMemorySection = '';
      if (
        activeMemoryLayer === 'custom' &&
        memoryLayerConfig.customMode === 'http_api' &&
        memoryLayerConfig.baseUrl.trim() &&
        this.customMemoryClient
      ) {
        const memStartMs = Date.now();
        try {
          const pack = await this.customMemoryClient.retrieveEvidencePack(memoryLayerConfig, {
            botId,
            threadId,
            query: this.scrubText(queryText),
            tokenBudget: memoryLayerConfig.tokenBudget,
            signal: runSignal,
          });
          customMemorySection = formatCustomMemoryBlock(memoryLayerConfig.customLabel, pack);
          this.repos.runTraces.append({
            runId,
            botId,
            threadId,
            kind: 'tool_call',
            stage: 'memory:custom_retrieve',
            modelId: activeModelId,
            toolName: 'custom_memory_retrieve',
            toolResultText: `${pack.itemCount} item(s), ${pack.tokenCount} tokens`,
            durationMs: Date.now() - memStartMs,
            ok: true,
          });
        } catch (err) {
          this.repos.runTraces.append({
            runId,
            botId,
            threadId,
            kind: 'tool_call',
            stage: 'memory:custom_retrieve',
            modelId: activeModelId,
            toolName: 'custom_memory_retrieve',
            durationMs: Date.now() - memStartMs,
            ok: false,
            errorText: this.scrubText(err instanceof Error ? err.message : String(err)),
          });
        }
      }
      const sharedProfileSection =
        sharedProfile.length > 0
          ? `\n\nShared user profile (applies across all bots):\n${sharedProfile
              .map((m) => `- [${m.category}] ${m.content}`)
              .join('\n')}`
          : '';
      const memorySection =
        memories.length > 0
          ? `\n\nKnown memories about the user and context:\n${memories
              .map((m) => `- [${m.category}] ${m.content}`)
              .join('\n')}`
          : '';
      const priorProgress = this.repos.taskProgress.get(threadId, botId);
      const progressSection =
        priorProgress &&
        priorProgress.status !== 'completed' &&
        (priorProgress.completedSteps.length > 0 || priorProgress.deadEnds.length > 0)
          ? `\n\nResumed task progress (do not repeat completed steps or dead ends):\n` +
            (priorProgress.completedSteps.length > 0
              ? `Completed:\n${priorProgress.completedSteps.map((s) => `- ${s}`).join('\n')}\n`
              : '') +
            (priorProgress.deadEnds.length > 0
              ? `Dead ends to avoid:\n${priorProgress.deadEnds.map((d) => `- ${d}`).join('\n')}`
              : '')
          : '';
      const verificationRule =
        '\n\nTool Verification Rule: Never claim you read, created, edited, or deleted a file, searched or read the web, saved a memory, created a routine, or used an app unless a tool call in this run actually executed and returned a valid result.';
      const grantedFolders = this.folderSandbox
        ? this.folderSandbox.getGrantedRoots(botId)
        : this.repos.folders.listByBot(botId).map((g) => g.folderPath);
      const folderContextSection =
        grantedFolders.length > 0
          ? `\n\nGranted host folders (for file tools):\n${grantedFolders
              .map((p) => `- ${p}`)
              .join('\n')}\nUse either an exact path inside a granted folder or a path relative to it (do not repeat the granted folder's own name).`
          : '';
      const hasSandboxRun = activeTools.some((t) => t.name === 'sandbox_run');
      const sandboxContextSection = hasSandboxRun
        ? '\n\nSandbox Runtime: sandbox_run executes inside an isolated Linux container (/home/bot) with NO host filesystem mounts. Files in granted host folders are not mounted inside /home/bot; to execute code in sandbox_run, pass it inline (for example `python3 -c "..."`) or write it inside /home/bot.'
        : '';
      const enabledSkills = this.repos.botSkills.listEnabledInstalledForBot(botId);
      const skillsSection = formatSkillSummarySection(enabledSkills);
      let assistantSection = '';
      if (!bot.isChiefOfStaff && bot.roleId === 'assistant') {
        const modeInfo = buildAssistantModePrompt(queryText, bot.roleSettings);
        const runRow = this.repos.runs.getById(runId);
        const memSug = detectMemorySuggestion(queryText, Boolean(runRow?.tainted));
        assistantSection = `\n\n${modeInfo.promptAddendum}${memSug ? `\n${memSug.promptLine}` : ''}`;
      }
      const freshRunForTrigger = this.repos.runs.getById(runId);
      const contractGoalText =
        freshRunForTrigger?.triggerKind === 'handoff'
          ? 'Respond to the handoff message concisely.'
          : queryText;
      const taskContract = buildTaskContract(bot.roleId ?? 'custom', contractGoalText);
      const taskContractSection = `\n\n${formatTaskContractBlock(taskContract)}`;
      const systemPrompt = bot.isChiefOfStaff
        ? `${CHIEF_OF_STAFF_INSTRUCTIONS}${
            bot.instructions && bot.instructions.trim() && bot.instructions.trim() !== CHIEF_OF_STAFF_INSTRUCTIONS
              ? `\n\nAdditional Chief notes:\n${bot.instructions.trim()}`
              : ''
          }${customMemorySection}${progressSection}${profileGuidance}${taskContractSection}${verificationRule}`
        : `${composeBotPersona(bot)}${assistantSection}${customMemorySection}${progressSection}${profileGuidance}${skillsSection}${folderContextSection}${sandboxContextSection}${taskContractSection}${verificationRule}`;

      // Build conversation messages from thread history (respecting rolling summary checkpoint)
      const history = this.repos.messages.listByThread(threadId);
      const threadSummaryRec = this.repos.v24.getThreadSummary(threadId);
      let sliceStartIdx = 0;
      if (threadSummaryRec?.rollingSummary && threadSummaryRec.summaryUpToMsgId) {
        const idx = history.findIndex((m) => m.id === threadSummaryRec.summaryUpToMsgId);
        if (idx !== -1 && idx < history.length - 1) {
          sliceStartIdx = idx + 1;
        }
      }
      const recentHistory = history.slice(sliceStartIdx);
      const recentChatMessages: ChatMessage[] = [];
      const peerNameCache = new Map<string, string>();
      for (const msg of recentHistory) {
        if (msg.senderType === 'user') {
          const msgAttachments = this.repos.v24.listAttachmentsByMessage(msg.id);
          if (msgAttachments.length > 0 && this.attachmentStore) {
            if (caps.vision) {
              const images: ChatImageInput[] = [];
              for (const att of msgAttachments) {
                const b64 = this.attachmentStore.readImageBase64(att.storageRelPath);
                if (b64) {
                  images.push({ mimeType: att.mimeType, base64: b64, filename: att.filename });
                }
              }
              recentChatMessages.push({
                role: 'user',
                content: msg.contentMd,
                ...(images.length > 0 ? { images } : {}),
              });
            } else if (this.ocrAdapter) {
              const ocrParts: string[] = [];
              for (const att of msgAttachments) {
                let text = att.ocrText ?? '';
                if (!text) {
                  const b64 = this.attachmentStore.readImageBase64(att.storageRelPath);
                  if (b64) {
                    try {
                      const extracted = await this.ocrAdapter.extractText(
                        { imageBase64: b64, mimeType: att.mimeType },
                        runSignal,
                      );
                      text = extracted.text;
                      this.repos.v24.updateAttachmentOcrText(att.id, text);
                    } catch {
                      text = '';
                    }
                  }
                }
                if (text.trim()) {
                  this.repos.runs.markTainted(runId);
                  ocrParts.push(wrapUntrustedContent('file', `image-ocr:${att.filename}`, text));
                }
              }
              const combined =
                ocrParts.length > 0
                  ? `${msg.contentMd}\n\n${ocrParts.join('\n')}`
                  : `${msg.contentMd}\n\n[Attached ${msgAttachments.length} image(s); active model does not support vision and OCR extracted no text.]`;
              recentChatMessages.push({ role: 'user', content: combined });
            } else {
              recentChatMessages.push({
                role: 'user',
                content: `${msg.contentMd}\n\n[User attached ${msgAttachments.length} image(s), but the active model "${activeModelId}" does not support vision and local OCR is not configured. Tell the user clearly that they can switch to a vision model like qwen2.5-vl or gemma3, or enable local OCR in Settings.]`,
              });
            }
          } else {
            recentChatMessages.push({ role: 'user', content: msg.contentMd });
          }
        } else if (msg.senderType === 'bot') {
          if (msg.senderBotId && msg.senderBotId !== botId) {
            let peerName = peerNameCache.get(msg.senderBotId);
            if (!peerName) {
              peerName = this.repos.bots.getById(msg.senderBotId)?.name ?? msg.senderBotId;
              peerNameCache.set(msg.senderBotId, peerName);
            }
            recentChatMessages.push({
              role: 'user',
              content: wrapUntrustedContent('bot_message', peerName, msg.contentMd),
            });
          } else {
            recentChatMessages.push({ role: 'assistant', content: msg.contentMd });
          }
        }
      }

      // Deterministic ContextCompiler (REQ-054)
      const scopedEntities = includeSanctumNotes
        ? this.repos.v24.listEntities(botId, true).slice(0, 6)
        : [];
      const compiled = compileContext({
        runId,
        threadId,
        botId,
        contextLimitTokens: effectiveContextLength,
        profileTier: profileCfg?.tier ?? 'standard',
        systemBaseText: systemPrompt,
        userProfileItems: sharedProfile.map((u) => ({
          id: u.id,
          category: u.category,
          content: u.content,
          tainted: false,
        })),
        botMemoryItems: memories.map((m) => ({
          id: m.id,
          category: m.category,
          content: m.content,
          tainted: m.provenance === 'imported',
        })),
        entityItems: scopedEntities.map((e) => ({
          id: e.id,
          name: e.name,
          entityType: e.entityType,
          summary: e.summary,
          tainted: e.tainted,
        })),
        rollingSummary: threadSummaryRec?.rollingSummary
          ? {
              text: threadSummaryRec.rollingSummary,
              tainted: threadSummaryRec.summaryTainted,
            }
          : null,
        recentMessages: recentChatMessages,
      });
      const compiledRecalledItems = compiled.recalledItems;
      this.repos.v24.saveContextBreakdown(compiled.breakdown);
      this.emitThreadEvent(threadId, {
        type: 'context_compiled',
        threadId,
        botId,
        runId,
        breakdown: compiled.breakdown,
      });

      const messages: ChatMessage[] = [...compiled.messages];

      // Secondary compaction safety net at 70% of effective context length
      const compacted = compactConversationHistory(messages, effectiveContextLength);
      if (compacted.compacted) {
        messages.splice(0, messages.length, ...compacted.messages);
      }

      // Deterministic slash command activation (/search, /read, /files, /memory, /help)
      const trimmedQuery = queryText.trim();
      const slashMatch = /^\/(search|web|read|files|memory|help)(?:\s+([\s\S]+))?$/i.exec(trimmedQuery);
      if (slashMatch) {
        const cmd = slashMatch[1]!.toLowerCase();
        const cmdArg = (slashMatch[2] ?? '').trim();

        const runSlashTool = async (
          tool: HarnessTool,
          toolArgs: Record<string, unknown>,
          hint: string,
        ): Promise<'ok' | 'aborted'> => {
          const callId = `slash_${crypto.randomUUID().slice(0, 12)}`;
          const baseSummary = this.scrubText(
            tool.summarize ? tool.summarize(toolArgs) : `Called ${tool.name}`,
          );

          // Route slash commands through SecurityGate (same single enforcement point as tool calls)
          const freshBot = this.repos.bots.getById(botId) ?? bot;
          const freshThread = this.repos.threads.getById(threadId);
          const effectiveAutonomyLevel =
            freshThread?.approvalLevelSnapshot ?? freshBot.autonomyLevel;
          const freshRun = this.repos.runs.getById(runId);
          const runTainted = freshRun?.tainted ?? false;
          const matchingPriorSideEffect =
            EXTERNAL_SIDE_EFFECT_RISK_CLASSES.has(tool.riskClass) &&
            priorSideEffects.some(
              (sfx) => sfx.toolName === tool.name || sfx.riskClass === tool.riskClass,
            );
          const firstAppUsePending = Boolean(
            tool.integrationId && !this.repos.firstAppUse.hasApproved(botId, tool.integrationId),
          );
          const dateUtc = new Date().toISOString().slice(0, 10);
          const sendUsedToday =
            tool.riskClass === 'send'
              ? this.repos.sendUsageDaily.get(botId, dateUtc).usedCount
              : 0;

          const decision = this.securityGate.evaluateCall({
            autonomyLevel: effectiveAutonomyLevel,
            allowSendAsUser: freshBot.allowSendAsUser,
            sendPolicy: freshBot.sendPolicy,
            sendDailyLimit: freshBot.sendDailyLimit,
            sendUsedToday,
            firstAppUsePending,
            askBeforeContactingBots: freshBot.askBeforeContactingBots,
            runTainted,
            riskClass: tool.riskClass,
            toolName: tool.name,
            args: toolArgs,
            priorSideEffectExecuted: matchingPriorSideEffect,
            ...(tool.powerId !== undefined ? { powerId: tool.powerId } : {}),
          });

          if (decision.decision === 'deny') {
            const deniedSummary = this.scrubText(decision.reason);
            this.repos.toolInvocations.create({
              callId,
              runId,
              threadId,
              botId,
              toolName: tool.name,
              powerId: tool.powerId ?? 'general',
              summary: deniedSummary,
              status: 'denied',
              finishedAt: new Date().toISOString(),
            });
            this.auditLog.append(
              'tool_denied',
              { callId, toolName: tool.name, reason: deniedSummary, via: 'slash_command' },
              { botId, runId },
            );
            this.emitThreadEvent(threadId, {
              type: 'tool_call_finished',
              threadId,
              botId,
              runId,
              callId,
              toolName: tool.name,
              ...(tool.powerId ? { powerId: tool.powerId } : {}),
              ok: false,
              status: 'denied',
              summary: deniedSummary,
            });
            messages.push({
              role: 'user',
              content: `[Slash command /${cmd} denied (${tool.name}): ${deniedSummary}]\nExplain concisely to the user that this action was blocked by permissions.`,
            });
            return 'ok';
          }

          let finalArgs = toolArgs;

          if (decision.decision === 'ask') {
            const approval = this.repos.approvals.create({
              runId,
              botId,
              callId,
              riskCategory: decision.riskCategory,
              toolName: tool.name,
              argsJson: this.scrubText(JSON.stringify(toolArgs)),
              argsSha256: decision.argsSha256,
              summaryText: baseSummary,
            });

            this.repos.runs.updateStatus(runId, 'waiting_approval');
            this.repos.bots.update(botId, { status: 'needs_you' });
            this.auditLog.append(
              'approval_requested',
              {
                approvalId: approval.id,
                toolName: tool.name,
                riskCategory: decision.riskCategory,
                runTainted,
                reason: decision.reason,
                via: 'slash_command',
              },
              { botId, runId },
            );

            pauseRunTimer();
            const approvalPromise = this.waitForApproval(approval.id, runId, runSignal);
            this.emitThreadEvent(threadId, {
              type: 'approval_requested',
              threadId,
              botId,
              runId,
              approval,
            });
            this.emitThreadEvent(threadId, {
              type: 'run_status_changed',
              threadId,
              botId,
              runId,
              status: 'waiting_approval',
            });
            this.emitThreadEvent(threadId, {
              type: 'bot_status_changed',
              threadId,
              botId,
              status: 'needs_you',
            });

            const resolution = await approvalPromise;
            if (!runSignal.aborted && resolution.decision !== 'aborted') {
              startRunTimer();
            }
            if (runSignal.aborted || resolution.decision === 'aborted') {
              return 'aborted';
            }

            if (resolution.decision === 'denied' || resolution.decision === 'expired') {
              const deniedSummary = `${baseSummary} (${resolution.decision})`;
              this.repos.toolInvocations.create({
                callId,
                runId,
                threadId,
                botId,
                toolName: tool.name,
                powerId: tool.powerId ?? 'general',
                summary: deniedSummary,
                status: 'denied',
                detailJson: this.scrubText(JSON.stringify({ args: toolArgs })),
                finishedAt: new Date().toISOString(),
              });
              this.emitThreadEvent(threadId, {
                type: 'tool_call_finished',
                threadId,
                botId,
                runId,
                callId,
                toolName: tool.name,
                ...(tool.powerId ? { powerId: tool.powerId } : {}),
                ok: false,
                status: 'denied',
                summary: deniedSummary,
              });
              this.repos.runs.updateStatus(runId, 'running');
              this.repos.bots.update(botId, { status: 'working' });
              messages.push({
                role: 'user',
                content: `[Slash command /${cmd} was ${resolution.decision} by the user (${tool.name})]\nAcknowledge concisely without retrying.`,
              });
              return 'ok';
            }

            if (resolution.decision === 'edited_approved' && resolution.editedArgs) {
              finalArgs = resolution.editedArgs;
            }
            const resolvedApproval = this.repos.approvals.getById(approval.id);
            if (!resolvedApproval) {
              throw new StorageError('invalid_approval_binding', 'Approval record disappeared.');
            }
            const verify = this.securityGate.verifyAndConsumeApproval(resolvedApproval, {
              runId,
              callId,
              args: finalArgs,
            });
            if (!verify.ok) {
              messages.push({
                role: 'user',
                content: `[Slash command /${cmd} approval verification failed closed (${verify.code}): ${verify.reason}]`,
              });
              return 'ok';
            }
            if (firstAppUsePending && tool.integrationId) {
              this.repos.firstAppUse.markApproved(botId, tool.integrationId);
            }
            this.repos.runs.updateStatus(runId, 'running');
            this.repos.bots.update(botId, { status: 'working' });
            this.emitThreadEvent(threadId, {
              type: 'run_status_changed',
              threadId,
              botId,
              runId,
              status: 'running',
            });
            this.emitThreadEvent(threadId, {
              type: 'bot_status_changed',
              threadId,
              botId,
              status: 'working',
            });
          }

          const summary = this.scrubText(
            tool.summarize ? tool.summarize(finalArgs) : `Called ${tool.name}`,
          );
          const inv = this.repos.toolInvocations.create({
            runId,
            threadId,
            botId,
            callId,
            toolName: tool.name,
            powerId: tool.powerId ?? 'web_search',
            summary,
            status: 'running',
            detailJson: this.scrubText(JSON.stringify({ args: finalArgs })),
          });
          this.emitThreadEvent(threadId, {
            type: 'tool_call_started',
            threadId,
            botId,
            runId,
            callId,
            toolName: tool.name,
            ...(tool.powerId ? { powerId: tool.powerId } : {}),
            summary,
          });
          try {
            const rawOut = await tool.execute(finalArgs, {
              bot: freshBot,
              threadId,
              runId,
              callId,
              signal: runSignal,
            });
            const scrubbedOut = this.scrubText(rawOut);
            if (tool.untrustedOutput) {
              this.repos.runs.markTainted(runId);
            }
            this.repos.toolInvocations.complete(inv.id, {
              status: 'completed',
              detailJson: this.scrubText(
                JSON.stringify({ args: finalArgs, output: scrubbedOut.slice(0, 12_000) }),
              ),
            });
            this.emitThreadEvent(threadId, {
              type: 'tool_call_finished',
              threadId,
              botId,
              runId,
              callId,
              toolName: tool.name,
              ...(tool.powerId ? { powerId: tool.powerId } : {}),
              ok: true,
              status: 'completed',
              summary,
            });
            const wrapped = tool.untrustedOutput
              ? wrapUntrustedContent(tool.untrustedOutput, tool.name, scrubbedOut)
              : scrubbedOut;
            messages.push({
              role: 'user',
              content: `[Slash command /${cmd} executed ${tool.name}]\n${wrapped}\n\n${hint}`,
            });
          } catch (err) {
            const errMsg = this.scrubText(err instanceof Error ? err.message : String(err));
            this.repos.toolInvocations.complete(inv.id, {
              status: 'failed',
              detailJson: this.scrubText(JSON.stringify({ args: finalArgs, error: errMsg })),
            });
            this.emitThreadEvent(threadId, {
              type: 'tool_call_finished',
              threadId,
              botId,
              runId,
              callId,
              toolName: tool.name,
              ...(tool.powerId ? { powerId: tool.powerId } : {}),
              ok: false,
              status: 'failed',
              summary,
            });
            messages.push({
              role: 'user',
              content: `[Slash command /${cmd} failed (${tool.name}): ${errMsg}]\nExplain the failure concisely to the user without making up results.`,
            });
          }
          return 'ok';
        };

        let slashOutcome: 'ok' | 'aborted' = 'ok';
        if ((cmd === 'search' || cmd === 'web') && cmdArg) {
          const mcpSearchTool = [...allKnownTools.values()].find(
            (t) => t.name.startsWith('mcp_') && /search/i.test(t.name),
          );
          const searchTool = mcpSearchTool ?? allKnownTools.get('web_search');
          if (searchTool) {
            slashOutcome = await runSlashTool(
              searchTool,
              { query: cmdArg },
              `Answer the user's query "${cmdArg}" concisely using the live search results above and include source links.`,
            );
          } else {
            messages.push({
              role: 'user',
              content:
                '[Slash command /search] No web search tool is currently available. Tell the user they can connect an MCP search server (such as open-websearch) in Settings > Connect apps.',
            });
          }
        } else if (cmd === 'read' && cmdArg) {
          const readTool = allKnownTools.get('web_read');
          if (readTool) {
            slashOutcome = await runSlashTool(
              readTool,
              { url: cmdArg },
              `Summarize the key information from ${cmdArg} concisely.`,
            );
          }
        } else if (cmd === 'files') {
          const filesTool = cmdArg ? allKnownTools.get('search_files') : allKnownTools.get('list_dir');
          if (filesTool) {
            slashOutcome = await runSlashTool(
              filesTool,
              cmdArg ? { query: cmdArg } : {},
              'Summarize the matching files concisely for the user.',
            );
          }
        } else if (cmd === 'memory' && cmdArg) {
          const memTool = allKnownTools.get('memory_save');
          if (memTool) {
            slashOutcome = await runSlashTool(
              memTool,
              { category: 'fact', content: cmdArg },
              'Confirm concisely that the note was saved to memory.',
            );
          }
        } else if (cmd === 'help') {
          messages.push({
            role: 'user',
            content:
              'List Sanctum slash commands concisely: /search <query> (search the internet), /read <url> (read a webpage), /files [query] (search/list workspace files), /memory <note> (save to memory), /help (show commands).',
          });
        }

        if (slashOutcome === 'aborted' || runSignal.aborted) {
          return timedOut
            ? this.finishTimedOut(runId, botId, threadId, timeouts.runTimeoutMs)
            : this.finishStopped(runId, botId, threadId);
        }
      }

      let lastCallSignature: string | null = null;
      let consecutiveRepeats = 0;
      let repairRetriesUsed = 0;
      let doneCheckTries = 0;
      const doneErrorCounts = new Map<string, number>();
      const errorRepeatCounts = new Map<string, number>();
      const executedEvidence: ExecutedToolEvidence[] = [];
      const effectiveDoneCheck = doneCheck ?? defaultDoneCheck;
      const enforceTestProtection = Boolean(protectTestFiles || bot.roleId === 'coding_buddy');

      for (let step = 0; step < maxSteps; step++) {
        if (runSignal.aborted) {
          return timedOut
            ? this.finishTimedOut(runId, botId, threadId, timeouts.runTimeoutMs)
            : this.finishStopped(runId, botId, threadId);
        }

        const scrubbedPromptMessages = this.scrubChatMessages(messages);
        const isSimpleAssistantChat = bot.roleId === 'assistant' && !bot.isChiefOfStaff;
        const invokeStreamChat = (modelId: string) => {
          const thinkFilter = createThinkingStreamFilter();
          const currentRunForLearn = this.repos.runs.getById(runId);
          const customProxyHeaders =
            activeMemoryLayer === 'custom' &&
            memoryLayerConfig.customMode === 'openai_proxy' &&
            memoryLayerConfig.baseUrl.trim()
              ? (this.customMemoryClient?.buildProxyHeaders(memoryLayerConfig, {
                  botId,
                  threadId,
                  tainted: Boolean(currentRunForLearn?.tainted),
                }) ?? {
                  'x-session-id': `${botId}:${threadId}`,
                  ...(currentRunForLearn?.tainted ? { 'x-memory-tainted': '1' } : {}),
                })
              : undefined;
          return provider
            .streamChat(
              {
                model: modelId,
                messages: scrubbedPromptMessages,
                tools: toolDefs.length > 0 ? toolDefs : undefined,
                ...(isSimpleAssistantChat ? { think: false } : {}),
                ...(this.getContextLengthOverride() ? { numCtx: effectiveContextLength } : {}),
                ...(forceJsonToolFallback ? { forceJsonToolFallback: true } : {}),
                ...(customProxyHeaders ? { extraHeaders: customProxyHeaders } : {}),
              },
              (delta) => {
                if (delta.type === 'text' && delta.text) {
                  const cleanChunk = thinkFilter.push(delta.text);
                  if (cleanChunk) {
                    this.emitThreadEvent(threadId, {
                      type: 'token_delta',
                      threadId,
                      botId,
                      runId,
                      text: this.scrubText(cleanChunk),
                    });
                  }
                }
              },
              runSignal,
            )
            .then((res) => {
              const tail = thinkFilter.flush();
              if (tail) {
                this.emitThreadEvent(threadId, {
                  type: 'token_delta',
                  threadId,
                  botId,
                  runId,
                  text: this.scrubText(tail),
                });
              }
              return res;
            });
        };

        const llmStartMs = Date.now();
        let turn;
        try {
          turn = await invokeStreamChat(activeModelId);
        } catch (chatErr) {
          if (!runSignal.aborted && canFallbackToBackup()) {
            activateBackupModel(chatErr);
            turn = await invokeStreamChat(activeModelId);
          } else {
            this.repos.runTraces.append({
              runId,
              botId,
              threadId,
              kind: 'llm_turn',
              stage: `chat:step_${step + 1}`,
              modelId: activeModelId,
              promptJson: this.scrubText(JSON.stringify(scrubbedPromptMessages)).slice(0, 16_000),
              retryCount: repairRetriesUsed,
              durationMs: Date.now() - llmStartMs,
              ok: false,
              errorText: this.scrubText(chatErr instanceof Error ? chatErr.message : String(chatErr)),
            });
            throw chatErr;
          }
        }
        const llmDurationMs = Date.now() - llmStartMs;
        this.repos.runTraces.append({
          runId,
          botId,
          threadId,
          kind: 'llm_turn',
          stage: `chat:step_${step + 1}`,
          modelId: activeModelId,
          promptJson: this.scrubText(JSON.stringify(scrubbedPromptMessages)).slice(0, 16_000),
          replyText: this.scrubText(turn.content).slice(0, 16_000),
          thinkingText: turn.thinking ? this.scrubText(turn.thinking).slice(0, 8_000) : null,
          toolArgsJson:
            turn.toolCalls.length > 0
              ? this.scrubText(JSON.stringify(turn.toolCalls)).slice(0, 8_000)
              : null,
          retryCount: repairRetriesUsed,
          durationMs: llmDurationMs,
          ok: turn.finishReason !== 'aborted',
        });

        this.repos.runs.incrementStep(
          runId,
          turn.usage.promptTokens,
          turn.usage.completionTokens,
        );
        this.repos.usageDaily.recordDelta({
          botId,
          modelId: activeModelId,
          promptTokens: turn.usage.promptTokens,
          completionTokens: turn.usage.completionTokens,
        });

        if (runSignal.aborted || turn.finishReason === 'aborted') {
          return timedOut
            ? this.finishTimedOut(runId, botId, threadId, timeouts.runTimeoutMs)
            : this.finishStopped(runId, botId, threadId);
        }

        // No tool calls -> run code-level done check before accepting final reply
        if (turn.toolCalls.length === 0) {
          const strippedReply = stripThinkingTags(turn.content);
          const check = await effectiveDoneCheck({
            roleId: bot.roleId ?? 'custom',
            queryText,
            replyText: strippedReply,
            toolInvocations: executedEvidence,
            step,
          });

          if (!check.ok) {
            doneCheckTries += 1;
            const formattedErr = formatStructuredError(check);
            const errKey = `${check.expected}\u0000${check.seen}`;
            const sameErrCount = (doneErrorCounts.get(errKey) ?? 0) + 1;
            doneErrorCounts.set(errKey, sameErrCount);

            this.repos.runTraces.append({
              runId,
              botId,
              threadId,
              kind: 'retry',
              stage: `done_check:try_${doneCheckTries}`,
              modelId: activeModelId,
              replyText: this.scrubText(strippedReply).slice(0, 4000),
              retryCount: doneCheckTries,
              durationMs: 0,
              ok: false,
              errorText: this.scrubText(formattedErr),
            });

            if (doneCheckTries >= 3 || sameErrCount >= 2 || check.retryable === false) {
              this.repos.taskProgress.appendDeadEnd(threadId, botId, taskContract.goal, `${check.where}: ${check.seen}`);
              this.repos.taskProgress.upsert({ threadId, botId, goal: taskContract.goal, status: 'needs_you' });
              const reasonPrefix =
                sameErrCount >= 2
                  ? 'Stopped after seeing the same verification error twice.'
                  : `Stopped after ${doneCheckTries} attempts without passing verification.`;
              const askUserText = this.scrubText(
                `${reasonPrefix}\n\n${formattedErr}\n\nHow would you like me to proceed?`,
              );
              const askMsg = this.repos.messages.append({
                threadId,
                runId,
                senderType: 'bot',
                senderBotId: botId,
                contentMd: askUserText,
              });
              this.emitThreadEvent(threadId, {
                type: 'message_created',
                threadId,
                botId,
                runId,
                message: askMsg,
              });
              const completed = this.repos.runs.updateStatus(runId, 'completed')!;
              this.repos.bots.update(botId, { status: 'needs_you' });
              this.emitThreadEvent(threadId, {
                type: 'run_status_changed',
                threadId,
                botId,
                runId,
                status: 'completed',
              });
              this.emitThreadEvent(threadId, {
                type: 'bot_status_changed',
                threadId,
                botId,
                status: 'needs_you',
              });
              return completed;
            }

            messages.push({ role: 'assistant', content: strippedReply || '(empty)' });
            messages.push({
              role: 'user',
              content: `Verification check failed (try ${doneCheckTries}/3):\n${formattedErr}\n\nFix this and try again.`,
            });
            continue;
          }

          const finalText = this.scrubText(strippedReply || 'Done.');
          const botMsg = this.repos.messages.append({
            threadId,
            runId,
            senderType: 'bot',
            senderBotId: botId,
            contentMd: finalText,
          });
          if (compiledRecalledItems.length > 0) {
            this.repos.v24.setMessageRecalledContext(botMsg.id, compiledRecalledItems);
          }
          const botMsgWithRecall = {
            ...botMsg,
            recalledContextJson:
              compiledRecalledItems.length > 0 ? JSON.stringify(compiledRecalledItems) : null,
          };
          this.emitThreadEvent(threadId, {
            type: 'message_created',
            threadId,
            botId,
            runId,
            message: botMsgWithRecall,
          });

          const completed = this.repos.runs.updateStatus(runId, 'completed')!;
          // Schedule P1 background rolling summary & entity extraction
          this.scheduleRollingSummaryIfNeeded(threadId, botId, activeModelId, provider);
          if (includeSanctumNotes) {
            this.scheduleEntityExtractionIfNeeded(
              threadId,
              botId,
              activeModelId,
              provider,
              queryText,
              finalText,
              completed.tainted,
            );
          }
          if (
            activeMemoryLayer === 'custom' &&
            memoryLayerConfig.customMode === 'http_api' &&
            memoryLayerConfig.baseUrl.trim() &&
            this.customMemoryClient &&
            !completed.tainted
          ) {
            void this.customMemoryClient
              .recordTurn(memoryLayerConfig, {
                botId,
                threadId,
                userText: this.scrubText(queryText),
                assistantText: finalText,
              })
              .catch(() => undefined);
          }
          if (priorProgress || executedEvidence.length > 0) {
            this.repos.taskProgress.upsert({
              threadId,
              botId,
              goal: taskContract.goal,
              status: 'completed',
            });
          }
          this.repos.bots.update(botId, { status: 'idle' });
          this.emitThreadEvent(threadId, {
            type: 'run_status_changed',
            threadId,
            botId,
            runId,
            status: 'completed',
          });
          this.emitThreadEvent(threadId, {
            type: 'bot_status_changed',
            threadId,
            botId,
            status: 'idle',
          });
          return completed;
        }

        // Record assistant turn with tool calls in conversation context
        messages.push({
          role: 'assistant',
          content: turn.content,
          toolCalls: turn.toolCalls,
        });

        // Process tool calls sequentially
        for (const tc of turn.toolCalls) {
          if (runSignal.aborted) {
            return timedOut
              ? this.finishTimedOut(runId, botId, threadId, timeouts.runTimeoutMs)
              : this.finishStopped(runId, botId, threadId);
          }

          const tool = allKnownTools.get(tc.name);
          if (!tool) {
            messages.push({
              role: 'tool',
              toolCallId: tc.id,
              content: `Error: Unknown tool "${tc.name}". Available tools: ${activeTools
                .map((t) => t.name)
                .join(', ')}`,
            });
            continue;
          }

          // 1. Parse & repair JSON tool arguments (<= 2 model retries with schema hint)
          const parsed = parseAndValidateToolCall(tc, tool);
          if (!parsed.ok) {
            repairRetriesUsed += 1;
            this.repos.runTraces.append({
              runId,
              botId,
              threadId,
              kind: 'retry',
              stage: `tool_repair:${tc.name}`,
              modelId: activeModelId,
              toolName: tc.name,
              toolArgsJson: this.scrubText(
                tc.rawArguments ?? JSON.stringify(tc.arguments ?? {}),
              ).slice(0, 4_000),
              retryCount: repairRetriesUsed,
              durationMs: 0,
              ok: false,
              errorText: this.scrubText(parsed.error),
            });
            this.repos.activityEvents.append({
              botId,
              runId,
              kind: 'error',
              summary: `Malformed tool arguments for ${tc.name} (retry ${repairRetriesUsed}/${this.maxToolRepairRetries})`,
              detailJson: JSON.stringify({ toolName: tc.name, error: parsed.error }),
            });

            if (repairRetriesUsed > this.maxToolRepairRetries) {
              const stuckMsg = this.repos.messages.append({
                threadId,
                runId,
                senderType: 'bot',
                senderBotId: botId,
                contentMd: `I could not format valid arguments for "${tc.name}" after ${this.maxToolRepairRetries} retries. Could you clarify what you would like me to do?`,
              });
              this.emitThreadEvent(threadId, {
                type: 'message_created',
                threadId,
                botId,
                runId,
                message: stuckMsg,
              });
              const failed = this.repos.runs.updateStatus(
                runId,
                'failed',
                `Tool argument repair exceeded ${this.maxToolRepairRetries} retries.`,
              )!;
              this.repos.bots.update(botId, { status: 'failed' });
              this.emitThreadEvent(threadId, {
                type: 'run_status_changed',
                threadId,
                botId,
                runId,
                status: 'failed',
                errorMessage: failed.errorMessage,
              });
              return failed;
            }

            messages.push({
              role: 'tool',
              toolCallId: tc.id,
              content: parsed.schemaHint,
            });
            continue;
          }

          // 2. 2x identical consecutive tool-call loop breaker
          const signature = `${tool.name}:${canonicalArgsSha256(parsed.arguments)}`;
          if (signature === lastCallSignature) {
            consecutiveRepeats += 1;
          } else {
            lastCallSignature = signature;
            consecutiveRepeats = 1;
          }

          if (consecutiveRepeats >= 2) {
            const loopSummary = `Loop breaker stopped repeated identical call to "${tool.name}".`;
            this.repos.activityEvents.append({
              botId,
              runId,
              kind: 'error',
              summary: loopSummary,
              detailJson: JSON.stringify({ toolName: tool.name, args: parsed.arguments }),
            });
            this.auditLog.append(
              'loop_breaker_triggered',
              { toolName: tool.name, signature },
              { botId, runId },
            );

            const askMsg = this.repos.messages.append({
              threadId,
              runId,
              senderType: 'bot',
              senderBotId: botId,
              contentMd: `I noticed I tried the exact same "${tool.name}" action twice in a row without making progress, so I paused. How would you like me to proceed?`,
            });
            this.emitThreadEvent(threadId, {
              type: 'message_created',
              threadId,
              botId,
              runId,
              message: askMsg,
            });

            const completed = this.repos.runs.updateStatus(runId, 'completed')!;
            this.repos.bots.update(botId, { status: 'needs_you' });
            this.emitThreadEvent(threadId, {
              type: 'run_status_changed',
              threadId,
              botId,
              runId,
              status: 'completed',
            });
            this.emitThreadEvent(threadId, {
              type: 'bot_status_changed',
              threadId,
              botId,
              status: 'needs_you',
            });
            return completed;
          }

          // 2b. Protected test/check file guard (bot cannot edit tests or checks that judge it)
          if (
            enforceTestProtection &&
            (tool.name === 'edit_file' || tool.name === 'create_file' || tool.name === 'delete_file') &&
            typeof parsed.arguments.path === 'string' &&
            isProtectedTestOrCheckPath(parsed.arguments.path)
          ) {
            const guardErr = formatStructuredError({
              expected: 'Edits only to implementation files, never tests or verification checks',
              seen: `Attempted to modify protected test/check file "${parsed.arguments.path}"`,
              where: `${tool.name}:${parsed.arguments.path}`,
            });
            this.repos.toolInvocations.create({
              callId: tc.id,
              runId,
              threadId,
              botId,
              toolName: tool.name,
              powerId: tool.powerId ?? 'general',
              summary: `Blocked edit to protected test file ${parsed.arguments.path}`,
              status: 'denied',
              finishedAt: new Date().toISOString(),
            });
            this.auditLog.append(
              'tool_denied',
              { callId: tc.id, toolName: tool.name, reason: guardErr },
              { botId, runId },
            );
            messages.push({
              role: 'tool',
              toolCallId: tc.id,
              content: `Error:\n${guardErr}`,
            });
            continue;
          }

          // 3. SecurityGate evaluation (reads per-chat approval snapshot, send policy, command allowlist, first app use, persistent run taint, & rerun side-effect guard)
          const freshBot = this.repos.bots.getById(botId) ?? bot;
          const freshThread = this.repos.threads.getById(threadId);
          const effectiveAutonomyLevel =
            freshThread?.approvalLevelSnapshot ?? freshBot.autonomyLevel;
          const freshRun = this.repos.runs.getById(runId);
          const runTainted = freshRun?.tainted ?? false;
          const matchingPriorSideEffect =
            EXTERNAL_SIDE_EFFECT_RISK_CLASSES.has(tool.riskClass) &&
            priorSideEffects.some(
              (sfx) => sfx.toolName === tool.name || sfx.riskClass === tool.riskClass,
            );
          const commandAllowlisted =
            tool.name === 'sandbox_run' &&
            typeof parsed.arguments.command === 'string' &&
            this.repos.commandAllowlist.has(botId, parsed.arguments.command);
          const firstAppUsePending = Boolean(
            tool.integrationId && !this.repos.firstAppUse.hasApproved(botId, tool.integrationId),
          );
          const dateUtc = new Date().toISOString().slice(0, 10);
          const sendUsedToday =
            tool.riskClass === 'send'
              ? this.repos.sendUsageDaily.get(botId, dateUtc).usedCount
              : 0;

          const decision = this.securityGate.evaluateCall({
            autonomyLevel: effectiveAutonomyLevel,
            allowSendAsUser: freshBot.allowSendAsUser,
            sendPolicy: freshBot.sendPolicy,
            sendDailyLimit: freshBot.sendDailyLimit,
            sendUsedToday,
            commandAllowlisted,
            firstAppUsePending,
            askBeforeContactingBots: freshBot.askBeforeContactingBots,
            runTainted,
            riskClass: tool.riskClass,
            toolName: tool.name,
            args: parsed.arguments,
            priorSideEffectExecuted: matchingPriorSideEffect,
            ...(tool.powerId !== undefined ? { powerId: tool.powerId } : {}),
          });

          if (decision.decision === 'deny') {
            const deniedSummary = this.scrubText(decision.reason);
            this.repos.toolInvocations.create({
              callId: tc.id,
              runId,
              threadId,
              botId,
              toolName: tool.name,
              powerId: tool.powerId ?? 'general',
              summary: deniedSummary,
              status: 'denied',
              finishedAt: new Date().toISOString(),
            });
            this.auditLog.append(
              'tool_denied',
              { callId: tc.id, toolName: tool.name, reason: deniedSummary },
              { botId, runId },
            );
            this.emitThreadEvent(threadId, {
              type: 'tool_call_finished',
              threadId,
              botId,
              runId,
              callId: tc.id,
              toolName: tool.name,
              ...(tool.powerId ? { powerId: tool.powerId } : {}),
              ok: false,
              status: 'denied',
              summary: deniedSummary,
            });
            messages.push({
              role: 'tool',
              toolCallId: tc.id,
              content: `Error: ${deniedSummary}`,
            });
            continue;
          }

          let finalArgs = parsed.arguments;

          if (decision.decision === 'ask') {
            const delegationCtx = this.delegationManager.getDelegationContextForWorkerRun(runId);
            const rawBaseSummary = this.scrubText(
              tool.summarize ? tool.summarize(parsed.arguments) : `Run ${tool.name}`,
            );
            const baseSummary = delegationCtx
              ? `[${delegationCtx.workerBotName}] ${rawBaseSummary}`
              : rawBaseSummary;
            const summaryText = matchingPriorSideEffect
              ? `${baseSummary} — This action was already taken earlier in this chat — approve to run again?`
              : baseSummary;

            const approval = this.repos.approvals.create({
              runId,
              botId,
              callId: tc.id,
              riskCategory: decision.riskCategory,
              toolName: tool.name,
              argsJson: this.scrubText(JSON.stringify(parsed.arguments)),
              argsSha256: decision.argsSha256,
              summaryText,
            });

            this.repos.runs.updateStatus(runId, 'waiting_approval');
            this.repos.bots.update(botId, { status: 'needs_you' });

            this.auditLog.append(
              'approval_requested',
              {
                approvalId: approval.id,
                toolName: tool.name,
                riskCategory: decision.riskCategory,
                runTainted,
                reason: decision.reason,
                ...(delegationCtx
                  ? {
                      workerBotId: delegationCtx.workerBotId,
                      workerBotName: delegationCtx.workerBotName,
                      delegatedTaskId: delegationCtx.taskId,
                    }
                  : {}),
              },
              { botId, runId },
            );

            pauseRunTimer();
            const approvalPromise = this.waitForApproval(approval.id, runId, runSignal);

            this.emitThreadEvent(threadId, {
              type: 'approval_requested',
              threadId,
              botId,
              runId,
              approval,
            });
            if (delegationCtx && delegationCtx.chiefThreadId !== threadId) {
              this.emitThreadEvent(delegationCtx.chiefThreadId, {
                type: 'approval_requested',
                threadId: delegationCtx.chiefThreadId,
                botId,
                runId,
                approval,
              });
            }
            this.emitThreadEvent(threadId, {
              type: 'run_status_changed',
              threadId,
              botId,
              runId,
              status: 'waiting_approval',
            });
            this.emitThreadEvent(threadId, {
              type: 'bot_status_changed',
              threadId,
              botId,
              status: 'needs_you',
            });

            const resolution = await approvalPromise;
            resumeRunTimerAfterApproval: {
              if (!runSignal.aborted && resolution.decision !== 'aborted') {
                startRunTimer();
              }
              break resumeRunTimerAfterApproval;
            }

            if (runSignal.aborted || resolution.decision === 'aborted') {
              return timedOut
                ? this.finishTimedOut(runId, botId, threadId, timeouts.runTimeoutMs)
                : this.finishStopped(runId, botId, threadId);
            }

            if (resolution.decision === 'denied' || resolution.decision === 'expired') {
              const deniedSummary = `${baseSummary} (${resolution.decision})`;
              this.repos.toolInvocations.create({
                callId: tc.id,
                runId,
                threadId,
                botId,
                toolName: tool.name,
                powerId: tool.powerId ?? 'general',
                summary: deniedSummary,
                status: 'denied',
                detailJson: this.scrubText(JSON.stringify({ args: parsed.arguments })),
                finishedAt: new Date().toISOString(),
              });
              this.emitThreadEvent(threadId, {
                type: 'tool_call_finished',
                threadId,
                botId,
                runId,
                callId: tc.id,
                toolName: tool.name,
                ...(tool.powerId ? { powerId: tool.powerId } : {}),
                ok: false,
                status: 'denied',
                summary: deniedSummary,
              });
              this.repos.runs.updateStatus(runId, 'running');
              this.repos.bots.update(botId, { status: 'working' });
              messages.push({
                role: 'tool',
                toolCallId: tc.id,
                content: `User ${resolution.decision} the "${tool.name}" action. Do not retry it without asking.`,
              });
              continue;
            }

            if (resolution.decision === 'edited_approved' && resolution.editedArgs) {
              finalArgs = resolution.editedArgs;
            }

            const resolvedApproval = this.repos.approvals.getById(approval.id);
            if (!resolvedApproval) {
              throw new StorageError('invalid_approval_binding', 'Approval record disappeared.');
            }

            const verify = this.securityGate.verifyAndConsumeApproval(resolvedApproval, {
              runId,
              callId: tc.id,
              args: finalArgs,
            });
            if (!verify.ok) {
              messages.push({
                role: 'tool',
                toolCallId: tc.id,
                content: `Approval verification failed closed (${verify.code}): ${verify.reason}`,
              });
              continue;
            }

            if (firstAppUsePending && tool.integrationId) {
              this.repos.firstAppUse.markApproved(botId, tool.integrationId);
            }

            this.repos.runs.updateStatus(runId, 'running');
            this.repos.bots.update(botId, { status: 'working' });
            this.emitThreadEvent(threadId, {
              type: 'run_status_changed',
              threadId,
              botId,
              runId,
              status: 'running',
            });
            this.emitThreadEvent(threadId, {
              type: 'bot_status_changed',
              threadId,
              botId,
              status: 'working',
            });
          }

          // 4. Execute Tool (with tool_invocations persistence + per-tool timeout)
          const summary = this.scrubText(
            tool.summarize ? tool.summarize(finalArgs) : `Called ${tool.name}`,
          );
          const invocation = this.repos.toolInvocations.create({
            callId: tc.id,
            runId,
            threadId,
            botId,
            toolName: tool.name,
            powerId: tool.powerId ?? 'general',
            summary,
            status: 'running',
            detailJson: this.scrubText(JSON.stringify({ args: finalArgs })),
          });

          this.emitThreadEvent(threadId, {
            type: 'tool_call_started',
            threadId,
            botId,
            runId,
            callId: tc.id,
            toolName: tool.name,
            ...(tool.powerId ? { powerId: tool.powerId } : {}),
            summary,
          });

          let toolOutput = '';
          let toolOk = true;
          let infraFailure = false;
          let invocationMeta: ToolInvocationMeta | undefined;
          const toolExecStartMs = Date.now();
          const toolController = new AbortController();
          const onRunAbortForTool = () => toolController.abort();
          runSignal.addEventListener('abort', onRunAbortForTool, { once: true });
          let toolTimer: NodeJS.Timeout | undefined;
          let toolRemainingMs = timeouts.toolTimeoutMs;
          let toolTimerStartedAt = 0;
          let rejectToolTimeout: ((err: Error) => void) | undefined;
          let onRunAbortRace: (() => void) | undefined;

          const startToolTimer = () => {
            if (timeouts.toolTimeoutMs <= 0 || !Number.isFinite(timeouts.toolTimeoutMs)) return;
            if (!rejectToolTimeout) return;
            if (toolRemainingMs <= 0) {
              toolController.abort();
              rejectToolTimeout(
                new Error(`Tool "${tool.name}" timed out after ${timeouts.toolTimeoutMs}ms.`),
              );
              return;
            }
            toolTimerStartedAt = Date.now();
            toolTimer = setTimeout(() => {
              toolController.abort();
              rejectToolTimeout?.(
                new Error(`Tool "${tool.name}" timed out after ${timeouts.toolTimeoutMs}ms.`),
              );
            }, toolRemainingMs);
          };

          const pauseToolTimer = () => {
            if (toolTimer) {
              clearTimeout(toolTimer);
              toolTimer = undefined;
              toolRemainingMs = Math.max(0, toolRemainingMs - (Date.now() - toolTimerStartedAt));
            }
          };

          try {
            const racers: Array<Promise<string>> = [];
            racers.push(
              new Promise<never>((_, reject) => {
                if (runSignal.aborted) {
                  reject(new Error(`Tool "${tool.name}" aborted.`));
                  return;
                }
                onRunAbortRace = () => {
                  reject(new Error(`Tool "${tool.name}" aborted.`));
                };
                runSignal.addEventListener('abort', onRunAbortRace, { once: true });
              }),
            );
            if (timeouts.toolTimeoutMs > 0 && Number.isFinite(timeouts.toolTimeoutMs)) {
              racers.push(
                new Promise<never>((_, reject) => {
                  rejectToolTimeout = reject;
                }),
              );
              startToolTimer();
            }

            const execPromise = tool.execute(finalArgs, {
              bot: freshBot,
              threadId,
              runId,
              callId: tc.id,
              signal: toolController.signal,
              setInvocationMeta: (meta) => {
                invocationMeta = meta;
              },
              requestTakeover: async (reason: string) => {
                const safeReason = this.scrubText(
                  reason || 'Sign-in or verification required in bot browser.',
                );
                pauseToolTimer();
                pauseRunTimer();
                if (this.containerRuntime) {
                  await this.containerRuntime.pauseForHuman(botId);
                }
                this.repos.runs.updateStatus(runId, 'waiting_takeover');
                this.repos.bots.update(botId, { status: 'needs_you' });
                this.repos.activityEvents.append({
                  botId,
                  runId,
                  kind: 'takeover',
                  summary: safeReason,
                });
                this.auditLog.append(
                  'takeover_requested',
                  { reason: safeReason },
                  { botId, runId },
                );
                this.emitThreadEvent(threadId, {
                  type: 'takeover_requested',
                  threadId,
                  botId,
                  runId,
                  reason: safeReason,
                });
                this.emitThreadEvent(threadId, {
                  type: 'run_status_changed',
                  threadId,
                  botId,
                  runId,
                  status: 'waiting_takeover',
                });
                this.emitThreadEvent(threadId, {
                  type: 'bot_status_changed',
                  threadId,
                  botId,
                  status: 'needs_you',
                });

                const resumed = await new Promise<boolean>((resolve) => {
                  if (runSignal.aborted) {
                    resolve(false);
                    return;
                  }
                  const onAbort = () => {
                    this.pendingTakeovers.delete(botId);
                    resolve(false);
                  };
                  runSignal.addEventListener('abort', onAbort, { once: true });
                  this.pendingTakeovers.set(botId, {
                    botId,
                    runId,
                    threadId,
                    resolve: (ok) => {
                      runSignal.removeEventListener('abort', onAbort);
                      resolve(ok);
                    },
                  });
                });

                if (!resumed || runSignal.aborted) {
                  throw new Error('Human takeover aborted.');
                }
                startRunTimer();
                startToolTimer();
              },
            });
            void execPromise.catch(() => undefined);
            racers.unshift(execPromise);

            toolOutput = await Promise.race(racers);
          } catch (toolErr) {
            toolOk = false;
            const rawMsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
            // Only explicit ToolInfrastructureError instances raised by trusted local
            // runtime/companion layers may bypass untrusted wrapping and tainting.
            // Never classify arbitrary error strings from untrusted tools as infra errors.
            infraFailure = isToolInfrastructureError(toolErr);
            toolOutput = infraFailure
              ? `Tool error (system, not retryable): ${rawMsg}`
              : `Tool error: ${rawMsg}`;
          } finally {
            if (toolTimer) clearTimeout(toolTimer);
            if (onRunAbortRace) runSignal.removeEventListener('abort', onRunAbortRace);
            runSignal.removeEventListener('abort', onRunAbortForTool);
          }

          // 4b. Scrub any active secret leaks (raw, URL-encoded, Base64, JSON-escaped)
          toolOutput = this.scrubText(toolOutput);

          // 4c. Record executed external side-effect calls for safe rerun guard
          if (toolOk && EXTERNAL_SIDE_EFFECT_RISK_CLASSES.has(tool.riskClass)) {
            this.repos.executedSideEffects.record({
              threadId,
              runId,
              messageSeq: triggerMessageSeq,
              toolName: tool.name,
              riskClass: tool.riskClass,
              argsSha256: canonicalArgsSha256(finalArgs),
            });
          }
          if (toolOk && tool.riskClass === 'send') {
            this.repos.sendUsageDaily.increment(botId, dateUtc, 1);
          }

          // 5. Untrusted content wrapping & persistent run taint.
          // Infrastructure failures are trusted daemon messages and are never wrapped.
          if (tool.untrustedOutput && !infraFailure) {
            this.repos.runs.markTainted(runId);
            const untrustedSource =
              tool.name === 'read_skill' && typeof finalArgs.slug === 'string' && finalArgs.slug.trim()
                ? `skill:${finalArgs.slug.trim()}`
                : tool.name;
            toolOutput = wrapUntrustedContent(tool.untrustedOutput, untrustedSource, toolOutput);
            this.auditLog.append(
              'run_tainted',
              { toolName: tool.name, kind: tool.untrustedOutput },
              { botId, runId },
            );
          }

          const finalToolStatus: ToolInvocationStatus = toolOk
            ? 'completed'
            : runSignal.aborted
              ? 'stopped'
              : 'failed';

          const scrubbedDetailJson = this.scrubText(
            JSON.stringify({
              args: finalArgs,
              ok: toolOk,
              outputPreview: toolOutput.slice(0, 4000),
              ...(invocationMeta?.detail ?? {}),
            }),
          );
          const scrubbedDiffText =
            invocationMeta?.diffText !== undefined
              ? this.scrubText(invocationMeta.diffText)
              : null;
          const checkpointId = invocationMeta?.checkpointId ?? null;
          const scrubbedCitationsJson =
            invocationMeta?.citations && invocationMeta.citations.length > 0
              ? this.scrubText(JSON.stringify(invocationMeta.citations))
              : null;

          this.repos.toolInvocations.complete(invocation.id, {
            status: finalToolStatus,
            detailJson: scrubbedDetailJson,
            diffText: scrubbedDiffText,
            checkpointId,
            citationsJson: scrubbedCitationsJson,
          });
          this.repos.runTraces.append({
            runId,
            botId,
            threadId,
            kind: 'tool_call',
            stage: `tool:${tool.name}`,
            modelId: activeModelId,
            toolName: tool.name,
            toolArgsJson: this.scrubText(JSON.stringify(finalArgs)).slice(0, 8_000),
            toolResultText: toolOutput.slice(0, 16_000),
            retryCount: parsed.repaired ? 1 : 0,
            durationMs: Date.now() - toolExecStartMs,
            ok: toolOk,
            errorText: toolOk ? null : toolOutput.slice(0, 1_000),
          });

          this.repos.usageDaily.recordDelta({
            botId,
            modelId: bot.modelId,
            toolCallsCount: 1,
          });
          this.repos.activityEvents.append({
            botId,
            runId,
            kind: 'tool_call',
            summary,
            detailJson: this.scrubText(
              JSON.stringify({
                toolName: tool.name,
                ok: toolOk,
                repaired: parsed.repaired,
                tainted: Boolean(tool.untrustedOutput && !infraFailure),
              }),
            ),
          });
          this.auditLog.append(
            'tool_call',
            {
              callId: tc.id,
              toolName: tool.name,
              ok: toolOk,
              repaired: parsed.repaired,
            },
            { botId, runId },
          );

          this.emitThreadEvent(threadId, {
            type: 'tool_call_finished',
            threadId,
            botId,
            runId,
            callId: tc.id,
            toolName: tool.name,
            ...(tool.powerId ? { powerId: tool.powerId } : {}),
            ok: toolOk,
            status: finalToolStatus,
            summary,
            detailJson: scrubbedDetailJson,
            diffText: scrubbedDiffText,
            checkpointId,
            citationsJson: scrubbedCitationsJson,
          });

          executedEvidence.push({
            toolName: tool.name,
            ok: toolOk,
            args: finalArgs,
            result: toolOutput.slice(0, 2000),
          });
          if (toolOk) {
            this.repos.taskProgress.appendStep(threadId, botId, taskContract.goal, summary);
          } else {
            this.repos.taskProgress.appendDeadEnd(
              threadId,
              botId,
              taskContract.goal,
              `${tool.name} failed: ${toolOutput.slice(0, 140)}`,
            );
          }

          const maxToolResultChars = Math.max(
            2000,
            Math.min(8000, Math.floor((caps.contextLength || 8192) * 0.6)),
          );
          messages.push({
            role: 'tool',
            toolCallId: tc.id,
            content: truncateToolResult(toolOutput, maxToolResultChars),
          });

          // 6. Fail-fast: infrastructure errors and repeated identical errors end the run.
          if (!toolOk && !runSignal.aborted) {
            const errKey = `${tool.name}\u0000${toolOutput}`;
            const repeats = (errorRepeatCounts.get(errKey) ?? 0) + 1;
            errorRepeatCounts.set(errKey, repeats);
            if (infraFailure || repeats >= 2) {
              const reason = toolOutput.replace(/^Tool error(?: \(system, not retryable\))?: /, '');
              const honest = infraFailure
                ? `I couldn't run "${tool.name}" because a required local service is unavailable: ${reason}\n\nNothing was executed. Start the service (for example Docker Desktop) and ask me again.`
                : `"${tool.name}" failed the same way twice, so I stopped instead of retrying: ${reason}`;
              return this.finishWithBotMessage(runId, botId, threadId, this.scrubText(honest));
            }
          }
        }
      }

      // Hit maxSteps ceiling
      const capMsg = this.repos.messages.append({
        threadId,
        runId,
        senderType: 'bot',
        senderBotId: botId,
        contentMd: `I reached my step limit (${maxSteps} steps) for this turn. Let me know if you want me to continue.`,
      });
      this.emitThreadEvent(threadId, {
        type: 'message_created',
        threadId,
        botId,
        runId,
        message: capMsg,
      });

      const completed = this.repos.runs.updateStatus(runId, 'completed')!;
      this.repos.bots.update(botId, { status: 'idle' });
      this.emitThreadEvent(threadId, {
        type: 'run_status_changed',
        threadId,
        botId,
        runId,
        status: 'completed',
      });
      this.emitThreadEvent(threadId, {
        type: 'bot_status_changed',
        threadId,
        botId,
        status: 'idle',
      });
      return completed;
    } catch (err) {
      if (runSignal.aborted) {
        return timedOut
          ? this.finishTimedOut(runId, botId, threadId, timeouts.runTimeoutMs)
          : this.finishStopped(runId, botId, threadId);
      }
      const errMsg = this.scrubText(err instanceof Error ? err.message : String(err));
      this.repos.activityEvents.append({
        botId,
        runId,
        kind: 'error',
        summary: `Run failed: ${errMsg}`,
      });
      this.auditLog.append('run_failed', { error: errMsg }, { botId, runId });
      const failed = this.repos.runs.updateStatus(runId, 'failed', errMsg)!;
      this.repos.bots.update(botId, { status: 'failed' });
      this.emitThreadEvent(threadId, {
        type: 'run_status_changed',
        threadId,
        botId,
        runId,
        status: 'failed',
        errorMessage: errMsg,
      });
      this.emitThreadEvent(threadId, {
        type: 'bot_status_changed',
        threadId,
        botId,
        status: 'failed',
      });
      return failed;
    } finally {
      clearRunTimer();
      externalSignal.removeEventListener('abort', onExternalAbort);
      this.releaseInferenceSlot();
    }
  }

  /** Re-run a job left `pending`/`running` by a crash at its last completed stage. */
  public async resumeResearchJob(jobId: string): Promise<RunHandle> {
    const job = this.repos.research.getJob(jobId);
    if (!job || !job.threadId) {
      throw new StorageError('not_found', `Research job ${jobId} not found or has no thread.`);
    }
    return this.startRun(job.botId, job.threadId, job.brief.question, 'chat', {
      research: { jobId, depth: job.brief.depth },
    });
  }

  public async resumeInterruptedResearchJobs(): Promise<number> {
    const jobs = this.repos.research.listResumableJobs().filter((j) => j.threadId);
    for (const j of jobs) await this.resumeResearchJob(j.id);
    return jobs.length;
  }

  private async runResearchRun(p: {
    runId: string;
    bot: Bot;
    threadId: string;
    queryText: string;
    provider: IModelProvider;
    signal: AbortSignal;
    options?: ResearchRunOptions & { jobId?: string };
    wasTimedOut: () => boolean;
    runTimeoutMs: number;
  }): Promise<Run> {
    const { runId, bot, threadId, provider, signal } = p;
    const botId = bot.id;
    if (this.isOfflineMode()) {
      return this.finishWithBotMessage(
        runId,
        botId,
        threadId,
        'Offline mode is on, so I cannot search the web. Turn it off in Settings > Privacy & Updates and ask again.',
      );
    }
    const services = this.researchServices!;
    const RESEARCH_JSON_STAGES = new Set(['plan', 'queries', 'extract']);
    const complete: ResearchComplete = async (system, user, o) => {
      const stageMatch = /^\[stage:([^\]]+)\]/i.exec(system);
      const stage = stageMatch?.[1] ?? 'research';
      const t0 = Date.now();
      const promptMsgs: ChatMessage[] = [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ];
      try {
        const res = await provider.streamChat(
          {
            model: bot.modelId,
            messages: promptMsgs,
            temperature: o.temperature,
            maxTokens: o.maxTokens,
            numCtx: this.getContextLengthOverride() ?? undefined,
            think: false,
            ...(RESEARCH_JSON_STAGES.has(stage)
              ? { responseFormat: { type: 'json_object' as const } }
              : {}),
          },
          () => {},
          o.signal,
        );
        this.repos.runTraces.append({
          runId,
          botId,
          threadId,
          kind: 'llm_turn',
          stage: `research:${stage}`,
          modelId: bot.modelId,
          promptJson: this.scrubText(JSON.stringify(promptMsgs)).slice(0, 16_000),
          replyText: this.scrubText(res.content).slice(0, 16_000),
          thinkingText: res.thinking ? this.scrubText(res.thinking).slice(0, 8_000) : null,
          durationMs: Date.now() - t0,
          ok: res.finishReason !== 'aborted',
        });
        return res.content;
      } catch (err) {
        this.repos.runTraces.append({
          runId,
          botId,
          threadId,
          kind: 'llm_turn',
          stage: `research:${stage}`,
          modelId: bot.modelId,
          promptJson: this.scrubText(JSON.stringify(promptMsgs)).slice(0, 16_000),
          durationMs: Date.now() - t0,
          ok: false,
          errorText: this.scrubText(err instanceof Error ? err.message : String(err)),
        });
        throw err;
      }
    };
    const pipeline = new ResearchPipeline({
      repos: this.repos,
      services,
      complete,
      signal,
      botId,
      threadId,
      emit: (u) =>
        this.emitThreadEvent(threadId, { type: 'stage.update', threadId, botId, runId, ...u }),
      onArtifact: (artifact) =>
        this.emitThreadEvent(threadId, { type: 'artifact.created', threadId, botId, runId, artifact }),
      onTaint: () => this.repos.runs.markTainted(runId),
    });

    const deepPrefix = /^\s*\/?deep[:\s]+/i;
    const question = p.queryText.replace(deepPrefix, '').trim() || p.queryText;
    const depth = p.options?.depth ?? (deepPrefix.test(p.queryText) ? 'deep' : 'quick');
    this.auditLog.append('research_started', { depth, resume: Boolean(p.options?.jobId) }, { botId, runId });
    const result = p.options?.jobId
      ? await pipeline.run(p.options.jobId)
      : await pipeline.start(question, { ...p.options, depth });
    this.auditLog.append(
      'research_finished',
      { jobId: result.job.id, status: result.job.status, partial: result.report.partial },
      { botId, runId },
    );

    const markdown = this.scrubText(result.report.markdown);
    if (result.aborted) {
      const msg = this.repos.messages.append({
        threadId,
        runId,
        senderType: 'bot',
        senderBotId: botId,
        contentMd: markdown,
      });
      this.emitThreadEvent(threadId, { type: 'message_created', threadId, botId, runId, message: msg });
      return p.wasTimedOut()
        ? this.finishTimedOut(runId, botId, threadId, p.runTimeoutMs)
        : this.finishStopped(runId, botId, threadId);
    }
    return this.finishWithBotMessage(runId, botId, threadId, markdown);
  }

  /** Build & save a local voice profile from the bot's sent mail (spec/09 §5.3). */
  public async buildInboxVoiceProfile(
    botId: string,
    includeInBackup = false,
  ): Promise<VoiceProfile> {
    const bot = this.repos.bots.getById(botId);
    if (!bot) throw new StorageError('not_found', `Bot ${botId} not found.`);
    if (this.isOfflineMode()) {
      throw new StorageError('offline_mode_active', 'Cannot read sent mail while Offline Mode is active.');
    }
    const mailSource = this.resolveMailSource?.(botId);
    if (!mailSource?.listSent) {
      throw new StorageError('forbidden', 'Gmail is not connected for this bot.');
    }
    const sent = await mailSource.listSent({
      limit: 200,
      signal: new AbortController().signal,
    });
    const profile = buildVoiceProfileFromSent(botId, sent, includeInBackup);
    return this.repos.inbox.saveVoiceProfile(profile);
  }

  private async runInboxRun(p: {
    runId: string;
    bot: Bot;
    threadId: string;
    provider: IModelProvider;
    signal: AbortSignal;
    options?: InboxRunOptions;
    wasTimedOut: () => boolean;
    runTimeoutMs: number;
  }): Promise<Run> {
    const { runId, bot, threadId, provider, signal } = p;
    const botId = bot.id;
    if (this.isOfflineMode()) {
      return this.finishWithBotMessage(
        runId,
        botId,
        threadId,
        'Offline mode is on, so I cannot check your inbox. Turn it off in Settings > Privacy & Updates and try again.',
      );
    }
    const mailSource = this.resolveMailSource?.(botId);
    if (!mailSource) {
      return this.finishWithBotMessage(
        runId,
        botId,
        threadId,
        'Gmail is not connected to this bot yet. Connect Gmail in Settings > Connect apps and enable it for this bot to run your inbox digest.',
      );
    }
    const complete: InboxComplete = async (system, user, o) => {
      const stageMatch = /^\[stage:([^\]]+)\]/i.exec(system);
      const stage = stageMatch?.[1] ?? 'inbox';
      const t0 = Date.now();
      const promptMsgs: ChatMessage[] = [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ];
      try {
        const res = await provider.streamChat(
          {
            model: bot.modelId,
            messages: promptMsgs,
            temperature: o.temperature,
            maxTokens: o.maxTokens,
            numCtx: this.getContextLengthOverride() ?? undefined,
            ...(stage === 'inbox_classify'
              ? { responseFormat: { type: 'json_object' as const } }
              : {}),
          },
          () => {},
          o.signal,
        );
        this.repos.runTraces.append({
          runId,
          botId,
          threadId,
          kind: 'llm_turn',
          stage: `inbox:${stage}`,
          modelId: bot.modelId,
          promptJson: this.scrubText(JSON.stringify(promptMsgs)).slice(0, 16_000),
          replyText: this.scrubText(res.content).slice(0, 16_000),
          thinkingText: res.thinking ? this.scrubText(res.thinking).slice(0, 8_000) : null,
          durationMs: Date.now() - t0,
          ok: res.finishReason !== 'aborted',
        });
        return res.content;
      } catch (err) {
        this.repos.runTraces.append({
          runId,
          botId,
          threadId,
          kind: 'llm_turn',
          stage: `inbox:${stage}`,
          modelId: bot.modelId,
          promptJson: this.scrubText(JSON.stringify(promptMsgs)).slice(0, 16_000),
          durationMs: Date.now() - t0,
          ok: false,
          errorText: this.scrubText(err instanceof Error ? err.message : String(err)),
        });
        throw err;
      }
    };
    const pipeline = new InboxPipeline({
      repos: this.repos,
      mailSource,
      complete,
      signal,
      botId,
      threadId,
      roleSettings: bot.roleSettings,
      emit: (u) =>
        this.emitThreadEvent(threadId, { type: 'stage.update', threadId, botId, runId, ...u }),
      onTaint: () => this.repos.runs.markTainted(runId),
    });
    this.auditLog.append('inbox_digest_started', {}, { botId, runId });
    const result = await pipeline.run(p.options);
    this.auditLog.append(
      'inbox_digest_finished',
      {
        digestId: result.digest.id,
        status: result.digest.status,
        messageCount: result.digest.messageCount,
        needsYouCount: result.digest.needsYouCount,
        draftCount: result.digest.draftCount,
      },
      { botId, runId },
    );
    const markdown = this.scrubText(result.digest.markdown);
    if (result.aborted) {
      return p.wasTimedOut()
        ? this.finishTimedOut(runId, botId, threadId, p.runTimeoutMs)
        : this.finishStopped(runId, botId, threadId);
    }
    return this.finishWithBotMessage(runId, botId, threadId, markdown);
  }

  private async runCodingRun(p: {
    runId: string;
    bot: Bot;
    threadId: string;
    queryText: string;
    provider: IModelProvider;
    signal: AbortSignal;
    options?: CodeRunOptions;
    wasTimedOut: () => boolean;
    runTimeoutMs: number;
    pauseRunTimer: () => void;
    startRunTimer: () => void;
  }): Promise<Run> {
    const { runId, bot, threadId, provider, signal } = p;
    const botId = bot.id;
    const workingFolder = bot.workingFolderPath;
    if (!workingFolder) {
      return this.finishWithBotMessage(
        runId,
        botId,
        threadId,
        'Forge needs a working folder first. Pick a working folder in Bot Settings > Working Folder and try again.',
      );
    }
    const CODING_JSON_STAGES = new Set(['code_plan', 'code_edit', 'code_review']);
    const complete: CodingComplete = async (system, user, o) => {
      const stageMatch = /^\[stage:([^\]]+)\]/i.exec(system);
      const stage = stageMatch?.[1] ?? 'coding';
      const t0 = Date.now();
      const promptMsgs: ChatMessage[] = [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ];
      try {
        const res = await provider.streamChat(
          {
            model: bot.modelId,
            messages: promptMsgs,
            temperature: o.temperature,
            maxTokens: o.maxTokens,
            numCtx: this.getContextLengthOverride() ?? undefined,
            think: false,
            ...(CODING_JSON_STAGES.has(stage)
              ? { responseFormat: { type: 'json_object' as const } }
              : {}),
          },
          () => {},
          o.signal,
        );
        this.repos.runTraces.append({
          runId,
          botId,
          threadId,
          kind: 'llm_turn',
          stage: `coding:${stage}`,
          modelId: bot.modelId,
          promptJson: this.scrubText(JSON.stringify(promptMsgs)).slice(0, 16_000),
          replyText: this.scrubText(res.content).slice(0, 16_000),
          thinkingText: res.thinking ? this.scrubText(res.thinking).slice(0, 8_000) : null,
          durationMs: Date.now() - t0,
          ok: res.finishReason !== 'aborted',
        });
        return res.content;
      } catch (err) {
        this.repos.runTraces.append({
          runId,
          botId,
          threadId,
          kind: 'llm_turn',
          stage: `coding:${stage}`,
          modelId: bot.modelId,
          promptJson: this.scrubText(JSON.stringify(promptMsgs)).slice(0, 16_000),
          durationMs: Date.now() - t0,
          ok: false,
          errorText: this.scrubText(err instanceof Error ? err.message : String(err)),
        });
        throw err;
      }
    };
    let forgeEditSeq = 0;
    const pipeline = new CodingPipeline({
      repos: this.repos,
      services: this.codingServices,
      complete,
      signal,
      botId,
      threadId,
      workingFolder,
      emit: (u) =>
        this.emitThreadEvent(threadId, { type: 'stage.update', threadId, botId, runId, ...u }),
      onTaint: () => this.repos.runs.markTainted(runId),
      requestEditApproval: async ({ edits, combinedDiff }) => {
        const freshBot = this.repos.bots.getById(botId) ?? bot;
        const freshThread = this.repos.threads.getById(threadId);
        const effectiveAutonomyLevel =
          freshThread?.approvalLevelSnapshot ?? freshBot.autonomyLevel;
        const freshRun = this.repos.runs.getById(runId);
        const runTainted = freshRun?.tainted ?? false;
        const files = edits.map((e) => e.relPath);
        const safeDiff = this.scrubText(combinedDiff);
        const approvalArgs: Record<string, unknown> = {
          files,
          diff: safeDiff.slice(0, 12_000),
        };

        const gateDecision = this.securityGate.evaluateCall({
          autonomyLevel: effectiveAutonomyLevel,
          allowSendAsUser: freshBot.allowSendAsUser,
          sendPolicy: freshBot.sendPolicy,
          sendDailyLimit: freshBot.sendDailyLimit,
          runTainted,
          riskClass: 'bot_local_write',
          toolName: 'edit_file',
          args: approvalArgs,
          powerId: 'write_files',
        });
        if (gateDecision.decision === 'deny') {
          this.auditLog.append(
            'tool_denied',
            { toolName: 'edit_file', files, reason: gateDecision.reason },
            { botId, runId },
          );
          return 'denied';
        }

        forgeEditSeq += 1;
        const callId = `forge_edit_${forgeEditSeq}`;
        const fileList = files.join(', ');
        const summaryText = this.scrubText(
          `Apply edits to ${fileList}:\n\`\`\`diff\n${safeDiff.slice(0, 4000)}\n\`\`\``,
        );
        const approval = this.repos.approvals.create({
          runId,
          botId,
          callId,
          riskCategory: 'run',
          toolName: 'edit_file',
          argsJson: this.scrubText(JSON.stringify(approvalArgs)),
          argsSha256: gateDecision.argsSha256,
          summaryText,
        });

        this.repos.runs.updateStatus(runId, 'waiting_approval');
        this.repos.bots.update(botId, { status: 'needs_you' });
        this.auditLog.append(
          'approval_requested',
          {
            approvalId: approval.id,
            toolName: 'edit_file',
            riskCategory: 'run',
            files,
            runTainted,
            reason: 'Forge requires diff approval before writing files.',
          },
          { botId, runId },
        );

        p.pauseRunTimer();
        const approvalPromise = this.waitForApproval(approval.id, runId, signal);

        this.emitThreadEvent(threadId, {
          type: 'approval_requested',
          threadId,
          botId,
          runId,
          approval,
        });
        this.emitThreadEvent(threadId, {
          type: 'run_status_changed',
          threadId,
          botId,
          runId,
          status: 'waiting_approval',
        });
        this.emitThreadEvent(threadId, {
          type: 'bot_status_changed',
          threadId,
          botId,
          status: 'needs_you',
        });

        const resolution = await approvalPromise;
        if (!signal.aborted && resolution.decision !== 'aborted') {
          p.startRunTimer();
        }
        if (signal.aborted || resolution.decision === 'aborted') {
          return 'aborted';
        }

        this.repos.runs.updateStatus(runId, 'running');
        this.repos.bots.update(botId, { status: 'working' });
        this.emitThreadEvent(threadId, {
          type: 'run_status_changed',
          threadId,
          botId,
          runId,
          status: 'running',
        });
        this.emitThreadEvent(threadId, {
          type: 'bot_status_changed',
          threadId,
          botId,
          status: 'working',
        });

        if (resolution.decision === 'denied' || resolution.decision === 'expired') {
          return 'denied';
        }

        const resolvedApproval = this.repos.approvals.getById(approval.id);
        if (!resolvedApproval) return 'denied';
        const verify = this.securityGate.verifyAndConsumeApproval(resolvedApproval, {
          runId,
          callId,
          args: resolution.editedArgs ?? approvalArgs,
        });
        return verify.ok ? 'approved' : 'denied';
      },
    });
    this.auditLog.append('coding_session_started', { mode: p.options?.mode ?? 'auto' }, { botId, runId });
    const result = await pipeline.run(p.queryText, p.options);
    this.auditLog.append(
      'coding_session_finished',
      {
        sessionId: result.session.id,
        mode: result.session.mode,
        status: result.session.status,
        findings: result.findings.length,
        edits: result.checkpoints.length,
      },
      { botId, runId },
    );
    const markdown = this.scrubText(result.markdown);
    if (result.aborted) {
      return p.wasTimedOut()
        ? this.finishTimedOut(runId, botId, threadId, p.runTimeoutMs)
        : this.finishStopped(runId, botId, threadId);
    }
    return this.finishWithBotMessage(runId, botId, threadId, markdown);
  }

  private finishWithBotMessage(
    runId: string,
    botId: string,
    threadId: string,
    contentMd: string,
  ): Run {
    const botMsg = this.repos.messages.append({
      threadId,
      runId,
      senderType: 'bot',
      senderBotId: botId,
      contentMd,
    });
    this.emitThreadEvent(threadId, {
      type: 'message_created',
      threadId,
      botId,
      runId,
      message: botMsg,
    });
    const completed = this.repos.runs.updateStatus(runId, 'completed')!;
    this.repos.bots.update(botId, { status: 'idle' });
    this.emitThreadEvent(threadId, {
      type: 'run_status_changed',
      threadId,
      botId,
      runId,
      status: 'completed',
    });
    this.emitThreadEvent(threadId, {
      type: 'bot_status_changed',
      threadId,
      botId,
      status: 'idle',
    });
    return completed;
  }

  private finishTimedOut(
    runId: string,
    botId: string,
    threadId: string,
    runTimeoutMs: number,
  ): Run {
    const errMsg = `Run timed out after ${runTimeoutMs}ms.`;
    for (const inv of this.repos.toolInvocations.listByRun(runId)) {
      if (inv.status === 'running') {
        this.repos.toolInvocations.complete(inv.id, { status: 'stopped' });
      }
    }
    this.repos.activityEvents.append({
      botId,
      runId,
      kind: 'error',
      summary: errMsg,
    });
    this.auditLog.append('run_timed_out', { runTimeoutMs }, { botId, runId });
    const msg = this.repos.messages.append({
      threadId,
      runId,
      senderType: 'bot',
      senderBotId: botId,
      contentMd: `This run exceeded the ${Math.ceil(runTimeoutMs / 1000)}s time limit and was aborted.`,
    });
    this.emitThreadEvent(threadId, {
      type: 'message_created',
      threadId,
      botId,
      runId,
      message: msg,
    });
    const failed = this.repos.runs.updateStatus(runId, 'failed', errMsg)!;
    this.repos.bots.update(botId, { status: 'failed' });
    this.emitThreadEvent(threadId, {
      type: 'run_status_changed',
      threadId,
      botId,
      runId,
      status: 'failed',
      errorMessage: errMsg,
    });
    this.emitThreadEvent(threadId, {
      type: 'bot_status_changed',
      threadId,
      botId,
      status: 'failed',
    });
    return failed;
  }

  private finishStopped(runId: string, botId: string, threadId: string): Run {
    for (const inv of this.repos.toolInvocations.listByRun(runId)) {
      if (inv.status === 'running') {
        this.repos.toolInvocations.complete(inv.id, { status: 'stopped' });
      }
    }
    const stopped = this.repos.runs.updateStatus(runId, 'stopped')!;
    this.repos.bots.update(botId, { status: 'idle' });
    this.emitThreadEvent(threadId, {
      type: 'run_status_changed',
      threadId,
      botId,
      runId,
      status: 'stopped',
    });
    this.emitThreadEvent(threadId, {
      type: 'bot_status_changed',
      threadId,
      botId,
      status: 'idle',
    });
    return stopped;
  }

  private waitForApproval(
    approvalId: string,
    runId: string,
    signal: AbortSignal,
  ): Promise<{
    decision: 'approved' | 'edited_approved' | 'denied' | 'expired' | 'aborted';
    editedArgs?: Record<string, unknown>;
  }> {
    if (signal.aborted) {
      return Promise.resolve({ decision: 'aborted' });
    }
    return new Promise((resolve) => {
      const onAbort = () => {
        this.pendingApprovals.delete(approvalId);
        resolve({ decision: 'aborted' });
      };
      signal.addEventListener('abort', onAbort, { once: true });

      this.pendingApprovals.set(approvalId, {
        approvalId,
        runId,
        resolve: (res) => {
          signal.removeEventListener('abort', onAbort);
          resolve(res);
        },
      });
    });
  }

  private emitThreadEvent(
    threadId: string,
    partial: DistributiveOmit<ProtocolEvent, 'seq' | 'timestamp'>,
  ): ProtocolEvent {
    const nextSeq = (this.threadEventSeq.get(threadId) ?? 0) + 1;
    this.threadEventSeq.set(threadId, nextSeq);

    const event = {
      ...partial,
      seq: nextSeq,
      timestamp: new Date().toISOString(),
    } as ProtocolEvent;

    let log = this.threadEventLog.get(threadId);
    if (!log) {
      log = [];
      this.threadEventLog.set(threadId, log);
    }
    log.push(event);

    const listeners = this.threadListeners.get(threadId);
    if (listeners) {
      for (const listener of listeners) {
        listener(event);
      }
    }
    for (const listener of this.globalListeners) {
      listener(event);
    }
    return event;
  }

  private emitGlobalEvent(
    partial: DistributiveOmit<ProtocolEvent, 'seq' | 'timestamp'>,
  ): ProtocolEvent {
    this.globalSeq += 1;
    const event = {
      ...partial,
      seq: this.globalSeq,
      timestamp: new Date().toISOString(),
    } as ProtocolEvent;
    for (const listener of this.globalListeners) {
      listener(event);
    }
    return event;
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type { AutonomyLevel };
