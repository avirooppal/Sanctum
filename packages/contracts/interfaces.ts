import type { ProviderId } from './domain.js';
import type { ChatImageInput } from './vision.js';

// --- ModelProvider Interface (03-architecture.md §2.1) ---

export interface ModelInfo {
  id: string;
  name: string;
  providerId: ProviderId;
  runtimeId?: string;
  runtimeKind?: string;
  loaded?: boolean;
  sizeBytes?: number;
  parameterSize?: string;
  quantization?: string;
  family?: string;
}

export interface ModelCapabilities {
  tools: boolean;
  vision: boolean;
  thinking: boolean;
  contextLength: number;
  sizeBytes: number;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  rawArguments?: string;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  images?: readonly ChatImageInput[];
  toolCallId?: string;
  toolCalls?: ToolCall[];
}

export type ResponseFormat =
  | { readonly type: 'json_object' }
  | {
      readonly type: 'json_schema';
      readonly name?: string;
      readonly schema: Record<string, unknown>;
    };

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  numCtx?: number;
  keepAlive?: string;
  responseFormat?: ResponseFormat;
  /** Explicitly enable/disable reasoning tokens on runtimes that support it (e.g., Ollama `think`). */
  think?: boolean;
  /** Force prompt-based JSON tool calling instead of native runtime `tools` parameter. */
  forceJsonToolFallback?: boolean;
  /** Optional safe loopback-proxy headers (e.g. `x-session-id`, `x-custom-*`). */
  extraHeaders?: Readonly<Record<string, string>>;
}

export interface StreamDelta {
  type: 'text' | 'thinking' | 'tool_call';
  text?: string;
  toolCall?: ToolCall;
}

export interface TurnResult {
  content: string;
  thinking?: string;
  toolCalls: ToolCall[];
  finishReason: 'stop' | 'tool_calls' | 'length' | 'aborted' | 'error';
  usage: {
    promptTokens: number;
    completionTokens: number;
  };
}

export interface IModelProvider {
  readonly providerId: ProviderId;
  listModels(): Promise<ModelInfo[]>;
  getCapabilities(model: string): Promise<ModelCapabilities>;
  streamChat(
    req: ChatRequest,
    onDelta: (delta: StreamDelta) => void,
    signal: AbortSignal,
  ): Promise<TurnResult>;
  embed?(model: string, input: string[], signal?: AbortSignal): Promise<number[][]>;
  unload(model: string): Promise<void>;
}

// --- ContainerRuntime Interface (03-architecture.md §2.3) ---

export interface ComputerSession {
  botId: string;
  containerId: string;
  novncWsUrl: string;
  novncUrl?: string;
  playwrightEndpoint: string;
  status: 'running' | 'paused_for_human' | 'stopped';
  startedAt: string;
  lastActivityAt: string;
}

export type BrowserAction =
  | { type: 'navigate'; url: string }
  | { type: 'click'; selector: string }
  | { type: 'type'; selector: string; text: string }
  | { type: 'fill_secret'; selector: string; secretId: string; resolvedValue?: string }
  | { type: 'snapshot_dom' }
  | { type: 'screenshot'; maskSelectors?: string[] }
  | { type: 'scroll'; deltaY: number }
  | { type: 'press_key'; key: string };

export interface ActionResult {
  ok: boolean;
  url: string;
  title?: string;
  domSnapshot?: string;
  screenshotBase64?: string;
  loginGateDetected?: boolean;
  loginGateReason?: string;
  error?: string;
}

export interface SandboxExecRequest {
  command: string;
  timeoutMs?: number;
}

export interface SandboxExecResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: string;
}

export interface IContainerRuntime {
  ensureRunning(botId: string): Promise<ComputerSession>;
  execBrowserAction(botId: string, action: BrowserAction): Promise<ActionResult>;
  execCommand(botId: string, command: string, timeoutMs?: number): Promise<SandboxExecResult>;
  pauseForHuman(botId: string): Promise<void>;
  resumeFromHuman(botId: string): Promise<void>;
  stop(botId: string): Promise<void>;
  freezeAll(): Promise<void>;
}
