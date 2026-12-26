import type {
  ChatRequest,
  IModelProvider,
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
import {
  applyStructuredToolFallback,
  injectToolPromptIntoMessages,
  probeOpenAiContextLength,
  toOpenAiResponseFormat,
} from './structured-fallback.js';

export interface LoopbackOpenAiProviderOptions {
  readonly baseUrl: string;
  readonly providerId?: Extract<ProviderId, 'openai-local' | 'lmstudio'>;
  readonly apiKey?: string;
  readonly fetchFn?: typeof fetch;
  readonly maxPreDeltaRetries?: number;
  readonly retryDelayMs?: number;
}

interface OpenAiModelItem {
  id: string;
  owned_by?: string;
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

export class LoopbackOpenAiProvider implements IModelProvider {
  public readonly providerId: Extract<ProviderId, 'openai-local' | 'lmstudio'>;

  protected readonly baseUrl: string;
  protected readonly apiKey?: string;
  protected readonly fetchFn: typeof fetch;
  private readonly maxPreDeltaRetries: number;
  private readonly retryDelayMs: number;

  constructor(options: LoopbackOpenAiProviderOptions) {
    const parsed = assertLoopbackUrl(options.baseUrl);
    this.baseUrl = parsed.origin + parsed.pathname.replace(/\/+$/, '');
    this.providerId = options.providerId ?? 'openai-local';
    this.apiKey = options.apiKey;
    this.fetchFn = options.fetchFn ?? fetch;
    this.maxPreDeltaRetries = options.maxPreDeltaRetries ?? 2;
    this.retryDelayMs = options.retryDelayMs ?? 150;
  }

  protected buildUrl(suffix: string): string {
    const normalizedBase = this.baseUrl.endsWith('/v1')
      ? this.baseUrl.slice(0, -3)
      : this.baseUrl;
    const full = `${normalizedBase}${suffix}`;
    assertLoopbackUrl(full);
    return full;
  }

  protected buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };
    if (this.apiKey) {
      headers.authorization = `Bearer ${this.apiKey}`;
    }
    return headers;
  }

  public async listModels(): Promise<ModelInfo[]> {
    const res = await this.fetchFn(this.buildUrl('/v1/models'), {
      method: 'GET',
      headers: this.buildHeaders(),
    });
    if (!res.ok) {
      throw new Error(`OpenAI-compatible /v1/models failed with HTTP ${res.status}`);
    }
    const payload = (await res.json()) as { data?: OpenAiModelItem[] };
    return (payload.data ?? []).map((m) => ({
      id: m.id,
      name: m.id,
      providerId: this.providerId,
    }));
  }

  public async getCapabilities(model: string): Promise<ModelCapabilities> {
    const contextLength = await probeOpenAiContextLength(
      (suffix) => this.buildUrl(suffix),
      this.buildHeaders(),
      this.fetchFn,
      model,
      this.providerId === 'lmstudio' ? 'lmstudio' : 'openai-compatible',
    );
    return {
      tools: true,
      vision: false,
      thinking: false,
      contextLength,
      sizeBytes: 0,
    };
  }

  public async unload(_model: string): Promise<void> {
    // OpenAI-compatible local servers do not expose a standardized unload endpoint.
  }

  public async embed(model: string, input: string[], signal?: AbortSignal): Promise<number[][]> {
    if (input.length === 0) return [];
    const res = await this.fetchFn(this.buildUrl('/v1/embeddings'), {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify({ model, input }),
      signal,
    });
    if (!res.ok) {
      throw new Error(`OpenAI-compatible /v1/embeddings failed with HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      data?: Array<{ index?: number; embedding?: number[] }>;
    };
    const rows = Array.isArray(data.data) ? [...data.data] : [];
    rows.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    return rows.map((r) => (Array.isArray(r.embedding) ? r.embedding : []));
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

    const allowNativeTools = req.forceJsonToolFallback !== true;
    return this.streamChatInternal(req, onDelta, signal, allowNativeTools);
  }

  private async streamChatInternal(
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
      if (m.role === 'user' && m.images && m.images.length > 0) {
        return {
          role: 'user',
          content: [
            { type: 'text', text: m.content },
            ...m.images.map((img) => ({
              type: 'image_url',
              image_url: {
                url: img.base64.startsWith('data:')
                  ? img.base64
                  : `data:${img.mimeType};base64,${img.base64}`,
              },
            })),
          ],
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
          headers: this.buildHeaders(),
          body,
          signal,
        });

        if (!res.ok) {
          if (
            allowNativeTools &&
            req.tools &&
            req.tools.length > 0 &&
            (res.status === 400 || res.status === 422 || res.status === 501)
          ) {
            return this.streamChatInternal(req, onDelta, signal, false);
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
          throw new Error(`OpenAI-compatible /v1/chat/completions failed with HTTP ${res.status}`);
        }

        if (!res.body) {
          throw new Error('OpenAI-compatible response returned empty body');
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let content = '';
        let thinking = '';
        let finishReasonRaw = '';
        let promptTokens = 0;
        let completionTokens = 0;

        const toolAccum = new Map<
          number,
          { id: string; name: string; argsText: string }
        >();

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
                  id: tc.id ?? `call_oai_${idx + 1}`,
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
