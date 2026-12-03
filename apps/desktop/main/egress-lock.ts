import type { Session } from 'electron';

export interface BlockedRequestEntry {
  readonly url: string;
  readonly resourceType: string;
  readonly timestamp: string;
}

export interface EgressStats {
  readonly blockedCount: number;
  readonly allowedCount: number;
  readonly blockedUrls: readonly BlockedRequestEntry[];
}

/**
 * Deny-by-default Electron webRequest URL policy.
 * Allows ONLY local file://, devtools://, and loopback 127.0.0.1 / localhost HTTP/WS.
 */
export function isAllowedElectronUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'file:' || parsed.protocol === 'devtools:') {
      return true;
    }
    if (
      parsed.protocol === 'http:' ||
      parsed.protocol === 'ws:'
    ) {
      const host = parsed.hostname.toLowerCase();
      return host === '127.0.0.1' || host === 'localhost';
    }
    return false;
  } catch {
    return false;
  }
}

export class ElectronEgressLock {
  private allowedCount = 0;
  private readonly blocked: BlockedRequestEntry[] = [];

  public install(targetSession: Session): void {
    targetSession.webRequest.onBeforeRequest((details, callback) => {
      if (isAllowedElectronUrl(details.url)) {
        this.allowedCount += 1;
        callback({ cancel: false });
        return;
      }

      this.blocked.push({
        url: details.url,
        resourceType: details.resourceType,
        timestamp: new Date().toISOString(),
      });
      callback({ cancel: true });
    });
  }

  public getStats(): EgressStats {
    return {
      blockedCount: this.blocked.length,
      allowedCount: this.allowedCount,
      blockedUrls: [...this.blocked],
    };
  }
}
