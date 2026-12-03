import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  AutonomyLevelSchema,
  MemoryCategorySchema,
  MemoryProvenanceSchema,
  PROTOCOL_VERSION,
  ProviderIdSchema,
  type ErrorCode,
  type ProtocolEvent,
} from '@sanctum/contracts';
import type { AgentHarness } from '@sanctum/core/harness';
import { StorageError } from '@sanctum/core/storage';

export type RequestChannel = 'trusted_pipe' | 'http_stream';

export interface DaemonServerOptions {
  readonly harness: AgentHarness;
  readonly httpPort?: number;
  readonly pipePath?: string;
  readonly bearerToken?: string;
}

export interface DaemonServerAddress {
  readonly httpPort: number;
  readonly httpUrl: string;
  readonly pipePath: string;
  readonly bearerToken: string;
}

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function isAllowedLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const endBracket = trimmed.indexOf(']');
    if (endBracket === -1) return false;
    const hostPart = trimmed.slice(0, endBracket + 1);
    return ALLOWED_LOOPBACK_HOSTS.has(hostPart);
  }
  const hostPart = trimmed.split(':', 1)[0] ?? '';
  return ALLOWED_LOOPBACK_HOSTS.has(hostPart);
}

function isAllowedLoopbackOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return true; // Non-browser clients omit Origin
  try {
    const parsed = new URL(originHeader);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  const maxBytes = 2 * 1024 * 1024; // 2 MiB body cap

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new StorageError('validation_error', 'Request body exceeds 2 MiB limit.');
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new StorageError('validation_error', 'Malformed JSON request body.');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new StorageError('validation_error', 'Request body must be a JSON object.');
  }
  return parsed as Record<string, unknown>;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendError(
  res: http.ServerResponse,
  status: number,
  code: ErrorCode,
  message: string,
  details?: Record<string, unknown>,
): void {
  sendJson(res, status, {
    code,
    message,
    ...(details ? { details } : {}),
  });
}

function defaultPipePath(): string {
  const suffix = crypto.randomBytes(6).toString('hex');
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\sanctum-desktop-${process.pid}-${suffix}`;
  }
  return path.join(os.tmpdir(), `sanctum-desktop-${process.pid}-${suffix}.sock`);
}

function requireTrustedChannel(
  channel: RequestChannel,
  res: http.ServerResponse,
  action: string,
): boolean {
  if (channel === 'trusted_pipe') return true;
  sendError(
    res,
    403,
    'trusted_channel_required',
    `Action "${action}" requires the trusted Named Pipe channel.`,
  );
  return false;
}

/**
 * Sanctum Desktop Protocol v1 Daemon Server.
 * Exposes:
 *  - Trusted Channel: User-ACL Windows Named Pipe (approvals, autonomy elevation, stop-all, secrets, offline toggle)
 *  - Stream Channel:  Loopback `127.0.0.1:<port>` HTTP + SSE with Bearer auth and strict Host/Origin checks
 */
export class DaemonServer {
  private readonly harness: AgentHarness;
  private readonly requestedHttpPort: number;
  private readonly pipePath: string;
  private readonly bearerToken: string;

  private httpServer: http.Server | null = null;
  private pipeServer: http.Server | null = null;
  private boundHttpPort = 0;
  private readonly sseResponses = new Set<http.ServerResponse>();

  constructor(options: DaemonServerOptions) {
    this.harness = options.harness;
    this.requestedHttpPort = options.httpPort ?? 0;
    this.pipePath = options.pipePath ?? defaultPipePath();
    this.bearerToken = options.bearerToken ?? crypto.randomBytes(32).toString('hex');
  }

  public async start(): Promise<DaemonServerAddress> {
    if (this.httpServer || this.pipeServer) {
      return {
        httpPort: this.boundHttpPort,
        httpUrl: `http://127.0.0.1:${this.boundHttpPort}`,
        pipePath: this.pipePath,
        bearerToken: this.bearerToken,
      };
    }

    // On Unix, clean up stale socket file if it exists
    if (process.platform !== 'win32' && fs.existsSync(this.pipePath)) {
      fs.unlinkSync(this.pipePath);
    }

    this.httpServer = http.createServer((req, res) => {
      void this.handleRequest(req, res, 'http_stream');
    });

    this.pipeServer = http.createServer((req, res) => {
      void this.handleRequest(req, res, 'trusted_pipe');
    });

    await new Promise<void>((resolve, reject) => {
      this.httpServer!.once('error', reject);
      this.httpServer!.listen(this.requestedHttpPort, '127.0.0.1', () => {
        this.httpServer!.removeListener('error', reject);
        const addr = this.httpServer!.address() as AddressInfo;
        this.boundHttpPort = addr.port;
        resolve();
      });
    });

    await new Promise<void>((resolve, reject) => {
      this.pipeServer!.once('error', reject);
      this.pipeServer!.listen(this.pipePath, () => {
        this.pipeServer!.removeListener('error', reject);
        resolve();
      });
    });

    return {
      httpPort: this.boundHttpPort,
      httpUrl: `http://127.0.0.1:${this.boundHttpPort}`,
      pipePath: this.pipePath,
      bearerToken: this.bearerToken,
    };
  }

  public async stop(): Promise<void> {
    for (const res of this.sseResponses) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    this.sseResponses.clear();

    const closeServer = (srv: http.Server | null): Promise<void> =>
      srv
        ? new Promise((resolve) => {
            srv.close(() => resolve());
          })
        : Promise.resolve();

    await Promise.all([closeServer(this.httpServer), closeServer(this.pipeServer)]);
    this.httpServer = null;
    this.pipeServer = null;

    if (process.platform !== 'win32' && fs.existsSync(this.pipePath)) {
      try {
        fs.unlinkSync(this.pipePath);
      } catch {
        // ignore
      }
    }
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    channel: RequestChannel,
  ): Promise<void> {
    try {
      // 1. Stream-channel security checks (Host, Origin, Bearer)
      if (channel === 'http_stream') {
        if (!isAllowedLoopbackHostHeader(req.headers.host)) {
          sendError(res, 403, 'forbidden', 'Non-loopback Host header rejected.');
          return;
        }
        if (!isAllowedLoopbackOrigin(req.headers.origin)) {
          sendError(res, 403, 'forbidden', 'Non-loopback Origin header rejected.');
          return;
        }
        const auth = req.headers.authorization ?? '';
        const expected = `Bearer ${this.bearerToken}`;
        if (!timingSafeStringEqual(auth, expected)) {
          sendError(res, 401, 'unauthorized', 'Valid Bearer token required.');
          return;
        }
      }

      const method = (req.method ?? 'GET').toUpperCase();
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;

      // --- Health ---
      if (method === 'GET' && pathname === '/v1/health') {
        sendJson(res, 200, {
          ok: true,
          protocolVersion: PROTOCOL_VERSION,
          channel,
          offlineMode: this.harness.isOfflineMode(),
        });
        return;
      }

      // --- Global Stop (Trusted Channel ONLY) ---
      if (method === 'POST' && pathname === '/v1/control/stop-all') {
        if (!requireTrustedChannel(channel, res, 'stop-all')) return;
        const result = await this.harness.stopAll('user_global_stop');
        sendJson(res, 200, {
          ok: true,
          reason: 'user_global_stop',
          ...result,
        });
        return;
      }

      // --- Offline Toggle (Trusted Channel ONLY) ---
      if (method === 'PUT' && pathname === '/v1/settings/offline') {
        if (!requireTrustedChannel(channel, res, 'settings.offline')) return;
        const body = await readJsonBody(req);
        if (typeof body.enabled !== 'boolean') {
          sendError(res, 400, 'validation_error', 'Field "enabled" (boolean) is required.');
          return;
        }
        this.harness.setOfflineMode(body.enabled);
        sendJson(res, 200, { ok: true, offlineMode: body.enabled });
        return;
      }

      // --- Reserved High-Risk Mutation Routes (Trusted Channel ONLY) ---
      if (
        (pathname.startsWith('/v1/secrets') ||
          pathname.startsWith('/v1/integrations') ||
          pathname.startsWith('/v1/routines')) &&
        (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE')
      ) {
        if (!requireTrustedChannel(channel, res, `${method} ${pathname}`)) return;
        sendError(res, 404, 'not_found', `Route ${method} ${pathname} not yet wired.`);
        return;
      }

      // --- Approvals Resolve (Trusted Channel ONLY) ---
      const approveMatch = pathname.match(/^\/v1\/approvals\/([^/]+)\/resolve$/);
      if (method === 'POST' && approveMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'approvals.resolve')) return;
        const approvalId = decodeURIComponent(approveMatch[1]);
        const body = await readJsonBody(req);
        const decision = body.decision;
        if (
          decision !== 'approved' &&
          decision !== 'edited_approved' &&
          decision !== 'denied' &&
          decision !== 'expired'
        ) {
          sendError(
            res,
            400,
            'validation_error',
            'Field "decision" must be approved | edited_approved | denied | expired.',
          );
          return;
        }
        const editedArgs =
          body.editedArgs && typeof body.editedArgs === 'object' && !Array.isArray(body.editedArgs)
            ? (body.editedArgs as Record<string, unknown>)
            : undefined;
        const resolved = await this.harness.resolveApproval(approvalId, decision, editedArgs);
        sendJson(res, 200, { approval: resolved });
        return;
      }

      // --- Bots CRUD ---
      if (method === 'GET' && pathname === '/v1/bots') {
        sendJson(res, 200, { bots: this.harness.listBots() });
        return;
      }

      if (method === 'POST' && pathname === '/v1/bots') {
        const body = await readJsonBody(req);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const job = typeof body.job === 'string' ? body.job : '';
        const instructions = typeof body.instructions === 'string' ? body.instructions : '';
        const providerParsed = ProviderIdSchema.safeParse(body.providerId);
        const modelId = typeof body.modelId === 'string' ? body.modelId.trim() : '';
        const autonomyParsed =
          body.autonomyLevel !== undefined
            ? AutonomyLevelSchema.safeParse(body.autonomyLevel)
            : { success: true as const, data: 'auto_read_only' as const };

        if (!name || !providerParsed.success || !modelId || !autonomyParsed.success) {
          sendError(
            res,
            400,
            'validation_error',
            'Valid name, providerId, modelId, and autonomyLevel are required.',
          );
          return;
        }

        // Elevating autonomy beyond default or enabling allowSendAsUser requires trusted pipe
        const wantsElevated =
          autonomyParsed.data === 'auto_safe' ||
          autonomyParsed.data === 'full_access' ||
          body.allowSendAsUser === true;
        if (wantsElevated && !requireTrustedChannel(channel, res, 'bots.create.elevated')) {
          return;
        }

        const bot = this.harness.createBot({
          name,
          job,
          instructions,
          avatar: typeof body.avatar === 'string' ? body.avatar : null,
          providerId: providerParsed.data,
          modelId,
          autonomyLevel: autonomyParsed.data,
          allowSendAsUser: body.allowSendAsUser === true,
          computerEnabled: body.computerEnabled !== false,
        });
        sendJson(res, 201, { bot });
        return;
      }

      const botIdMatch = pathname.match(/^\/v1\/bots\/([^/]+)$/);
      if (botIdMatch?.[1]) {
        const botId = decodeURIComponent(botIdMatch[1]);
        if (method === 'GET') {
          const bot = this.harness.getBot(botId);
          if (!bot) {
            sendError(res, 404, 'not_found', `Bot ${botId} not found.`);
            return;
          }
          sendJson(res, 200, { bot });
          return;
        }

        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          if (body.autonomyLevel !== undefined || body.allowSendAsUser !== undefined) {
            if (!requireTrustedChannel(channel, res, 'bots.update.permissions')) return;
          }
          const autonomy =
            body.autonomyLevel !== undefined
              ? AutonomyLevelSchema.parse(body.autonomyLevel)
              : undefined;
          const providerId =
            body.providerId !== undefined ? ProviderIdSchema.parse(body.providerId) : undefined;

          const updated = this.harness.updateBot(botId, {
            ...(typeof body.name === 'string' ? { name: body.name } : {}),
            ...(typeof body.job === 'string' ? { job: body.job } : {}),
            ...(typeof body.instructions === 'string' ? { instructions: body.instructions } : {}),
            ...(providerId ? { providerId } : {}),
            ...(typeof body.modelId === 'string' ? { modelId: body.modelId } : {}),
            ...(autonomy ? { autonomyLevel: autonomy } : {}),
            ...(typeof body.allowSendAsUser === 'boolean'
              ? { allowSendAsUser: body.allowSendAsUser }
              : {}),
            ...(typeof body.computerEnabled === 'boolean'
              ? { computerEnabled: body.computerEnabled }
              : {}),
          });
          if (!updated) {
            sendError(res, 404, 'not_found', `Bot ${botId} not found.`);
            return;
          }
          sendJson(res, 200, { bot: updated });
          return;
        }

        if (method === 'DELETE') {
          const deleted = this.harness.deleteBot(botId);
          if (!deleted) {
            sendError(res, 404, 'not_found', `Bot ${botId} not found.`);
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      // --- Bot Model Switch ---
      const switchModelMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/switch-model$/);
      if (method === 'POST' && switchModelMatch?.[1]) {
        const botId = decodeURIComponent(switchModelMatch[1]);
        const body = await readJsonBody(req);
        const providerParsed = ProviderIdSchema.safeParse(body.providerId);
        const modelId = typeof body.modelId === 'string' ? body.modelId.trim() : '';
        if (!providerParsed.success || !modelId) {
          sendError(res, 400, 'validation_error', 'Valid providerId and modelId are required.');
          return;
        }
        const updated = this.harness.switchBotModel(botId, providerParsed.data, modelId);
        if (!updated) {
          sendError(res, 404, 'not_found', `Bot ${botId} not found.`);
          return;
        }
        sendJson(res, 200, { bot: updated });
        return;
      }

      // --- Bot Memories CRUD ---
      const botMemMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/memories$/);
      if (botMemMatch?.[1]) {
        const botId = decodeURIComponent(botMemMatch[1]);
        if (method === 'GET') {
          sendJson(res, 200, { memories: this.harness.listMemories(botId) });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const category = MemoryCategorySchema.parse(body.category ?? 'fact');
          const provenance = MemoryProvenanceSchema.parse(body.provenance ?? 'user');
          const content = typeof body.content === 'string' ? body.content : '';
          const memory = this.harness.createMemory({
            botId,
            category,
            content,
            pinned: body.pinned === true,
            provenance,
          });
          sendJson(res, 201, { memory });
          return;
        }
      }

      const memItemMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/memories\/([^/]+)$/);
      if (memItemMatch?.[2]) {
        const memId = decodeURIComponent(memItemMatch[2]);
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const updated = this.harness.updateMemory(memId, {
            ...(body.category !== undefined
              ? { category: MemoryCategorySchema.parse(body.category) }
              : {}),
            ...(typeof body.content === 'string' ? { content: body.content } : {}),
            ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}),
          });
          if (!updated) {
            sendError(res, 404, 'not_found', `Memory ${memId} not found.`);
            return;
          }
          sendJson(res, 200, { memory: updated });
          return;
        }
        if (method === 'DELETE') {
          const ok = this.harness.deleteMemory(memId);
          if (!ok) {
            sendError(res, 404, 'not_found', `Memory ${memId} not found.`);
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      // --- Bot Activity, Usage & Pending Approvals ---
      const activityMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/activity$/);
      if (method === 'GET' && activityMatch?.[1]) {
        const botId = decodeURIComponent(activityMatch[1]);
        const limit = Number(url.searchParams.get('limit') ?? '100');
        sendJson(res, 200, {
          events: this.harness.listActivityEvents(botId, Number.isFinite(limit) ? limit : 100),
        });
        return;
      }

      const usageMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/usage$/);
      if (method === 'GET' && usageMatch?.[1]) {
        const botId = decodeURIComponent(usageMatch[1]);
        sendJson(res, 200, { usage: this.harness.listUsageDaily(botId) });
        return;
      }

      const botApprovalsMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/approvals$/);
      if (method === 'GET' && botApprovalsMatch?.[1]) {
        const botId = decodeURIComponent(botApprovalsMatch[1]);
        sendJson(res, 200, { approvals: this.harness.listPendingApprovals(botId) });
        return;
      }

      // --- Threads & Messages ---
      if (method === 'GET' && pathname === '/v1/threads') {
        const botId = url.searchParams.get('botId') ?? undefined;
        sendJson(res, 200, { threads: this.harness.listThreads(botId) });
        return;
      }

      if (method === 'POST' && pathname === '/v1/threads') {
        const body = await readJsonBody(req);
        const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : 'New Chat';
        const primaryBotId = typeof body.primaryBotId === 'string' ? body.primaryBotId : null;
        const thread = this.harness.createThread({
          kind: body.kind === 'room' ? 'room' : 'direct',
          title,
          primaryBotId,
        });
        sendJson(res, 201, { thread });
        return;
      }

      const threadMsgsMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/messages$/);
      if (threadMsgsMatch?.[1]) {
        const threadId = decodeURIComponent(threadMsgsMatch[1]);
        if (method === 'GET') {
          const afterSeq = Number(url.searchParams.get('after') ?? '0');
          sendJson(res, 200, {
            messages: this.harness.listMessages(threadId, Number.isFinite(afterSeq) ? afterSeq : 0),
          });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const contentMd = typeof body.contentMd === 'string' ? body.contentMd : '';
          if (!contentMd.trim()) {
            sendError(res, 400, 'validation_error', 'Field "contentMd" is required.');
            return;
          }
          const headerKey = req.headers['idempotency-key'];
          const idempotencyKey =
            typeof body.idempotencyKey === 'string'
              ? body.idempotencyKey
              : typeof headerKey === 'string'
                ? headerKey
                : undefined;

          const { message, runHandle, deduplicated } = await this.harness.sendUserMessage(
            threadId,
            contentMd,
            { idempotencyKey },
          );
          sendJson(res, deduplicated ? 200 : 202, {
            message,
            run: runHandle.run,
            deduplicated,
          });
          return;
        }
      }

      // --- Thread SSE Stream (?after=<seq>) ---
      const threadEventsMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/events$/);
      if (method === 'GET' && threadEventsMatch?.[1]) {
        const threadId = decodeURIComponent(threadEventsMatch[1]);
        const afterSeq = Number(url.searchParams.get('after') ?? '0');
        const safeAfter = Number.isFinite(afterSeq) && afterSeq >= 0 ? afterSeq : 0;

        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        });
        this.sseResponses.add(res);

        const writeEvent = (ev: ProtocolEvent) => {
          if (res.writableEnded) return;
          res.write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
        };

        // Replay missed events
        const backlog = this.harness.getThreadEventsAfter(threadId, safeAfter);
        let lastSent = safeAfter;
        for (const ev of backlog) {
          lastSent = ev.seq;
          writeEvent(ev);
        }

        const unsubscribe = this.harness.addThreadEventListener(threadId, (ev) => {
          if (ev.seq <= lastSent) return;
          lastSent = ev.seq;
          writeEvent(ev);
        });

        req.on('close', () => {
          unsubscribe();
          this.sseResponses.delete(res);
        });
        return;
      }

      // --- Runs ---
      const runGetMatch = pathname.match(/^\/v1\/runs\/([^/]+)$/);
      if (method === 'GET' && runGetMatch?.[1]) {
        const run = this.harness.getRun(decodeURIComponent(runGetMatch[1]));
        if (!run) {
          sendError(res, 404, 'not_found', 'Run not found.');
          return;
        }
        sendJson(res, 200, { run });
        return;
      }

      const runStopMatch = pathname.match(/^\/v1\/runs\/([^/]+)\/stop$/);
      if (method === 'POST' && runStopMatch?.[1]) {
        const stopped = await this.harness.stopRun(decodeURIComponent(runStopMatch[1]));
        sendJson(res, 200, { ok: stopped });
        return;
      }

      sendError(res, 404, 'not_found', `Unknown route ${method} ${pathname}`);
    } catch (err) {
      if (err instanceof StorageError) {
        const status =
          err.code === 'not_found'
            ? 404
            : err.code === 'conflict' || err.code === 'memory_cap_exceeded'
              ? 409
              : 400;
        sendError(res, status, err.code, err.message);
        return;
      }
      sendError(
        res,
        500,
        'internal_error',
        err instanceof Error ? err.message : 'Internal server error',
      );
    }
  }
}
