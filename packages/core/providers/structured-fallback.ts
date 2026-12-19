import type {
  ChatMessage,
  ResponseFormat,
  StreamDelta,
  ToolCall,
  ToolDefinition,
  TurnResult,
} from '@sanctum/contracts';

/** Strip inline reasoning/thinking tags before parsing JSON tool calls. */
export function stripInlineThinking(text: string): string {
  if (!text) return '';
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<\|thought\|>[\s\S]*?<\|\/thought\|>/gi, '')
    .replace(/\[THINK\][\s\S]*?\[\/THINK\]/gi, '')
    .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .trim();
}

export function buildStructuredToolPrompt(tools: readonly ToolDefinition[]): string {
  const toolSpecs = tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));
  return [
    'When you need to call a tool, respond ONLY with a JSON block inside <tool_call>...</tool_call> tags using this exact format:',
    '<tool_call>{"name":"<tool_name>","arguments":{...}}</tool_call>',
    'You may emit multiple <tool_call> blocks if needed. Available tools:',
    JSON.stringify(toolSpecs),
  ].join('\n');
}

export function injectToolPromptIntoMessages(
  messages: readonly ChatMessage[],
  tools: readonly ToolDefinition[],
): ChatMessage[] {
  const promptBlock = buildStructuredToolPrompt(tools);
  if (messages.length > 0 && messages[0]!.role === 'system') {
    return [
      { ...messages[0]!, content: `${messages[0]!.content}\n\n${promptBlock}` },
      ...messages.slice(1),
    ];
  }
  return [{ role: 'system', content: promptBlock }, ...messages];
}

function tryParseToolObject(
  rawJson: string,
  allowedNames: Set<string>,
  idx: number,
): ToolCall | null {
  try {
    const parsed = JSON.parse(rawJson.trim()) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const rawName =
      typeof obj.name === 'string'
        ? obj.name
        : typeof obj.tool === 'string'
          ? obj.tool
          : typeof obj.function === 'string'
            ? obj.function
            : '';
    const name = rawName.trim();
    if (!name || !allowedNames.has(name)) return null;

    const rawArgs = obj.arguments ?? obj.args ?? obj.input ?? obj.parameters ?? {};
    let argsObj: Record<string, unknown> = {};
    let rawArguments: string | undefined;
    if (typeof rawArgs === 'string') {
      try {
        const inner = JSON.parse(rawArgs) as unknown;
        if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
          argsObj = inner as Record<string, unknown>;
        } else {
          rawArguments = rawArgs;
        }
      } catch {
        rawArguments = rawArgs;
      }
    } else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
      argsObj = rawArgs as Record<string, unknown>;
    }

    return {
      id: typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : `call_json_${idx}`,
      name,
      arguments: argsObj,
      ...(rawArguments !== undefined ? { rawArguments } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Dual-mode fallback parser: strips thinking blocks first, then extracts structured JSON tool calls
 * (`<tool_call>...</tool_call>`, fenced ```json blocks, or bare JSON objects matching an allowed tool).
 */
export function extractStructuredJsonToolCalls(
  content: string,
  tools: readonly ToolDefinition[] | undefined,
): { readonly toolCalls: ToolCall[]; readonly cleanedContent: string } {
  const withoutThinking = stripInlineThinking(content);
  if (!tools || tools.length === 0 || !withoutThinking) {
    return { toolCalls: [], cleanedContent: content };
  }
  const allowedNames = new Set(tools.map((t) => t.name));
  const found: ToolCall[] = [];
  let cleaned = withoutThinking;
  let seq = 1;

  // 1. <tool_call>...</tool_call> blocks
  const tagRegex = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;
  cleaned = cleaned.replace(tagRegex, (full, inner: string) => {
    const tc = tryParseToolObject(inner, allowedNames, seq);
    if (tc) {
      seq += 1;
      found.push(tc);
      return '';
    }
    return full;
  });

  if (found.length > 0) {
    return { toolCalls: found, cleanedContent: cleaned.trim() };
  }

  // 2. Markdown ```json ... ``` blocks
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)\s*```/gi;
  cleaned = cleaned.replace(fenceRegex, (full, inner: string) => {
    const tc = tryParseToolObject(inner, allowedNames, seq);
    if (tc) {
      seq += 1;
      found.push(tc);
      return '';
    }
    return full;
  });

  if (found.length > 0) {
    return { toolCalls: found, cleanedContent: cleaned.trim() };
  }

  // 3. Bare top-level JSON object containing `name`/`tool` matching an allowed tool
  const trimmed = withoutThinking.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const tc = tryParseToolObject(trimmed, allowedNames, seq);
    if (tc) {
      return { toolCalls: [tc], cleanedContent: '' };
    }
  }

  return { toolCalls: [], cleanedContent: content };
}

export function applyStructuredToolFallback(
  tools: readonly ToolDefinition[] | undefined,
  result: TurnResult,
  onDelta: (delta: StreamDelta) => void,
): TurnResult {
  if (result.toolCalls.length > 0 || !tools || tools.length === 0) {
    return result;
  }
  const extracted = extractStructuredJsonToolCalls(result.content, tools);
  if (extracted.toolCalls.length === 0) {
    return result;
  }
  for (const tc of extracted.toolCalls) {
    onDelta({ type: 'tool_call', toolCall: tc });
  }
  return {
    ...result,
    content: extracted.cleanedContent,
    toolCalls: extracted.toolCalls,
    finishReason: 'tool_calls',
  };
}

export function toOllamaFormat(
  responseFormat: ResponseFormat | undefined,
): 'json' | Record<string, unknown> | undefined {
  if (!responseFormat) return undefined;
  if (responseFormat.type === 'json_object') return 'json';
  return responseFormat.schema;
}

export function toOpenAiResponseFormat(
  responseFormat: ResponseFormat | undefined,
): Record<string, unknown> | undefined {
  if (!responseFormat) return undefined;
  if (responseFormat.type === 'json_object') {
    return { type: 'json_object' };
  }
  return {
    type: 'json_schema',
    json_schema: {
      name: responseFormat.name ?? 'response',
      schema: responseFormat.schema,
      strict: true,
    },
  };
}

/** Query real context length from OpenAI-compatible / LM Studio / llama.cpp local servers. */
export async function probeOpenAiContextLength(
  buildUrl: (suffix: string) => string,
  headers: Record<string, string>,
  fetchFn: typeof fetch,
  model: string,
  kind?: string,
): Promise<number> {
  // 1. LM Studio /api/v0/models exposes max_context_length & loaded_context_length
  if (!kind || kind === 'lmstudio') {
    try {
      const res = await fetchFn(buildUrl('/api/v0/models'), { method: 'GET', headers });
      if (res.ok) {
        const payload = (await res.json()) as {
          data?: Array<{ id?: string; loaded_context_length?: number; max_context_length?: number }>;
        };
        const match = (payload.data ?? []).find((m) => m.id === model) ?? payload.data?.[0];
        const ctx = match?.loaded_context_length ?? match?.max_context_length;
        if (typeof ctx === 'number' && ctx > 0) return ctx;
      }
    } catch {
      // Fall through
    }
  }

  // 2. llama.cpp /props exposes default_generation_settings.n_ctx or n_ctx
  if (!kind || kind === 'llamacpp' || kind === 'openai-compatible') {
    try {
      const res = await fetchFn(buildUrl('/props'), { method: 'GET', headers });
      if (res.ok) {
        const props = (await res.json()) as {
          default_generation_settings?: { n_ctx?: number };
          n_ctx?: number;
        };
        const ctx = props.default_generation_settings?.n_ctx ?? props.n_ctx;
        if (typeof ctx === 'number' && ctx > 0) return ctx;
      }
    } catch {
      // Fall through
    }
  }

  // 3. vLLM / LocalAI / OpenAI-compatible /v1/models may expose max_model_len or context_length
  try {
    const res = await fetchFn(buildUrl('/v1/models'), { method: 'GET', headers });
    if (res.ok) {
      const payload = (await res.json()) as {
        data?: Array<{ id?: string; max_model_len?: number; context_length?: number }>;
      };
      const match = (payload.data ?? []).find((m) => m.id === model) ?? payload.data?.[0];
      const ctx = match?.max_model_len ?? match?.context_length;
      if (typeof ctx === 'number' && ctx > 0) return ctx;
    }
  } catch {
    // Fall through
  }

  return 8192;
}
