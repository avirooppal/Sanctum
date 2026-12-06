import net from 'node:net';
import { z } from 'zod';
import type { SourceCitation } from '@sanctum/contracts';
import { ToolInfrastructureError, type HarnessTool } from '../harness/index.js';
import { assertLoopbackUrl, LoopbackValidationError } from '../providers/index.js';
import { isPrivateOrReservedIp } from '../security/index.js';

export const DEFAULT_SEARXNG_URL = 'http://127.0.0.1:8080';
const DEFAULT_SEARCH_TIMEOUT_MS = 10_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 500;
const MAX_SEARCH_RESULTS = 8;

export interface SearxngClientOptions {
  readonly baseUrl?: string | (() => string);
  readonly isOfflineMode: () => boolean;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly healthTimeoutMs?: number;
  readonly ensureStarted?: () => Promise<boolean>;
}

export interface SearxngSearchResult {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly engine?: string;
}

export interface WebToolHealthResult {
  readonly available: boolean;
  readonly baseUrl: string;
  readonly reason?: string;
}

const BLOCKED_LOCAL_SERVICE_PORTS = new Set([11434, 1234]);

function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return false;
    }
    const hostname = parsed.hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, '');
    if (
      !hostname ||
      hostname === 'localhost' ||
      hostname.endsWith('.localhost') ||
      hostname.endsWith('.local') ||
      hostname.endsWith('.internal')
    ) {
      return false;
    }
    const effectivePort = parsed.port
      ? parseInt(parsed.port, 10)
      : parsed.protocol === 'https:'
        ? 443
        : 80;
    if (BLOCKED_LOCAL_SERVICE_PORTS.has(effectivePort)) {
      return false;
    }
    if (net.isIP(hostname) !== 0 && isPrivateOrReservedIp(hostname).isPrivate) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function createCombinedSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onAbort);
    },
  };
}

/**
 * Strictly loopback-only client for a local SearXNG instance (`http://127.0.0.1:8080` by default).
 * Enforces `assertLoopbackUrl` and global `Offline Mode` before every request.
 */
export class SearxngClient {
  private readonly baseUrlOrGetter: string | (() => string);
  private readonly isOfflineMode: () => boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly healthTimeoutMs: number;
  private readonly ensureStarted?: () => Promise<boolean>;

  constructor(options: SearxngClientOptions) {
    if (typeof options.baseUrl === 'string') {
      assertLoopbackUrl(options.baseUrl);
    }
    this.baseUrlOrGetter = options.baseUrl ?? DEFAULT_SEARXNG_URL;
    this.isOfflineMode = options.isOfflineMode;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
    this.healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
    this.ensureStarted = options.ensureStarted;
  }

  public getBaseUrl(): string {
    const raw =
      typeof this.baseUrlOrGetter === 'function'
        ? this.baseUrlOrGetter()
        : this.baseUrlOrGetter;
    const validated = assertLoopbackUrl(raw || DEFAULT_SEARXNG_URL);
    return validated.toString().replace(/\/+$/, '');
  }

  public async search(
    query: string,
    options?: {
      limit?: number;
      categories?: string;
      signal?: AbortSignal;
    },
  ): Promise<SearxngSearchResult[]> {
    if (this.isOfflineMode()) {
      throw new Error('Blocked: Sanctum is in Offline Mode.');
    }

    const cleanQuery = query.trim();
    if (!cleanQuery) {
      throw new Error('Search query cannot be empty.');
    }

    const baseUrl = this.getBaseUrl();
    const limit = Math.min(MAX_SEARCH_RESULTS, Math.max(1, Math.floor(options?.limit ?? MAX_SEARCH_RESULTS)));
    const endpoint = new URL(`${baseUrl}/search`);
    endpoint.searchParams.set('q', cleanQuery);
    endpoint.searchParams.set('format', 'json');
    if (options?.categories?.trim()) {
      endpoint.searchParams.set('categories', options.categories.trim());
    }

    const { signal, cleanup } = createCombinedSignal(this.timeoutMs, options?.signal);
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(endpoint.toString(), {
          method: 'GET',
          headers: { accept: 'application/json' },
          signal,
        });
      } catch (firstErr) {
        if (this.ensureStarted && !options?.signal?.aborted) {
          const started = await this.ensureStarted().catch(() => false);
          if (started) {
            response = await this.fetchImpl(endpoint.toString(), {
              method: 'GET',
              headers: { accept: 'application/json' },
              signal,
            });
          } else {
            throw new ToolInfrastructureError(
              'searxng',
              `Local SearXNG not running on ${new URL(baseUrl).host} and could not be auto-started.`,
            );
          }
        } else {
          const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
          throw new ToolInfrastructureError(
            'searxng',
            `Local SearXNG not running on ${new URL(baseUrl).host}: ${msg}`,
          );
        }
      }

      if (!response.ok) {
        const bodyText = await response.text().catch(() => '');
        throw new Error(
          `SearXNG request failed with HTTP ${response.status}${bodyText ? `: ${bodyText.slice(0, 200)}` : ''}`,
        );
      }

      const payload = (await response.json()) as { results?: unknown };
      const rawResults = Array.isArray(payload?.results) ? payload.results : [];
      const extracted: SearxngSearchResult[] = [];

      for (const item of rawResults) {
        if (extracted.length >= limit) break;
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const rawUrl = typeof rec.url === 'string' ? rec.url.trim() : '';
        if (!rawUrl || !isSafeHttpUrl(rawUrl)) continue;

        const title =
          typeof rec.title === 'string' && rec.title.trim()
            ? rec.title.trim().slice(0, 300)
            : rawUrl;
        const rawSnippet =
          typeof rec.content === 'string'
            ? rec.content
            : typeof rec.snippet === 'string'
              ? rec.snippet
              : '';
        const snippet = rawSnippet.replace(/\s+/g, ' ').trim().slice(0, 800);
        const engine =
          typeof rec.engine === 'string' && rec.engine.trim()
            ? rec.engine.trim()
            : Array.isArray(rec.engines) && typeof rec.engines[0] === 'string'
              ? rec.engines[0]
              : undefined;

        extracted.push({
          title,
          url: rawUrl,
          snippet,
          ...(engine ? { engine } : {}),
        });
      }

      return extracted;
    } finally {
      cleanup();
    }
  }

  public async probeHealth(signal?: AbortSignal): Promise<WebToolHealthResult> {
    let baseUrl: string;
    try {
      baseUrl = this.getBaseUrl();
    } catch (err) {
      const msg =
        err instanceof LoopbackValidationError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);
      return { available: false, baseUrl: DEFAULT_SEARXNG_URL, reason: msg };
    }

    const hostPort = new URL(baseUrl).host;
    const { signal: probeSignal, cleanup } = createCombinedSignal(this.healthTimeoutMs, signal);

    try {
      let response = await this.fetchImpl(`${baseUrl}/healthz`, {
        method: 'GET',
        signal: probeSignal,
      });
      if (response.status === 404) {
        response = await this.fetchImpl(`${baseUrl}/`, {
          method: 'GET',
          signal: probeSignal,
        });
      }
      if (response.ok) {
        return { available: true, baseUrl };
      }
      return {
        available: false,
        baseUrl,
        reason: `Local SearXNG not running on ${hostPort}.`,
      };
    } catch {
      return {
        available: false,
        baseUrl,
        reason: `Local SearXNG not running on ${hostPort}.`,
      };
    } finally {
      cleanup();
    }
  }
}

const WebSearchInputSchema = z.object({
  query: z.string().min(1).max(500),
  limit: z.number().int().min(1).max(MAX_SEARCH_RESULTS).optional(),
  categories: z.string().max(100).optional(),
});

/**
 * Power 5 (`web_search`): queries local SearXNG, wraps snippets as `<untrusted_web_content>`,
 * taints the run, and attaches structured `SourceCitation[]` for UI link chips.
 */
export function createWebSearchTool(client: SearxngClient): HarnessTool {
  return {
    name: 'web_search',
    powerId: 'web_search',
    description:
      'Search the web via local SearXNG (127.0.0.1) and return bounded titles, URLs, and snippets.',
    riskClass: 'read',
    untrustedOutput: 'web',
    zodSchema: WebSearchInputSchema as unknown as z.ZodType<Record<string, unknown>>,
    parameters: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Search query string.' },
        limit: { type: 'integer', description: 'Maximum results to return (1..8).' },
        categories: { type: 'string', description: 'Optional SearXNG category filter.' },
      },
    },
    summarize: (args) => `Web search: ${String(args.query ?? '').slice(0, 80)}`,
    execute: async (args, ctx) => {
      const parsed = WebSearchInputSchema.parse(args);
      const results = await client.search(parsed.query, {
        limit: parsed.limit,
        categories: parsed.categories,
        signal: ctx.signal,
      });

      const citations: SourceCitation[] = results.map((r) => ({
        title: r.title,
        url: r.url,
        ...(r.snippet ? { snippet: r.snippet } : {}),
      }));

      ctx.setInvocationMeta?.({
        citations,
        detail: {
          query: parsed.query,
          resultCount: results.length,
        },
      });

      return JSON.stringify({
        query: parsed.query,
        count: results.length,
        results,
      });
    },
  };
}
