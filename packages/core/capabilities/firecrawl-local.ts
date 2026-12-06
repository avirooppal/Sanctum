import { z } from 'zod';
import type { SourceCitation } from '@sanctum/contracts';
import type { HarnessTool } from '../harness/index.js';
import { assertLoopbackUrl, LoopbackValidationError } from '../providers/index.js';
import { validateEgressUrl, type BrowserPolicyConfig } from '../security/index.js';
import type { WebToolHealthResult } from './web-search.js';

export const DEFAULT_FIRECRAWL_LOCAL_URL = 'http://127.0.0.1:3002';
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 500;
const MAX_MARKDOWN_BYTES = 16 * 1024;
const MAX_CRAWL_LIMIT = 20;
const DEFAULT_CRAWL_LIMIT = 5;
const MAX_CRAWL_DEPTH = 3;
const DEFAULT_CRAWL_DEPTH = 2;

export interface FirecrawlLocalClientOptions {
  readonly baseUrl?: string | (() => string);
  readonly isOfflineMode: () => boolean;
  readonly browserPolicy?: Partial<BrowserPolicyConfig>;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly healthTimeoutMs?: number;
  readonly cloudModeEnv?: string;
  readonly bearerToken?: string | (() => string | undefined);
}

export interface WebReadClientLike {
  scrape(
    url: string,
    options?: { signal?: AbortSignal },
  ): Promise<FirecrawlScrapeResult & { readonly backend?: string }>;
  crawl(
    url: string,
    options?: FirecrawlCrawlOptions,
  ): Promise<FirecrawlCrawlResult & { readonly backend?: string }>;
}

export interface FirecrawlScrapeResult {
  readonly url: string;
  readonly title?: string;
  readonly markdown: string;
}

export interface FirecrawlCrawlOptions {
  readonly limit?: number;
  readonly maxDepth?: number;
  readonly ignoreRobotsTxt?: boolean;
  readonly signal?: AbortSignal;
}

export interface FirecrawlCrawlResult {
  readonly startUrl: string;
  readonly limit: number;
  readonly maxDepth: number;
  readonly pages: FirecrawlScrapeResult[];
}

function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  return `${buf.subarray(0, Math.max(0, maxBytes - 16)).toString('utf8')}\n...[truncated]`;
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
 * Loopback-only client for an external user-managed Firecrawl Local companion (`FIRECRAWL_CLOUD=off`).
 * Enforces:
 * - Strict loopback base URL (`127.0.0.1` / `localhost` / `[::1]`)
 * - Global `Offline Mode` kill-switch
 * - Host-side pre-flight SSRF & DNS-rebinding checks (`validateEgressUrl`)
 * - Post-response sourceURL re-validation (blocks redirect-based SSRF)
 * - Bounded crawl caps (`limit <= 20`, `maxDiscoveryDepth <= 3`) & `ignoreRobotsTxt: false`
 */
export class FirecrawlLocalClient {
  private readonly baseUrlOrGetter: string | (() => string);
  private readonly isOfflineMode: () => boolean;
  private readonly browserPolicy: Partial<BrowserPolicyConfig>;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly healthTimeoutMs: number;
  private readonly bearerTokenOrGetter?: string | (() => string | undefined);

  constructor(options: FirecrawlLocalClientOptions) {
    const cloudMode = (options.cloudModeEnv ?? process.env.FIRECRAWL_CLOUD ?? 'off')
      .trim()
      .toLowerCase();
    if (cloudMode !== 'off') {
      throw new Error(
        `Blocked: Firecrawl Cloud is forbidden (FIRECRAWL_CLOUD must be "off", received "${cloudMode}").`,
      );
    }

    if (typeof options.baseUrl === 'string') {
      assertLoopbackUrl(options.baseUrl);
    }

    this.baseUrlOrGetter = options.baseUrl ?? DEFAULT_FIRECRAWL_LOCAL_URL;
    this.isOfflineMode = options.isOfflineMode;
    this.browserPolicy = options.browserPolicy ?? {};
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
    this.bearerTokenOrGetter = options.bearerToken;
  }

  private getAuthHeaders(): Record<string, string> {
    const token =
      typeof this.bearerTokenOrGetter === 'function'
        ? this.bearerTokenOrGetter()
        : this.bearerTokenOrGetter;
    if (token && token.trim()) {
      return { authorization: `Bearer ${token.trim()}` };
    }
    return {};
  }

  public getBaseUrl(): string {
    const raw =
      typeof this.baseUrlOrGetter === 'function'
        ? this.baseUrlOrGetter()
        : this.baseUrlOrGetter;
    const validated = assertLoopbackUrl(raw || DEFAULT_FIRECRAWL_LOCAL_URL);
    return validated.toString().replace(/\/+$/, '');
  }

  private assertNotOffline(): void {
    if (this.isOfflineMode()) {
      throw new Error('Blocked: Sanctum is in Offline Mode.');
    }
  }

  private async validateTargetUrl(rawUrl: string): Promise<string> {
    this.assertNotOffline();
    const validation = await validateEgressUrl(rawUrl, {
      ...this.browserPolicy,
      offlineMode: false,
    });
    if (!validation.allowed || !validation.normalizedUrl) {
      throw new Error(
        `Blocked target URL (${validation.code ?? 'SSRF_BLOCKED'}): ${validation.reason ?? 'Disallowed URL.'}`,
      );
    }
    return validation.normalizedUrl;
  }

  private async extractValidatedPage(
    rawItem: Record<string, unknown>,
    fallbackUrl: string,
  ): Promise<FirecrawlScrapeResult | null> {
    const metadata =
      rawItem.metadata && typeof rawItem.metadata === 'object' && !Array.isArray(rawItem.metadata)
        ? (rawItem.metadata as Record<string, unknown>)
        : {};

    const candidateUrls = new Set<string>();
    for (const raw of [metadata.sourceURL, metadata.url, rawItem.url]) {
      if (typeof raw === 'string' && raw.trim()) {
        candidateUrls.add(raw.trim());
      }
    }
    if (candidateUrls.size === 0) {
      candidateUrls.add(fallbackUrl);
    }

    // Re-validate ALL reported URLs (sourceURL, metadata.url, item.url) against SSRF policy
    let finalNormalizedUrl: string | undefined;
    for (const candidateUrl of candidateUrls) {
      const validated = await validateEgressUrl(candidateUrl, {
        ...this.browserPolicy,
        offlineMode: false,
      });
      if (!validated.allowed || !validated.normalizedUrl) {
        return null;
      }
      finalNormalizedUrl = validated.normalizedUrl;
    }

    if (!finalNormalizedUrl) {
      return null;
    }

    const rawMd =
      typeof rawItem.markdown === 'string'
        ? rawItem.markdown
        : typeof rawItem.content === 'string'
          ? rawItem.content
          : '';
    const title =
      typeof metadata.title === 'string' && metadata.title.trim()
        ? metadata.title.trim().slice(0, 300)
        : typeof rawItem.title === 'string' && rawItem.title.trim()
          ? rawItem.title.trim().slice(0, 300)
          : undefined;

    return {
      url: finalNormalizedUrl,
      ...(title ? { title } : {}),
      markdown: truncateUtf8(rawMd, MAX_MARKDOWN_BYTES),
    };
  }

  public async scrape(
    url: string,
    options?: { signal?: AbortSignal },
  ): Promise<FirecrawlScrapeResult> {
    const targetUrl = await this.validateTargetUrl(url);
    const baseUrl = this.getBaseUrl();
    const { signal, cleanup } = createCombinedSignal(this.timeoutMs, options?.signal);

    try {
      const response = await this.fetchImpl(`${baseUrl}/v2/scrape`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'x-firecrawl-cloud': 'off',
          ...this.getAuthHeaders(),
        },
        body: JSON.stringify({
          url: targetUrl,
          formats: ['markdown'],
          onlyMainContent: true,
        }),
        signal,
      });

      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        throw new Error(
          `Firecrawl Local scrape failed with HTTP ${response.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`,
        );
      }

      const payload = (await response.json()) as Record<string, unknown>;
      if (payload.success === false) {
        throw new Error(
          typeof payload.error === 'string'
            ? payload.error
            : 'Firecrawl Local scrape returned success=false.',
        );
      }

      const dataObj =
        payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
          ? (payload.data as Record<string, unknown>)
          : payload;

      const page = await this.extractValidatedPage(dataObj, targetUrl);
      if (!page) {
        throw new Error('Blocked redirected response URL: final destination failed SSRF policy.');
      }
      return page;
    } finally {
      cleanup();
    }
  }

  public async crawl(
    url: string,
    options: FirecrawlCrawlOptions = {},
  ): Promise<FirecrawlCrawlResult> {
    if (options.ignoreRobotsTxt === true) {
      throw new Error(
        'Blocked: ignoreRobotsTxt cannot be enabled; robots.txt is strictly enforced.',
      );
    }

    const startUrl = await this.validateTargetUrl(url);
    const rawLimit =
      typeof options.limit === 'number' && Number.isFinite(options.limit)
        ? options.limit
        : DEFAULT_CRAWL_LIMIT;
    const rawDepth =
      typeof options.maxDepth === 'number' && Number.isFinite(options.maxDepth)
        ? options.maxDepth
        : DEFAULT_CRAWL_DEPTH;
    const limit = Math.min(MAX_CRAWL_LIMIT, Math.max(1, Math.floor(rawLimit)));
    const maxDepth = Math.min(MAX_CRAWL_DEPTH, Math.max(1, Math.floor(rawDepth)));

    const baseUrl = this.getBaseUrl();
    const { signal, cleanup } = createCombinedSignal(this.timeoutMs, options.signal);

    try {
      const response = await this.fetchImpl(`${baseUrl}/v2/crawl`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'x-firecrawl-cloud': 'off',
          ...this.getAuthHeaders(),
        },
        body: JSON.stringify({
          url: startUrl,
          limit,
          maxDiscoveryDepth: maxDepth,
          ignoreRobotsTxt: false,
          allowPrivate: false,
          scrapeOptions: {
            formats: ['markdown'],
            onlyMainContent: true,
          },
        }),
        signal,
      });

      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        throw new Error(
          `Firecrawl Local crawl failed with HTTP ${response.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`,
        );
      }

      let payload = (await response.json()) as Record<string, unknown>;
      if (payload.success === false) {
        throw new Error(
          typeof payload.error === 'string'
            ? payload.error
            : 'Firecrawl Local crawl returned success=false.',
        );
      }

      // Support Firecrawl async crawl jobs by polling `/v2/crawl/:id` until completed or capped
      if (!Array.isArray(payload.data) && typeof payload.id === 'string' && payload.id.trim()) {
        const jobId = encodeURIComponent(payload.id.trim());
        for (let attempt = 0; attempt < 20; attempt += 1) {
          this.assertNotOffline();
          if (signal.aborted) {
            throw new Error('Firecrawl Local crawl aborted.');
          }
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, 150);
            signal.addEventListener(
              'abort',
              () => {
                clearTimeout(t);
                reject(new Error('Firecrawl Local crawl aborted.'));
              },
              { once: true },
            );
          });
          const statusRes = await this.fetchImpl(`${baseUrl}/v2/crawl/${jobId}`, {
            method: 'GET',
            headers: {
              accept: 'application/json',
              'x-firecrawl-cloud': 'off',
              ...this.getAuthHeaders(),
            },
            signal,
          });
          if (!statusRes.ok) {
            throw new Error(`Firecrawl Local crawl status HTTP ${statusRes.status}`);
          }
          payload = (await statusRes.json()) as Record<string, unknown>;
          if (payload.status === 'failed') {
            throw new Error(
              typeof payload.error === 'string'
                ? payload.error
                : 'Firecrawl Local crawl job failed.',
            );
          }
          if (Array.isArray(payload.data) || payload.status === 'completed') {
            break;
          }
        }
      }

      const rawItems = Array.isArray(payload.data) ? payload.data : [];
      const pages: FirecrawlScrapeResult[] = [];
      for (const item of rawItems) {
        if (pages.length >= limit) break;
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const page = await this.extractValidatedPage(item as Record<string, unknown>, startUrl);
        if (page) {
          pages.push(page);
        }
      }

      return {
        startUrl,
        limit,
        maxDepth,
        pages,
      };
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
      return { available: false, baseUrl: DEFAULT_FIRECRAWL_LOCAL_URL, reason: msg };
    }

    const hostPort = new URL(baseUrl).host;
    const { signal: probeSignal, cleanup } = createCombinedSignal(this.healthTimeoutMs, signal);

    try {
      let response = await this.fetchImpl(`${baseUrl}/v2/health`, {
        method: 'GET',
        headers: { 'x-firecrawl-cloud': 'off' },
        signal: probeSignal,
      });
      if (response.status === 404) {
        response = await this.fetchImpl(`${baseUrl}/v0/health/liveness`, {
          method: 'GET',
          headers: { 'x-firecrawl-cloud': 'off' },
          signal: probeSignal,
        });
      }
      if (response.status === 404) {
        response = await this.fetchImpl(`${baseUrl}/`, {
          method: 'GET',
          headers: { 'x-firecrawl-cloud': 'off' },
          signal: probeSignal,
        });
      }
      if (response.ok) {
        return { available: true, baseUrl };
      }
      return {
        available: false,
        baseUrl,
        reason: `External Firecrawl Local companion not running on ${hostPort} (FIRECRAWL_CLOUD=off).`,
      };
    } catch {
      return {
        available: false,
        baseUrl,
        reason: `External Firecrawl Local companion not running on ${hostPort} (FIRECRAWL_CLOUD=off).`,
      };
    } finally {
      cleanup();
    }
  }
}

const WebReadInputSchema = z.object({
  url: z.string().min(1).max(2048),
});

const WebCrawlInputSchema = z.object({
  url: z.string().min(1).max(2048),
  limit: z.number().int().min(1).max(100).optional(),
  maxDepth: z.number().int().min(1).max(20).optional(),
  ignoreRobotsTxt: z.boolean().optional(),
});

/**
 * Power 6 (`web_read`): `web_read` and `web_crawl` backed by local Firecrawl (`FIRECRAWL_CLOUD=off`),
 * host pre-flight SSRF checks, robots.txt enforcement, `<untrusted_web_content>` taint, and citations.
 */
export function createWebReadTools(client: WebReadClientLike): HarnessTool[] {
  return [
    {
      name: 'web_read',
      powerId: 'web_read',
      description:
        'Read and convert a public webpage to clean Markdown (prefers local Firecrawl when running, falls back to built-in local reader).',
      riskClass: 'read',
      untrustedOutput: 'web',
      zodSchema: WebReadInputSchema as unknown as z.ZodType<Record<string, unknown>>,
      parameters: {
        type: 'object',
        required: ['url'],
        properties: {
          url: { type: 'string', description: 'Public http(s) URL to read.' },
        },
      },
      summarize: (args) => `Read webpage ${String(args.url ?? '')}`,
      execute: async (args, ctx) => {
        const parsed = WebReadInputSchema.parse(args);
        const result = await client.scrape(parsed.url, { signal: ctx.signal });
        const citations: SourceCitation[] = [
          {
            url: result.url,
            ...(result.title ? { title: result.title } : {}),
          },
        ];
        ctx.setInvocationMeta?.({
          citations,
          detail: {
            url: result.url,
            title: result.title ?? null,
            markdownBytes: Buffer.byteLength(result.markdown, 'utf8'),
            ...(result.backend ? { backend: result.backend } : {}),
          },
        });
        return JSON.stringify({
          url: result.url,
          ...(result.title ? { title: result.title } : {}),
          ...(result.backend ? { backend: result.backend } : {}),
          markdown: result.markdown,
        });
      },
    },
    {
      name: 'web_crawl',
      powerId: 'web_read',
      description:
        'Crawl a public website with robots.txt enforced (limit <= 20, maxDepth <= 3; prefers local Firecrawl, falls back to built-in local reader).',
      riskClass: 'read',
      untrustedOutput: 'web',
      zodSchema: WebCrawlInputSchema as unknown as z.ZodType<Record<string, unknown>>,
      parameters: {
        type: 'object',
        required: ['url'],
        properties: {
          url: { type: 'string', description: 'Starting public http(s) URL.' },
          limit: { type: 'integer', description: 'Max pages to crawl (clamped to 1..20, default 5).' },
          maxDepth: { type: 'integer', description: 'Max discovery depth (clamped to 1..3, default 2).' },
        },
      },
      summarize: (args) => `Crawl website ${String(args.url ?? '')}`,
      execute: async (args, ctx) => {
        const parsed = WebCrawlInputSchema.parse(args);
        const crawlRes = await client.crawl(parsed.url, {
          limit: parsed.limit,
          maxDepth: parsed.maxDepth,
          ignoreRobotsTxt: parsed.ignoreRobotsTxt,
          signal: ctx.signal,
        });

        let remainingBytes = MAX_MARKDOWN_BYTES;
        const boundedPages = crawlRes.pages.map((page) => {
          const slice =
            remainingBytes > 0 ? truncateUtf8(page.markdown, remainingBytes) : '';
          remainingBytes = Math.max(0, remainingBytes - Buffer.byteLength(slice, 'utf8'));
          return {
            url: page.url,
            ...(page.title ? { title: page.title } : {}),
            markdown: slice,
          };
        });

        const citations: SourceCitation[] = boundedPages.map((page) => ({
          url: page.url,
          ...(page.title ? { title: page.title } : {}),
        }));

        ctx.setInvocationMeta?.({
          citations,
          detail: {
            startUrl: crawlRes.startUrl,
            limit: crawlRes.limit,
            maxDepth: crawlRes.maxDepth,
            pageCount: boundedPages.length,
            ...(crawlRes.backend ? { backend: crawlRes.backend } : {}),
          },
        });

        return JSON.stringify({
          startUrl: crawlRes.startUrl,
          limit: crawlRes.limit,
          maxDepth: crawlRes.maxDepth,
          ...(crawlRes.backend ? { backend: crawlRes.backend } : {}),
          count: boundedPages.length,
          pages: boundedPages,
        });
      },
    },
  ];
}
