import net from 'node:net';
import { z } from 'zod';
import type { ActionResult, IContainerRuntime, SourceCitation } from '@sanctum/contracts';
import {
  isToolInfrastructureError,
  looksLikeInfrastructureError,
  ToolInfrastructureError,
  type HarnessTool,
  type ToolExecutionContext,
} from '../harness/index.js';
import {
  isPrivateOrReservedIp,
  validateEgressUrl,
  type BlindSecretInjector,
  type BrowserPolicyConfig,
} from '../security/index.js';

const MAX_DOM_TEXT_CHARS = 12_000;

export interface SandboxAndBrowserToolsOptions {
  readonly containerRuntime?: IContainerRuntime;
  readonly getContainerRuntime?: () => IContainerRuntime | undefined;
  readonly isOfflineMode: () => boolean;
  readonly browserPolicy?: Partial<BrowserPolicyConfig>;
  readonly blindSecretInjector?: BlindSecretInjector;
}

const SandboxRunInputSchema = z.object({
  command: z.string().min(1).max(8192),
  timeoutMs: z.number().int().min(100).max(60_000).optional(),
});

const BrowserOpenInputSchema = z.object({
  url: z.string().min(1).max(2048),
});

const BrowserClickInputSchema = z.object({
  selector: z.string().min(1).max(512),
});

const BrowserTypeInputSchema = z.object({
  selector: z.string().min(1).max(512),
  text: z.string().max(8192),
});

const BrowserSnapshotInputSchema = z.object({});

const BrowserScrollInputSchema = z.object({
  deltaY: z.number().finite().min(-20_000).max(20_000),
});

const FillSecretInputSchema = z.object({
  secretId: z.string().min(1),
  selector: z.string().min(1).max(512),
});

/**
 * Strips scripts, styles, comments, and markup noise from raw HTML to produce
 * clean, bounded readable DOM text for LLM consumption.
 */
export function extractReadableDomText(html: string, maxChars = MAX_DOM_TEXT_CHARS): string {
  if (!html) return '';
  let text = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|section|article|header|footer|main|br)\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();

  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars)}\n...[truncated]`;
  }
  return text;
}

function isSafeCitationUrl(rawUrl: string): boolean {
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
    if (net.isIP(hostname) !== 0 && isPrivateOrReservedIp(hostname).isPrivate) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function attachUrlCitation(
  ctx: ToolExecutionContext,
  url: string | undefined,
  title: string | undefined,
  extraDetail?: Record<string, unknown>,
): void {
  const cleanUrl = typeof url === 'string' ? url.trim() : '';
  const hasBrowsableUrl = cleanUrl.length > 0 && cleanUrl !== 'about:blank' && isSafeCitationUrl(cleanUrl);
  const citations: SourceCitation[] | undefined = hasBrowsableUrl
    ? [{ url: cleanUrl, ...(title ? { title } : {}) }]
    : undefined;

  ctx.setInvocationMeta?.({
    ...(citations ? { citations } : {}),
    detail: {
      ...(hasBrowsableUrl ? { url: cleanUrl } : {}),
      ...(title ? { title } : {}),
      ...(extraDetail ?? {}),
    },
  });
}

async function handleLoginGateIfDetected(
  rt: IContainerRuntime,
  ctx: ToolExecutionContext,
  result: ActionResult,
): Promise<{ result: ActionResult; pausedForHuman: boolean }> {
  if (!result.loginGateDetected) {
    return { result, pausedForHuman: false };
  }

  await rt.pauseForHuman(ctx.bot.id);
  const reason = result.loginGateReason || 'Sign-in or verification required in bot browser.';

  if (ctx.requestTakeover) {
    await ctx.requestTakeover(reason);
    const refreshed = await rt.execBrowserAction(ctx.bot.id, { type: 'snapshot_dom' });
    if (refreshed.ok) {
      return { result: refreshed, pausedForHuman: false };
    }
    return { result, pausedForHuman: false };
  }

  return { result, pausedForHuman: true };
}

/**
 * Builds Power 4 (`run_commands`: `sandbox_run`) and Power 7 (`browser_control`:
 * `browser_open`, `browser_click`, `browser_type`, `browser_snapshot`, `browser_scroll`,
 * and optional blind `fill_secret`).
 */
export function createSandboxAndBrowserTools(
  options: SandboxAndBrowserToolsOptions,
): HarnessTool[] {
  const resolveRuntime = (): IContainerRuntime => {
    const rt = options.getContainerRuntime?.() ?? options.containerRuntime;
    if (!rt) {
      throw new ToolInfrastructureError(
        'docker',
        'Sandbox container runtime is unavailable. Install Podman or start Docker Desktop in WSL2.',
      );
    }
    return rt;
  };

  const assertComputerReady = async (ctx: ToolExecutionContext): Promise<IContainerRuntime> => {
    if (ctx.bot.computerEnabled === false) {
      throw new Error('Bot computer is disabled for this bot.');
    }
    const rt = resolveRuntime();
    let session;
    try {
      session = await rt.ensureRunning(ctx.bot.id);
    } catch (err) {
      if (isToolInfrastructureError(err)) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (looksLikeInfrastructureError(msg)) {
        throw new ToolInfrastructureError('docker', msg);
      }
      throw err;
    }
    if (session.status === 'paused_for_human') {
      throw new Error(
        `Container for bot "${ctx.bot.id}" is paused for human takeover. Hand back control first.`,
      );
    }
    return rt;
  };

  const tools: HarnessTool[] = [
    // --- Power 4: run_commands ---
    {
      name: 'sandbox_run',
      powerId: 'run_commands',
      description:
        'Execute a shell command inside the bot\'s isolated Linux sandbox container (/home/bot, zero host mounts).',
      riskClass: 'container_exec',
      untrustedOutput: 'file',
      zodSchema: SandboxRunInputSchema as unknown as z.ZodType<Record<string, unknown>>,
      parameters: {
        type: 'object',
        required: ['command'],
        properties: {
          command: { type: 'string', description: 'Shell command to run inside /home/bot (<= 8192 chars).' },
          timeoutMs: { type: 'integer', description: 'Optional timeout in milliseconds (100..60000, default 15000).' },
        },
      },
      summarize: (args) => `Run sandbox command: ${String(args.command ?? '').slice(0, 80)}`,
      execute: async (args, ctx) => {
        const parsed = SandboxRunInputSchema.parse(args);
        if (ctx.signal.aborted) {
          throw new Error('Aborted.');
        }
        const rt = await assertComputerReady(ctx);
        const result = await rt.execCommand(ctx.bot.id, parsed.command, parsed.timeoutMs);

        ctx.setInvocationMeta?.({
          detail: {
            ok: result.ok,
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            ...(result.error ? { error: result.error } : {}),
          },
        });

        if (result.error) {
          throw new Error(result.error);
        }

        return JSON.stringify({
          ok: result.ok,
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
          timedOut: result.timedOut,
        });
      },
    },

    // --- Power 7: browser_control ---
    {
      name: 'browser_open',
      powerId: 'browser_control',
      description:
        'Open a public URL inside the bot\'s isolated container browser with host SSRF protection and login takeover support.',
      riskClass: 'bot_local_write',
      untrustedOutput: 'web',
      zodSchema: BrowserOpenInputSchema as unknown as z.ZodType<Record<string, unknown>>,
      parameters: {
        type: 'object',
        required: ['url'],
        properties: {
          url: { type: 'string', description: 'Public http(s) URL to open.' },
        },
      },
      summarize: (args) => `Open browser URL ${String(args.url ?? '')}`,
      execute: async (args, ctx) => {
        const parsed = BrowserOpenInputSchema.parse(args);
        if (options.isOfflineMode()) {
          throw new Error('Blocked: Sanctum is in Offline Mode.');
        }
        const validation = await validateEgressUrl(parsed.url, {
          ...options.browserPolicy,
          offlineMode: false,
        });
        if (!validation.allowed || !validation.normalizedUrl) {
          throw new Error(
            `Blocked URL (${validation.code ?? 'SSRF_BLOCKED'}): ${validation.reason ?? 'Disallowed URL.'}`,
          );
        }

        const rt = await assertComputerReady(ctx);
        const navResult = await rt.execBrowserAction(ctx.bot.id, {
          type: 'navigate',
          url: validation.normalizedUrl,
        });
        if (!navResult.ok) {
          throw new Error(navResult.error ?? `Failed to open "${validation.normalizedUrl}".`);
        }

        const { result: finalResult, pausedForHuman } = await handleLoginGateIfDetected(
          rt,
          ctx,
          navResult,
        );

        // Re-validate final/redirected browser URL against SSRF policy
        if (finalResult.url && finalResult.url !== 'about:blank') {
          const finalValidation = await validateEgressUrl(finalResult.url, {
            ...options.browserPolicy,
            offlineMode: false,
          });
          if (!finalValidation.allowed) {
            throw new Error(
              `Blocked redirected browser URL (${finalValidation.code ?? 'SSRF_BLOCKED'}): ${finalValidation.reason ?? 'Disallowed destination URL.'}`,
            );
          }
        }

        attachUrlCitation(ctx, finalResult.url, finalResult.title, {
          pausedForHuman,
        });

        return JSON.stringify({
          ok: true,
          url: finalResult.url,
          title: finalResult.title ?? '',
          text: extractReadableDomText(finalResult.domSnapshot ?? ''),
          ...(pausedForHuman
            ? {
                pausedForHuman: true,
                loginGateReason:
                  navResult.loginGateReason ?? 'Sign-in or CAPTCHA detected; human takeover requested.',
              }
            : {}),
        });
      },
    },
    {
      name: 'browser_click',
      powerId: 'browser_control',
      description: 'Click an element matching a CSS selector in the bot\'s container browser.',
      riskClass: 'bot_local_write',
      untrustedOutput: 'web',
      zodSchema: BrowserClickInputSchema as unknown as z.ZodType<Record<string, unknown>>,
      parameters: {
        type: 'object',
        required: ['selector'],
        properties: {
          selector: { type: 'string', description: 'CSS selector to click.' },
        },
      },
      summarize: (args) => `Click "${String(args.selector ?? '')}" in browser`,
      execute: async (args, ctx) => {
        const parsed = BrowserClickInputSchema.parse(args);
        const rt = await assertComputerReady(ctx);
        const actionResult = await rt.execBrowserAction(ctx.bot.id, {
          type: 'click',
          selector: parsed.selector,
        });
        if (!actionResult.ok) {
          throw new Error(actionResult.error ?? `Click failed for "${parsed.selector}".`);
        }
        const { result: finalResult, pausedForHuman } = await handleLoginGateIfDetected(
          rt,
          ctx,
          actionResult,
        );
        attachUrlCitation(ctx, finalResult.url, finalResult.title, {
          selector: parsed.selector,
          pausedForHuman,
        });
        return JSON.stringify({
          ok: true,
          url: finalResult.url,
          title: finalResult.title ?? '',
          text: extractReadableDomText(finalResult.domSnapshot ?? ''),
          ...(pausedForHuman ? { pausedForHuman: true } : {}),
        });
      },
    },
    {
      name: 'browser_type',
      powerId: 'browser_control',
      description:
        'Type non-secret text into an input matching a CSS selector in the bot\'s container browser. Use fill_secret for passwords/credentials.',
      riskClass: 'bot_local_write',
      untrustedOutput: 'web',
      zodSchema: BrowserTypeInputSchema as unknown as z.ZodType<Record<string, unknown>>,
      parameters: {
        type: 'object',
        required: ['selector', 'text'],
        properties: {
          selector: { type: 'string', description: 'CSS selector of input element.' },
          text: { type: 'string', description: 'Text to enter.' },
        },
      },
      summarize: (args) => `Type into "${String(args.selector ?? '')}" in browser`,
      execute: async (args, ctx) => {
        const parsed = BrowserTypeInputSchema.parse(args);
        const rt = await assertComputerReady(ctx);
        const result = await rt.execBrowserAction(ctx.bot.id, {
          type: 'type',
          selector: parsed.selector,
          text: parsed.text,
        });
        if (!result.ok) {
          throw new Error(result.error ?? `Type failed for "${parsed.selector}".`);
        }
        attachUrlCitation(ctx, result.url, result.title, { selector: parsed.selector });
        return JSON.stringify({
          ok: true,
          url: result.url,
          title: result.title ?? '',
          text: extractReadableDomText(result.domSnapshot ?? ''),
        });
      },
    },
    {
      name: 'browser_snapshot',
      powerId: 'browser_control',
      description: 'Read the current page title, URL, and trimmed readable DOM text from the bot\'s browser.',
      riskClass: 'read',
      untrustedOutput: 'web',
      zodSchema: BrowserSnapshotInputSchema as unknown as z.ZodType<Record<string, unknown>>,
      parameters: {
        type: 'object',
        properties: {},
      },
      summarize: () => 'Read current browser page snapshot',
      execute: async (args, ctx) => {
        BrowserSnapshotInputSchema.parse(args);
        const rt = await assertComputerReady(ctx);
        const snapResult = await rt.execBrowserAction(ctx.bot.id, { type: 'snapshot_dom' });
        if (!snapResult.ok) {
          throw new Error(snapResult.error ?? 'Failed to snapshot browser DOM.');
        }
        const { result: finalResult, pausedForHuman } = await handleLoginGateIfDetected(
          rt,
          ctx,
          snapResult,
        );
        attachUrlCitation(ctx, finalResult.url, finalResult.title, { pausedForHuman });
        return JSON.stringify({
          ok: true,
          url: finalResult.url,
          title: finalResult.title ?? '',
          text: extractReadableDomText(finalResult.domSnapshot ?? ''),
          ...(pausedForHuman
            ? {
                pausedForHuman: true,
                loginGateReason:
                  snapResult.loginGateReason ?? 'Sign-in or CAPTCHA detected; human takeover requested.',
              }
            : {}),
        });
      },
    },
    {
      name: 'browser_scroll',
      powerId: 'browser_control',
      description: 'Scroll vertically in the bot\'s container browser.',
      riskClass: 'read',
      untrustedOutput: 'web',
      zodSchema: BrowserScrollInputSchema as unknown as z.ZodType<Record<string, unknown>>,
      parameters: {
        type: 'object',
        required: ['deltaY'],
        properties: {
          deltaY: { type: 'number', description: 'Vertical scroll delta in pixels (positive = down, negative = up).' },
        },
      },
      summarize: (args) => `Scroll browser (${String(args.deltaY ?? 0)}px)`,
      execute: async (args, ctx) => {
        const parsed = BrowserScrollInputSchema.parse(args);
        const rt = await assertComputerReady(ctx);
        const result = await rt.execBrowserAction(ctx.bot.id, {
          type: 'scroll',
          deltaY: parsed.deltaY,
        });
        if (!result.ok) {
          throw new Error(result.error ?? 'Failed to scroll browser.');
        }
        attachUrlCitation(ctx, result.url, result.title, { deltaY: parsed.deltaY });
        return JSON.stringify({
          ok: true,
          url: result.url,
          title: result.title ?? '',
          deltaY: parsed.deltaY,
        });
      },
    },
  ];

  if (options.blindSecretInjector) {
    const injector = options.blindSecretInjector;
    tools.push({
      name: 'fill_secret',
      powerId: 'browser_control',
      description:
        'Blindly inject a granted DPAPI secret into a matching DOM input on its exact pinned origin without exposing the value.',
      riskClass: 'signin',
      zodSchema: FillSecretInputSchema as unknown as z.ZodType<Record<string, unknown>>,
      parameters: {
        type: 'object',
        required: ['secretId', 'selector'],
        properties: {
          secretId: { type: 'string', description: 'Opaque secret ID granted to this bot.' },
          selector: { type: 'string', description: 'CSS selector of password/credential input.' },
        },
      },
      summarize: (args) => `Fill granted secret ${String(args.secretId ?? '')} into ${String(args.selector ?? '')}`,
      execute: async (args, ctx) => {
        const parsed = FillSecretInputSchema.parse(args);
        const rt = await assertComputerReady(ctx);
        const res = await injector.fillSecret(ctx.bot.id, parsed.secretId, parsed.selector, rt);
        return JSON.stringify(res);
      },
    });
  }

  return tools;
}
