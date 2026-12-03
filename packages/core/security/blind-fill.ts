import type { ActionResult, IContainerRuntime } from '@sanctum/contracts';
import type { AuditLog } from './audit-log.js';
import type { SecretScrubber } from './secret-scrubber.js';
import { SecretVaultError, type SecretsVault } from './secrets-vault.js';

export interface BlindFillResult {
  readonly ok: true;
  readonly filled: true;
  readonly selector: string;
  readonly secretId: string;
}

export interface BlindSecretInjectorOptions {
  readonly vault: SecretsVault;
  readonly scrubber: SecretScrubber;
  readonly auditLog?: AuditLog;
}

interface OriginCapableRuntime extends IContainerRuntime {
  getCurrentOrigin?: (botId: string) => string | undefined;
}

/**
 * Scrubs any returned `ActionResult` fields through `SecretScrubber`.
 */
export function scrubActionResult(
  result: ActionResult,
  scrubber: SecretScrubber,
): ActionResult {
  return {
    ...result,
    url: scrubber.scrubText(result.url),
    ...(result.title !== undefined ? { title: scrubber.scrubText(result.title) } : {}),
    ...(result.domSnapshot !== undefined
      ? { domSnapshot: scrubber.scrubText(result.domSnapshot) }
      : {}),
    ...(result.loginGateReason !== undefined
      ? { loginGateReason: scrubber.scrubText(result.loginGateReason) }
      : {}),
    ...(result.error !== undefined ? { error: scrubber.scrubText(result.error) } : {}),
  };
}

/**
 * Daemon-side blind secret injector (`05-security-privacy.md` §3).
 *
 * 1. Verifies explicit per-bot grant (`bot_secret_grants`).
 * 2. Fetches the container browser's live URL/origin and verifies **exact origin match**
 *    against `secrets.origin_domain` (scheme + host + port).
 * 3. Decrypts the secret strictly in memory via `SecretsVault` and injects it directly
 *    into the DOM input via `containerRuntime.execBrowserAction(..., { type: 'fill_secret', ... })`.
 * 4. Returns ONLY an opaque confirmation `{ ok: true, filled: true, selector, secretId }`
 *    — NEVER the secret value, and scrubs all error/DOM/screenshot outputs.
 */
export class BlindSecretInjector {
  private readonly vault: SecretsVault;
  private readonly scrubber: SecretScrubber;
  private readonly auditLog?: AuditLog;

  constructor(options: BlindSecretInjectorOptions) {
    this.vault = options.vault;
    this.scrubber = options.scrubber;
    this.auditLog = options.auditLog;
  }

  public async fillSecret(
    botId: string,
    secretId: string,
    selector: string,
    containerRuntime: IContainerRuntime,
  ): Promise<BlindFillResult> {
    const cleanSelector = selector.trim();
    if (!cleanSelector) {
      throw new SecretVaultError('validation_error', 'CSS selector cannot be empty.');
    }

    // 1. Fail closed early if bot lacks explicit grant
    if (!this.vault.hasGrant(botId, secretId)) {
      this.auditLog?.append(
        'secret_fill_denied',
        { secretId, selector: cleanSelector, reason: 'secret_grant_required' },
        { botId },
      );
      throw new SecretVaultError(
        'secret_grant_required',
        `Bot "${botId}" is not granted access to secret "${secretId}".`,
      );
    }

    // 2. Fetch current browser URL/origin from the bot's container runtime
    const runtime = containerRuntime as OriginCapableRuntime;
    let currentUrlOrOrigin: string | undefined;

    if (typeof runtime.getCurrentOrigin === 'function') {
      currentUrlOrOrigin = runtime.getCurrentOrigin(botId);
    }

    if (!currentUrlOrOrigin) {
      const snap = await containerRuntime.execBrowserAction(botId, { type: 'snapshot_dom' });
      if (!snap.ok) {
        const safeErr = this.scrubber.scrubText(snap.error ?? 'Failed to inspect browser origin.');
        this.auditLog?.append(
          'secret_fill_denied',
          { secretId, selector: cleanSelector, reason: safeErr },
          { botId },
        );
        throw new SecretVaultError('secret_origin_mismatch', safeErr);
      }
      currentUrlOrOrigin = snap.url;
    }

    // 3. Resolve secret in-memory with strict grant + exact origin verification
    let resolved;
    try {
      resolved = await this.vault.resolveForInternalUse(botId, secretId, currentUrlOrOrigin);
    } catch (err) {
      const safeReason =
        err instanceof SecretVaultError
          ? err.code
          : this.scrubber.scrubText(err instanceof Error ? err.message : String(err));
      this.auditLog?.append(
        'secret_fill_denied',
        { secretId, selector: cleanSelector, reason: safeReason },
        { botId },
      );
      throw err;
    }

    // Ensure the resolved secret value (including 1Password dynamic values) is registered for scrubbing
    this.scrubber.registerSecret(resolved.value);

    // 4. Inject blindly into the container browser DOM
    const result = await containerRuntime.execBrowserAction(botId, {
      type: 'fill_secret',
      selector: cleanSelector,
      secretId,
      resolvedValue: resolved.value,
    });

    if (!result.ok) {
      const safeErr = this.scrubber.scrubText(
        result.error ?? `Failed to fill secret into selector "${cleanSelector}".`,
      );
      this.auditLog?.append(
        'secret_fill_failed',
        { secretId, selector: cleanSelector, error: safeErr },
        { botId },
      );
      throw new SecretVaultError('internal_error', safeErr);
    }

    this.auditLog?.append(
      'secret_filled',
      {
        secretId,
        selector: cleanSelector,
        originDomain: resolved.metadata.originDomain,
      },
      { botId },
    );

    // 5. Return ONLY opaque confirmation — NEVER the secret value or DOM
    return {
      ok: true,
      filled: true,
      selector: cleanSelector,
      secretId,
    };
  }

  /**
   * Captures a masked screenshot from `containerRuntime`, ensuring password inputs
   * and secret-filled selectors are masked and any returned metadata is scrubbed.
   */
  public async captureMaskedScreenshot(
    botId: string,
    containerRuntime: IContainerRuntime,
    extraMaskSelectors: string[] = [],
  ): Promise<ActionResult> {
    const maskSelectors = [
      'input[type="password"]',
      '[data-sanctum-secret-filled="true"]',
      ...extraMaskSelectors,
    ];
    const result = await containerRuntime.execBrowserAction(botId, {
      type: 'screenshot',
      maskSelectors,
    });
    return scrubActionResult(result, this.scrubber);
  }
}
