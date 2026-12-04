import { contextBridge, ipcRenderer } from 'electron';
import type {
  ActivityEvent,
  Approval,
  AutonomyLevel,
  Bot,
  BotMemory,
  BotSkill,
  ComputerSession,
  MemoryCategory,
  MemoryProvenance,
  Message,
  ModelInfo,
  ProtocolEvent,
  ProviderId,
  Routine,
  RoutineTriggerType,
  Run,
  Thread,
  UsageDaily,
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

export interface SanctumBridgeApi {
  readonly getConfig: () => Promise<{
    protocolVersion: string;
    testMode: boolean;
    connected: boolean;
  }>;
  readonly getEgressStats: () => Promise<EgressStatsSnapshot>;
  readonly getHealth: () => Promise<DaemonIpcResponse<{ ok?: boolean; offlineMode?: boolean }>>;
  readonly listBots: () => Promise<DaemonIpcResponse<{ bots?: Bot[] }>>;
  readonly createBot: (input: CreateBotInput) => Promise<DaemonIpcResponse<{ bot?: Bot; message?: string }>>;
  readonly updateBot: (
    botId: string,
    patch: Partial<CreateBotInput>,
  ) => Promise<DaemonIpcResponse<{ bot?: Bot; message?: string }>>;
  readonly deleteBot: (botId: string) => Promise<DaemonIpcResponse<{ ok?: boolean }>>;
  readonly listThreads: (botId?: string) => Promise<DaemonIpcResponse<{ threads?: Thread[] }>>;
  readonly createThread: (input: {
    title: string;
    primaryBotId: string | null;
    kind?: 'direct' | 'room';
  }) => Promise<DaemonIpcResponse<{ thread?: Thread }>>;
  readonly listMessages: (
    threadId: string,
    afterSeq?: number,
  ) => Promise<DaemonIpcResponse<{ messages?: Message[] }>>;
  readonly sendMessage: (
    threadId: string,
    contentMd: string,
    idempotencyKey?: string,
  ) => Promise<DaemonIpcResponse<{ message?: Message; run?: Run; deduplicated?: boolean; messageText?: string }>>;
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
  readonly listUsage: (
    botId: string,
  ) => Promise<DaemonIpcResponse<{ usage?: UsageDaily[]; message?: string }>>;
  readonly listActivity: (
    botId: string,
    limit?: number,
  ) => Promise<DaemonIpcResponse<{ events?: ActivityEvent[]; message?: string }>>;
  readonly updateOverlay: (state: OverlayStateSnapshot) => Promise<{ ok: boolean }>;
  readonly focusBot: (botId: string | null) => Promise<{ ok: boolean }>;
  readonly onProtocolEvent: (listener: (event: ProtocolEvent) => void) => () => void;
  readonly onGlobalStop: (listener: (result: GlobalStopResult) => void) => () => void;
  readonly onOverlayState: (listener: (state: OverlayStateSnapshot) => void) => () => void;
  readonly onSelectBot: (listener: (payload: { botId: string }) => void) => () => void;
}

const sanctumApi: SanctumBridgeApi = {
  getConfig: () => ipcRenderer.invoke('sanctum:get-config'),
  getEgressStats: () => ipcRenderer.invoke('sanctum:get-egress-stats'),
  getHealth: () => ipcRenderer.invoke('sanctum:health'),
  listBots: () => ipcRenderer.invoke('sanctum:list-bots'),
  createBot: (input) => ipcRenderer.invoke('sanctum:create-bot', input),
  updateBot: (botId, patch) => ipcRenderer.invoke('sanctum:update-bot', botId, patch),
  deleteBot: (botId) => ipcRenderer.invoke('sanctum:delete-bot', botId),
  listThreads: (botId) => ipcRenderer.invoke('sanctum:list-threads', botId),
  createThread: (input) => ipcRenderer.invoke('sanctum:create-thread', input),
  listMessages: (threadId, afterSeq = 0) =>
    ipcRenderer.invoke('sanctum:list-messages', threadId, afterSeq),
  sendMessage: (threadId, contentMd, idempotencyKey) =>
    ipcRenderer.invoke('sanctum:send-message', threadId, contentMd, idempotencyKey),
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
  listUsage: (botId) => ipcRenderer.invoke('sanctum:list-usage', botId),
  listActivity: (botId, limit = 100) => ipcRenderer.invoke('sanctum:list-activity', botId, limit),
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
};

contextBridge.exposeInMainWorld('sanctum', sanctumApi);
