import type {
  ChatRequest,
  IModelProvider,
  LocalRuntimeKind,
  ModelCapabilities,
  ModelInfo,
  ProviderId,
  StreamDelta,
  ToolCall,
  TurnResult,
} from '@sanctum/contracts';
import {
  assertLoopbackUrl,
  isTransientHttpStatus,
  isTransientNetworkError,
} from './loopback.js';
import { OllamaProvider } from './ollama-provider.js';
import {
  applyStructuredToolFallback,
  buildStructuredToolPrompt,
  extractStructuredJsonToolCalls,
  injectToolPromptIntoMessages,
  probeOpenAiContextLength,
  toOpenAiResponseFormat,
} from './structured-fallback.js';

export { buildStructuredToolPrompt, extractStructuredJsonToolCalls };

export interface UniversalLocalProviderOptions {
  readonly runtimeId?: string;
  readonly kind: LocalRuntimeKind;
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly fetchFn?: typeof fetch;
  readonly maxPreDeltaRetries?: number;
  readonly retryDelayMs?: number;
}

interface OpenAiModelItem {
  id: string;
  owned_by?: string;
}

interface LmStudioV0ModelItem {
  id?: string;
  state?: string;
  quantization?: string;
  max_context_length?: number;
}

interface OpenAiStreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
  };
}

function mapKindToProviderId(kind: LocalRuntimeKind): ProviderId {
  if (kind === 'ollama') return 'ollama';
  if (kind === 'lmstudio') return 'lmstudio';
  return 'openai-local';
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

function isToolSchemaUnsupportedError(status: number, errorText: string): boolean {
  if (status !== 400 && status !== 422 && status !== 501) return false;
  if (!errorText.trim()) return status === 400 || status === 501;
  return /tool|function|template|jinja|grammar|not supported|unsupported|unknown field/i.test(
    errorText,
  );
}

/**
 * Runtime-agnostic local model adapter supporting Ollama, LM Studio, llama.cpp,
 * vLLM, KoboldCpp, LocalAI, and any loopback/SSH-tunneled OpenAI-compatible runtime.
 */
export class UniversalLocalProvider implements IModelProvider {
  public readonly runtimeId?: string;
  public readonly kind: LocalRuntimeKind;
  public readonly providerId: ProviderId;

  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly fetchFn: typeof fetch;
  private readonly maxPreDeltaRetries: number;
  private readonly retryDelayMs: number;
  private readonly ollamaDelegate: OllamaProvider | null;

  constructor(options: UniversalLocalProviderOptions) {
    const parsed = assertLoopbackUrl(options.baseUrl);
    this.runtimeId = options.runtimeId;
    this.kind = options.kind;
    this.providerId = mapKindToProviderId(options.kind);
    this.baseUrl = parsed.origin + parsed.pathname.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.fetchFn = options.fetchFn ?? fetch;
    this.maxPreDeltaRetries = options.maxPreDeltaRetries ?? 2;
    this.retryDelayMs = options.retryDelayMs ?? 150;
    this.ollamaDelegate =
      options.kind === 'ollama'
        ? new OllamaProvider({
            baseUrl: parsed.origin,
            fetchFn: this.fetchFn,
            maxPreDeltaRetries: this.maxPreDeltaRetries,
            retryDelayMs: this.retryDelayMs,
          })
        : null;
  }

  private buildUrl(suffix: string): string {
    const normalizedBase = this.baseUrl.endsWith('/v1')
      ? this.baseUrl.slice(0, -3)
      : this.baseUrl;
    const full = `${normalizedBase}${suffix}`;
    assertLoopbackUrl(full);
    return full;
  }

  private buildHeaders(extraHeaders?: Readonly<Record<string, string>>): Record<string, string> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };
    if (this.apiKey) {
      headers.authorization = `Bearer ${this.apiKey}`;
    }
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) {
        const lower = k.toLowerCase();
        if (lower === 'x-session-id' || lower.startsWith('x-custom-') || lower.startsWith('x-memory-')) {
          headers[lower] = v;
        }
      }
    }
    return headers;
  }

  public async detectLoadedModels(signal?: AbortSignal): Promise<string[]> {
    if (this.ollamaDelegate) {
      const running = await this.ollamaDelegate.listRunningModels().catch(() => []);
      return running.map((m) => m.name);
    }

    if (this.kind === 'lmstudio') {
      try {
        const res = await this.fetchFn(this.buildUrl('/api/v0/models'), {
          method: 'GET',
          headers: this.buildHeaders(),
          signal,
        });
        if (res.ok) {
          const payload = (await res.json()) as { data?: LmStudioV0ModelItem[] };
          return (payload.data ?? [])
            .filter((m) => m.id && m.state === 'loaded')
            .map((m) => m.id!);
        }
      } catch {
        // Fallback below
      }
    }

    if (this.kind === 'llamacpp') {
      try {
        const res = await this.fetchFn(this.buildUrl('/props'), {
          method: 'GET',
          headers: this.buildHeaders(),
          signal,
        });
        if (res.ok) {
          const props = (await res.json()) as { model_path?: string; model_alias?: string };
          const label = props.model_alias || props.model_path;
          if (label) return [label];
        }
      } catch {
        // Ignore
      }
    }

    if (this.kind === 'koboldcpp') {
      try {
        const res = await this.fetchFn(this.buildUrl('/api/v1/model'), {
          method: 'GET',
          headers: this.buildHeaders(),
          signal,
        });
        if (res.ok) {
          const data = (await res.json()) as { result?: string };
          if (data.result) return [data.result];
        }
      } catch {
        // Ignore
      }
    }

    return [];
  }

  public async listModels(): Promise<ModelInfo[]> {
    if (this.ollamaDelegate) {
      const [models, loaded] = await Promise.all([
        this.ollamaDelegate.listModels(),
        this.detectLoadedModels(),
      ]);
      const loadedSet = new Set(loaded);
      return models.map((m) => ({
        ...m,
        runtimeId: this.runtimeId,
        runtimeKind: this.kind,
        loaded: loadedSet.has(m.id),
      }));
    }

    const loadedSet = new Set(await this.detectLoadedModels());

    if (this.kind === 'lmstudio') {
      try {
        const v0Res = await this.fetchFn(this.buildUrl('/api/v0/models'), {
          method: 'GET',
          headers: this.buildHeaders(),
        });
        if (v0Res.ok) {
          const payload = (await v0Res.json()) as { data?: LmStudioV0ModelItem[] };
          const list = (payload.data ?? [])
            .filter((m) => typeof m.id === 'string' && m.id.length > 0)
            .map((m) => ({
              id: m.id!,
              name: m.id!,
              providerId: this.providerId,
              runtimeId: this.runtimeId,
              runtimeKind: this.kind,
              loaded: m.state === 'loaded' || loadedSet.has(m.id!),
              quantization: m.quantization,
            }));
          if (list.length > 0) return list;
        }
      } catch {
        // Fall through to /v1/models
      }
    }

    const res = await this.fetchFn(this.buildUrl('/v1/models'), {
      method: 'GET',
      headers: this.buildHeaders(),
    });
    if (!res.ok) {
      if (this.kind === 'koboldcpp' && loadedSet.size > 0) {
        return [...loadedSet].map((id) => ({
          id,
          name: id,
          providerId: this.providerId,
          runtimeId: this.runtimeId,
          runtimeKind: this.kind,
          loaded: true,
        }));
      }
      throw new Error(`Runtime ${this.kind} /v1/models failed with HTTP ${res.status}`);
    }

    const payload = (await res.json()) as { data?: OpenAiModelItem[] };
    return (payload.data ?? []).map((m) => ({
      id: m.id,
      name: m.id,
      providerId: this.providerId,
      runtimeId: this.runtimeId,
      runtimeKind: this.kind,
      loaded: loadedSet.has(m.id),
    }));
  }

  public async getCapabilities(model: string): Promise<ModelCapabilities> {
    if (this.ollamaDelegate) {
      return this.ollamaDelegate.getCapabilities(model);
    }
    const contextLength = await probeOpenAiContextLength(
      (suffix) => this.buildUrl(suffix),
      this.buildHeaders(),
      this.fetchFn,
      model,
      this.kind,
    );
    return {
      tools: true,
      vision: false,
      thinking: false,
      contextLength,
      sizeBytes: 0,
    };
  }

  public async unload(model: string): Promise<void> {
    if (this.ollamaDelegate) {
      await this.ollamaDelegate.unload(model);
    }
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

    if (this.ollamaDelegate) {
      try {
        const result = await this.ollamaDelegate.streamChat(req, onDelta, signal);
        return this.applyStructuredFallback(req, result, onDelta);
      } catch (err) {
        if (
          req.tools &&
          req.tools.length > 0 &&
          err instanceof Error &&
          /does not support tools|HTTP 400/i.test(err.message)
        ) {
          const fallbackReq: ChatRequest = {
            ...req,
            messages: injectToolPromptIntoMessages(req.messages, req.tools),
            tools: undefined,
          };
          const result = await this.ollamaDelegate.streamChat(fallbackReq, onDelta, signal);
          return this.applyStructuredFallback(req, result, onDelta);
        }
        throw err;
      }
    }

    return this.streamOpenAiWithFallback(req, onDelta, signal, req.forceJsonToolFallback !== true);
  }

  private applyStructuredFallback(
    originalReq: ChatRequest,
    result: TurnResult,
    onDelta: (delta: StreamDelta) => void,
  ): TurnResult {
    return applyStructuredToolFallback(originalReq.tools, result, onDelta);
  }

  private async streamOpenAiWithFallback(
    req: ChatRequest,
    onDelta: (delta: StreamDelta) => void,
    signal: AbortSignal,
    allowNativeTools: boolean,
  ): Promise<TurnResult> {
    const effectiveMessages =
      allowNativeTools || !req.tools || req.tools.length === 0
        ? req.messages
        : injectToolPromptIntoMessages(req.messages, req.tools);

    const messages = effectiveMessages.map((m) => {
      if (m.role === 'tool') {
        return {
          role: 'tool',
          content: m.content,
          tool_call_id: m.toolCallId ?? 'call_0',
        };
      }
      if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
        return {
          role: 'assistant',
          content: m.content || null,
          tool_calls: m.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments: tc.rawArguments ?? JSON.stringify(tc.arguments),
            },
          })),
        };
      }
      return { role: m.role, content: m.content };
    });

    const tools =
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

    const responseFormat = toOpenAiResponseFormat(req.responseFormat);
    const body = JSON.stringify({
      model: req.model,
      messages,
      ...(tools ? { tools } : {}),
      ...(responseFormat ? { response_format: responseFormat } : {}),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
      stream: true,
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
        const res = await this.fetchFn(this.buildUrl('/v1/chat/completions'), {
          method: 'POST',
          headers: this.buildHeaders(req.extraHeaders),
          body,
          signal,
        });

        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          if (
            allowNativeTools &&
            req.tools &&
            req.tools.length > 0 &&
            isToolSchemaUnsupportedError(res.status, errText)
          ) {
            return this.streamOpenAiWithFallback(req, onDelta, signal, false);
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
          throw new Error(
            `Runtime ${this.kind} /v1/chat/completions failed with HTTP ${res.status}`,
          );
        }

        if (!res.body) {
          throw new Error(`Runtime ${this.kind} response returned empty body`);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let content = '';
        let thinking = '';
        let finishReasonRaw = '';
        let promptTokens = 0;
        let completionTokens = 0;
        const toolAccum = new Map<number, { id: string; name: string; argsText: string }>();

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          let newlineIdx = buffer.indexOf('\n');
          while (newlineIdx !== -1) {
            const line = buffer.slice(0, newlineIdx).trim();
            buffer = buffer.slice(newlineIdx + 1);
            newlineIdx = buffer.indexOf('\n');

            if (!line || !line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (data === '[DONE]') continue;

            let chunk: OpenAiStreamChunk;
            try {
              chunk = JSON.parse(data) as OpenAiStreamChunk;
            } catch {
              continue;
            }

            if (chunk.usage) {
              promptTokens = chunk.usage.prompt_tokens ?? promptTokens;
              completionTokens = chunk.usage.completion_tokens ?? completionTokens;
            }

            const choice = chunk.choices?.[0];
            if (!choice) continue;
            if (choice.finish_reason) {
              finishReasonRaw = choice.finish_reason;
            }

            const delta = choice.delta;
            if (!delta) continue;

            if (delta.reasoning_content) {
              emittedAnyDelta = true;
              thinking += delta.reasoning_content;
              onDelta({ type: 'thinking', text: delta.reasoning_content });
            }
            if (delta.content) {
              emittedAnyDelta = true;
              content += delta.content;
              onDelta({ type: 'text', text: delta.content });
            }
            if (delta.tool_calls) {
              for (const tc of delta.tool_calls) {
                const idx = tc.index ?? 0;
                const existing = toolAccum.get(idx) ?? {
                  id: tc.id ?? `call_local_${idx + 1}`,
                  name: '',
                  argsText: '',
                };
                if (tc.id) existing.id = tc.id;
                if (tc.function?.name) existing.name += tc.function.name;
                if (tc.function?.arguments) existing.argsText += tc.function.arguments;
                toolAccum.set(idx, existing);
              }
            }
          }
        }

        const toolCalls: ToolCall[] = [];
        for (const [, entry] of [...toolAccum.entries()].sort((a, b) => a[0] - b[0])) {
          if (!entry.name) continue;
          let parsedArgs: Record<string, unknown> = {};
          let rawArguments: string | undefined;
          if (entry.argsText.trim().length > 0) {
            try {
              const parsed = JSON.parse(entry.argsText) as unknown;
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                parsedArgs = parsed as Record<string, unknown>;
              } else {
                rawArguments = entry.argsText;
              }
            } catch {
              rawArguments = entry.argsText;
            }
          }
          const tc: ToolCall = {
            id: entry.id,
            name: entry.name,
            arguments: parsedArgs,
            ...(rawArguments !== undefined ? { rawArguments } : {}),
          };
          emittedAnyDelta = true;
          toolCalls.push(tc);
          onDelta({ type: 'tool_call', toolCall: tc });
        }

        const finishReason: TurnResult['finishReason'] =
          toolCalls.length > 0
            ? 'tool_calls'
            : finishReasonRaw === 'length'
              ? 'length'
              : 'stop';

        const baseResult: TurnResult = {
          content,
          ...(thinking ? { thinking } : {}),
          toolCalls,
          finishReason,
          usage: {
            promptTokens: promptTokens || Math.max(1, Math.ceil(body.length / 4)),
            completionTokens: completionTokens || Math.max(1, Math.ceil(content.length / 4)),
          },
        };
        return this.applyStructuredFallback(req, baseResult, onDelta);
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
