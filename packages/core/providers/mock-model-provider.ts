import type {
  ChatRequest,
  IModelProvider,
  ModelCapabilities,
  ModelInfo,
  StreamDelta,
  ToolCall,
  TurnResult,
} from '@sanctum/contracts';

export interface ScriptedTurn {
  readonly content?: string;
  readonly thinking?: string;
  readonly toolCalls?: ToolCall[];
  readonly chunks?: string[];
  readonly delayMs?: number;
  readonly finishReason?: TurnResult['finishReason'];
  readonly usage?: {
    promptTokens: number;
    completionTokens: number;
  };
  /** Throw a deterministic error (e.g., HTTP 503 or malformed payload simulation). */
  readonly error?: Error | string;
  /** Simulate a hang until the AbortSignal fires or timeoutMs elapses. */
  readonly hangUntilAbort?: boolean;
}

export interface MockModelProviderOptions {
  readonly models?: ModelInfo[];
  readonly capabilities?: Record<string, ModelCapabilities>;
  readonly scriptedTurns?: ScriptedTurn[];
}

const DEFAULT_MODELS: ModelInfo[] = [
  {
    id: 'mock-qwen3:4b',
    name: 'Mock Qwen3 4B',
    providerId: 'mock',
    sizeBytes: 2_600_000_000,
    parameterSize: '4B',
    quantization: 'Q4_K_M',
    family: 'qwen3',
  },
];

const DEFAULT_CAPABILITIES: ModelCapabilities = {
  tools: true,
  vision: false,
  thinking: true,
  contextLength: 32768,
  sizeBytes: 2_600_000_000,
};

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

export class MockModelProvider implements IModelProvider {
  public readonly providerId = 'mock' as const;

  private readonly models: ModelInfo[];
  private readonly capabilitiesMap: Map<string, ModelCapabilities>;
  private readonly turnQueue: ScriptedTurn[];
  public readonly recordedRequests: ChatRequest[] = [];
  public readonly unloadedModels: string[] = [];

  constructor(options: MockModelProviderOptions = {}) {
    this.models = [...(options.models ?? DEFAULT_MODELS)];
    this.capabilitiesMap = new Map(Object.entries(options.capabilities ?? {}));
    this.turnQueue = [...(options.scriptedTurns ?? [])];
  }

  public enqueueTurn(turn: ScriptedTurn): void {
    this.turnQueue.push(turn);
  }

  public enqueueTurns(turns: readonly ScriptedTurn[]): void {
    this.turnQueue.push(...turns);
  }

  public setCapabilities(model: string, caps: ModelCapabilities): void {
    this.capabilitiesMap.set(model, caps);
  }

  public async listModels(): Promise<ModelInfo[]> {
    return [...this.models];
  }

  public async getCapabilities(model: string): Promise<ModelCapabilities> {
    const found = this.capabilitiesMap.get(model);
    if (found) return { ...found };
    const info = this.models.find((m) => m.id === model);
    return {
      ...DEFAULT_CAPABILITIES,
      sizeBytes: info?.sizeBytes ?? DEFAULT_CAPABILITIES.sizeBytes,
    };
  }

  public async streamChat(
    req: ChatRequest,
    onDelta: (delta: StreamDelta) => void,
    signal: AbortSignal,
  ): Promise<TurnResult> {
    this.recordedRequests.push(req);

    if (signal.aborted) {
      return {
        content: '',
        toolCalls: [],
        finishReason: 'aborted',
        usage: { promptTokens: 0, completionTokens: 0 },
      };
    }

    const turn: ScriptedTurn = this.turnQueue.shift() ?? {
      content: 'Mock response',
      finishReason: 'stop',
    };

    if (turn.error !== undefined) {
      if (turn.delayMs) {
        const completed = await sleepAbortable(turn.delayMs, signal);
        if (!completed) {
          return {
            content: '',
            toolCalls: [],
            finishReason: 'aborted',
            usage: { promptTokens: 0, completionTokens: 0 },
          };
        }
      }
      throw typeof turn.error === 'string' ? new Error(turn.error) : turn.error;
    }

    if (turn.hangUntilAbort) {
      await waitForAbort(signal);
      return {
        content: '',
        toolCalls: [],
        finishReason: 'aborted',
        usage: { promptTokens: 0, completionTokens: 0 },
      };
    }

    if (turn.thinking) {
      onDelta({ type: 'thinking', text: turn.thinking });
    }

    const chunks =
      turn.chunks ?? (turn.content !== undefined && turn.content.length > 0 ? [turn.content] : []);
    let accumulated = '';

    for (const chunk of chunks) {
      if (turn.delayMs) {
        const completed = await sleepAbortable(turn.delayMs, signal);
        if (!completed) {
          return {
            content: accumulated,
            thinking: turn.thinking,
            toolCalls: [],
            finishReason: 'aborted',
            usage: {
              promptTokens: turn.usage?.promptTokens ?? 10,
              completionTokens: accumulated.length,
            },
          };
        }
      }
      if (signal.aborted) {
        return {
          content: accumulated,
          thinking: turn.thinking,
          toolCalls: [],
          finishReason: 'aborted',
          usage: {
            promptTokens: turn.usage?.promptTokens ?? 10,
            completionTokens: accumulated.length,
          },
        };
      }
      accumulated += chunk;
      onDelta({ type: 'text', text: chunk });
    }

    const toolCalls = turn.toolCalls ?? [];
    for (const tc of toolCalls) {
      if (signal.aborted) {
        return {
          content: accumulated,
          thinking: turn.thinking,
          toolCalls: [],
          finishReason: 'aborted',
          usage: {
            promptTokens: turn.usage?.promptTokens ?? 10,
            completionTokens: accumulated.length,
          },
        };
      }
      onDelta({ type: 'tool_call', toolCall: tc });
    }

    const finishReason =
      turn.finishReason ?? (toolCalls.length > 0 ? 'tool_calls' : 'stop');

    return {
      content: accumulated,
      thinking: turn.thinking,
      toolCalls,
      finishReason,
      usage: turn.usage ?? {
        promptTokens: Math.max(1, req.messages.reduce((sum, m) => sum + m.content.length, 0)),
        completionTokens: Math.max(1, accumulated.length + toolCalls.length * 12),
      },
    };
  }

  public async unload(model: string): Promise<void> {
    this.unloadedModels.push(model);
  }
}
