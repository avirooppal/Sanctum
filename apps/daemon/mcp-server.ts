import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { assertLoopbackUrl } from '@sanctum/core/providers';

export const DEFAULT_MCP_DISCOVERY_PORTS = [8799, 18799, 28799] as const;

export interface SanctumMcpServerOptions {
  readonly baseUrl?: string;
  readonly token?: string;
  readonly dataDir?: string;
  readonly fetchFn?: typeof fetch;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface McpToolDef {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

const MCP_TOOLS: readonly McpToolDef[] = [
  {
    name: 'get_system_health',
    description: 'Check Sanctum daemon health, protocol version, and offline status.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_bots',
    description: 'List configured Sanctum bots and their current status and model.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_rooms',
    description: 'List multi-bot rooms and their participant bot IDs.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_available_models',
    description: 'List models reported by configured local runtimes.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_thread_messages',
    description: 'Read bounded transcript messages for a bot thread or room (max 200).',
    inputSchema: {
      type: 'object',
      required: ['threadId'],
      properties: {
        threadId: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'search_messages',
    description: 'Search local Sanctum transcripts using FTS5 (max 100 hits).',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string' },
        sender: { type: 'string', enum: ['all', 'user'] },
        botId: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'send_bot_message',
    description: 'Send a prompt message to a bot thread.',
    inputSchema: {
      type: 'object',
      required: ['threadId', 'contentMd'],
      properties: {
        threadId: { type: 'string' },
        contentMd: { type: 'string' },
        idempotencyKey: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'send_room_message',
    description: 'Send a message to a multi-bot room thread.',
    inputSchema: {
      type: 'object',
      required: ['roomId', 'contentMd'],
      properties: {
        roomId: { type: 'string' },
        contentMd: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'interrupt_all_runs',
    description: 'Emergency stop all active runs (requires paired session or daemon token).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

function resolveDefaultDataDir(): string {
  if (process.env.SANCTUM_DATA_DIR) {
    return path.resolve(process.env.SANCTUM_DATA_DIR);
  }
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, '.sanctum');
}

function readRuntimeJson(dataDir: string): { httpUrl?: string; bearerToken?: string } | null {
  try {
    const file = path.join(dataDir, 'runtime.json');
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      httpUrl?: unknown;
      bearerToken?: unknown;
    };
    return {
      httpUrl: typeof raw.httpUrl === 'string' ? raw.httpUrl : undefined,
      bearerToken: typeof raw.bearerToken === 'string' ? raw.bearerToken : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Stdio JSON-RPC 2.0 MCP server exposing Sanctum coordination tools (`sanctum mcp`).
 * Strictly loopback-only (`127.0.0.1`); rejects non-loopback targets and withholds
 * approvals, vault secrets, and destructive mutations.
 */
export class SanctumMcpServer {
  private readonly explicitUrl?: string;
  private readonly explicitToken?: string;
  private readonly dataDir: string;
  private readonly fetchFn: typeof fetch;
  private resolvedEndpoint: { url: string; token?: string } | null = null;

  constructor(options: SanctumMcpServerOptions = {}) {
    if (options.baseUrl) {
      assertLoopbackUrl(options.baseUrl);
      this.explicitUrl = options.baseUrl.replace(/\/+$/, '');
    }
    this.explicitToken = options.token;
    this.dataDir = options.dataDir ?? resolveDefaultDataDir();
    this.fetchFn = options.fetchFn ?? fetch;
  }

  public async resolveDaemonEndpoint(): Promise<{ url: string; token?: string }> {
    if (this.resolvedEndpoint) return this.resolvedEndpoint;

    if (this.explicitUrl) {
      assertLoopbackUrl(this.explicitUrl);
      this.resolvedEndpoint = { url: this.explicitUrl, token: this.explicitToken };
      return this.resolvedEndpoint;
    }

    const envUrl = process.env.SANCTUM_URL?.trim();
    if (envUrl) {
      assertLoopbackUrl(envUrl);
      this.resolvedEndpoint = {
        url: envUrl.replace(/\/+$/, ''),
        token: this.explicitToken ?? process.env.SANCTUM_TOKEN,
      };
      return this.resolvedEndpoint;
    }

    const envPort = process.env.SANCTUM_PORT?.trim();
    if (envPort) {
      const port = Number(envPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid SANCTUM_PORT: ${envPort}`);
      }
      this.resolvedEndpoint = {
        url: `http://127.0.0.1:${port}`,
        token: this.explicitToken ?? process.env.SANCTUM_TOKEN,
      };
      return this.resolvedEndpoint;
    }

    const runtime = readRuntimeJson(this.dataDir);
    if (runtime?.httpUrl) {
      assertLoopbackUrl(runtime.httpUrl);
      this.resolvedEndpoint = {
        url: runtime.httpUrl.replace(/\/+$/, ''),
        token: this.explicitToken ?? process.env.SANCTUM_TOKEN ?? runtime.bearerToken,
      };
      return this.resolvedEndpoint;
    }

    // Probe standard local ports without sending any token
    for (const port of DEFAULT_MCP_DISCOVERY_PORTS) {
      const candidate = `http://127.0.0.1:${port}`;
      try {
        const res = await this.fetchFn(`${candidate}/v1/health`, { method: 'GET' });
        if (res.ok) {
          const data = (await res.json()) as { app?: string };
          if (data.app === 'sanctum') {
            this.resolvedEndpoint = { url: candidate, token: this.explicitToken };
            return this.resolvedEndpoint;
          }
        }
      } catch {
        // Continue probing
      }
    }

    throw new Error(
      'Could not discover a running Sanctum daemon. Start Sanctum or set SANCTUM_PORT / SANCTUM_URL.',
    );
  }

  private async requestDaemon(
    method: 'GET' | 'POST',
    pathname: string,
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    const endpoint = await this.resolveDaemonEndpoint();
    assertLoopbackUrl(endpoint.url);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (endpoint.token) {
      headers.authorization = `Bearer ${endpoint.token}`;
    }
    const res = await this.fetchFn(`${endpoint.url}${pathname}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let parsed: unknown = {};
    try {
      parsed = text ? (JSON.parse(text) as unknown) : {};
    } catch {
      parsed = { raw: text };
    }
    if (!res.ok) {
      throw new Error(`Daemon ${method} ${pathname} failed (${res.status}): ${JSON.stringify(parsed)}`);
    }
    return parsed;
  }

  public async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case 'get_system_health':
        return this.requestDaemon('GET', '/v1/health');
      case 'list_bots':
        return this.requestDaemon('GET', '/v1/bots');
      case 'list_rooms':
        return this.requestDaemon('GET', '/v1/rooms');
      case 'list_available_models':
        return this.requestDaemon('GET', '/v1/models');
      case 'get_thread_messages': {
        const threadId = typeof args.threadId === 'string' ? args.threadId.trim() : '';
        if (!threadId) throw new Error('threadId is required.');
        const limit =
          typeof args.limit === 'number' && Number.isInteger(args.limit)
            ? Math.max(1, Math.min(200, args.limit))
            : 50;
        const data = (await this.requestDaemon(
          'GET',
          `/v1/threads/${encodeURIComponent(threadId)}/messages`,
        )) as { messages?: unknown[] };
        const messages = Array.isArray(data.messages) ? data.messages.slice(-limit) : [];
        return { threadId, messages };
      }
      case 'search_messages': {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (!query) throw new Error('query is required.');
        const limit =
          typeof args.limit === 'number' && Number.isInteger(args.limit)
            ? Math.max(1, Math.min(100, args.limit))
            : 50;
        const params = new URLSearchParams({ q: query, limit: String(limit) });
        if (args.sender === 'user' || args.sender === 'all') {
          params.set('sender', args.sender);
        }
        if (typeof args.botId === 'string' && args.botId.trim()) {
          params.set('botId', args.botId.trim());
        }
        return this.requestDaemon('GET', `/v1/search?${params.toString()}`);
      }
      case 'send_bot_message': {
        const threadId = typeof args.threadId === 'string' ? args.threadId.trim() : '';
        const contentMd = typeof args.contentMd === 'string' ? args.contentMd : '';
        if (!threadId || !contentMd.trim()) {
          throw new Error('threadId and contentMd are required.');
        }
        return this.requestDaemon(
          'POST',
          `/v1/threads/${encodeURIComponent(threadId)}/messages`,
          {
            contentMd,
            ...(typeof args.idempotencyKey === 'string'
              ? { idempotencyKey: args.idempotencyKey }
              : {}),
          },
        );
      }
      case 'send_room_message': {
        const roomId = typeof args.roomId === 'string' ? args.roomId.trim() : '';
        const contentMd = typeof args.contentMd === 'string' ? args.contentMd : '';
        if (!roomId || !contentMd.trim()) {
          throw new Error('roomId and contentMd are required.');
        }
        return this.requestDaemon('POST', `/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
          contentMd,
        });
      }
      case 'interrupt_all_runs':
        return this.requestDaemon('POST', '/v1/control/stop-all', {});
      default:
        throw new Error(`Unknown or restricted MCP tool: ${name}`);
    }
  }

  public async handleJsonRpcMessage(msg: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    if (msg.id === undefined) {
      // JSON-RPC notification (no response)
      return null;
    }

    try {
      switch (msg.method) {
        case 'initialize':
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'sanctum-mcp', version: '0.1.0' },
            },
          };
        case 'ping':
          return { jsonrpc: '2.0', id: msg.id, result: {} };
        case 'tools/list':
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: { tools: MCP_TOOLS },
          };
        case 'tools/call': {
          const params = msg.params ?? {};
          const toolName = typeof params.name === 'string' ? params.name : '';
          const args =
            params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
              ? (params.arguments as Record<string, unknown>)
              : {};
          const result = await this.callTool(toolName, args);
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            },
          };
        }
        default:
          return {
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: `Method not found: ${msg.method}` },
          };
      }
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: -32000,
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  public startStdio(): void {
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      void (async () => {
        try {
          const parsed = JSON.parse(trimmed) as JsonRpcRequest;
          const resp = await this.handleJsonRpcMessage(parsed);
          if (resp) {
            process.stdout.write(`${JSON.stringify(resp)}\n`);
          }
        } catch (err) {
          const errResp: JsonRpcResponse = {
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32700,
              message: err instanceof Error ? err.message : 'Parse error',
            },
          };
          process.stdout.write(`${JSON.stringify(errResp)}\n`);
        }
      })();
    });
  }
}
