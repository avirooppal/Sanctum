import { contextBridge, ipcRenderer } from 'electron';
import type {
  Approval,
  AutonomyLevel,
  Bot,
  Message,
  ProtocolEvent,
  ProviderId,
  Run,
  Thread,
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
  ) => Promise<DaemonIpcResponse<{ bot?: Bot }>>;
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
