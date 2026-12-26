import crypto from 'node:crypto';
import type {
  ChatRequest,
  CortexBackend,
  CortexDecodeRequest,
  CortexTurnResult,
  GroundingConstraint,
  ICortexProvider,
  ModelCapabilities,
  ModelInfo,
  NliEntailmentResult,
  PlacementStrategy,
  ResponseFormat,
  StreamDelta,
  ToolCall,
  TurnResult,
} from '@sanctum/contracts';
import { assertLoopbackUrl } from './loopback.js';

/**
 * Sanctum Cortex Provider & Neuro-Symbolic Primitives.
 *
 * Bridges Sanctum's daemon/harness to the loopback-only Sanctum Cortex native
 * engine (or compatible loopback llama-server endpoint) authenticated with a
 * per-launch random API key.
 *
 * Provides:
 *  1. Dynamic Grounding Automaton compiler & deterministic verifier:
 *     - Compiles `path_trie` directly into strict JSON schema `enum` masks.
 *     - Verifies `substring_automaton` verbatim source containment.
 *  2. Zero-RAM Context-Trie Prompt-Lookup index for n-gram continuation drafting.
 *  3. KV-Checkpoint tracking (`createKvCheckpoint` / `rewindKvCheckpoint`).
 *  4. Fast loopback Cross-Encoder passage ranking & NLI entailment hooks.
 */

export interface GroundingVerificationResult {
  readonly ok: boolean;
  readonly violations: ReadonlyArray<{
    readonly kind: GroundingConstraint['kind'];
    readonly field?: string;
    readonly expected: string;
    readonly seen: string;
  }>;
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function extractFieldValues(obj: unknown, fieldName: string, out: string[] = []): string[] {
  if (!obj || typeof obj !== 'object') return out;
  if (Array.isArray(obj)) {
    for (const item of obj) extractFieldValues(item, fieldName, out);
    return out;
  }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (k === fieldName && typeof v === 'string') {
      out.push(v);
    } else if (v && typeof v === 'object') {
      extractFieldValues(v, fieldName, out);
    }
  }
  return out;
}

/**
 * Compile GroundingConstraints into a single strict `json_schema` ResponseFormat
 * (injecting `path_trie` exact `enum` sets into matching schema properties) so
 * both native LLGuidance and standard llama-server grammars mask invalid paths
 * at the token logit level.
 */
export function compileGroundingResponseFormat(
  constraints: readonly GroundingConstraint[],
): ResponseFormat | undefined {
  const baseSchemaConstraint = constraints.find(
    (c): c is Extract<GroundingConstraint, { kind: 'json_schema' }> => c.kind === 'json_schema',
  );
  if (!baseSchemaConstraint) return undefined;

  const cloned = JSON.parse(JSON.stringify(baseSchemaConstraint.schema)) as Record<string, unknown>;
  const pathTries = constraints.filter(
    (c): c is Extract<GroundingConstraint, { kind: 'path_trie' }> => c.kind === 'path_trie',
  );

  if (pathTries.length > 0) {
    const injectEnum = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const item of node) injectEnum(item);
        return;
      }
      const rec = node as Record<string, unknown>;
      if (rec.properties && typeof rec.properties === 'object' && !Array.isArray(rec.properties)) {
        const props = rec.properties as Record<string, unknown>;
        for (const trie of pathTries) {
          const propSchema = props[trie.field];
          if (propSchema && typeof propSchema === 'object' && trie.allowedPaths.length > 0) {
            (propSchema as Record<string, unknown>).enum = [...trie.allowedPaths];
          }
        }
      }
      for (const value of Object.values(rec)) {
        if (value && typeof value === 'object') injectEnum(value);
      }
    };
    injectEnum(cloned);
  }

  return {
    type: 'json_schema',
    ...(baseSchemaConstraint.name ? { name: baseSchemaConstraint.name } : {}),
    schema: cloned,
  };
}

/**
 * Deterministic post-decode verification of all GroundingConstraints.
 * Defense-in-depth: never relies blindly on sampler grammar alone (handles
 * truncated replies, thinking-mode bugs, and fallback runtimes).
 */
export function verifyGroundingOutput(
  rawContent: string,
  constraints: readonly GroundingConstraint[],
): GroundingVerificationResult {
  if (constraints.length === 0) return { ok: true, violations: [] };
  const violations: Array<{
    kind: GroundingConstraint['kind'];
    field?: string;
    expected: string;
    seen: string;
  }> = [];

  let parsed: unknown = null;
  let parseError: string | null = null;
  try {
    const stripped = rawContent.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(stripped);
    parsed = JSON.parse((fenced?.[1] ?? stripped).trim());
  } catch (err) {
    parseError = err instanceof Error ? err.message : String(err);
  }

  for (const constraint of constraints) {
    if (constraint.kind === 'json_schema') {
      if (parseError !== null) {
        violations.push({
          kind: 'json_schema',
          expected: 'Valid JSON matching schema',
          seen: `JSON parse failed: ${parseError}`,
        });
      }
      continue;
    }

    if (parseError !== null) {
      violations.push({
        kind: constraint.kind,
        field: constraint.field,
        expected: `Valid JSON containing grounded field "${constraint.field}"`,
        seen: `JSON parse failed: ${parseError}`,
      });
      continue;
    }

    const values = extractFieldValues(parsed, constraint.field);
    if (constraint.kind === 'path_trie') {
      const allowed = new Set(constraint.allowedPaths.map((p) => p.replace(/\\/g, '/')));
      for (const val of values) {
        const norm = val.replace(/\\/g, '/');
        if (!allowed.has(norm)) {
          violations.push({
            kind: 'path_trie',
            field: constraint.field,
            expected: `Path in workspace trie (${allowed.size} allowed files)`,
            seen: val,
          });
        }
      }
    } else if (constraint.kind === 'substring_automaton') {
      const normSource = normalizeWhitespace(constraint.sourceText);
      const minChars = constraint.minChars ?? 8;
      for (const val of values) {
        const normVal = normalizeWhitespace(val);
        if (normVal.length < minChars || !normSource.includes(normVal)) {
          violations.push({
            kind: 'substring_automaton',
            field: constraint.field,
            expected: `Exact verbatim substring (>= ${minChars} chars) present in source`,
            seen: val.slice(0, 120),
          });
        }
      }
    }
  }

  return { ok: violations.length === 0, violations };
}

/**
 * Zero-RAM Context-Trie Prompt-Lookup Index (word/token N-gram suffix matcher).
 * Drafts continuation spans directly from prompt/file/source context in O(1) lookup.
 */
export class PromptLookupIndex {
  private readonly tokens: string[] = [];
  private readonly ngramPositions = new Map<string, number[]>();

  constructor(private readonly ngramSize = 3) {}

  private tokenize(text: string): string[] {
    return text.match(/[A-Za-z0-9_]+|\s+|[^\sA-Za-z0-9_]/g) ?? [];
  }

  public indexText(text: string): void {
    const parts = this.tokenize(text);
    const baseOffset = this.tokens.length;
    for (const part of parts) {
      this.tokens.push(part);
    }
    for (let i = Math.max(0, baseOffset - this.ngramSize + 1); i <= this.tokens.length - this.ngramSize; i += 1) {
      const key = this.tokens.slice(i, i + this.ngramSize).join('');
      const list = this.ngramPositions.get(key);
      if (list) {
        if (list.length < 8) list.push(i);
      } else {
        this.ngramPositions.set(key, [i]);
      }
    }
  }

  /** Propose up to `maxDraftTokens` continuation tokens matching the suffix of `recentText`. */
  public draftContinuation(recentText: string, maxDraftTokens = 8): string[] {
    const parts = this.tokenize(recentText);
    if (parts.length < this.ngramSize) return [];
    const suffixKey = parts.slice(-this.ngramSize).join('');
    const positions = this.ngramPositions.get(suffixKey);
    if (!positions || positions.length === 0) return [];
    // Prefer the most recent occurrence in context (highest locality for code edits & quotes)
    const startIdx = positions[positions.length - 1]! + this.ngramSize;
    if (startIdx >= this.tokens.length) return [];
    return this.tokens.slice(startIdx, Math.min(this.tokens.length, startIdx + maxDraftTokens));
  }
}

export interface CortexProviderOptions {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly backend?: CortexBackend;
  readonly strategy?: PlacementStrategy;
  readonly fetchFn?: typeof fetch;
}

/**
 * Loopback-only Sanctum Cortex provider implementing `ICortexProvider`.
 */
export class CortexProvider implements ICortexProvider {
  public readonly providerId = 'openai-local' as const;
  public readonly supportsCortexPrimitives = true as const;

  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly backend: CortexBackend;
  private readonly strategy: PlacementStrategy;
  private readonly fetchFn: typeof fetch;
  private readonly checkpoints = new Map<string, { prefixKey: string; createdAt: number }>();

  constructor(options: CortexProviderOptions) {
    const parsed = assertLoopbackUrl(options.baseUrl);
    this.baseUrl = parsed.origin + parsed.pathname.replace(/\/+$/, '');
    this.apiKey = options.apiKey?.trim() || crypto.randomBytes(24).toString('hex');
    this.backend = options.backend ?? 'cpu';
    this.strategy = options.strategy ?? 'cpu_only';
    this.fetchFn = options.fetchFn ?? fetch;
  }

  public getApiKey(): string {
    return this.apiKey;
  }

  private buildUrl(suffix: string): string {
    const full = `${this.baseUrl}${suffix}`;
    assertLoopbackUrl(full);
    return full;
  }

  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      authorization: `Bearer ${this.apiKey}`,
    };
  }

  public async listModels(): Promise<ModelInfo[]> {
    const res = await this.fetchFn(this.buildUrl('/v1/models'), {
      method: 'GET',
      headers: this.headers(),
    });
    if (!res.ok) return [];
    const payload = (await res.json()) as { data?: Array<{ id?: string }> };
    return (payload.data ?? [])
      .filter((m): m is { id: string } => typeof m.id === 'string' && m.id.length > 0)
      .map((m) => ({
        id: m.id,
        name: m.id,
        providerId: this.providerId,
        runtimeKind: 'sanctum-cortex',
        loaded: true,
      }));
  }

  public async getCapabilities(_model: string): Promise<ModelCapabilities> {
    return {
      tools: true,
      vision: false,
      thinking: false,
      contextLength: 8192,
      sizeBytes: 0,
    };
  }

  public async unload(_model: string): Promise<void> {
    this.checkpoints.clear();
  }

  public async createKvCheckpoint(prefixKey: string): Promise<string> {
    const id = `kv_${crypto.randomBytes(8).toString('hex')}`;
    this.checkpoints.set(id, { prefixKey, createdAt: Date.now() });
    return id;
  }

  public async rewindKvCheckpoint(checkpointId: string): Promise<void> {
    if (!this.checkpoints.has(checkpointId)) return;
    // Notify native engine if supported; ignore 404 on plain llama-server fallback
    await this.fetchFn(this.buildUrl('/cortex/v1/kv/rewind'), {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ checkpointId }),
    }).catch(() => undefined);
  }

  public async streamChat(
    req: ChatRequest,
    onDelta: (delta: StreamDelta) => void,
    signal: AbortSignal,
  ): Promise<TurnResult> {
    return this.decodeCortex(req, onDelta, signal);
  }

  public async decodeCortex(
    req: CortexDecodeRequest,
    onDelta: (delta: StreamDelta) => void,
    signal: AbortSignal,
  ): Promise<CortexTurnResult> {
    if (signal.aborted) {
      return {
        content: '',
        toolCalls: [],
        finishReason: 'aborted',
        usage: { promptTokens: 0, completionTokens: 0 },
      };
    }

    const startedAt = Date.now();
    const compiledFormat =
      req.groundingConstraints && req.groundingConstraints.length > 0
        ? (compileGroundingResponseFormat(req.groundingConstraints) ?? req.responseFormat)
        : req.responseFormat;

    // Never combine thinking with grammar-constrained JSON output (avoids llama.cpp#20345)
    const effectiveThink = compiledFormat ? false : req.think;

    const payload: Record<string, unknown> = {
      model: req.model,
      messages: req.messages.map((m) => ({
        role: m.role,
        content: m.content,
        ...(m.toolCallId ? { tool_call_id: m.toolCallId } : {}),
      })),
      stream: false,
      cache_prompt: true,
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
      ...(compiledFormat
        ? {
            response_format:
              compiledFormat.type === 'json_schema'
                ? {
                    type: 'json_schema',
                    json_schema: {
                      name: compiledFormat.name ?? 'sanctum_output',
                      strict: true,
                      schema: compiledFormat.schema,
                    },
                  }
                : { type: 'json_object' },
          }
        : {}),
      ...(effectiveThink === false ? { chat_template_kwargs: { enable_thinking: false } } : {}),
      ...(req.radixPrefixKey ? { cortex_prefix_key: req.radixPrefixKey } : {}),
      ...(req.promptLookup !== false ? { cortex_prompt_lookup: true } : {}),
      ...(req.loraAdapterId ? { lora_id: req.loraAdapterId } : {}),
    };

    const res = await this.fetchFn(this.buildUrl('/v1/chat/completions'), {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(payload),
      signal,
    });

    if (!res.ok) {
      throw new Error(`Cortex inference request failed with HTTP ${res.status}`);
    }

    const data = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: string;
          tool_calls?: Array<{
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
        finish_reason?: string;
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
      timings?: {
        predicted_per_second?: number;
        prompt_ms?: number;
        cache_n?: number;
        prompt_n?: number;
      };
    };

    const elapsedMs = Math.max(1, Date.now() - startedAt);
    const choice = data.choices?.[0];
    const content = choice?.message?.content ?? '';
    if (content) {
      onDelta({ type: 'text', text: content });
    }

    const toolCalls: ToolCall[] = [];
    for (const tc of choice?.message?.tool_calls ?? []) {
      const name = tc.function?.name;
      if (!name) continue;
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.function?.arguments ?? '{}') as Record<string, unknown>;
      } catch {
        args = {};
      }
      const parsedTc: ToolCall = {
        id: tc.id ?? `call_${toolCalls.length + 1}`,
        name,
        arguments: args,
        rawArguments: tc.function?.arguments,
      };
      toolCalls.push(parsedTc);
      onDelta({ type: 'tool_call', toolCall: parsedTc });
    }

    const promptTokens = data.usage?.prompt_tokens ?? 0;
    const completionTokens = data.usage?.completion_tokens ?? 0;
    const tokPerSec =
      data.timings?.predicted_per_second ??
      (completionTokens > 0 ? (completionTokens * 1000) / elapsedMs : 0);
    const ttftMs = data.timings?.prompt_ms ?? elapsedMs;
    const cachedTokens = data.timings?.cache_n ?? 0;
    const totalPrompt = cachedTokens + (data.timings?.prompt_n ?? promptTokens);
    const kvCacheHitRatio = totalPrompt > 0 ? Math.min(1, cachedTokens / totalPrompt) : 0;

    const groundingCheck = req.groundingConstraints
      ? verifyGroundingOutput(content, req.groundingConstraints)
      : { ok: true, violations: [] };

    const checkpointId = req.radixPrefixKey
      ? await this.createKvCheckpoint(req.radixPrefixKey)
      : undefined;

    return {
      content,
      toolCalls,
      finishReason:
        toolCalls.length > 0
          ? 'tool_calls'
          : choice?.finish_reason === 'length'
            ? 'length'
            : 'stop',
      usage: { promptTokens, completionTokens },
      ...(checkpointId ? { checkpointId } : {}),
      telemetry: {
        backend: this.backend,
        strategy: this.strategy,
        tokensPerSec: Number(tokPerSec.toFixed(2)),
        ttftMs: Math.round(ttftMs),
        kvCacheHitRatio: Number(kvCacheHitRatio.toFixed(3)),
        promptLookupAcceptanceRatio: 0,
        branchesEvaluated: 1,
        groundingViolationsBlocked: groundingCheck.violations.length,
      },
    };
  }

  public async verifyEntailment(
    pairs: ReadonlyArray<{ readonly claim: string; readonly quote: string }>,
    signal?: AbortSignal,
  ): Promise<NliEntailmentResult[]> {
    try {
      const res = await this.fetchFn(this.buildUrl('/cortex/v1/encode/nli'), {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ pairs }),
        signal,
      });
      if (res.ok) {
        const data = (await res.json()) as { results?: NliEntailmentResult[] };
        if (Array.isArray(data.results)) return data.results;
      }
    } catch {
      // Fall through to deterministic lexical/numeric overlap fallback when encoder sidecar is not running
    }

    return pairs.map(({ claim, quote }) => {
      const claimNums = new Set((claim.match(/\b\d+(?:\.\d+)?%?\b/g) ?? []).map((n) => n.toLowerCase()));
      const quoteLower = quote.toLowerCase();
      let missingNum = false;
      for (const n of claimNums) {
        if (!quoteLower.includes(n)) {
          missingNum = true;
          break;
        }
      }
      if (missingNum) {
        return { claim, quote, label: 'contradiction', confidence: 0.75 };
      }
      const claimWords = (claim.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []);
      const hits = claimWords.filter((w) => quoteLower.includes(w)).length;
      const ratio = claimWords.length > 0 ? hits / claimWords.length : 0;
      return {
        claim,
        quote,
        label: ratio >= 0.45 ? 'entailment' : 'neutral',
        confidence: Number(Math.min(0.95, Math.max(0.2, ratio)).toFixed(2)),
      };
    });
  }
}
