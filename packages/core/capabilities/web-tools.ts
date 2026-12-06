import { validateEgressUrl, type BrowserPolicyConfig } from '../security/index.js';
import type {
  FirecrawlCrawlOptions,
  FirecrawlCrawlResult,
  FirecrawlLocalClient,
  FirecrawlScrapeResult,
} from './firecrawl-local.js';

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB
const DEFAULT_MAX_REDIRECTS = 5;
const MAX_MARKDOWN_BYTES = 16 * 1024;
const MAX_CRAWL_LIMIT = 20;
const DEFAULT_CRAWL_LIMIT = 5;
const MAX_CRAWL_DEPTH = 3;
const DEFAULT_CRAWL_DEPTH = 2;
const DEFAULT_USER_AGENT = 'SanctumDesktop/1.3 (BuiltinLocalReader)';

export interface BuiltinLocalReaderOptions {
  readonly isOfflineMode: () => boolean;
  readonly browserPolicy?: Partial<BrowserPolicyConfig>;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly maxRedirects?: number;
  readonly userAgent?: string;
}

export type WebReadBackend = 'firecrawl_local' | 'builtin_local_reader';

export interface WebReadResult extends FirecrawlScrapeResult {
  readonly backend: WebReadBackend;
}

export interface WebCrawlResult extends FirecrawlCrawlResult {
  readonly backend: WebReadBackend;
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

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    })
    .replace(/&#([0-9]+);/g, (_m, dec: string) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    });
}

export function extractHtmlTitle(html: string): string | undefined {
  const m = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!m?.[1]) return undefined;
  const cleaned = decodeHtmlEntities(m[1]).replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 300) : undefined;
}

/**
 * Zero-dependency HTML -> clean Markdown/text extraction for `BuiltinLocalReader`.
 */
export function htmlToMarkdown(html: string, baseUrl?: string): string {
  if (!html) return '';
  // Prefer <main> or <article> if present and non-trivial
  let working = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ');

  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(working);
  if (bodyMatch?.[1]) {
    working = bodyMatch[1];
  }

  working = working
    .replace(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi, '\n# $1\n')
    .replace(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi, '\n## $1\n')
    .replace(/<h3\b[^>]*>([\s\S]*?)<\/h3>/gi, '\n### $1\n')
    .replace(/<h4\b[^>]*>([\s\S]*?)<\/h4>/gi, '\n#### $1\n')
    .replace(/<h5\b[^>]*>([\s\S]*?)<\/h5>/gi, '\n##### $1\n')
    .replace(/<h6\b[^>]*>([\s\S]*?)<\/h6>/gi, '\n###### $1\n')
    .replace(
      /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
      (_m, href: string, label: string) => {
        const cleanLabel = label.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        if (!cleanLabel) return '';
        let resolvedHref = href.trim();
        if (baseUrl) {
          try {
            resolvedHref = new URL(resolvedHref, baseUrl).toString();
          } catch {
            // keep raw
          }
        }
        if (!/^https?:\/\//i.test(resolvedHref)) {
          return cleanLabel;
        }
        return `[${cleanLabel}](${resolvedHref})`;
      },
    )
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, '\n```\n$1\n```\n')
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, '`$1`')
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, '\n- $1')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|tr|section|article|header|footer|main|blockquote|ul|ol)\s*>/gi, '\n\n')
    .replace(/<[^>]+>/g, ' ');

  const decoded = decodeHtmlEntities(working);
  const normalized = decoded
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return truncateUtf8(normalized, MAX_MARKDOWN_BYTES);
}

function extractSameOriginLinks(html: string, pageUrl: string): string[] {
  const origin = new URL(pageUrl).origin;
  const links = new Set<string>();
  const re = /<a\b[^>]*href=["']([^"'#]+)["']/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const rawHref = match[1]?.trim();
    if (!rawHref) continue;
    try {
      const resolved = new URL(rawHref, pageUrl);
      if (
        (resolved.protocol === 'http:' || resolved.protocol === 'https:') &&
        resolved.origin === origin
      ) {
        resolved.hash = '';
        links.add(resolved.toString());
      }
    } catch {
      // ignore invalid href
    }
  }
  return Array.from(links);
}

interface RobotsRuleSet {
  disallow: string[];
  allow: string[];
}

export function parseRobotsTxt(content: string): RobotsRuleSet {
  const disallow: string[] = [];
  const allow: string[] = [];
  let inApplicableGroup = false;
  let sawDirectiveInGroup = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) {
      inApplicableGroup = false;
      sawDirectiveInGroup = false;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (key === 'user-agent') {
      if (sawDirectiveInGroup) {
        inApplicableGroup = false;
        sawDirectiveInGroup = false;
      }
      const ua = value.toLowerCase();
      if (ua === '*' || ua.includes('sanctumdesktop')) {
        inApplicableGroup = true;
      }
    } else if (inApplicableGroup) {
      sawDirectiveInGroup = true;
      if (key === 'disallow' && value) {
        disallow.push(value);
      } else if (key === 'allow' && value) {
        allow.push(value);
      }
    }
  }

  return { disallow, allow };
}

export function isPathAllowedByRobots(pathname: string, rules: RobotsRuleSet): boolean {
  let bestDisallowLen = -1;
  let bestAllowLen = -1;
  for (const d of rules.disallow) {
    if (d === '/' || pathname.startsWith(d)) {
      if (d.length > bestDisallowLen) bestDisallowLen = d.length;
    }
  }
  for (const a of rules.allow) {
    if (pathname.startsWith(a)) {
      if (a.length > bestAllowLen) bestAllowLen = a.length;
    }
  }
  if (bestDisallowLen === -1) return true;
  return bestAllowLen >= bestDisallowLen;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    const txt = await response.text();
    const buf = Buffer.from(txt, 'utf8');
    return buf.length > maxBytes ? buf.subarray(0, maxBytes).toString('utf8') : txt;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString(
    'utf8',
  );
}

/**
 * Zero-dependency built-in local webpage reader & crawler fallback for `web_read` and `web_crawl`.
 * Enforces the exact same security controls as `FirecrawlLocalClient`:
 * - Global `Offline Mode` kill-switch
 * - Pre-flight & post-redirect SSRF / private-IP / DNS-rebinding checks (`validateEgressUrl`)
 * - Strict `robots.txt` enforcement on crawls (`ignoreRobotsTxt: true` rejected)
 * - Bounded response size (2 MiB), bounded Markdown output (16 KiB), bounded crawl (`limit <= 20`, `maxDepth <= 3`)
 */
export class BuiltinLocalReader {
  private readonly isOfflineMode: () => boolean;
  private readonly browserPolicy: Partial<BrowserPolicyConfig>;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxRedirects: number;
  private readonly userAgent: string;

  constructor(options: BuiltinLocalReaderOptions) {
    this.isOfflineMode = options.isOfflineMode;
    this.browserPolicy = options.browserPolicy ?? {};
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
  }

  private assertNotOffline(): void {
    if (this.isOfflineMode()) {
      throw new Error('Blocked: Sanctum is in Offline Mode.');
    }
  }

  private async validateTargetUrl(rawUrl: string): Promise<string> {
    this.assertNotOffline();
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error('Blocked target URL (INVALID_URL): Malformed URL.');
    }
    if (parsed.username !== '' || parsed.password !== '') {
      throw new Error(
        'Blocked target URL (CREDENTIALS_IN_URL): Credentials in URL are not permitted.',
      );
    }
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

  private async fetchWithSafeRedirects(
    rawUrl: string,
    signal: AbortSignal,
  ): Promise<{ finalUrl: string; status: number; contentType: string; body: string }> {
    let currentUrl = await this.validateTargetUrl(rawUrl);

    for (let hop = 0; hop <= this.maxRedirects; hop += 1) {
      this.assertNotOffline();
      const response = await this.fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'user-agent': this.userAgent,
          accept: 'text/html,text/plain,text/markdown,application/xhtml+xml;q=0.9,*/*;q=0.5',
        },
        signal,
      });

      // Handle explicit 3xx redirects with SSRF validation on every hop
      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => undefined);
        const location = response.headers.get('location');
        if (!location) {
          throw new Error(`HTTP ${response.status} redirect without Location header.`);
        }
        if (hop >= this.maxRedirects) {
          throw new Error(`Too many redirects (exceeded ${this.maxRedirects}).`);
        }
        const nextParsed = new URL(location, currentUrl);
        if (nextParsed.username !== '' || nextParsed.password !== '') {
          throw new Error(
            'Blocked redirected response URL (CREDENTIALS_IN_URL): Credentials in redirect URL are not permitted.',
          );
        }
        const nextRaw = nextParsed.toString();
        const nextValidation = await validateEgressUrl(nextRaw, {
          ...this.browserPolicy,
          offlineMode: false,
        });
        if (!nextValidation.allowed || !nextValidation.normalizedUrl) {
          throw new Error(
            `Blocked redirected response URL (${nextValidation.code ?? 'SSRF_BLOCKED'}): ${nextValidation.reason ?? 'Disallowed destination URL.'}`,
          );
        }
        currentUrl = nextValidation.normalizedUrl;
        continue;
      }

      // If fetchImpl auto-followed a redirect anyway (e.g. test mock), re-validate response.url
      if (response.url && response.url !== currentUrl) {
        const postValidation = await validateEgressUrl(response.url, {
          ...this.browserPolicy,
          offlineMode: false,
        });
        if (!postValidation.allowed || !postValidation.normalizedUrl) {
          throw new Error(
            'Blocked redirected response URL: final destination failed SSRF policy.',
          );
        }
        currentUrl = postValidation.normalizedUrl;
      }

      const contentType = response.headers.get('content-type') ?? '';
      const body = await readBoundedText(response, this.maxResponseBytes);
      return { finalUrl: currentUrl, status: response.status, contentType, body };
    }

    throw new Error(`Too many redirects (exceeded ${this.maxRedirects}).`);
  }

  private async fetchRobotsRules(origin: string, signal: AbortSignal): Promise<RobotsRuleSet> {
    try {
      const res = await this.fetchWithSafeRedirects(`${origin}/robots.txt`, signal);
      if (res.status >= 200 && res.status < 300) {
        return parseRobotsTxt(res.body);
      }
    } catch {
      // Missing/unreachable robots.txt defaults to allow
    }
    return { disallow: [], allow: [] };
  }

  public async scrape(
    url: string,
    options?: { signal?: AbortSignal },
  ): Promise<FirecrawlScrapeResult> {
    const { signal, cleanup } = createCombinedSignal(this.timeoutMs, options?.signal);
    try {
      const res = await this.fetchWithSafeRedirects(url, signal);
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`Built-in local reader failed with HTTP ${res.status} for ${res.finalUrl}.`);
      }

      const isHtml =
        res.contentType.toLowerCase().includes('html') ||
        /^\s*<!doctype\s+html/i.test(res.body) ||
        /<html\b/i.test(res.body);

      const title = isHtml ? extractHtmlTitle(res.body) : undefined;
      const markdown = isHtml
        ? htmlToMarkdown(res.body, res.finalUrl)
        : truncateUtf8(res.body.trim(), MAX_MARKDOWN_BYTES);

      return {
        url: res.finalUrl,
        ...(title ? { title } : {}),
        markdown,
      };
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

    const { signal, cleanup } = createCombinedSignal(this.timeoutMs * 2, options.signal);
    try {
      const startOrigin = new URL(startUrl).origin;
      const robotsRules = await this.fetchRobotsRules(startOrigin, signal);

      const visited = new Set<string>();
      const queue: Array<{ url: string; depth: number }> = [{ url: startUrl, depth: 0 }];
      const pages: FirecrawlScrapeResult[] = [];

      while (queue.length > 0 && pages.length < limit) {
        if (signal.aborted) {
          throw new Error('Built-in local reader crawl aborted.');
        }
        this.assertNotOffline();

        const next = queue.shift()!;
        if (visited.has(next.url)) continue;
        visited.add(next.url);

        const parsedNext = new URL(next.url);
        if (!isPathAllowedByRobots(parsedNext.pathname, robotsRules)) {
          continue;
        }

        let res: { finalUrl: string; status: number; contentType: string; body: string };
        try {
          res = await this.fetchWithSafeRedirects(next.url, signal);
        } catch (err) {
          if (this.isOfflineMode() || next.depth === 0) {
            throw err;
          }
          continue;
        }

        // Enforce robots.txt on post-redirect final URL as well
        const parsedFinal = new URL(res.finalUrl);
        if (
          parsedFinal.origin === startOrigin &&
          !isPathAllowedByRobots(parsedFinal.pathname, robotsRules)
        ) {
          continue;
        }

        if (res.status < 200 || res.status >= 300) {
          if (next.depth === 0) {
            throw new Error(`Built-in local reader failed with HTTP ${res.status} for ${res.finalUrl}.`);
          }
          continue;
        }

        visited.add(res.finalUrl);
        const isHtml =
          res.contentType.toLowerCase().includes('html') ||
          /^\s*<!doctype\s+html/i.test(res.body) ||
          /<html\b/i.test(res.body);
        const title = isHtml ? extractHtmlTitle(res.body) : undefined;
        const markdown = isHtml
          ? htmlToMarkdown(res.body, res.finalUrl)
          : truncateUtf8(res.body.trim(), MAX_MARKDOWN_BYTES);

        pages.push({
          url: res.finalUrl,
          ...(title ? { title } : {}),
          markdown,
        });

        if (isHtml && next.depth < maxDepth && pages.length < limit) {
          const discovered = extractSameOriginLinks(res.body, res.finalUrl);
          for (const link of discovered) {
            if (!visited.has(link) && queue.length < limit * 4) {
              queue.push({ url: link, depth: next.depth + 1 });
            }
          }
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
}

/**
 * Hybrid reader that prefers Firecrawl Local (`127.0.0.1:3002`) whenever healthy,
 * and falls back seamlessly to `BuiltinLocalReader` when Firecrawl Local is not running.
 * Security blocks (Offline Mode, SSRF, `ignoreRobotsTxt: true`) are NEVER bypassed by fallback.
 */
export class HybridWebReader {
  private readonly firecrawl?: FirecrawlLocalClient;
  private readonly builtin: BuiltinLocalReader;

  constructor(options: {
    readonly firecrawl?: FirecrawlLocalClient;
    readonly builtin: BuiltinLocalReader;
  }) {
    this.firecrawl = options.firecrawl;
    this.builtin = options.builtin;
  }

  public async scrape(
    url: string,
    options?: { signal?: AbortSignal },
  ): Promise<WebReadResult> {
    if (this.firecrawl) {
      const health = await this.firecrawl.probeHealth(options?.signal);
      if (health.available) {
        const result = await this.firecrawl.scrape(url, options);
        return { ...result, backend: 'firecrawl_local' };
      }
    }
    const result = await this.builtin.scrape(url, options);
    return { ...result, backend: 'builtin_local_reader' };
  }

  public async crawl(
    url: string,
    options: FirecrawlCrawlOptions = {},
  ): Promise<WebCrawlResult> {
    if (this.firecrawl) {
      const health = await this.firecrawl.probeHealth(options.signal);
      if (health.available) {
        const result = await this.firecrawl.crawl(url, options);
        return { ...result, backend: 'firecrawl_local' };
      }
    }
    const result = await this.builtin.crawl(url, options);
    return { ...result, backend: 'builtin_local_reader' };
  }
}
