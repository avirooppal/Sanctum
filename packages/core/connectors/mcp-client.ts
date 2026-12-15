import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import type Database from 'better-sqlite3';
import type { Integration } from '@sanctum/contracts';
import { StorageError, StorageRepositories } from '../storage/index.js';
import {
  validateEgressUrl,
  wrapUntrustedContent,
  type BrowserPolicyConfig,
} from '../security/index.js';

export interface McpStdioConfig {
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Record<string, string>;
  readonly cwd?: string;
}

export interface McpUrlConfig {
  readonly url: string;
  readonly headers?: Record<string, string>;
  readonly allowLoopback?: boolean;
}

export interface McpToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface McpCallResult {
  readonly content: string;
  readonly isError: boolean;
  readonly integrationId: string;
  readonly serverName: string;
  readonly toolName: string;
}

export interface RegisterMcpServerInput {
  readonly id?: string;
  readonly name: string;
  readonly kind: 'mcp_stdio' | 'mcp_url';
  readonly config: McpStdioConfig | McpUrlConfig;
  readonly secretId?: string | null;
  readonly enabled?: boolean;
}

export interface McpClientManagerOptions {
  readonly db: Database.Database;
  readonly fetchImpl?: typeof fetch;
  readonly egressConfig?: BrowserPolicyConfig;
  readonly isOfflineMode?: () => boolean;
  readonly callTimeoutMs?: number;
}

const SECRET_ENV_NAME_RE =
  /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|CREDENTIAL|AUTH|COOKIE|PRIVATE|PAT|BEARER)(?:$|_)/i;

/**
 * Strips potentially sensitive environment variables from `process.env` before
 * spawning an untrusted stdio MCP server process (`01-sanctum-audit.md` §1.3).
 */
export function stripSecretEnvVars(
  baseEnv: NodeJS.ProcessEnv,
  explicitEnv?: Record<string, string>,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (SECRET_ENV_NAME_RE.test(key)) continue;
    if (
      key.startsWith('AWS_') ||
      key.startsWith('OPENAI_') ||
      key.startsWith('ANTHROPIC_') ||
      key.startsWith('GITHUB_') ||
      key.startsWith('LINEAR_') ||
      key.startsWith('GMAIL_')
    ) {
      continue;
    }
    clean[key] = value;
  }
  if (explicitEnv) {
    for (const [key, value] of Object.entries(explicitEnv)) {
      clean[key] = value;
    }
  }
  return clean;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

function killProcessTree(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true }, () => {
      // ignore if already exited
    });
  } else {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // ignore
    }
  }
}

class StdioMcpConnection {
  private readonly config: McpStdioConfig;
  private readonly timeoutMs: number;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private nextId = 1;
  private initialized = false;
  private stderrTail = '';
  private readonly pending = new Map<
    number,
    {
      resolve: (val: unknown) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();

  constructor(config: McpStdioConfig, timeoutMs: number) {
    this.config = config;
    this.timeoutMs = timeoutMs;
  }

  private ensureStarted(): void {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return;
    }

    const env = stripSecretEnvVars(process.env, this.config.env);
    const rawArgs = [...(this.config.args ?? [])];
    const isWinCmdShim =
      process.platform === 'win32' &&
      (/\.(?:cmd|bat)$/i.test(this.config.command) ||
        /^(?:npx|npm|pnpm|yarn|bunx|tsx)$/i.test(this.config.command.trim()));

    const spawnCmd = isWinCmdShim ? (process.env.ComSpec || 'cmd.exe') : this.config.command;
    const spawnArgs = isWinCmdShim
      ? ['/d', '/s', '/c', this.config.command, ...rawArgs]
      : rawArgs;

    const child = spawn(spawnCmd, spawnArgs, {
      cwd: this.config.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.proc = child;
    this.initialized = false;
    this.stderrTail = '';

    child.stderr.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      this.stderrTail = `${this.stderrTail}${text}`.slice(-800);
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl = rl;

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: JsonRpcResponse;
      try {
        msg = JSON.parse(trimmed) as JsonRpcResponse;
      } catch {
        return;
      }
      if (typeof msg.id !== 'number') return;
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.error) {
        waiter.reject(new Error(`MCP error ${msg.error.code ?? -1}: ${msg.error.message ?? 'unknown'}`));
      } else {
        waiter.resolve(msg.result);
      }
    });

    const failAll = (reason: string) => {
      for (const [id, waiter] of this.pending.entries()) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(reason));
        this.pending.delete(id);
      }
      this.proc = null;
      this.initialized = false;
      if (this.rl) {
        this.rl.close();
        this.rl = null;
      }
    };

    child.on('error', (err) => failAll(`MCP stdio process error: ${err.message}`));
    child.on('exit', (code, signal) => {
      const detail = this.stderrTail.trim();
      failAll(
        `MCP stdio process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})${detail ? `: ${detail}` : ''}`,
      );
    });
  }

  private sendRaw(payload: Record<string, unknown>): void {
    if (!this.proc || !this.proc.stdin.writable) {
      throw new Error('MCP stdio process stdin is not writable.');
    }
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
  }

  public async request(
    method: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    this.ensureStarted();
    if (!this.initialized && method !== 'initialize') {
      await this.initialize(signal);
    }

    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('MCP request aborted.'));
        return;
      }

      const effectiveTimeoutMs =
        method === 'initialize' ? Math.max(this.timeoutMs, 60_000) : this.timeoutMs;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP stdio request "${method}" timed out after ${effectiveTimeoutMs}ms.`));
      }, effectiveTimeoutMs);

      const onAbort = () => {
        if (this.pending.delete(id)) {
          clearTimeout(timer);
          reject(new Error(`MCP stdio request "${method}" aborted.`));
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      this.pending.set(id, {
        resolve: (v) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(v);
        },
        reject: (e) => {
          signal?.removeEventListener('abort', onAbort);
          reject(e);
        },
        timer,
      });

      try {
        this.sendRaw({
          jsonrpc: '2.0',
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async initialize(signal?: AbortSignal): Promise<void> {
    await this.request(
      'initialize',
      {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'sanctum-desktop', version: '0.1.0' },
      },
      signal,
    );
    this.initialized = true;
    try {
      this.sendRaw({ jsonrpc: '2.0', method: 'notifications/initialized' });
    } catch {
      // non-fatal
    }
  }

  public close(): void {
    const pid = this.proc?.pid;
    for (const [id, waiter] of this.pending.entries()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('MCP stdio connection closed.'));
      this.pending.delete(id);
    }
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
    if (this.proc) {
      try {
        this.proc.stdin.end();
      } catch {
        // ignore
      }
      killProcessTree(pid);
      this.proc = null;
    }
    this.initialized = false;
  }
}

function parseSseJsonRpc(bodyText: string): JsonRpcResponse {
  const lines = bodyText.split(/\r?\n/);
  let lastParsed: JsonRpcResponse | null = null;
  let dataBuffer: string[] = [];

  const flush = () => {
    if (dataBuffer.length === 0) return;
    const raw = dataBuffer.join('\n').trim();
    dataBuffer = [];
    if (!raw || raw === '[DONE]') return;
    try {
      const parsed = JSON.parse(raw) as JsonRpcResponse;
      if (parsed && typeof parsed === 'object') {
        lastParsed = parsed;
      }
    } catch {
      // ignore non-JSON SSE chunks
    }
  };

  for (const line of lines) {
    if (line.startsWith('data:')) {
      dataBuffer.push(line.slice(5).trimStart());
    } else if (line.trim() === '') {
      flush();
    }
  }
  flush();

  if (!lastParsed) {
    throw new Error('MCP SSE response did not contain a valid JSON-RPC message.');
  }
  return lastParsed;
}

function extractMcpToolText(result: unknown): { text: string; isError: boolean } {
  if (!result || typeof result !== 'object') {
    return { text: String(result ?? ''), isError: false };
  }
  const rec = result as Record<string, unknown>;
  const isError = rec.isError === true;
  if (Array.isArray(rec.content)) {
    const parts = rec.content.map((item) => {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object') {
        const block = item as Record<string, unknown>;
        if (typeof block.text === 'string') return block.text;
        return JSON.stringify(block);
      }
      return String(item);
    });
    return { text: parts.join('\n'), isError };
  }
  if (typeof rec.text === 'string') {
    return { text: rec.text, isError };
  }
  return { text: JSON.stringify(rec), isError };
}

function parseAllowedTools(allowedToolsJson: string | null | undefined): Set<string> | null {
  if (!allowedToolsJson) return null;
  try {
    const parsed: unknown = JSON.parse(allowedToolsJson);
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((item): item is string => typeof item === 'string'));
    }
  } catch {
    // ignore malformed allowlist
  }
  return null;
}

/**
 * Opt-in MCP Client Manager supporting both stdio (JSON-RPC 2.0 over newline-delimited
 * stdin/stdout with process supervision + stripped secret env) and Streamable HTTP/SSE.
 * Enforces strict per-bot opt-in (`bot_integrations` + `allowed_tools_json`) and wraps
 * ALL MCP tool outputs in `<untrusted_mcp_content>` delimiters.
 */
export class McpClientManager {
  private readonly repos: StorageRepositories;
  private readonly fetchImpl: typeof fetch;
  private readonly egressConfig: BrowserPolicyConfig;
  private readonly isOfflineMode: () => boolean;
  private readonly callTimeoutMs: number;
  private readonly stdioConnections = new Map<string, StdioMcpConnection>();
  private readonly httpSessions = new Map<
    string,
    { initialized: boolean; sessionId?: string }
  >();
  private httpRpcId = 1;

  constructor(options: McpClientManagerOptions) {
    this.repos = new StorageRepositories(options.db);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.egressConfig = options.egressConfig ?? {};
    this.isOfflineMode = options.isOfflineMode ?? (() => false);
    this.callTimeoutMs = options.callTimeoutMs ?? 15_000;
  }

  public registerServer(input: RegisterMcpServerInput): Integration {
    const name = input.name.trim();
    if (!name) {
      throw new StorageError('validation_error', 'MCP server name cannot be empty.');
    }
    if (input.kind === 'mcp_stdio') {
      const cfg = input.config as McpStdioConfig;
      if (!cfg.command || !cfg.command.trim()) {
        throw new StorageError('validation_error', 'mcp_stdio requires a non-empty command.');
      }
    } else {
      const cfg = input.config as McpUrlConfig;
      if (!cfg.url || !cfg.url.trim()) {
        throw new StorageError('validation_error', 'mcp_url requires a non-empty url.');
      }
    }

    return this.repos.integrations.create({
      id: input.id,
      kind: input.kind,
      provider: 'mcp',
      name,
      configJson: JSON.stringify(input.config),
      secretId: input.secretId ?? null,
      enabled: input.enabled ?? true,
    });
  }

  public removeServer(integrationId: string): boolean {
    const conn = this.stdioConnections.get(integrationId);
    if (conn) {
      conn.close();
      this.stdioConnections.delete(integrationId);
    }
    this.httpSessions.delete(integrationId);
    return this.repos.integrations.delete(integrationId);
  }

  public enableForBot(
    botId: string,
    integrationId: string,
    allowedTools?: readonly string[] | null,
  ): void {
    const integration = this.repos.integrations.getById(integrationId);
    if (!integration) {
      throw new StorageError('not_found', `Integration "${integrationId}" not found.`);
    }
    this.repos.botIntegrations.upsert({
      botId,
      integrationId,
      allowedTools: allowedTools ?? null,
    });
  }

  public disableForBot(botId: string, integrationId: string): boolean {
    return this.repos.botIntegrations.remove(botId, integrationId);
  }

  public isEnabledForBot(botId: string, integrationId: string): boolean {
    const integration = this.repos.integrations.getById(integrationId);
    if (!integration || !integration.enabled) return false;
    const grant = this.repos.botIntegrations.get(botId, integrationId);
    return grant !== null;
  }

  private assertBotOptIn(
    botId: string,
    integrationId: string,
    toolName?: string,
  ): { integration: Integration; allowedTools: Set<string> | null } {
    const integration = this.repos.integrations.getById(integrationId);
    if (!integration) {
      throw new StorageError('not_found', `MCP integration "${integrationId}" not found.`);
    }
    if (integration.kind !== 'mcp_stdio' && integration.kind !== 'mcp_url') {
      throw new StorageError(
        'validation_error',
        `Integration "${integrationId}" is not an MCP server (kind=${integration.kind}).`,
      );
    }
    if (!integration.enabled) {
      throw new StorageError(
        'forbidden',
        `MCP server "${integration.name}" is globally disabled.`,
      );
    }
    const grant = this.repos.botIntegrations.get(botId, integrationId);
    if (!grant) {
      throw new StorageError(
        'forbidden',
        `Bot "${botId}" has not opted in to MCP server "${integration.name}".`,
      );
    }
    const allowedTools = parseAllowedTools(grant.allowedToolsJson);
    if (toolName && allowedTools && !allowedTools.has(toolName)) {
      throw new StorageError(
        'forbidden',
        `Tool "${toolName}" is not in bot "${botId}"'s allowlist for MCP server "${integration.name}".`,
      );
    }
    return { integration, allowedTools };
  }

  private async rpcCall(
    integration: Integration,
    method: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (integration.kind === 'mcp_stdio') {
      const cfg = JSON.parse(integration.configJson) as McpStdioConfig;
      let conn = this.stdioConnections.get(integration.id);
      if (!conn) {
        conn = new StdioMcpConnection(cfg, this.callTimeoutMs);
        this.stdioConnections.set(integration.id, conn);
      }
      return conn.request(method, params, signal);
    }

    // Streamable HTTP / SSE MCP
    const cfg = JSON.parse(integration.configJson) as McpUrlConfig;
    const parsedUrl = new URL(cfg.url);
    const port = parsedUrl.port
      ? parseInt(parsedUrl.port, 10)
      : parsedUrl.protocol === 'https:'
        ? 443
        : 80;
    const isLoopback =
      parsedUrl.hostname === '127.0.0.1' ||
      parsedUrl.hostname === 'localhost' ||
      parsedUrl.hostname === '[::1]';

    if (this.isOfflineMode() && !isLoopback) {
      throw new StorageError(
        'egress_blocked',
        'Offline Mode is enabled; non-loopback MCP HTTP calls are blocked.',
      );
    }

    const allowLoopback = cfg.allowLoopback ?? isLoopback;
    const policy: BrowserPolicyConfig = {
      ...this.egressConfig,
      offlineMode: this.isOfflineMode() && !isLoopback,
      ...(allowLoopback && isLoopback
        ? {
            allowedLocalhostPorts: [
              ...(this.egressConfig.allowedLocalhostPorts ?? []),
              port,
            ],
          }
        : {}),
    };

    const validation = await validateEgressUrl(cfg.url, policy);
    if (!validation.allowed) {
      throw new StorageError(
        'egress_blocked',
        `MCP URL "${cfg.url}" blocked by egress policy: ${validation.reason ?? validation.code}`,
      );
    }

    const sendHttpRpc = async (
      rpcMethod: string,
      rpcParams?: Record<string, unknown>,
      isNotification = false,
    ): Promise<unknown> => {
      const session = this.httpSessions.get(integration.id);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.callTimeoutMs);
      const onExternalAbort = () => controller.abort();
      signal?.addEventListener('abort', onExternalAbort, { once: true });

      try {
        const headers: Record<string, string> = {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(cfg.headers ?? {}),
          ...(session?.sessionId ? { 'mcp-session-id': session.sessionId } : {}),
        };
        const payload = isNotification
          ? {
              jsonrpc: '2.0',
              method: rpcMethod,
              ...(rpcParams !== undefined ? { params: rpcParams } : {}),
            }
          : {
              jsonrpc: '2.0',
              id: this.httpRpcId++,
              method: rpcMethod,
              ...(rpcParams !== undefined ? { params: rpcParams } : {}),
            };

        const res = await this.fetchImpl(cfg.url, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: controller.signal,
        });

        const returnedSessionId = res.headers.get('mcp-session-id');
        if (returnedSessionId) {
          this.httpSessions.set(integration.id, {
            initialized: session?.initialized ?? rpcMethod === 'initialize',
            sessionId: returnedSessionId,
          });
        }

        if (isNotification) {
          return undefined;
        }

        if (!res.ok) {
          const errBody = await res.text().catch(() => '');
          throw new Error(
            `MCP HTTP server returned ${res.status} ${res.statusText}${errBody ? `: ${errBody.slice(0, 200)}` : ''}`,
          );
        }

        const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
        const bodyText = await res.text();
        if (!bodyText.trim()) {
          return {};
        }
        const rpc: JsonRpcResponse = contentType.includes('text/event-stream')
          ? parseSseJsonRpc(bodyText)
          : (JSON.parse(bodyText) as JsonRpcResponse);

        if (rpc.error) {
          throw new Error(`MCP error ${rpc.error.code ?? -1}: ${rpc.error.message ?? 'unknown'}`);
        }
        return rpc.result;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onExternalAbort);
      }
    };

    const existingSession = this.httpSessions.get(integration.id);
    if (!existingSession?.initialized && method !== 'initialize') {
      try {
        await sendHttpRpc('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'sanctum-desktop', version: '0.1.0' },
        });
        const updated = this.httpSessions.get(integration.id);
        this.httpSessions.set(integration.id, {
          initialized: true,
          sessionId: updated?.sessionId,
        });
        await sendHttpRpc('notifications/initialized', undefined, true).catch(() => {
          // Some stateless MCP HTTP servers ignore notifications
        });
      } catch {
        // Fallback for legacy stateless HTTP servers that do not implement initialize
        this.httpSessions.set(integration.id, { initialized: true });
      }
    }

    try {
      return await sendHttpRpc(method, params);
    } catch (err) {
      // If session expired (404/400), clear cached session and retry once cleanly
      const msg = err instanceof Error ? err.message : '';
      if (this.httpSessions.has(integration.id) && /\b(404|400)\b/.test(msg)) {
        this.httpSessions.delete(integration.id);
        await sendHttpRpc('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'sanctum-desktop', version: '0.1.0' },
        }).catch(() => undefined);
        const refreshed = this.httpSessions.get(integration.id);
        this.httpSessions.set(integration.id, {
          initialized: true,
          sessionId: refreshed?.sessionId,
        });
        return sendHttpRpc(method, params);
      }
      throw err;
    }
  }

  /**
   * Tests connectivity to a registered MCP server and returns its discovered tools.
   * Used by Settings > Connect apps to verify stdio/HTTP MCP servers immediately.
   */
  public async testServer(
    integrationId: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; tools: McpToolDescriptor[]; error?: string }> {
    const integration = this.repos.integrations.getById(integrationId);
    if (!integration) {
      return { ok: false, tools: [], error: `Integration "${integrationId}" not found.` };
    }
    if (integration.kind !== 'mcp_stdio' && integration.kind !== 'mcp_url') {
      return { ok: false, tools: [], error: `Integration "${integration.name}" is not an MCP server.` };
    }
    try {
      const result = (await this.rpcCall(integration, 'tools/list', {}, signal)) as
        | { tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }> }
        | undefined;
      const rawTools = Array.isArray(result?.tools) ? result.tools : [];
      const tools: McpToolDescriptor[] = rawTools
        .filter((t) => typeof t?.name === 'string')
        .map((t) => ({
          name: t.name,
          description: t.description ?? `MCP tool ${t.name} from ${integration.name}`,
          inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
        }));
      return { ok: true, tools };
    } catch (err) {
      return {
        ok: false,
        tools: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public async listToolsForBot(
    botId: string,
    integrationId: string,
    signal?: AbortSignal,
  ): Promise<McpToolDescriptor[]> {
    const { integration, allowedTools } = this.assertBotOptIn(botId, integrationId);
    const result = (await this.rpcCall(integration, 'tools/list', {}, signal)) as
      | { tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }> }
      | undefined;

    const rawTools = Array.isArray(result?.tools) ? result.tools : [];
    return rawTools
      .filter((t) => typeof t?.name === 'string' && (!allowedTools || allowedTools.has(t.name)))
      .map((t) => ({
        name: t.name,
        description: t.description ?? `MCP tool ${t.name} from ${integration.name}`,
        inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
      }));
  }

  public async callToolForBot(
    botId: string,
    integrationId: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpCallResult> {
    const { integration } = this.assertBotOptIn(botId, integrationId, toolName);
    const result = await this.rpcCall(
      integration,
      'tools/call',
      { name: toolName, arguments: args },
      signal,
    );

    const { text, isError } = extractMcpToolText(result);
    const wrapped = wrapUntrustedContent('mcp', `${integration.name}:${toolName}`, text);

    return {
      content: wrapped,
      isError,
      integrationId: integration.id,
      serverName: integration.name,
      toolName,
    };
  }

  public closeAll(): void {
    for (const conn of this.stdioConnections.values()) {
      conn.close();
    }
    this.stdioConnections.clear();
    this.httpSessions.clear();
  }
}
