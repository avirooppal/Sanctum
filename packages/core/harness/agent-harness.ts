import type Database from 'better-sqlite3';
import type { z } from 'zod';
import type {
  ActivityEvent,
  Approval,
  AutonomyLevel,
  Bot,
  BotDeletePreview,
  BotMemory,
  ChatMessage,
  ExecutedSideEffect,
  IContainerRuntime,
  IModelProvider,
  Message,
  ModelInfo,
  ProtocolEvent,
  ProviderId,
  Run,
  SearchResult,
  Thread,
  ToolDefinition,
  TriggerKind,
  UsageDaily,
} from '@sanctum/contracts';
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
import { parseAndValidateToolCall } from './tool-call-parser.js';

export interface ToolExecutionContext {
  readonly bot: Bot;
  readonly threadId: string;
  readonly runId: string;
  readonly callId: string;
  readonly signal: AbortSignal;
}

export interface HarnessTool {
  readonly name: string;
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
  readonly securityGate?: SecurityGate;
  readonly secretScrubber?: SecretScrubber;
  readonly maxToolRepairRetries?: number;
  readonly memoryPromptBudgetTokens?: number;
  readonly maxConcurrentInferences?: number;
}

interface PendingApprovalWaiter {
  readonly approvalId: string;
  readonly runId: string;
  readonly resolve: (result: {
    decision: 'approved' | 'edited_approved' | 'denied' | 'expired' | 'aborted';
    editedArgs?: Record<string, unknown>;
  }) => void;
}

interface ActiveRunState {
  readonly runId: string;
  readonly threadId: string;
  readonly botId: string;
  readonly controller: AbortController;
  readonly donePromise: Promise<Run>;
}

type EventListener = (event: ProtocolEvent) => void;

export class AgentHarness {
  public readonly repos: StorageRepositories;
  public readonly auditLog: AuditLog;
  public readonly securityGate: SecurityGate;

  private readonly providers: Map<ProviderId, IModelProvider>;
  private readonly containerRuntime?: IContainerRuntime;
  private readonly secretScrubber?: SecretScrubber;
  private readonly tools = new Map<string, HarnessTool>();
  private readonly maxToolRepairRetries: number;
  private readonly memoryPromptBudgetTokens: number;
  private readonly maxConcurrentInferences: number;

  // Serialized inference queue (1 active on Min tier)
  private activeInferences = 0;
  private readonly inferenceQueue: Array<{
    runId: string;
    signal: AbortSignal;
    grant: () => void;
    abort: () => void;
  }> = [];

  private readonly activeRuns = new Map<string, ActiveRunState>();
  private readonly pendingApprovals = new Map<string, PendingApprovalWaiter>();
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

    for (const tool of options.tools ?? []) {
      this.tools.set(tool.name, tool);
    }
  }

  public registerTool(tool: HarnessTool): void {
    this.tools.set(tool.name, tool);
  }

  public listTools(): HarnessTool[] {
    return [...this.tools.values()];
  }

  public setProvider(provider: IModelProvider): void {
    this.providers.set(provider.providerId, provider);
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
    const deleted = this.repos.threads.delete(threadId);
    if (deleted) {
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

  // --- Activity & Usage ---

  public listActivityEvents(botId: string, limit = 100): ActivityEvent[] {
    return this.repos.activityEvents.listByBot(botId, limit);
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

  public isOfflineMode(): boolean {
    return this.repos.settings.getBoolean('offline_mode', false);
  }

  public setOfflineMode(enabled: boolean): void {
    this.repos.settings.set('offline_mode', enabled);
    this.auditLog.append('offline_mode_changed', { enabled });
  }

  // --- Send Message + Start Run ---

  public async sendUserMessage(
    threadId: string,
    contentMd: string,
    options?: {
      idempotencyKey?: string;
      triggerKind?: TriggerKind;
      botId?: string;
      initialTainted?: boolean;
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

    const safeContentMd = this.scrubText(contentMd);
    const message = this.repos.messages.append({
      threadId,
      senderType: 'user',
      contentMd: safeContentMd,
    });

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

  private async stopActiveRunsForThread(threadId: string): Promise<void> {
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
    if (signal.aborted) return false;
    if (this.activeInferences < this.maxConcurrentInferences) {
      this.activeInferences += 1;
      return true;
    }

    return new Promise<boolean>((resolve) => {
      const entry = {
        runId,
        signal,
        grant: () => {
          signal.removeEventListener('abort', onAbort);
          this.activeInferences += 1;
          resolve(true);
        },
        abort: () => {
          signal.removeEventListener('abort', onAbort);
          resolve(false);
        },
      };
      const onAbort = () => {
        const idx = this.inferenceQueue.indexOf(entry);
        if (idx !== -1) this.inferenceQueue.splice(idx, 1);
        resolve(false);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.inferenceQueue.push(entry);
    });
  }

  private releaseInferenceSlot(): void {
    this.activeInferences = Math.max(0, this.activeInferences - 1);
    while (
      this.activeInferences < this.maxConcurrentInferences &&
      this.inferenceQueue.length > 0
    ) {
      const next = this.inferenceQueue.shift()!;
      if (next.signal.aborted) {
        next.abort();
        continue;
      }
      next.grant();
    }
  }

  private removeFromInferenceQueue(runId: string): void {
    for (let i = this.inferenceQueue.length - 1; i >= 0; i--) {
      if (this.inferenceQueue[i]?.runId === runId) {
        const removed = this.inferenceQueue.splice(i, 1)[0];
        removed?.abort();
      }
    }
  }

  private cancelPendingApprovalsForRun(runId: string): void {
    for (const [approvalId, waiter] of this.pendingApprovals.entries()) {
      if (waiter.runId === runId) {
        this.pendingApprovals.delete(approvalId);
        waiter.resolve({ decision: 'aborted' });
      }
    }
  }

  private async executeRunLifecycle(
    runId: string,
    botId: string,
    threadId: string,
    queryText: string,
    signal: AbortSignal,
    triggerMessageSeq: number,
    priorSideEffects: readonly ExecutedSideEffect[],
  ): Promise<Run> {
    const acquired = await this.acquireInferenceSlot(runId, signal);
    if (!acquired || signal.aborted) {
      const stopped = this.repos.runs.updateStatus(runId, 'stopped')!;
      this.repos.bots.update(botId, { status: 'idle' });
      return stopped;
    }

    try {
      const bot = this.repos.bots.getById(botId);
      if (!bot) {
        return this.repos.runs.updateStatus(runId, 'failed', 'Bot not found.')!;
      }

      const provider = this.providers.get(bot.providerId);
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

      const caps = await provider.getCapabilities(bot.modelId);
      const tier = selectModelTier(caps);
      const maxTools = Math.min(tier.maxTools, MAX_ACTIVE_TOOLS_PER_TURN);
      const activeTools = [...this.tools.values()].slice(0, maxTools);
      const toolDefs: ToolDefinition[] = caps.tools
        ? activeTools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          }))
        : [];

      // Build system prompt with ranked per-bot memories (<= 1,500 tokens)
      const { memories } = this.repos.memories.selectForPrompt(
        botId,
        queryText,
        this.memoryPromptBudgetTokens,
      );
      const memorySection =
        memories.length > 0
          ? `\n\nKnown memories about the user and context:\n${memories
              .map((m) => `- [${m.category}] ${m.content}`)
              .join('\n')}`
          : '';
      const systemPrompt = `${bot.instructions}${memorySection}`;

      // Build conversation messages from thread history
      const history = this.repos.messages.listByThread(threadId);
      const messages: ChatMessage[] = [{ role: 'system', content: systemPrompt }];
      for (const msg of history) {
        if (msg.senderType === 'user') {
          messages.push({ role: 'user', content: msg.contentMd });
        } else if (msg.senderType === 'bot') {
          messages.push({ role: 'assistant', content: msg.contentMd });
        }
      }

      let lastCallSignature: string | null = null;
      let consecutiveRepeats = 0;
      let repairRetriesUsed = 0;

      for (let step = 0; step < tier.maxSteps; step++) {
        if (signal.aborted) {
          return this.finishStopped(runId, botId, threadId);
        }

        const scrubbedPromptMessages = this.scrubChatMessages(messages);
        const turn = await provider.streamChat(
          {
            model: bot.modelId,
            messages: scrubbedPromptMessages,
            tools: toolDefs.length > 0 ? toolDefs : undefined,
          },
          (delta) => {
            if (delta.type === 'text' && delta.text) {
              this.emitThreadEvent(threadId, {
                type: 'token_delta',
                threadId,
                botId,
                runId,
                text: this.scrubText(delta.text),
              });
            }
          },
          signal,
        );

        this.repos.runs.incrementStep(
          runId,
          turn.usage.promptTokens,
          turn.usage.completionTokens,
        );
        this.repos.usageDaily.recordDelta({
          botId,
          modelId: bot.modelId,
          promptTokens: turn.usage.promptTokens,
          completionTokens: turn.usage.completionTokens,
        });

        if (signal.aborted || turn.finishReason === 'aborted') {
          return this.finishStopped(runId, botId, threadId);
        }

        // No tool calls -> final assistant reply
        if (turn.toolCalls.length === 0) {
          const finalText = this.scrubText(turn.content.trim() || 'Done.');
          const botMsg = this.repos.messages.append({
            threadId,
            runId,
            senderType: 'bot',
            senderBotId: botId,
            contentMd: finalText,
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

        // Record assistant turn with tool calls in conversation context
        messages.push({
          role: 'assistant',
          content: turn.content,
          toolCalls: turn.toolCalls,
        });

        // Process tool calls sequentially
        for (const tc of turn.toolCalls) {
          if (signal.aborted) {
            return this.finishStopped(runId, botId, threadId);
          }

          const tool = this.tools.get(tc.name);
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

          // 3. SecurityGate evaluation (reads fresh bot autonomy, persistent run taint, & rerun side-effect guard)
          const freshBot = this.repos.bots.getById(botId) ?? bot;
          const freshRun = this.repos.runs.getById(runId);
          const runTainted = freshRun?.tainted ?? false;
          const matchingPriorSideEffect =
            EXTERNAL_SIDE_EFFECT_RISK_CLASSES.has(tool.riskClass) &&
            priorSideEffects.some(
              (sfx) => sfx.toolName === tool.name || sfx.riskClass === tool.riskClass,
            );

          const decision = this.securityGate.evaluateCall({
            autonomyLevel: freshBot.autonomyLevel,
            allowSendAsUser: freshBot.allowSendAsUser,
            runTainted,
            riskClass: tool.riskClass,
            toolName: tool.name,
            args: parsed.arguments,
            priorSideEffectExecuted: matchingPriorSideEffect,
          });

          let finalArgs = parsed.arguments;

          if (decision.decision === 'ask') {
            const baseSummary = this.scrubText(
              tool.summarize ? tool.summarize(parsed.arguments) : `Run ${tool.name}`,
            );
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
              },
              { botId, runId },
            );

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

            const resolution = await this.waitForApproval(approval.id, runId, signal);
            if (signal.aborted || resolution.decision === 'aborted') {
              return this.finishStopped(runId, botId, threadId);
            }

            if (resolution.decision === 'denied' || resolution.decision === 'expired') {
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

          // 4. Execute Tool
          const summary = this.scrubText(
            tool.summarize ? tool.summarize(finalArgs) : `Called ${tool.name}`,
          );
          this.emitThreadEvent(threadId, {
            type: 'tool_call_started',
            threadId,
            botId,
            runId,
            callId: tc.id,
            toolName: tool.name,
            summary,
          });

          let toolOutput = '';
          let toolOk = true;
          try {
            toolOutput = await tool.execute(finalArgs, {
              bot: freshBot,
              threadId,
              runId,
              callId: tc.id,
              signal,
            });
          } catch (toolErr) {
            toolOk = false;
            toolOutput = `Tool error: ${
              toolErr instanceof Error ? toolErr.message : String(toolErr)
            }`;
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

          // 5. Untrusted content wrapping & persistent run taint
          if (tool.untrustedOutput) {
            this.repos.runs.markTainted(runId);
            toolOutput = wrapUntrustedContent(tool.untrustedOutput, tool.name, toolOutput);
            this.auditLog.append(
              'run_tainted',
              { toolName: tool.name, kind: tool.untrustedOutput },
              { botId, runId },
            );
          }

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
                tainted: Boolean(tool.untrustedOutput),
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
            ok: toolOk,
            summary,
          });

          messages.push({
            role: 'tool',
            toolCallId: tc.id,
            content: toolOutput,
          });
        }
      }

      // Hit maxSteps ceiling
      const capMsg = this.repos.messages.append({
        threadId,
        runId,
        senderType: 'bot',
        senderBotId: botId,
        contentMd: `I reached my step limit (${tier.maxSteps} steps) for this turn. Let me know if you want me to continue.`,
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
      if (signal.aborted) {
        return this.finishStopped(runId, botId, threadId);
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
      this.releaseInferenceSlot();
    }
  }

  private finishStopped(runId: string, botId: string, threadId: string): Run {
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
