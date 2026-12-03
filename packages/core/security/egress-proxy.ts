import http from 'node:http';
import net from 'node:net';
import {
  validateConnectTarget,
  validateEgressUrl,
  type BrowserPolicyConfig,
} from './browser-policy.js';
import { EgressLedger, type EgressAction } from './egress-ledger.js';

export type UpstreamDialer = (ip: string, port: number) => net.Socket;

export interface EgressProxyOptions {
  /** Port to bind on 127.0.0.1. Defaults to 0 (ephemeral port). */
  port?: number;
  /** Path to append-only egress_ledger.jsonl. */
  ledgerPath?: string;
  /** Pre-constructed EgressLedger instance (takes precedence over ledgerPath). */
  ledger?: EgressLedger;
  /** Initial BrowserPolicyConfig (SSRF, allowlist, customResolver, etc.). */
  policy?: Partial<BrowserPolicyConfig>;
  /** Initial global Offline Mode kill-switch state. */
  offlineMode?: boolean;
  /** Default botId when request does not supply one via proxy auth/header. */
  defaultBotId?: string;
  /** Injectable socket dialer for deterministic offline tests (pins resolved IP). */
  upstreamDialer?: UpstreamDialer;
}

export interface EgressProxyAddress {
  host: '127.0.0.1';
  port: number;
  url: string;
}

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'x-sanctum-bot-id',
]);

function extractBotId(
  headers: http.IncomingHttpHeaders,
  fallback: string,
): string {
  const headerBotId = headers['x-sanctum-bot-id'];
  if (typeof headerBotId === 'string' && headerBotId.trim()) {
    return headerBotId.trim();
  }

  const proxyAuth = headers['proxy-authorization'];
  if (typeof proxyAuth === 'string' && proxyAuth.toLowerCase().startsWith('basic ')) {
    try {
      const decoded = Buffer.from(proxyAuth.slice(6).trim(), 'base64').toString('utf8');
      const colonIdx = decoded.indexOf(':');
      const user = colonIdx === -1 ? decoded : decoded.slice(0, colonIdx);
      if (user.trim()) {
        return user.trim();
      }
    } catch {
      // Ignore malformed Basic auth
    }
  }

  return fallback;
}

function parseConnectAuthority(rawAuthority: string): { host: string; port: number } | null {
  const authority = rawAuthority.trim();
  if (!authority) return null;

  // IPv6 bracketed form: [::1]:443
  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']');
    if (closeIdx === -1) return null;
    const host = authority.slice(1, closeIdx);
    const portStr = authority.slice(closeIdx + 1);
    if (!portStr.startsWith(':')) return null;
    const port = parseInt(portStr.slice(1), 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port };
  }

  const lastColon = authority.lastIndexOf(':');
  if (lastColon === -1) return null;
  const host = authority.slice(0, lastColon);
  const port = parseInt(authority.slice(lastColon + 1), 10);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

/**
 * Host local HTTP + HTTPS CONNECT Egress Proxy bound strictly to 127.0.0.1.
 * Enforces browser-policy.ts (SSRF, private IPs, DNS rebinding, redirect re-validation),
 * global Offline Mode kill-switch, and logs every decision to redacted egress_ledger.jsonl.
 */
export class EgressProxy {
  private readonly requestedPort: number;
  private readonly ledger?: EgressLedger;
  private readonly defaultBotId: string;
  private readonly upstreamDialer: UpstreamDialer;
  private policy: BrowserPolicyConfig;
  private server: http.Server | null = null;
  private boundAddress: EgressProxyAddress | null = null;
  private readonly activeSockets = new Set<net.Socket>();

  constructor(options: EgressProxyOptions = {}) {
    this.requestedPort = options.port ?? 0;
    this.ledger =
      options.ledger ??
      (options.ledgerPath ? new EgressLedger(options.ledgerPath) : undefined);
    this.defaultBotId = options.defaultBotId ?? 'unknown';
    this.upstreamDialer =
      options.upstreamDialer ?? ((ip, port) => net.connect({ host: ip, port }));
    this.policy = {
      ...options.policy,
      offlineMode: options.offlineMode ?? options.policy?.offlineMode ?? false,
    };
  }

  public setOfflineMode(offline: boolean): void {
    this.policy = { ...this.policy, offlineMode: offline };
    if (offline) {
      // Immediately sever active tunneled sockets on Offline kill-switch
      for (const sock of this.activeSockets) {
        sock.destroy();
      }
      this.activeSockets.clear();
    }
  }

  public isOfflineMode(): boolean {
    return Boolean(this.policy.offlineMode);
  }

  public updatePolicy(partial: Partial<BrowserPolicyConfig>): void {
    this.policy = { ...this.policy, ...partial };
  }

  public getAddress(): EgressProxyAddress | null {
    return this.boundAddress ? { ...this.boundAddress } : null;
  }

  public async start(): Promise<EgressProxyAddress> {
    if (this.server && this.boundAddress) {
      return { ...this.boundAddress };
    }

    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    server.on('connect', (req, clientSocket, head) => {
      void this.handleConnectRequest(req, clientSocket as net.Socket, head);
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.requestedPort, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });

    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new Error('Failed to bind EgressProxy on 127.0.0.1');
    }

    this.server = server;
    this.boundAddress = {
      host: '127.0.0.1',
      port: addr.port,
      url: `http://127.0.0.1:${addr.port}`,
    };

    return { ...this.boundAddress };
  }

  public async stop(): Promise<void> {
    for (const sock of this.activeSockets) {
      sock.destroy();
    }
    this.activeSockets.clear();

    const server = this.server;
    this.server = null;
    this.boundAddress = null;

    if (!server) return;

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private recordLedger(
    botId: string,
    domain: string,
    action: EgressAction,
    allowed: boolean,
    reason?: string,
  ): void {
    if (!this.ledger) return;
    this.ledger.record({ botId, domain, action, allowed, reason });
  }

  private sendBlockedResponse(
    res: http.ServerResponse,
    code: string,
    reason: string,
  ): void {
    if (res.headersSent) {
      res.end();
      return;
    }
    res.writeHead(403, {
      'Content-Type': 'application/json',
      'X-Sanctum-Egress-Blocked': code,
    });
    res.end(JSON.stringify({ ok: false, error: code, reason }));
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const botId = extractBotId(req.headers, this.defaultBotId);
    const rawTarget = req.url ?? '';

    let targetUrl = rawTarget;
    if (!rawTarget.includes('://') && req.headers.host) {
      targetUrl = `http://${req.headers.host}${rawTarget.startsWith('/') ? rawTarget : `/${rawTarget}`}`;
    }

    const validation = await validateEgressUrl(targetUrl, this.policy);
    if (!validation.allowed || !validation.normalizedUrl) {
      this.recordLedger(
        botId,
        validation.domain ?? targetUrl,
        'http',
        false,
        validation.reason ?? validation.code ?? 'blocked',
      );
      this.sendBlockedResponse(
        res,
        validation.code ?? 'EGRESS_BLOCKED',
        validation.reason ?? 'Request blocked by egress policy.',
      );
      return;
    }

    const parsed = new URL(validation.normalizedUrl);
    const pinnedIp = validation.resolvedIps?.[0];
    if (!pinnedIp) {
      this.recordLedger(botId, validation.domain ?? parsed.hostname, 'http', false, 'No resolved IP');
      this.sendBlockedResponse(res, 'DNS_RESOLUTION_FAILED', 'No resolved IP address available.');
      return;
    }

    this.recordLedger(botId, validation.domain ?? parsed.hostname, 'http', true);

    const upstreamPort = parsed.port
      ? parseInt(parsed.port, 10)
      : parsed.protocol === 'https:'
        ? 443
        : 80;

    // Strip hop-by-hop & proxy auth headers before forwarding
    const forwardHeaders: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) continue;
      forwardHeaders[key] = value;
    }
    forwardHeaders.host = parsed.host;

    const dialer = this.upstreamDialer;
    const clientSocket = req.socket;
    this.activeSockets.add(clientSocket);
    const cleanupClientSocket = () => {
      this.activeSockets.delete(clientSocket);
    };
    res.once('close', cleanupClientSocket);
    clientSocket.once('close', cleanupClientSocket);

    const upstreamReq = http.request(
      {
        host: parsed.hostname,
        port: upstreamPort,
        method: req.method ?? 'GET',
        path: `${parsed.pathname}${parsed.search}`,
        headers: forwardHeaders,
        createConnection: () => {
          const upstreamSocket = dialer(pinnedIp, upstreamPort);
          this.activeSockets.add(upstreamSocket);
          upstreamSocket.once('close', () => {
            this.activeSockets.delete(upstreamSocket);
          });
          return upstreamSocket;
        },
      },
      (upstreamRes) => {
        void this.handleUpstreamResponse(
          botId,
          validation.normalizedUrl!,
          upstreamRes,
          res,
        );
      },
    );

    upstreamReq.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: false,
            error: 'UPSTREAM_ERROR',
            reason: err.message,
          }),
        );
      } else {
        res.end();
      }
    });

    req.pipe(upstreamReq);
  }

  private async handleUpstreamResponse(
    botId: string,
    currentUrl: string,
    upstreamRes: http.IncomingMessage,
    clientRes: http.ServerResponse,
  ): Promise<void> {
    const statusCode = upstreamRes.statusCode ?? 200;
    const locationHeader = upstreamRes.headers.location;

    // Re-validate redirect targets (anti-SSRF & anti-DNS-rebinding across redirects)
    if (REDIRECT_STATUS_CODES.has(statusCode) && typeof locationHeader === 'string' && locationHeader.trim()) {
      let resolvedRedirectUrl: string;
      try {
        resolvedRedirectUrl = new URL(locationHeader.trim(), currentUrl).toString();
      } catch {
        upstreamRes.resume();
        this.recordLedger(botId, locationHeader, 'redirect', false, 'Malformed redirect URL');
        this.sendBlockedResponse(clientRes, 'HARD_BLOCKED_SCHEME', 'Malformed redirect URL.');
        return;
      }

      const redirectValidation = await validateEgressUrl(resolvedRedirectUrl, this.policy);
      if (!redirectValidation.allowed) {
        upstreamRes.resume();
        this.recordLedger(
          botId,
          redirectValidation.domain ?? resolvedRedirectUrl,
          'redirect',
          false,
          redirectValidation.reason ?? redirectValidation.code ?? 'redirect_blocked',
        );
        this.sendBlockedResponse(
          clientRes,
          redirectValidation.code ?? 'REDIRECT_BLOCKED',
          redirectValidation.reason ?? 'Redirect target blocked by egress policy.',
        );
        return;
      }

      this.recordLedger(
        botId,
        redirectValidation.domain ?? resolvedRedirectUrl,
        'redirect',
        true,
      );
    }

    clientRes.writeHead(statusCode, upstreamRes.headers);
    upstreamRes.pipe(clientRes);
  }

  private async handleConnectRequest(
    req: http.IncomingMessage,
    clientSocket: net.Socket,
    head: Buffer,
  ): Promise<void> {
    const botId = extractBotId(req.headers, this.defaultBotId);
    const parsedAuthority = parseConnectAuthority(req.url ?? '');

    if (!parsedAuthority) {
      this.recordLedger(botId, req.url ?? 'unknown', 'https_connect', false, 'Malformed CONNECT authority');
      clientSocket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    const validation = await validateConnectTarget(
      parsedAuthority.host,
      parsedAuthority.port,
      this.policy,
    );

    if (!validation.allowed || !validation.resolvedIps?.[0]) {
      this.recordLedger(
        botId,
        validation.domain ?? parsedAuthority.host,
        'https_connect',
        false,
        validation.reason ?? validation.code ?? 'blocked',
      );
      clientSocket.write(
        `HTTP/1.1 403 Forbidden\r\nX-Sanctum-Egress-Blocked: ${validation.code ?? 'EGRESS_BLOCKED'}\r\n\r\n`,
      );
      clientSocket.destroy();
      return;
    }

    this.recordLedger(botId, validation.domain ?? parsedAuthority.host, 'https_connect', true);

    const pinnedIp = validation.resolvedIps[0];
    const upstreamSocket = this.upstreamDialer(pinnedIp, parsedAuthority.port);

    this.activeSockets.add(clientSocket);
    this.activeSockets.add(upstreamSocket);

    const cleanup = () => {
      this.activeSockets.delete(clientSocket);
      this.activeSockets.delete(upstreamSocket);
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    };

    upstreamSocket.once('connect', () => {
      if (this.policy.offlineMode) {
        cleanup();
        return;
      }
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) {
        upstreamSocket.write(head);
      }
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });

    upstreamSocket.on('error', () => {
      if (!clientSocket.destroyed) {
        clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      }
      cleanup();
    });

    clientSocket.on('error', cleanup);
    clientSocket.on('close', cleanup);
    upstreamSocket.on('close', cleanup);
  }
}
