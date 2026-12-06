import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { IModelProvider, ProviderId } from '@sanctum/contracts';
import { DaemonServer } from '../../apps/daemon/server.js';
import { HostFolderSandbox } from '../../packages/core/capabilities/index.js';
import { AgentHarness, type HarnessTool } from '../../packages/core/harness/index.js';
import { MockModelProvider } from '../../packages/core/providers/index.js';
import { AuditLog, SecurityGate } from '../../packages/core/security/index.js';
import { openDatabase, StorageRepositories } from '../../packages/core/storage/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sanctum-t23-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function requestOverPipe(
  pipePath: string,
  method: string,
  pathname: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        socketPath: pipePath,
        path: pathname,
        method,
        headers: payload
          ? {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(payload),
            }
          : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
          });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function requestOverHttp(
  addr: { httpUrl: string; bearerToken: string },
  method: string,
  pathname: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, addr.httpUrl);
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers: {
          authorization: `Bearer ${addr.bearerToken}`,
          ...(payload
            ? {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
              }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
          });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function createTestEnv(options?: {
  tools?: HarnessTool[];
  provider?: IModelProvider;
}) {
  const dataDir = makeTempDir('daemon');
  const dbPath = path.join(dataDir, 'sanctum.db');
  const db = openDatabase({ filename: dbPath });
  const repos = new StorageRepositories(db);
  const folderSandbox = new HostFolderSandbox(repos, { dataDir });
  const auditLog = new AuditLog({
    auditPath: path.join(dataDir, 'audit.jsonl'),
    headPath: path.join(dataDir, 'audit_head.json'),
    hmacKey: crypto.randomBytes(32),
  });
  const mockProvider = new MockModelProvider({});
  const provider = options?.provider ?? mockProvider;

  const harness = new AgentHarness({
    db,
    providers: new Map<ProviderId, IModelProvider>([['mock', provider]]),
    auditLog,
    folderSandbox,
    tools: options?.tools ?? [],
  });

  const daemon = new DaemonServer({
    harness,
    dataDir,
    httpPort: 0,
  });
  const addr = await daemon.start();

  return {
    dataDir,
    db,
    repos,
    folderSandbox,
    mockProvider,
    harness,
    daemon,
    addr,
    cleanup: async () => {
      await daemon.stop();
      db.close();
    },
  };
}

describe('T-23: v1.4 Approval Levels, Allowlist, Daily Send, Working Folder, Defaults & Backup Model', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('1. enforces all 4 approval levels and Hard Always-Ask floor at every level', () => {
    const gate = new SecurityGate();

    // read_only: read Allowed; writes & sandbox commands Denied
    expect(
      gate.evaluateCall({
        autonomyLevel: 'read_only',
        runTainted: false,
        riskClass: 'read',
        toolName: 'read_file',
        args: { path: 'a.txt' },
      }).decision,
    ).toBe('allow');
    expect(
      gate.evaluateCall({
        autonomyLevel: 'read_only',
        runTainted: false,
        riskClass: 'bot_local_write',
        toolName: 'edit_file',
        args: { path: 'a.txt' },
      }).decision,
    ).toBe('deny');
    expect(
      gate.evaluateCall({
        autonomyLevel: 'read_only',
        runTainted: false,
        riskClass: 'container_exec',
        toolName: 'sandbox_run',
        args: { command: 'npm test' },
        commandAllowlisted: true,
      }).decision,
    ).toBe('deny');

    // ask_first: read Allowed; writes & non-allowlisted sandbox commands Ask; allowlisted sandbox_run Allowed
    expect(
      gate.evaluateCall({
        autonomyLevel: 'ask_first',
        runTainted: false,
        riskClass: 'read',
        toolName: 'read_file',
        args: {},
      }).decision,
    ).toBe('allow');
    expect(
      gate.evaluateCall({
        autonomyLevel: 'ask_first',
        runTainted: false,
        riskClass: 'bot_local_write',
        toolName: 'edit_file',
        args: {},
      }).decision,
    ).toBe('ask');
    expect(
      gate.evaluateCall({
        autonomyLevel: 'ask_first',
        runTainted: false,
        riskClass: 'container_exec',
        toolName: 'sandbox_run',
        args: { command: 'npm test' },
        commandAllowlisted: false,
      }).decision,
    ).toBe('ask');
    expect(
      gate.evaluateCall({
        autonomyLevel: 'ask_first',
        runTainted: false,
        riskClass: 'container_exec',
        toolName: 'sandbox_run',
        args: { command: 'npm test' },
        commandAllowlisted: true,
      }).decision,
    ).toBe('allow');

    // auto_edits: read & writes Allowed; non-allowlisted sandbox commands Ask; allowlisted Allowed
    expect(
      gate.evaluateCall({
        autonomyLevel: 'auto_edits',
        runTainted: false,
        riskClass: 'bot_local_write',
        toolName: 'edit_file',
        args: {},
      }).decision,
    ).toBe('allow');
    expect(
      gate.evaluateCall({
        autonomyLevel: 'auto_edits',
        runTainted: false,
        riskClass: 'container_exec',
        toolName: 'sandbox_run',
        args: { command: 'npm test' },
        commandAllowlisted: false,
      }).decision,
    ).toBe('ask');
    expect(
      gate.evaluateCall({
        autonomyLevel: 'auto_edits',
        runTainted: false,
        riskClass: 'container_exec',
        toolName: 'sandbox_run',
        args: { command: 'npm test' },
        commandAllowlisted: true,
      }).decision,
    ).toBe('allow');

    // full_access: read, writes, sandbox commands Allowed when untainted; Ask when tainted
    expect(
      gate.evaluateCall({
        autonomyLevel: 'full_access',
        runTainted: false,
        riskClass: 'container_exec',
        toolName: 'sandbox_run',
        args: { command: 'ls' },
      }).decision,
    ).toBe('allow');
    expect(
      gate.evaluateCall({
        autonomyLevel: 'full_access',
        runTainted: true,
        riskClass: 'container_exec',
        toolName: 'sandbox_run',
        args: { command: 'ls' },
      }).decision,
    ).toBe('ask');

    // Hard Always-Ask Floor even at full_access
    for (const riskClass of ['delete', 'buy', 'publish', 'signin', 'question', 'permission'] as const) {
      expect(
        gate.evaluateCall({
          autonomyLevel: 'full_access',
          runTainted: false,
          riskClass,
          toolName: `tool_${riskClass}`,
          args: {},
        }).decision,
      ).toBe('ask');
    }
  });

  it('2. respects per-chat approval_level_snapshot vs apply-approval-all and enforces HTTP 403', async () => {
    let writeCount = 0;
    const writeTool: HarnessTool = {
      name: 'write_note',
      description: 'Write a note',
      riskClass: 'bot_local_write',
      parameters: { type: 'object', properties: { text: { type: 'string' } } },
      execute: async () => {
        writeCount += 1;
        return 'ok';
      },
    };
    const env = await createTestEnv({ tools: [writeTool] });
    cleanups.push(env.cleanup);

    const bot = env.harness.createBot({
      name: 'SnapBot',
      job: 'Test',
      instructions: 'Test',
      providerId: 'mock',
      modelId: 'mock-tool-4b',
      autonomyLevel: 'read_only',
    });

    // Thread 1 created with snapshot = 'read_only'
    const thread1 = env.harness.createThread({ title: 'T1', primaryBotId: bot.id });
    env.db
      .prepare('UPDATE threads SET approval_level_snapshot = ? WHERE id = ?')
      .run('read_only', thread1.id);

    // Upgrade bot's default level to auto_edits via Named Pipe PUT /v1/bots/:id/permissions
    const httpPerm = await requestOverHttp(
      env.addr,
      'PUT',
      `/v1/bots/${bot.id}/permissions`,
      { autonomyLevel: 'auto_edits' },
    );
    expect(httpPerm.status).toBe(403);
    expect(httpPerm.json.code).toBe('trusted_channel_required');

    const pipePerm = await requestOverPipe(
      env.addr.pipePath,
      'PUT',
      `/v1/bots/${bot.id}/permissions`,
      { autonomyLevel: 'auto_edits' },
    );
    expect(pipePerm.status).toBe(200);

    // Thread 1 still has snapshot = 'read_only' -> write_note is DENIED
    env.mockProvider.enqueueTurns([
      { toolCalls: [{ id: 'w1', name: 'write_note', arguments: { text: 'blocked' } }], content: '' },
      { content: 'Denied.' },
    ]);
    const { runHandle: r1 } = await env.harness.sendUserMessage(thread1.id, 'Write');
    await r1.done;
    expect(writeCount).toBe(0);

    // HTTP apply-approval-all must return 403
    const httpApply = await requestOverHttp(
      env.addr,
      'POST',
      `/v1/bots/${bot.id}/apply-approval-all`,
      { autonomyLevel: 'auto_edits' },
    );
    expect(httpApply.status).toBe(403);

    // Named Pipe apply-approval-all updates thread1 snapshot -> write_note now succeeds
    const pipeApply = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/bots/${bot.id}/apply-approval-all`,
      { autonomyLevel: 'auto_edits' },
    );
    expect(pipeApply.status).toBe(200);
    expect(pipeApply.json.updatedThreads).toBe(1);

    env.mockProvider.enqueueTurns([
      { toolCalls: [{ id: 'w2', name: 'write_note', arguments: { text: 'allowed' } }], content: '' },
      { content: 'Done.' },
    ]);
    const { runHandle: r2 } = await env.harness.sendUserMessage(thread1.id, 'Write again');
    await r2.done;
    expect(writeCount).toBe(1);
  });

  it('3. persists Settings > Bots defaults and applies them automatically in POST /v1/bots', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    // HTTP PUT rejected with 403
    const httpPut = await requestOverHttp(env.addr, 'PUT', '/v1/settings/bot-defaults', {
      autonomyLevel: 'auto_edits',
    });
    expect(httpPut.status).toBe(403);
    expect(httpPut.json.code).toBe('trusted_channel_required');

    // Named Pipe PUT saves defaults
    const pipePut = await requestOverPipe(env.addr.pipePath, 'PUT', '/v1/settings/bot-defaults', {
      providerId: 'mock',
      modelId: 'mock-default-7b',
      backupModelId: 'mock-backup-3b',
      autonomyLevel: 'ask_first',
      sendPolicy: 'daily_limit',
      sendDailyLimit: 5,
      askBeforeContactingBots: false,
    });
    expect(pipePut.status).toBe(200);

    // GET returns persisted defaults
    const getRes = await requestOverHttp(env.addr, 'GET', '/v1/settings/bot-defaults');
    expect(getRes.status).toBe(200);
    expect((getRes.json.defaults as { modelId: string }).modelId).toBe('mock-default-7b');
    expect((getRes.json.defaults as { sendDailyLimit: number }).sendDailyLimit).toBe(5);

    // POST /v1/bots omitting optional fields inherits defaults
    const createRes = await requestOverPipe(env.addr.pipePath, 'POST', '/v1/bots', {
      name: 'DefaultedBot',
      job: 'Helper',
      instructions: 'Be helpful',
    });
    expect(createRes.status).toBe(201);
    const created = createRes.json.bot as {
      providerId: string;
      modelId: string;
      backupModelId: string | null;
      autonomyLevel: string;
      sendPolicy: string;
      sendDailyLimit: number;
      askBeforeContactingBots: boolean;
    };
    expect(created.providerId).toBe('mock');
    expect(created.modelId).toBe('mock-default-7b');
    expect(created.backupModelId).toBe('mock-backup-3b');
    expect(created.autonomyLevel).toBe('ask_first');
    expect(created.sendPolicy).toBe('daily_limit');
    expect(created.sendDailyLimit).toBe(5);
    expect(created.askBeforeContactingBots).toBe(false);
  });

  it('4. enforces exact sandbox_run allowlist, rejects wildcards/metacharacters, and enforces HTTP 403', async () => {
    const ranCommands: string[] = [];
    const sandboxTool: HarnessTool = {
      name: 'sandbox_run',
      description: 'Run sandbox command',
      riskClass: 'container_exec',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      execute: async (args) => {
        ranCommands.push(String(args.command));
        return `ran:${String(args.command)}`;
      },
    };
    const env = await createTestEnv({ tools: [sandboxTool] });
    cleanups.push(env.cleanup);

    const bot = env.harness.createBot({
      name: 'CmdBot',
      job: 'Dev',
      instructions: 'Dev',
      providerId: 'mock',
      modelId: 'mock-tool-4b',
      autonomyLevel: 'ask_first',
    });
    const thread = env.harness.createThread({ title: 'Cmd', primaryBotId: bot.id });

    // HTTP POST rejected with 403
    const httpAdd = await requestOverHttp(env.addr, 'POST', `/v1/bots/${bot.id}/allowlist`, {
      commandExact: 'npm test',
    });
    expect(httpAdd.status).toBe(403);

    // Reject wildcards and shell metacharacters
    for (const bad of [
      'npm *',
      'ls ?',
      'cat [a-z]',
      'npm test; rm -rf /',
      'npm test | cat',
      'npm test && echo hi',
      'npm test || echo hi',
      'echo `id`',
      'echo $(id)',
      'echo hi > out.txt',
      'cat < in.txt',
      'npm test\necho hi',
    ]) {
      const res = await requestOverPipe(env.addr.pipePath, 'POST', `/v1/bots/${bot.id}/allowlist`, {
        commandExact: bad,
      });
      expect(res.status).toBe(400);
    }

    // Add exact command
    const addRes = await requestOverPipe(env.addr.pipePath, 'POST', `/v1/bots/${bot.id}/allowlist`, {
      commandExact: 'npm test',
    });
    expect(addRes.status).toBe(201);
    const entryId = (addRes.json.entry as { id: string }).id;

    // Exact match runs without approval in ask_first
    env.mockProvider.enqueueTurns([
      { toolCalls: [{ id: 'c1', name: 'sandbox_run', arguments: { command: 'npm test' } }], content: '' },
      { content: 'Tests passed.' },
    ]);
    const { runHandle } = await env.harness.sendUserMessage(thread.id, 'Run tests');
    await runHandle.done;
    expect(ranCommands).toEqual(['npm test']);

    // PATCH & DELETE over Named Pipe
    const patchRes = await requestOverPipe(
      env.addr.pipePath,
      'PATCH',
      `/v1/bots/${bot.id}/allowlist/${entryId}`,
      { commandExact: 'npm run lint' },
    );
    expect(patchRes.status).toBe(200);
    expect((patchRes.json.entry as { commandExact: string }).commandExact).toBe('npm run lint');

    const listRes = await requestOverHttp(env.addr, 'GET', `/v1/bots/${bot.id}/allowlist`);
    expect(listRes.status).toBe(200);
    expect((listRes.json.entries as Array<{ commandExact: string }>)[0]?.commandExact).toBe(
      'npm run lint',
    );

    const delRes = await requestOverPipe(
      env.addr.pipePath,
      'DELETE',
      `/v1/bots/${bot.id}/allowlist/${entryId}`,
    );
    expect(delRes.status).toBe(200);
  });

  it('5. enforces daily send policy (never, ask_each_time, daily_limit) and tracks bot_send_usage_daily', async () => {
    let sendCount = 0;
    const sendTool: HarnessTool = {
      name: 'send_msg',
      description: 'Send message',
      riskClass: 'send',
      parameters: { type: 'object', properties: { to: { type: 'string' } } },
      execute: async () => {
        sendCount += 1;
        return 'sent';
      },
    };
    const env = await createTestEnv({ tools: [sendTool] });
    cleanups.push(env.cleanup);

    const bot = env.harness.createBot({
      name: 'MailBot',
      job: 'Mail',
      instructions: 'Mail',
      providerId: 'mock',
      modelId: 'mock-tool-4b',
      autonomyLevel: 'auto_edits',
      sendPolicy: 'never',
      sendDailyLimit: 2,
    });
    const thread = env.harness.createThread({ title: 'Mail', primaryBotId: bot.id });

    // policy = 'never' -> Denied
    env.mockProvider.enqueueTurns([
      { toolCalls: [{ id: 's1', name: 'send_msg', arguments: { to: 'a@b.com' } }], content: '' },
      { content: 'Blocked.' },
    ]);
    const { runHandle: r1 } = await env.harness.sendUserMessage(thread.id, 'Send 1');
    await r1.done;
    expect(sendCount).toBe(0);

    // Switch to daily_limit = 1
    await requestOverPipe(env.addr.pipePath, 'PUT', `/v1/bots/${bot.id}/permissions`, {
      sendPolicy: 'daily_limit',
      sendDailyLimit: 1,
    });

    // 1st send succeeds automatically and increments counter to 1
    env.mockProvider.enqueueTurns([
      { toolCalls: [{ id: 's2', name: 'send_msg', arguments: { to: 'a@b.com' } }], content: '' },
      { content: 'Sent 1.' },
    ]);
    const { runHandle: r2 } = await env.harness.sendUserMessage(thread.id, 'Send 2');
    await r2.done;
    expect(sendCount).toBe(1);

    const usageRes = await requestOverHttp(env.addr, 'GET', `/v1/bots/${bot.id}/send-usage`);
    expect(usageRes.status).toBe(200);
    expect(usageRes.json.policy).toBe('daily_limit');
    expect(usageRes.json.limit).toBe(1);
    expect(usageRes.json.usedToday).toBe(1);

    // 2nd send hits daily cap (1/1) -> asks for approval
    const approvals: string[] = [];
    const unsub = env.harness.addThreadEventListener(thread.id, (ev) => {
      if (ev.type === 'approval_requested') {
        approvals.push(ev.approval.id);
        setTimeout(() => env.harness.resolveApproval(ev.approval.id, 'denied'), 0);
      }
    });
    env.mockProvider.enqueueTurns([
      { toolCalls: [{ id: 's3', name: 'send_msg', arguments: { to: 'b@b.com' } }], content: '' },
      { content: 'Cap reached.' },
    ]);
    const { runHandle: r3 } = await env.harness.sendUserMessage(thread.id, 'Send 3');
    await r3.done;
    unsub();
    expect(approvals).toHaveLength(1);
    expect(sendCount).toBe(1);
  });

  it('6. enforces first-use Always-Ask for a newly connected app and remembers approval', async () => {
    let appCalls = 0;
    const appTool: HarnessTool = {
      name: 'demo_app_read',
      integrationId: 'int_demo_1',
      description: 'Read from connected app',
      riskClass: 'read',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        appCalls += 1;
        return 'app_data';
      },
    };
    const env = await createTestEnv({ tools: [appTool] });
    cleanups.push(env.cleanup);

    const bot = env.harness.createBot({
      name: 'AppBot',
      job: 'Apps',
      instructions: 'Apps',
      providerId: 'mock',
      modelId: 'mock-tool-4b',
      autonomyLevel: 'full_access',
    });
    const thread = env.harness.createThread({ title: 'App', primaryBotId: bot.id });

    // First use MUST ask even at full_access + read riskClass
    const approvals: string[] = [];
    const unsub = env.harness.addThreadEventListener(thread.id, (ev) => {
      if (ev.type === 'approval_requested') {
        approvals.push(ev.approval.id);
        setTimeout(() => env.harness.resolveApproval(ev.approval.id, 'approved'), 0);
      }
    });
    env.mockProvider.enqueueTurns([
      { toolCalls: [{ id: 'a1', name: 'demo_app_read', arguments: {} }], content: '' },
      { content: 'Read 1.' },
    ]);
    const { runHandle: r1 } = await env.harness.sendUserMessage(thread.id, 'Use app 1');
    await r1.done;
    expect(approvals).toHaveLength(1);
    expect(appCalls).toBe(1);
    expect(env.repos.firstAppUse.hasApproved(bot.id, 'int_demo_1')).toBe(true);

    // Second use proceeds without asking
    env.mockProvider.enqueueTurns([
      { toolCalls: [{ id: 'a2', name: 'demo_app_read', arguments: {} }], content: '' },
      { content: 'Read 2.' },
    ]);
    const { runHandle: r2 } = await env.harness.sendUserMessage(thread.id, 'Use app 2');
    await r2.done;
    unsub();
    expect(approvals).toHaveLength(1);
    expect(appCalls).toBe(2);
  });

  it('7. confines HostFolderSandbox to single Working Folder (private vs custom) and blocks escapes', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const bot = env.harness.createBot({
      name: 'FolderBot',
      job: 'Files',
      instructions: 'Files',
      providerId: 'mock',
      modelId: 'mock-tool-4b',
      workingFolderMode: 'private',
    });

    // Private mode auto-creates <dataDir>/workspaces/<botId>
    const privateRoots = env.folderSandbox.getGrantedRoots(bot.id);
    expect(privateRoots).toHaveLength(1);
    expect(fs.existsSync(privateRoots[0]!)).toBe(true);

    // Path traversal blocked
    expect(() => env.folderSandbox.resolveExistingPath(bot.id, '../outside.txt')).toThrow();

    // HTTP PUT working-folder returns 403
    const customDir = makeTempDir('custom-work');
    const httpWf = await requestOverHttp(
      env.addr,
      'PUT',
      `/v1/bots/${bot.id}/working-folder`,
      { mode: 'custom', path: customDir },
    );
    expect(httpWf.status).toBe(403);

    // Named Pipe PUT switches to custom working folder
    const pipeWf = await requestOverPipe(
      env.addr.pipePath,
      'PUT',
      `/v1/bots/${bot.id}/working-folder`,
      { mode: 'custom', path: customDir },
    );
    expect(pipeWf.status).toBe(200);
    const customRoots = env.folderSandbox.getGrantedRoots(bot.id);
    expect(customRoots).toEqual([fs.realpathSync(customDir)]);

    // Outside file blocked even when private workspace still exists
    const privateFile = path.join(privateRoots[0]!, 'old.txt');
    fs.writeFileSync(privateFile, 'secret', 'utf8');
    expect(() => env.folderSandbox.resolveExistingPath(bot.id, privateFile)).toThrow();
  });

  it('8. transparently falls back to backup_model_id when primary model fails', async () => {
    const modelsCalled: string[] = [];
    const flakyProvider: IModelProvider = {
      providerId: 'mock',
      async listModels() {
        return [
          { id: 'primary-broken', name: 'Primary', providerId: 'mock' },
          { id: 'backup-healthy', name: 'Backup', providerId: 'mock' },
        ];
      },
      async getCapabilities() {
        return {
          tools: true,
          vision: false,
          thinking: false,
          contextLength: 16384,
          sizeBytes: 4_000_000_000,
        };
      },
      async streamChat(req) {
        modelsCalled.push(req.model);
        if (req.model === 'primary-broken') {
          throw new Error('Model runner crashed (OOM)');
        }
        return {
          content: 'Recovered via backup model.',
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 10, completionTokens: 5 },
        };
      },
      async unload() {
        // noop
      },
    };

    const env = await createTestEnv({ provider: flakyProvider });
    cleanups.push(env.cleanup);

    const bot = env.harness.createBot({
      name: 'FallbackBot',
      job: 'Resilient',
      instructions: 'Resilient',
      providerId: 'mock',
      modelId: 'primary-broken',
      backupModelId: 'backup-healthy',
    });
    const thread = env.harness.createThread({ title: 'Fallback', primaryBotId: bot.id });

    const { runHandle } = await env.harness.sendUserMessage(thread.id, 'Hello');
    const run = await runHandle.done;
    expect(run.status).toBe('completed');
    expect(modelsCalled).toEqual(['primary-broken', 'backup-healthy']);

    const msgs = env.repos.messages.listByThread(thread.id);
    expect(msgs.some((m) => m.contentMd.includes('Recovered via backup model.'))).toBe(true);

    const events = env.repos.activityEvents.listByBot(bot.id);
    expect(events.some((e) => e.summary.includes('backup-healthy'))).toBe(true);
  });
});
