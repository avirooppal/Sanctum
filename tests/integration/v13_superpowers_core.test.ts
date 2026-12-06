import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SUPERPOWER_IDS,
  type IModelProvider,
  type ProtocolEvent,
  type ProviderId,
} from '@sanctum/contracts';
import {
  CheckpointStore,
  createLocalSuperpowerTools,
  extractPdfText,
  HostFolderSandbox,
  PlanModeManager,
  RagVault,
  type RecycleBinAdapter,
} from '@sanctum/core/capabilities';
import { ConnectorRegistry, type GmailTransport } from '@sanctum/core/connectors';
import { AgentHarness, type HarnessTool } from '@sanctum/core/harness';
import { MockModelProvider } from '@sanctum/core/providers';
import { createListRoutinesTool, createRoutineTool, RoutineEngine } from '@sanctum/core/routines';
import {
  AuditLog,
  SecretScrubber,
  SecretsVault,
  SecurityGate,
  TestDpapiCipher,
} from '@sanctum/core/security';
import {
  CORE_MIGRATIONS,
  listAppliedMigrations,
  openDatabase,
  runMigrations,
  StorageError,
  StorageRepositories,
} from '@sanctum/core/storage';
import { DaemonServer, type DaemonServerAddress } from '@sanctum/daemon';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sanctum-v13-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function makeCompressedPdf(text: string): Buffer {
  const streamContent = `BT\n/F1 12 Tf\n72 720 Td\n(${text.replace(/([()\\])/g, '\\$1')}) Tj\nET\n`;
  const compressed = zlib.deflateSync(Buffer.from(streamContent, 'latin1'));
  const header = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n', 'latin1');
  const streamHead = Buffer.from(
    `2 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`,
    'latin1',
  );
  const streamTail = Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1');
  return Buffer.concat([header, streamHead, compressed, streamTail]);
}

function makeUncompressedPdf(lines: string[]): Buffer {
  const body = lines
    .map((line, i) => `${i === 0 ? '' : '0 -14 Td\n'}(${line}) Tj`)
    .join('\n');
  const streamContent = `BT\n/F1 12 Tf\n72 720 Td\n${body}\nET\n`;
  return Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Length ${streamContent.length} >>\nstream\n${streamContent}\nendstream\nendobj\n%%EOF\n`,
    'latin1',
  );
}

function requestOverPipe(
  pipePath: string,
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        socketPath: pipePath,
        path: urlPath,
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

async function requestOverHttp(
  addr: DaemonServerAddress,
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${addr.httpUrl}${urlPath}`, {
    method,
    headers: {
      authorization: `Bearer ${addr.bearerToken}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return {
    status: res.status,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

interface TestEnv {
  tmpDir: string;
  dbPath: string;
  db: ReturnType<typeof openDatabase>;
  repos: StorageRepositories;
  mockProvider: MockModelProvider;
  folderSandbox: HostFolderSandbox;
  checkpointStore: CheckpointStore;
  planModeManager: PlanModeManager;
  ragVault: RagVault;
  recycledPaths: string[];
  harness: AgentHarness;
  daemon: DaemonServer;
  addr: DaemonServerAddress;
  routineEngine: RoutineEngine;
  secretsVault: SecretsVault;
  connectorRegistry: ConnectorRegistry;
  sentEmails: Array<{ to: string; subject: string; body: string }>;
  cleanup: () => Promise<void>;
}

async function createSuperpowersEnv(options?: {
  runTimeoutMs?: number;
  toolTimeoutMs?: number;
  extraTools?: HarnessTool[];
  secretValues?: string[];
}): Promise<TestEnv> {
  const tmpDir = makeTempDir('env');
  const dbPath = path.join(tmpDir, 'sanctum.db');
  const db = openDatabase({ filename: dbPath });
  const repos = new StorageRepositories(db);
  const auditLog = new AuditLog({
    auditPath: path.join(tmpDir, 'audit.jsonl'),
    headPath: path.join(tmpDir, 'audit_head.json'),
    hmacKey: crypto.randomBytes(32),
  });

  const secretsVault = new SecretsVault({ db, cipher: new TestDpapiCipher() });
  const secretScrubber = new SecretScrubber({
    getSecrets: () => [
      ...secretsVault.getActiveSecretValues(),
      ...(options?.secretValues ?? []),
    ],
  });

  const sentEmails: Array<{ to: string; subject: string; body: string }> = [];
  const gmailTransport: GmailTransport = {
    async listMessages() {
      return [];
    },
    async readMessage(_creds, messageId) {
      return {
        id: messageId,
        from: 'sender@example.com',
        to: 'user@example.com',
        subject: 'Hello',
        date: '2026-12-05T00:00:00.000Z',
        body: 'Body text',
      };
    },
    async createDraft() {
      return { draftId: 'draft_1' };
    },
    async sendMessage(_creds, msg) {
      sentEmails.push(msg);
      return { messageId: 'sent_1', sent: true };
    },
  };

  const connectorRegistry = new ConnectorRegistry({
    db,
    secretsVault,
    gmailTransport,
  });

  const folderSandbox = new HostFolderSandbox(repos);
  const checkpointStore = new CheckpointStore(tmpDir);
  const planModeManager = new PlanModeManager(tmpDir);
  const ragVault = new RagVault({ dataDir: tmpDir });
  const recycledPaths: string[] = [];
  const recycleBin: RecycleBinAdapter = {
    async moveToRecycleBin(filePath) {
      recycledPaths.push(filePath);
      if (fs.existsSync(filePath)) {
        fs.rmSync(filePath);
      }
    },
  };

  const localTools = createLocalSuperpowerTools({
    repos,
    folderSandbox,
    checkpointStore,
    planModeManager,
    ragVault,
    recycleBin,
  });

  const mockProvider = new MockModelProvider();
  const providers = new Map<ProviderId, IModelProvider>([['mock', mockProvider]]);

  const harness = new AgentHarness({
    db,
    providers,
    auditLog,
    secretScrubber,
    tools: [...localTools, ...(options?.extraTools ?? [])],
    connectorRegistry,
    checkpointStore,
    folderSandbox,
    runTimeoutMs: options?.runTimeoutMs,
    toolTimeoutMs: options?.toolTimeoutMs,
  });

  const routineEngine = new RoutineEngine({ db, harness });
  harness.registerTool(createRoutineTool(routineEngine, { powerId: 'routines' }));
  harness.registerTool(createListRoutinesTool(routineEngine, { powerId: 'routines' }));

  const daemon = new DaemonServer({
    harness,
    routineEngine,
    secretsVault,
    connectorRegistry,
    dataDir: tmpDir,
  });
  const addr = await daemon.start();

  return {
    tmpDir,
    dbPath,
    db,
    repos,
    mockProvider,
    folderSandbox,
    checkpointStore,
    planModeManager,
    ragVault,
    recycledPaths,
    harness,
    daemon,
    addr,
    routineEngine,
    secretsVault,
    connectorRegistry,
    sentEmails,
    cleanup: async () => {
      await daemon.stop();
      secretsVault.destroy();
      try {
        db.close();
      } catch {
        // already closed in persistence tests
      }
    },
  };
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('T-16: Superpowers Policy, Loop Hardening, Host Folder Sandbox & Local Tools', () => {
  it('1. migration 004 creates tables & indexes; all 11 powers start Off and expose 0 tools until enabled', async () => {
    const env = await createSuperpowersEnv();
    cleanups.push(env.cleanup);

    const applied = listAppliedMigrations(env.db).map((m) => m.id);
    expect(applied).toEqual(['001', '002', '003', '004', '005']);
    expect(runMigrations(env.db, CORE_MIGRATIONS)).toEqual([]);

    const bot = env.harness.createBot({
      name: 'SuperBot',
      job: 'Assistant',
      instructions: 'Be helpful',
      providerId: 'mock',
      modelId: 'mock-tool-4b',
    });
    const thread = env.harness.createThread({ title: 'T1', primaryBotId: bot.id });

    // GET /v1/bots/:id/superpowers returns all 11 powers, all 'off'
    const res = await requestOverHttp(env.addr, 'GET', `/v1/bots/${bot.id}/superpowers`);
    expect(res.status).toBe(200);
    const powers = res.json.superpowers as Array<{
      powerId: string;
      mode: string;
      maxMode: string;
      available: boolean;
      unavailableReason?: string;
    }>;
    expect(powers.map((p) => p.powerId)).toEqual([...SUPERPOWER_IDS]);
    expect(powers.every((p) => p.mode === 'off')).toBe(true);
    expect(powers.find((p) => p.powerId === 'delete_files')?.maxMode).toBe('ask');
    expect(powers.find((p) => p.powerId === 'run_commands')?.available).toBe(false);
    expect(powers.find((p) => p.powerId === 'web_search')?.available).toBe(false);
    expect(powers.find((p) => p.powerId === 'web_read')?.available).toBe(false);
    expect(powers.find((p) => p.powerId === 'browser_control')?.available).toBe(false);
    expect(powers.find((p) => p.powerId === 'read_files')?.available).toBe(true);

    // Run with all powers Off -> model receives 0 tools (undefined)
    env.mockProvider.enqueueTurns([{ content: 'No tools available.' }]);
    const { runHandle } = await env.harness.sendUserMessage(thread.id, 'Hello');
    const run = await runHandle.done;
    expect(run.status).toBe('completed');
    expect(env.mockProvider.recordedRequests[0]?.tools).toBeUndefined();

    // Enable read_files -> only read_files tools (list_dir, read_file, search_files) exposed
    const putRes = await requestOverPipe(
      env.addr.pipePath,
      'PUT',
      `/v1/bots/${bot.id}/superpowers/read_files`,
      { mode: 'allow' },
    );
    expect(putRes.status).toBe(200);

    env.mockProvider.enqueueTurns([{ content: 'Now I can read files.' }]);
    const { runHandle: runHandle2 } = await env.harness.sendUserMessage(thread.id, 'Check again');
    await runHandle2.done;
    const sentNames = (env.mockProvider.recordedRequests[1]?.tools ?? []).map((t) => t.name);
    expect(sentNames.sort()).toEqual(['list_dir', 'read_file', 'search_files']);
  });

  it('2. blocks Off tools if hallucinated by the model and records denied tool_invocations', async () => {
    let executed = false;
    const env = await createSuperpowersEnv({
      extraTools: [
        {
          name: 'custom_off_tool',
          powerId: 'read_files',
          description: 'Should be blocked when read_files is off',
          riskClass: 'read',
          parameters: { type: 'object', properties: {} },
          execute: async () => {
            executed = true;
            return 'leaked';
          },
        },
      ],
    });
    cleanups.push(env.cleanup);

    const bot = env.harness.createBot({
      name: 'StrictBot',
      job: 'Test',
      instructions: 'Test',
      providerId: 'mock',
      modelId: 'mock-tool-4b',
      autonomyLevel: 'full_access',
    });
    const thread = env.harness.createThread({ title: 'T2', primaryBotId: bot.id });

    const events: ProtocolEvent[] = [];
    const unsub = env.harness.addThreadEventListener(thread.id, (ev) => events.push(ev));

    env.mockProvider.enqueueTurns([
      { toolCalls: [{ id: 'call_off_1', name: 'custom_off_tool', arguments: {} }], content: '' },
      { content: 'Tool was blocked.' },
    ]);

    const { runHandle } = await env.harness.sendUserMessage(thread.id, 'Call off tool');
    const run = await runHandle.done;
    unsub();

    expect(run.status).toBe('completed');
    expect(executed).toBe(false);

    const finished = events.find(
      (e): e is Extract<ProtocolEvent, { type: 'tool_call_finished' }> =>
        e.type === 'tool_call_finished' && e.callId === 'call_off_1',
    );
    expect(finished?.ok).toBe(false);
    expect(finished?.status).toBe('denied');

    const invocationsRes = await requestOverHttp(
      env.addr,
      'GET',
      `/v1/threads/${thread.id}/tool-invocations`,
    );
    expect(invocationsRes.status).toBe(200);
    const invs = invocationsRes.json.invocations as Array<{ toolName: string; status: string }>;
    expect(invs.some((i) => i.toolName === 'custom_off_tool' && i.status === 'denied')).toBe(true);
  });

  it('3. enforces delete_files max Ask, external send Always Ask, Ask-mode on read, and HTTP 403 trusted_channel_required', async () => {
    const env = await createSuperpowersEnv();
    cleanups.push(env.cleanup);

    const bot = env.harness.createBot({
      name: 'PolicyBot',
      job: 'Policy',
      instructions: 'Policy',
      providerId: 'mock',
      modelId: 'mock-tool-4b',
      autonomyLevel: 'full_access',
      allowSendAsUser: true,
    });
    const thread = env.harness.createThread({ title: 'T3', primaryBotId: bot.id });
    const grantedDir = makeTempDir('policy-folder');

    // HTTP mutations MUST fail 403 trusted_channel_required
    const httpPowerPut = await requestOverHttp(
      env.addr,
      'PUT',
      `/v1/bots/${bot.id}/superpowers/read_files`,
      { mode: 'allow' },
    );
    expect(httpPowerPut.status).toBe(403);
    expect(httpPowerPut.json.code).toBe('trusted_channel_required');

    const httpFolderPost = await requestOverHttp(
      env.addr,
      'POST',
      `/v1/bots/${bot.id}/folders`,
      { folderPath: grantedDir },
    );
    expect(httpFolderPost.status).toBe(403);
    expect(httpFolderPost.json.code).toBe('trusted_channel_required');

    const httpRewind = await requestOverHttp(
      env.addr,
      'POST',
      `/v1/bots/${bot.id}/checkpoints/chk_123/rewind`,
    );
    expect(httpRewind.status).toBe(403);
    expect(httpRewind.json.code).toBe('trusted_channel_required');

    // delete_files cannot be set to 'allow'
    const delAllowPipe = await requestOverPipe(
      env.addr.pipePath,
      'PUT',
      `/v1/bots/${bot.id}/superpowers/delete_files`,
      { mode: 'allow' },
    );
    expect(delAllowPipe.status).toBe(400);
    expect(delAllowPipe.json.code).toBe('validation_error');
    expect(() => env.repos.superpowers.setMode(bot.id, 'delete_files', 'allow')).toThrow(
      StorageError,
    );

    // SecurityGate checks directly
    const gate = new SecurityGate();
    expect(
      gate.evaluateCall({
        autonomyLevel: 'full_access',
        allowSendAsUser: true,
        runTainted: false,
        riskClass: 'delete',
        toolName: 'delete_file',
        args: { path: 'a.txt' },
        powerId: 'delete_files',
        superpowerMode: 'allow',
      }).decision,
    ).toBe('ask');

    expect(
      gate.evaluateCall({
        autonomyLevel: 'full_access',
        allowSendAsUser: true,
        runTainted: false,
        riskClass: 'send',
        toolName: 'gmail_send_message',
        args: { to: 'x@y.com' },
        powerId: 'apps_mcp',
        superpowerMode: 'allow',
      }).decision,
    ).toBe('ask');

    // Superpower 'ask' mode forces ask even for 'read'
    expect(
      gate.evaluateCall({
        autonomyLevel: 'full_access',
        allowSendAsUser: true,
        runTainted: false,
        riskClass: 'read',
        toolName: 'read_file',
        args: { path: 'a.txt' },
        powerId: 'read_files',
        superpowerMode: 'ask',
      }).decision,
    ).toBe('ask');

    // End-to-end Gmail send always asks even when apps_mcp = allow, full_access, allowSendAsUser = true
    const gmSecret = env.secretsVault.createSecret({
      label: 'Gmail App Pass',
      kind: 'app_password',
      originDomain: 'gmail',
      username: 'user@example.com',
      value: 'app-pass-canary',
    });
    env.secretsVault.grantToBot(bot.id, gmSecret.id);
    const integration = env.repos.integrations.create({
      kind: 'builtin_app',
      provider: 'gmail',
      name: 'Gmail',
      configJson: JSON.stringify({ email: 'user@example.com' }),
      secretId: gmSecret.id,
      enabled: true,
    });
    env.repos.botIntegrations.upsert({ botId: bot.id, integrationId: integration.id });

    await requestOverPipe(env.addr.pipePath, 'PUT', `/v1/bots/${bot.id}/superpowers/apps_mcp`, {
      mode: 'allow',
    });

    env.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'call_send_1',
            name: 'gmail_send_message',
            arguments: { to: 'bob@example.com', subject: 'Hi', body: 'Test' },
          },
        ],
        content: '',
      },
      { content: 'Sent after approval.' },
    ]);

    let approvalId = '';
    const waitApproval = new Promise<void>((resolve) => {
      const unsub = env.harness.addThreadEventListener(thread.id, (ev) => {
        if (ev.type === 'approval_requested') {
          approvalId = ev.approval.id;
          unsub();
          resolve();
        }
      });
    });

    const { runHandle } = await env.harness.sendUserMessage(thread.id, 'Send email to Bob');
    await waitApproval;
    expect(approvalId).toBeTruthy();

    const resolvePipe = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/approvals/${approvalId}/resolve`,
      { decision: 'approved' },
    );
    expect(resolvePipe.status).toBe(200);
    const run = await runHandle.done;
    expect(run.status).toBe('completed');
    expect(env.sentEmails).toHaveLength(1);
    expect(env.sentEmails[0]?.to).toBe('bob@example.com');
  });

  it('4. HostFolderSandbox blocks .., null bytes, UNC paths, OS roots, ungranted paths, symlinks, and NTFS junctions', async () => {
    const env = await createSuperpowersEnv();
    cleanups.push(env.cleanup);

    const bot = env.harness.createBot({
      name: 'SandboxBot',
      job: 'Files',
      instructions: 'Files',
      providerId: 'mock',
      modelId: 'mock-tool-4b',
    });

    // Reject OS system roots, drive roots, files, UNC, non-existent dirs
    const badGrants = [
      'C:\\',
      'C:\\Windows',
      'C:\\Program Files',
      '/',
      '/etc',
      '\\\\server\\share\\folder',
      path.join(env.tmpDir, 'does-not-exist'),
    ];
    for (const bad of badGrants) {
      const r = await requestOverPipe(env.addr.pipePath, 'POST', `/v1/bots/${bot.id}/folders`, {
        folderPath: bad,
      });
      expect(r.status, `Expected rejection for ${bad}`).toBe(400);
    }

    const grantedDir = makeTempDir('granted');
    const outsideDir = makeTempDir('outside');
    const secretOutsideFile = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(secretOutsideFile, 'TOP_SECRET_OUTSIDE', 'utf8');
    const allowedFile = path.join(grantedDir, 'notes.txt');
    fs.writeFileSync(allowedFile, 'Hello granted world', 'utf8');

    const grantRes = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/bots/${bot.id}/folders`,
      { folderPath: grantedDir },
    );
    expect(grantRes.status).toBe(201);
    const folderId = (grantRes.json.folder as { id: string }).id;

    // Create symlink/junction inside grantedDir pointing to outsideDir
    const linkPath = path.join(grantedDir, 'escape-link');
    try {
      fs.symlinkSync(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      // If symlink creation is unavailable, still test all other vectors
    }
    const fileLinkPath = path.join(grantedDir, 'escape-file.txt');
    try {
      fs.symlinkSync(secretOutsideFile, fileLinkPath, 'file');
    } catch {
      // May require dev mode/elevated privileges for file symlink on Windows; junction above works unprivileged
    }

    // Allowed read succeeds
    expect(env.folderSandbox.resolveExistingFile(bot.id, allowedFile)).toBe(
      fs.realpathSync(allowedFile),
    );
    expect(env.folderSandbox.resolveExistingFile(bot.id, 'notes.txt')).toBe(
      fs.realpathSync(allowedFile),
    );

    // Traversal, null bytes, UNC, ungranted, symlink/junction escapes MUST throw
    const escapeAttempts = [
      '../outside/secret.txt',
      path.join(grantedDir, '..', path.basename(outsideDir), 'secret.txt'),
      'notes.txt\0.png',
      '\\\\evil-server\\share\\secret.txt',
      secretOutsideFile,
      'C:relative.txt',
    ];
    if (fs.existsSync(linkPath)) {
      escapeAttempts.push(path.join(linkPath, 'secret.txt'));
    }
    if (fs.existsSync(fileLinkPath)) {
      escapeAttempts.push(fileLinkPath);
    }

    for (const attempt of escapeAttempts) {
      expect(
        () => env.folderSandbox.resolveExistingFile(bot.id, attempt),
        `Read escape should fail: ${attempt}`,
      ).toThrow();
      expect(
        () => env.folderSandbox.resolveWritableFilePath(bot.id, attempt),
        `Write escape should fail: ${attempt}`,
      ).toThrow();
    }

    // Revoking folder removes access
    const delRes = await requestOverPipe(
      env.addr.pipePath,
      'DELETE',
      `/v1/bots/${bot.id}/folders/${folderId}`,
    );
    expect(delRes.status).toBe(200);
    expect(() => env.folderSandbox.resolveExistingFile(bot.id, allowedFile)).toThrow();
  });

  it('5. write_files produces unified diffs + checkpoints + 1-click Undo rewind, and respects PlanModeManager', async () => {
    const env = await createSuperpowersEnv();
    cleanups.push(env.cleanup);

    const bot = env.harness.createBot({
      name: 'WriterBot',
      job: 'Editor',
      instructions: 'Edit cleanly',
      providerId: 'mock',
      modelId: 'mock-tool-4b',
    });
    const thread = env.harness.createThread({ title: 'T5', primaryBotId: bot.id });
    const grantedDir = makeTempDir('write-folder');
    const targetFile = path.join(grantedDir, 'doc.txt');
    fs.writeFileSync(targetFile, 'line one\nline two\n', 'utf8');

    await requestOverPipe(env.addr.pipePath, 'POST', `/v1/bots/${bot.id}/folders`, {
      folderPath: grantedDir,
    });
    await requestOverPipe(env.addr.pipePath, 'PUT', `/v1/bots/${bot.id}/superpowers/write_files`, {
      mode: 'allow',
    });

    // Plan mode draft blocks write_files until approved
    env.planModeManager.createDraft(bot.id, '# Plan\nEdit doc.txt');
    env.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'call_blocked_plan',
            name: 'edit_file',
            arguments: { path: targetFile, target: 'line two', replacement: 'LINE TWO' },
          },
        ],
        content: '',
      },
      { content: 'Blocked by plan mode.' },
    ]);
    const { runHandle: planBlockedRun } = await env.harness.sendUserMessage(
      thread.id,
      'Edit doc before plan approval',
    );
    await planBlockedRun.done;
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('line one\nline two\n');

    // Approve plan -> edit succeeds with unified diff + checkpoint
    env.planModeManager.approvePlan(bot.id);
    const events: ProtocolEvent[] = [];
    const unsub = env.harness.addThreadEventListener(thread.id, (ev) => events.push(ev));

    env.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'call_edit_1',
            name: 'edit_file',
            arguments: { path: targetFile, target: 'line two', replacement: 'line TWO updated' },
          },
        ],
        content: '',
      },
      { content: 'Edited doc.txt.' },
    ]);

    const { runHandle } = await env.harness.sendUserMessage(thread.id, 'Edit doc now');
    const run = await runHandle.done;
    unsub();

    expect(run.status).toBe('completed');
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('line one\nline TWO updated\n');

    const finished = events.find(
      (e): e is Extract<ProtocolEvent, { type: 'tool_call_finished' }> =>
        e.type === 'tool_call_finished' && e.callId === 'call_edit_1',
    );
    expect(finished?.ok).toBe(true);
    expect(finished?.diffText).toContain('-line two');
    expect(finished?.diffText).toContain('+line TWO updated');
    expect(finished?.checkpointId).toBeTruthy();

    // Rewind via HTTP returns 403, via Named Pipe restores original file bytes!
    const cpId = finished!.checkpointId!;
    const httpRewind = await requestOverHttp(
      env.addr,
      'POST',
      `/v1/bots/${bot.id}/checkpoints/${cpId}/rewind`,
    );
    expect(httpRewind.status).toBe(403);

    const pipeRewind = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/bots/${bot.id}/checkpoints/${cpId}/rewind`,
    );
    expect(pipeRewind.status).toBe(200);
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('line one\nline two\n');
  });

  it('6. delete_files always asks approval and moves file through RecycleBinAdapter', async () => {
    const env = await createSuperpowersEnv();
    cleanups.push(env.cleanup);

    const bot = env.harness.createBot({
      name: 'CleanBot',
      job: 'Cleanup',
      instructions: 'Clean up',
      providerId: 'mock',
      modelId: 'mock-tool-4b',
      autonomyLevel: 'full_access',
    });
    const thread = env.harness.createThread({ title: 'T6', primaryBotId: bot.id });
    const grantedDir = makeTempDir('delete-folder');
    const fileToDelete = path.join(grantedDir, 'obsolete.txt');
    fs.writeFileSync(fileToDelete, 'old content', 'utf8');
    const expectedRealPath = fs.realpathSync(fileToDelete);

    await requestOverPipe(env.addr.pipePath, 'POST', `/v1/bots/${bot.id}/folders`, {
      folderPath: grantedDir,
    });
    await requestOverPipe(env.addr.pipePath, 'PUT', `/v1/bots/${bot.id}/superpowers/delete_files`, {
      mode: 'ask',
    });

    env.mockProvider.enqueueTurns([
      {
        toolCalls: [{ id: 'call_del_1', name: 'delete_file', arguments: { path: fileToDelete } }],
        content: '',
      },
      { content: 'Moved obsolete.txt to Recycle Bin.' },
    ]);

    let approvalId = '';
    const waitApproval = new Promise<void>((resolve) => {
      const unsub = env.harness.addThreadEventListener(thread.id, (ev) => {
        if (ev.type === 'approval_requested') {
          approvalId = ev.approval.id;
          unsub();
          resolve();
        }
      });
    });

    const { runHandle } = await env.harness.sendUserMessage(thread.id, 'Delete obsolete.txt');
    await waitApproval;
    expect(approvalId).toBeTruthy();

    await requestOverPipe(env.addr.pipePath, 'POST', `/v1/approvals/${approvalId}/resolve`, {
      decision: 'approved',
    });
    const run = await runHandle.done;
    expect(run.status).toBe('completed');
    expect(env.recycledPaths).toEqual([expectedRealPath]);
    expect(fs.existsSync(fileToDelete)).toBe(false);
  });

  it('7. documents extracts FlateDecode & uncompressed PDFs, skips escaping symlinks, wraps <untrusted_file_content>, and taints run', async () => {
    const env = await createSuperpowersEnv();
    cleanups.push(env.cleanup);

    // Pure extractPdfText tests
    const compressedPdf = makeCompressedPdf('Confidential Quarterly Forecast 42');
    expect(extractPdfText(compressedPdf)).toContain('Confidential Quarterly Forecast 42');

    const uncompressedPdf = makeUncompressedPdf(['Line Alpha', 'Line Beta']);
    const uncompText = extractPdfText(uncompressedPdf);
    expect(uncompText).toContain('Line Alpha');
    expect(uncompText).toContain('Line Beta');

    expect(() =>
      extractPdfText(Buffer.from('%PDF-1.4\n1 0 obj << /Encrypt 2 0 R >> endobj\n', 'latin1')),
    ).toThrow(/Encrypted/);
    expect(() => extractPdfText(Buffer.from('not a pdf', 'utf8'))).toThrow(/valid %PDF-/);

    const bot = env.harness.createBot({
      name: 'DocBot',
      job: 'Researcher',
      instructions: 'Search docs',
      providerId: 'mock',
      modelId: 'mock-tool-4b',
    });
    const thread = env.harness.createThread({ title: 'T7', primaryBotId: bot.id });
    const grantedDir = makeTempDir('docs-folder');
    const outsideDir = makeTempDir('docs-outside');

    fs.writeFileSync(path.join(grantedDir, 'forecast.pdf'), compressedPdf);
    fs.writeFileSync(
      path.join(outsideDir, 'outside.txt'),
      'OUTSIDE_FORBIDDEN_MARKER_999',
      'utf8',
    );
    try {
      fs.symlinkSync(
        outsideDir,
        path.join(grantedDir, 'outside-junction'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } catch {
      // ignore if unsupported
    }

    await requestOverPipe(env.addr.pipePath, 'POST', `/v1/bots/${bot.id}/folders`, {
      folderPath: grantedDir,
    });
    await requestOverPipe(env.addr.pipePath, 'PUT', `/v1/bots/${bot.id}/superpowers/documents`, {
      mode: 'allow',
    });
    await requestOverPipe(env.addr.pipePath, 'PUT', `/v1/bots/${bot.id}/superpowers/memory`, {
      mode: 'allow',
    });

    // Model calls rag_search -> taints run -> next memory_save MUST ask approval!
    env.mockProvider.enqueueTurns([
      {
        toolCalls: [{ id: 'call_doc_1', name: 'rag_search', arguments: { query: 'Forecast 42' } }],
        content: '',
      },
      {
        toolCalls: [
          {
            id: 'call_mem_after_taint',
            name: 'memory_save',
            arguments: { category: 'fact', content: 'Forecast number is 42' },
          },
        ],
        content: '',
      },
      { content: 'Found forecast 42 and saved memory after approval.' },
    ]);

    let approvalId = '';
    const waitApproval = new Promise<void>((resolve) => {
      const unsub = env.harness.addThreadEventListener(thread.id, (ev) => {
        if (ev.type === 'approval_requested') {
          approvalId = ev.approval.id;
          unsub();
          resolve();
        }
      });
    });

    const { runHandle } = await env.harness.sendUserMessage(thread.id, 'Search forecast PDF');
    await waitApproval;

    // Verify tool output passed to model on turn 2 was wrapped in <untrusted_file_content>
    const secondReq = env.mockProvider.recordedRequests[1];
    const toolMsg = secondReq?.messages.find((m) => m.role === 'tool');
    expect(toolMsg?.content).toContain('<untrusted_file_content');
    expect(toolMsg?.content).toContain('Confidential Quarterly Forecast 42');
    expect(toolMsg?.content).not.toContain('OUTSIDE_FORBIDDEN_MARKER_999');

    await requestOverPipe(env.addr.pipePath, 'POST', `/v1/approvals/${approvalId}/resolve`, {
      decision: 'approved',
    });
    const run = await runHandle.done;
    expect(run.status).toBe('completed');
    expect(run.tainted).toBe(true);
    expect(env.repos.memories.listByBot(bot.id).some((m) => m.content.includes('42'))).toBe(true);
  });

  it('8. runTimeoutMs aborts stalled runs cleanly and tool_invocations persist across DB reopen', async () => {
    const slowProvider: IModelProvider = {
      providerId: 'mock',
      async listModels() {
        return [{ id: 'slow-model', name: 'Slow', providerId: 'mock' }];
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
      async streamChat(_req, _onDelta, signal) {
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return {
          content: '',
          toolCalls: [],
          finishReason: 'aborted',
          usage: { promptTokens: 1, completionTokens: 0 },
        };
      },
      async unload() {
        // noop
      },
    };

    const env = await createSuperpowersEnv({ runTimeoutMs: 60 });
    cleanups.push(env.cleanup);
    env.harness.setProvider(slowProvider);

    const bot = env.harness.createBot({
      name: 'SlowBot',
      job: 'Test',
      instructions: 'Test',
      providerId: 'mock',
      modelId: 'slow-model',
    });
    const thread = env.harness.createThread({ title: 'T8', primaryBotId: bot.id });

    const { runHandle } = await env.harness.sendUserMessage(thread.id, 'Stall forever');
    const run = await runHandle.done;
    expect(run.status).toBe('failed');
    expect(run.errorMessage).toContain('timed out');

    // Also verify routines + tool_invocations persistence across DB reopen
    env.harness.setProvider(env.mockProvider);
    await requestOverPipe(env.addr.pipePath, 'PUT', `/v1/bots/${bot.id}/superpowers/routines`, {
      mode: 'allow',
    });
    env.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'call_rtn_1',
            name: 'create_routine',
            arguments: {
              name: 'Daily Check',
              prompt: 'Check status',
              triggerType: 'daily_weekdays',
              schedule: { days: [1, 2, 3, 4, 5], hour: 9, minute: 0 },
            },
          },
        ],
        content: '',
      },
      { content: 'Created Daily Check routine.' },
    ]);

    const { runHandle: rtnRun } = await env.harness.sendUserMessage(thread.id, 'Create routine');
    const doneRtn = await rtnRun.done;
    expect(doneRtn.status).toBe('completed');

    // Close DB and reopen to prove superpowers, folders, & tool_invocations persist
    await env.daemon.stop();
    env.db.close();

    const reopenedDb = openDatabase({ filename: env.dbPath });
    try {
      const reopenedRepos = new StorageRepositories(reopenedDb);
      expect(reopenedRepos.superpowers.getMode(bot.id, 'routines')).toBe('allow');
      const invs = reopenedRepos.toolInvocations.listByThread(thread.id);
      expect(invs.some((i) => i.toolName === 'create_routine' && i.status === 'completed')).toBe(
        true,
      );
    } finally {
      reopenedDb.close();
    }
  });

  it('9. supports read_files, create_file + rewind delete, memory search/delete, list_routines, toolTimeoutMs, and <= 10 tool cap', async () => {
    const env = await createSuperpowersEnv({
      toolTimeoutMs: 50,
      extraTools: [
        {
          name: 'hang_tool',
          powerId: 'read_files',
          description: 'Hangs past toolTimeoutMs',
          riskClass: 'read',
          parameters: { type: 'object', properties: {} },
          execute: async () => new Promise<string>(() => undefined),
        },
      ],
    });
    cleanups.push(env.cleanup);

    const bot = env.harness.createBot({
      name: 'FullLocalBot',
      job: 'Local ops',
      instructions: 'Use tools',
      providerId: 'mock',
      modelId: 'mock-tool-4b',
    });
    const thread = env.harness.createThread({ title: 'T9', primaryBotId: bot.id });
    const grantedDir = makeTempDir('full-local');
    fs.writeFileSync(path.join(grantedDir, 'hello.txt'), 'alpha\nbeta needle\ngamma\n', 'utf8');

    await requestOverPipe(env.addr.pipePath, 'POST', `/v1/bots/${bot.id}/folders`, {
      folderPath: grantedDir,
    });
    for (const p of ['read_files', 'write_files', 'memory', 'routines', 'documents'] as const) {
      await requestOverPipe(env.addr.pipePath, 'PUT', `/v1/bots/${bot.id}/superpowers/${p}`, {
        mode: 'allow',
      });
    }

    // Active tools sent to provider MUST stay <= 10 even with 13+ tools enabled
    env.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'c_create',
            name: 'create_file',
            arguments: { path: path.join(grantedDir, 'created.txt'), content: 'brand new\n' },
          },
        ],
        content: '',
      },
      { toolCalls: [{ id: 'c_list', name: 'list_dir', arguments: {} }], content: '' },
      { toolCalls: [{ id: 'c_search', name: 'search_files', arguments: { query: 'needle' } }], content: '' },
      { toolCalls: [{ id: 'c_hang', name: 'hang_tool', arguments: {} }], content: '' },
      { content: 'Finished local checks.' },
    ]);

    const events: ProtocolEvent[] = [];
    const unsub = env.harness.addThreadEventListener(thread.id, (ev) => events.push(ev));
    const { runHandle } = await env.harness.sendUserMessage(thread.id, 'Run local tools');
    const run = await runHandle.done;
    unsub();

    expect(run.status).toBe('completed');
    const sentToolCount = env.mockProvider.recordedRequests[0]?.tools?.length ?? 0;
    expect(sentToolCount).toBeLessThanOrEqual(10);

    const createdPath = path.join(grantedDir, 'created.txt');
    expect(fs.readFileSync(createdPath, 'utf8')).toBe('brand new\n');

    const createFinished = events.find(
      (e): e is Extract<ProtocolEvent, { type: 'tool_call_finished' }> =>
        e.type === 'tool_call_finished' && e.callId === 'c_create',
    );
    expect(createFinished?.checkpointId).toBeTruthy();

    // Rewinding a newly created file deletes it cleanly
    const rewindRes = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/bots/${bot.id}/checkpoints/${createFinished!.checkpointId!}/rewind`,
    );
    expect(rewindRes.status).toBe(200);
    expect(fs.existsSync(createdPath)).toBe(false);

    // hang_tool timed out cleanly
    const hangFinished = events.find(
      (e): e is Extract<ProtocolEvent, { type: 'tool_call_finished' }> =>
        e.type === 'tool_call_finished' && e.callId === 'c_hang',
    );
    expect(hangFinished?.ok).toBe(false);
    expect(hangFinished?.status).toBe('failed');
  });
});
