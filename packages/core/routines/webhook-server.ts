import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { RoutineEngine } from './routine-engine.js';

const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024; // 1 MiB

export interface WebhookServerAddress {
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly url: string;
}

function sendJson(res: ServerResponse, statusCode: number, body: Record<string, unknown>): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function extractBearerToken(req: IncomingMessage): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || typeof authHeader !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  return match ? match[1]! : null;
}

async function readJsonBody(
  req: IncomingMessage,
): Promise<{ ok: true; value: unknown } | { ok: false; status: 400 | 413; error: string }> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string, 'utf8');
    totalBytes += buf.length;
    if (totalBytes > MAX_WEBHOOK_BODY_BYTES) {
      return { ok: false, status: 413, error: 'Webhook payload exceeds 1 MiB limit.' };
    }
    chunks.push(buf);
  }

  if (totalBytes === 0) {
    return { ok: true, value: undefined };
  }

  const rawText = Buffer.concat(chunks).toString('utf8').trim();
  if (!rawText) {
    return { ok: true, value: undefined };
  }

  try {
    return { ok: true, value: JSON.parse(rawText) };
  } catch {
    return { ok: false, status: 400, error: 'Webhook body must be valid JSON.' };
  }
}

/**
 * Localhost-only HTTP webhook server for RoutineEngine (REQ-009).
 * Strictly binds to `127.0.0.1` and enforces per-routine Bearer token authentication.
 */
export class RoutineWebhookServer {
  private readonly engine: RoutineEngine;
  private server: Server | null = null;
  private address: WebhookServerAddress | null = null;

  constructor(engine: RoutineEngine) {
    this.engine = engine;
  }

  public getAddress(): WebhookServerAddress | null {
    return this.address;
  }

  public async start(port = 0): Promise<WebhookServerAddress> {
    if (this.server && this.address) {
      return this.address;
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });

    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new Error('Failed to resolve localhost webhook server address.');
    }

    this.server = server;
    this.address = {
      host: '127.0.0.1',
      port: addr.port,
      url: `http://127.0.0.1:${addr.port}`,
    };

    return this.address;
  }

  public async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.address = null;
    if (!server) return;

    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method_not_allowed', message: 'Only POST is supported.' });
        return;
      }

      const token = extractBearerToken(req);
      if (!token) {
        sendJson(res, 401, {
          error: 'unauthorized',
          message: 'Missing or invalid Authorization: Bearer <token> header.',
        });
        return;
      }

      const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const bodyResult = await readJsonBody(req);
      if (!bodyResult.ok) {
        sendJson(res, bodyResult.status, {
          error: bodyResult.status === 413 ? 'payload_too_large' : 'validation_error',
          message: bodyResult.error,
        });
        return;
      }

      const dispatch = await this.engine.handleWebhook(
        parsedUrl.pathname,
        token,
        bodyResult.value,
      );

      if (dispatch.status === 202) {
        sendJson(res, 202, {
          ok: true,
          routineRunId: dispatch.routineRun?.id ?? null,
          runId: dispatch.runHandle?.run.id ?? null,
        });
        return;
      }

      sendJson(res, dispatch.status, {
        error: dispatch.status === 401 ? 'unauthorized' : 'not_found',
        message: dispatch.error ?? 'Webhook rejected.',
      });
    } catch (err) {
      sendJson(res, 500, {
        error: 'internal_error',
        message: err instanceof Error ? err.message : 'Internal webhook server error.',
      });
    }
  }
}
