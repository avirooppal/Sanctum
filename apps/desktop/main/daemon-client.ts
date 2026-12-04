import http from 'node:http';
import type { ProtocolEvent } from '@sanctum/contracts';

export interface DaemonClientConfig {
  readonly httpUrl: string;
  readonly pipePath: string;
  readonly bearerToken: string;
}

export interface DaemonResponse<T = Record<string, unknown>> {
  readonly status: number;
  readonly ok: boolean;
  readonly data: T;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function assertLoopbackUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:') {
    throw new Error(`Daemon URL must use http:// loopback (got ${parsed.protocol}).`);
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Non-loopback daemon host rejected: ${parsed.hostname}`);
  }
  return parsed;
}

export class DaemonClient {
  private readonly httpBase: URL;
  private readonly pipePath: string;
  private readonly bearerToken: string;

  constructor(config: DaemonClientConfig) {
    this.httpBase = assertLoopbackUrl(config.httpUrl);
    this.pipePath = config.pipePath;
    this.bearerToken = config.bearerToken;
  }

  public getHttpUrl(): string {
    return this.httpBase.origin;
  }

  public getPipePath(): string {
    return this.pipePath;
  }

  /**
   * Trusted Channel: Windows Named Pipe (or Unix socket) for high-risk mutations
   * (approvals, autonomy elevation, Global Stop, bot creation/updates, offline toggle).
   */
  public pipeRequest<T = Record<string, unknown>>(
    method: string,
    urlPath: string,
    body?: unknown,
  ): Promise<DaemonResponse<T>> {
    return new Promise((resolve, reject) => {
      const payload = body !== undefined ? JSON.stringify(body) : undefined;
      const req = http.request(
        {
          socketPath: this.pipePath,
          path: urlPath,
          method,
          headers: payload
            ? {
                'content-type': 'application/json; charset=utf-8',
                'content-length': Buffer.byteLength(payload),
              }
            : {},
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            const status = res.statusCode ?? 0;
            let parsed: unknown = {};
            if (text.trim()) {
              try {
                parsed = JSON.parse(text);
              } catch {
                parsed = { raw: text };
              }
            }
            resolve({
              status,
              ok: status >= 200 && status < 300,
              data: parsed as T,
            });
          });
        },
      );
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  /**
   * Stream Channel: Loopback 127.0.0.1 HTTP with Bearer token.
   */
  public httpRequest<T = Record<string, unknown>>(
    method: string,
    urlPath: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<DaemonResponse<T>> {
    return new Promise((resolve, reject) => {
      const payload = body !== undefined ? JSON.stringify(body) : undefined;
      const headers: Record<string, string | number> = {
        authorization: `Bearer ${this.bearerToken}`,
        ...(extraHeaders ?? {}),
      };
      if (payload) {
        headers['content-type'] = 'application/json; charset=utf-8';
        headers['content-length'] = Buffer.byteLength(payload);
      }

      const req = http.request(
        {
          hostname: this.httpBase.hostname,
          port: Number(this.httpBase.port || 80),
          path: urlPath,
          method,
          headers,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            const status = res.statusCode ?? 0;
            let parsed: unknown = {};
            if (text.trim()) {
              try {
                parsed = JSON.parse(text);
              } catch {
                parsed = { raw: text };
              }
            }
            resolve({
              status,
              ok: status >= 200 && status < 300,
              data: parsed as T,
            });
          });
        },
      );
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  /**
   * Fetches raw binary bytes (e.g. local background images) over loopback HTTP with Bearer auth.
   */
  public httpBinaryRequest(
    urlPath: string,
  ): Promise<{ status: number; ok: boolean; mimeType: string; buffer: Buffer }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: this.httpBase.hostname,
          port: Number(this.httpBase.port || 80),
          path: urlPath,
          method: 'GET',
          headers: {
            authorization: `Bearer ${this.bearerToken}`,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
          res.on('end', () => {
            const status = res.statusCode ?? 0;
            const rawMime = typeof res.headers['content-type'] === 'string'
              ? res.headers['content-type']
              : 'application/octet-stream';
            const mimeType = rawMime.split(';')[0]?.trim() || 'application/octet-stream';
            resolve({
              status,
              ok: status >= 200 && status < 300,
              mimeType,
              buffer: Buffer.concat(chunks),
            });
          });
        },
      );
      req.on('error', reject);
      req.end();
    });
  }

  /**
   * Subscribes to thread SSE stream over loopback HTTP with Bearer auth.
   * Returns a teardown callback that closes the underlying HTTP stream.
   */
  public subscribeThreadEvents(
    threadId: string,
    afterSeq: number,
    onEvent: (event: ProtocolEvent) => void,
    onError?: (err: Error) => void,
  ): () => void {
    const safeAfter = Number.isFinite(afterSeq) && afterSeq >= 0 ? Math.floor(afterSeq) : 0;
    let closed = false;
    let buffer = '';

    const req = http.request(
      {
        hostname: this.httpBase.hostname,
        port: Number(this.httpBase.port || 80),
        path: `/v1/threads/${encodeURIComponent(threadId)}/events?after=${safeAfter}`,
        method: 'GET',
        headers: {
          authorization: `Bearer ${this.bearerToken}`,
          accept: 'text/event-stream',
        },
      },
      (res) => {
        if ((res.statusCode ?? 0) !== 200) {
          onError?.(new Error(`SSE stream failed with HTTP ${res.statusCode ?? 0}`));
          res.resume();
          return;
        }
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          if (closed) return;
          buffer += chunk;
          let boundary = buffer.indexOf('\n\n');
          while (boundary !== -1) {
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const dataLines = frame
              .split('\n')
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trim());
            if (dataLines.length > 0) {
              try {
                const parsed = JSON.parse(dataLines.join('\n')) as ProtocolEvent;
                onEvent(parsed);
              } catch {
                // ignore malformed SSE frame
              }
            }
            boundary = buffer.indexOf('\n\n');
          }
        });
        res.on('error', (err) => {
          if (!closed) onError?.(err);
        });
      },
    );

    req.on('error', (err) => {
      if (!closed) onError?.(err);
    });
    req.end();

    return () => {
      closed = true;
      try {
        req.destroy();
      } catch {
        // ignore
      }
    };
  }
}
