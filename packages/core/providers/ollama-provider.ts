import type {
  ChatRequest,
  IModelProvider,
  ModelCapabilities,
  ModelInfo,
  StreamDelta,
  ToolCall,
  TurnResult,
} from '@sanctum/contracts';
import {
  assertLoopbackUrl,
  computeRamAwareNumCtx,
  getHostRamUsageRatio,
  isTransientHttpStatus,
  isTransientNetworkError,
} from './loopback.js';
import {
  applyStructuredToolFallback,
  injectToolPromptIntoMessages,
  toOllamaFormat,
} from './structured-fallback.js';

export interface OllamaProviderOptions {
  readonly baseUrl?: string;
  readonly fetchFn?: typeof fetch;
  readonly totalRamBytes?: number;
  readonly getRamUsageRatio?: () => number;
  readonly ramPressureThreshold?: number;
  readonly maxPreDeltaRetries?: number;
  readonly retryDelayMs?: number;
}

export interface OllamaRunningModel {
  readonly name: string;
  readonly size: number;
  readonly sizeVram: number;
  readonly expiresAt?: string;
}

interface OllamaTagModel {
  name?: string;
  model?: string;
  size?: number;
  details?: {
    parameter_size?: string;
    quantization_level?: string;
    family?: string;
  };
}

interface OllamaShowResponse {
  capabilities?: string[];
  template?: string;
  model_info?: Record<string, unknown>;
  details?: {
    family?: string;
  };
}

interface OllamaChatChunk {
  message?: {
    role?: string;
    content?: string;
    thinking?: string;
    tool_calls?: Array<{
      id?: string;
      function?: {
        name?: string;
        arguments?: Record<string, unknown> | string;
      };
    }>;
  };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
}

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

export class OllamaProvider implements IModelProvider {
  public readonly providerId = 'ollama' as const;

  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly totalRamBytes?: number;
  private readonly getRamUsageRatio: () => number;
  private readonly ramPressureThreshold: number;
  private readonly maxPreDeltaRetries: number;
  private readonly retryDelayMs: number;
  private readonly capabilityCache = new Map<string, ModelCapabilities>();
  private readonly forcedThinkingCache = new Map<string, boolean>();

  constructor(options: OllamaProviderOptions = {}) {
    const rawUrl = options.baseUrl ?? 'http://127.0.0.1:11434';
    const parsed = assertLoopbackUrl(rawUrl);
    this.baseUrl = parsed.origin;
    this.fetchFn = options.fetchFn ?? fetch;
    this.totalRamBytes = options.totalRamBytes;
    this.getRamUsageRatio = options.getRamUsageRatio ?? getHostRamUsageRatio;
    this.ramPressureThreshold = options.ramPressureThreshold ?? 0.8;
    this.maxPreDeltaRetries = options.maxPreDeltaRetries ?? 2;
    this.retryDelayMs = options.retryDelayMs ?? 150;
  }

  private buildUrl(pathname: string): string {
    const url = new URL(pathname, this.baseUrl);
    assertLoopbackUrl(url.toString());
    return url.toString();
  }

  public async listModels(): Promise<ModelInfo[]> {
    const res = await this.fetchFn(this.buildUrl('/api/tags'), { method: 'GET' });
    if (!res.ok) {
      throw new Error(`Ollama /api/tags failed with HTTP ${res.status}`);
    }
    const payload = (await res.json()) as { models?: OllamaTagModel[] };
    const models = payload.models ?? [];
    return models
      .filter((m) => Boolean(m.name ?? m.model))
      .map((m) => {
        const id = (m.name ?? m.model) as string;
        return {
          id,
          name: id,
          providerId: 'ollama' as const,
          sizeBytes: m.size,
          parameterSize: m.details?.parameter_size,
          quantization: m.details?.quantization_level,
          family: m.details?.family,
        };
      });
  }

  public async listRunningModels(): Promise<OllamaRunningModel[]> {
    const res = await this.fetchFn(this.buildUrl('/api/ps'), { method: 'GET' });
    if (!res.ok) {
      throw new Error(`Ollama /api/ps failed with HTTP ${res.status}`);
    }
    const payload = (await res.json()) as {
      models?: Array<{
        name?: string;
        model?: string;
        size?: number;
        size_vram?: number;
        expires_at?: string;
      }>;
    };
    return (payload.models ?? [])
      .filter((m) => Boolean(m.name ?? m.model))
      .map((m) => ({
        name: (m.name ?? m.model) as string,
        size: m.size ?? 0,
        sizeVram: m.size_vram ?? 0,
        expiresAt: m.expires_at,
      }));
  }

  public async getCapabilities(model: string): Promise<ModelCapabilities> {
    const cached = this.capabilityCache.get(model);
    if (cached) return { ...cached };

    const res = await this.fetchFn(this.buildUrl('/api/show'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model }),
    });
    if (!res.ok) {
      throw new Error(`Ollama /api/show failed with HTTP ${res.status}`);
    }
    const payload = (await res.json()) as OllamaShowResponse;
    const capsList = (payload.capabilities ?? []).map((c) => c.toLowerCase());

    let contextLength = 8192;
    let sizeBytes = 0;
    if (payload.model_info) {
      for (const [k, v] of Object.entries(payload.model_info)) {
        if (k.endsWith('.context_length') && typeof v === 'number' && v > 0) {
          contextLength = v;
        }
        if (k === 'general.parameter_count' && typeof v === 'number' && v > 0) {
          // Rough Q4_K_M footprint estimate if size not separately provided
          sizeBytes = Math.round(v * 0.65);
        }
      }
    }

    const template = payload.template ?? '';
    const tools =
      capsList.includes('tools') ||
      template.includes('.Tools') ||
      template.includes('tool_call');
    const vision = capsList.includes('vision');
    const thinking = capsList.includes('thinking') || template.includes('<think>');
    this.forcedThinkingCache.set(model, template.includes('<think>') && !/\$\.Think\b/.test(template));

    const caps: ModelCapabilities = {
      tools,
      vision,
      thinking,
      contextLength,
      sizeBytes,
    };
    this.capabilityCache.set(model, caps);
    return { ...caps };
  }

  /**
   * If host RAM usage exceeds `ramPressureThreshold` (default 80%), unload any
   * currently loaded Ollama models other than `activeModel`.
   */
  public async enforceRamPressureGuard(activeModel?: string): Promise<string[]> {
    const ratio = this.getRamUsageRatio();
    if (ratio <= this.ramPressureThreshold) {
      return [];
    }

    const unloaded: string[] = [];
    try {
      const running = await this.listRunningModels();
      for (const model of running) {
        if (model.name !== activeModel) {
          await this.unload(model.name);
          unloaded.push(model.name);
        }
      }
    } catch {
      // Best-effort guard; never block chat if /api/ps is unavailable
    }
    return unloaded;
  }

  public async unload(model: string): Promise<void> {
    const res = await this.fetchFn(this.buildUrl('/api/chat'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [],
        stream: false,
        keep_alive: 0,
      }),
    });
    if (!res.ok) {
      throw new Error(`Ollama unload failed for ${model} with HTTP ${res.status}`);
    }
  }

  public async embed(model: string, input: string[], signal?: AbortSignal): Promise<number[][]> {
    if (input.length === 0) return [];
    const res = await this.fetchFn(this.buildUrl('/api/embed'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, input }),
      signal,
    });
    if (res.ok) {
      const data = (await res.json()) as { embeddings?: number[][] };
      if (Array.isArray(data.embeddings)) return data.embeddings;
    }
    // Fallback for older Ollama versions supporting single-prompt /api/embeddings
    const vectors: number[][] = [];
    for (const prompt of input) {
      const r = await this.fetchFn(this.buildUrl('/api/embeddings'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, prompt }),
        signal,
      });
      if (!r.ok) {
        throw new Error(`Ollama embed failed for ${model} with HTTP ${r.status}`);
      }
      const d = (await r.json()) as { embedding?: number[] };
      vectors.push(Array.isArray(d.embedding) ? d.embedding : []);
    }
    return vectors;
  }

  public async streamChat(
    req: ChatRequest,
    onDelta: (delta: StreamDelta) => void,
    signal: AbortSignal,
  ): Promise<TurnResult> {
    if (signal.aborted) {
      return {
        content: '',
        toolCalls: [],
        finishReason: 'aborted',
        usage: { promptTokens: 0, completionTokens: 0 },
      };
    }

    await this.enforceRamPressureGuard(req.model);

    let numCtx = req.numCtx;
    const cachedCaps = this.capabilityCache.get(req.model);
    if (numCtx === undefined) {
      numCtx = computeRamAwareNumCtx(cachedCaps?.contextLength ?? 32768, this.totalRamBytes);
    }

    const useFallbackTools =
      Boolean(req.tools && req.tools.length > 0) &&
      (req.forceJsonToolFallback === true || cachedCaps?.tools === false);

    return this.streamChatInternal(req, onDelta, signal, numCtx, !useFallbackTools);
  }

  private async streamChatInternal(
    req: ChatRequest,
    onDelta: (delta: StreamDelta) => void,
    signal: AbortSignal,
    numCtx: number,
    allowNativeTools: boolean,
  ): Promise<TurnResult> {
    const effectiveMessages =
      allowNativeTools || !req.tools || req.tools.length === 0
        ? req.messages
        : injectToolPromptIntoMessages(req.messages, req.tools);

    const ollamaMessages = effectiveMessages.map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.role === 'user' && m.images && m.images.length > 0
        ? {
            images: m.images.map((img) => img.base64.replace(/^data:[^;]+;base64,/, '')),
          }
        : {}),
      ...(m.role === 'tool' && m.toolCallId ? { tool_call_id: m.toolCallId } : {}),
      ...(m.toolCalls && m.toolCalls.length > 0
        ? {
            tool_calls: m.toolCalls.map((tc) => ({
              function: { name: tc.name, arguments: tc.arguments },
            })),
          }
        : {}),
    }));

    const ollamaTools =
      allowNativeTools && req.tools && req.tools.length > 0
        ? req.tools.map((t) => ({
            type: 'function',
            function: {
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            },
          }))
        : undefined;

    const forcedThinking = this.forcedThinkingCache.get(req.model) === true;
    const ollamaFormat = toOllamaFormat(req.responseFormat);
    const body = JSON.stringify({
      model: req.model,
      messages: ollamaMessages,
      ...(ollamaTools ? { tools: ollamaTools } : {}),
      ...(ollamaFormat !== undefined ? { format: ollamaFormat } : {}),
      ...(req.think !== undefined && !forcedThinking ? { think: req.think } : {}),
      stream: true,
      keep_alive: req.keepAlive ?? '2m',
      options: {
        num_ctx: numCtx,
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        ...(req.maxTokens !== undefined ? { num_predict: req.maxTokens } : {}),
      },
    });

    let attempt = 0;
    let emittedAnyDelta = false;

    while (true) {
      if (signal.aborted) {
        return {
          content: '',
          toolCalls: [],
          finishReason: 'aborted',
          usage: { promptTokens: 0, completionTokens: 0 },
        };
      }

      try {
        const res = await this.fetchFn(this.buildUrl('/api/chat'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          signal,
        });

        if (!res.ok) {
          if (allowNativeTools && req.tools && req.tools.length > 0 && res.status === 400) {
            return this.streamChatInternal(req, onDelta, signal, numCtx, false);
          }
          if (
            !emittedAnyDelta &&
            attempt < this.maxPreDeltaRetries &&
            isTransientHttpStatus(res.status)
          ) {
            attempt += 1;
            const ok = await sleepAbortable(this.retryDelayMs * attempt, signal);
            if (!ok) {
              return {
                content: '',
                toolCalls: [],
                finishReason: 'aborted',
                usage: { promptTokens: 0, completionTokens: 0 },
              };
            }
            continue;
          }
          throw new Error(`Ollama /api/chat failed with HTTP ${res.status}`);
        }

        if (!res.body) {
          throw new Error('Ollama /api/chat returned empty response body');
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let content = '';
        let thinking = '';
        const toolCalls: ToolCall[] = [];
        let promptTokens = 0;
        let completionTokens = 0;
        let doneReason = '';
        let callIndex = 0;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          let newlineIdx = buffer.indexOf('\n');
          while (newlineIdx !== -1) {
            const line = buffer.slice(0, newlineIdx).trim();
            buffer = buffer.slice(newlineIdx + 1);
            newlineIdx = buffer.indexOf('\n');

            if (!line) continue;
            let chunk: OllamaChatChunk;
            try {
              chunk = JSON.parse(line) as OllamaChatChunk;
            } catch {
              continue;
            }

            const msg = chunk.message;
            if (msg?.thinking) {
              emittedAnyDelta = true;
              thinking += msg.thinking;
              onDelta({ type: 'thinking', text: msg.thinking });
            }
            if (msg?.content) {
              emittedAnyDelta = true;
              content += msg.content;
              onDelta({ type: 'text', text: msg.content });
            }
            if (msg?.tool_calls && msg.tool_calls.length > 0) {
              for (const tc of msg.tool_calls) {
                const fnName = tc.function?.name;
                if (!fnName) continue;
                callIndex += 1;
                const rawArgs = tc.function?.arguments;
                let parsedArgs: Record<string, unknown> = {};
                let rawArguments: string | undefined;

                if (typeof rawArgs === 'string') {
                  rawArguments = rawArgs;
                  try {
                    const parsed = JSON.parse(rawArgs) as unknown;
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                      parsedArgs = parsed as Record<string, unknown>;
                    }
                  } catch {
                    // Preserve rawArguments for ToolCallParser repair
                  }
                } else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
                  parsedArgs = rawArgs;
                }

                const normalized: ToolCall = {
                  id: tc.id ?? `call_ollama_${callIndex}`,
                  name: fnName,
                  arguments: parsedArgs,
                  ...(rawArguments !== undefined ? { rawArguments } : {}),
                };
                emittedAnyDelta = true;
                toolCalls.push(normalized);
                onDelta({ type: 'tool_call', toolCall: normalized });
              }
            }

            if (chunk.done) {
              promptTokens = chunk.prompt_eval_count ?? promptTokens;
              completionTokens = chunk.eval_count ?? completionTokens;
              doneReason = chunk.done_reason ?? '';
            }
          }
        }

        const finishReason: TurnResult['finishReason'] =
          toolCalls.length > 0
            ? 'tool_calls'
            : doneReason === 'length'
              ? 'length'
              : 'stop';

        const baseResult: TurnResult = {
          content,
          ...(thinking ? { thinking } : {}),
          toolCalls,
          finishReason,
          usage: { promptTokens, completionTokens },
        };
        return applyStructuredToolFallback(req.tools, baseResult, onDelta);
      } catch (err) {
        if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          return {
            content: '',
            toolCalls: [],
            finishReason: 'aborted',
            usage: { promptTokens: 0, completionTokens: 0 },
          };
        }

        if (
          !emittedAnyDelta &&
          attempt < this.maxPreDeltaRetries &&
          isTransientNetworkError(err)
        ) {
          attempt += 1;
          const ok = await sleepAbortable(this.retryDelayMs * attempt, signal);
          if (!ok) {
            return {
              content: '',
              toolCalls: [],
              finishReason: 'aborted',
              usage: { promptTokens: 0, completionTokens: 0 },
            };
          }
          continue;
        }
        throw err;
      }
    }
  }
}
