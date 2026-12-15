import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  MAX_MEMORIES_PER_BOT,
  type IModelProvider,
  type ProviderId,
  type SearchResult,
  type Thread,
} from '@sanctum/contracts';
import { openDatabase } from '@sanctum/core/storage';
import { MockModelProvider } from '@sanctum/core/providers';
import { MockContainerRuntime } from '@sanctum/core/computer';
import { AuditLog } from '@sanctum/core/security';
import { AgentHarness, type HarnessTool } from '@sanctum/core/harness';
import { DaemonServer, type DaemonServerAddress } from '@sanctum/daemon';

interface TestEnv {
  tmpDir: string;
  dbPath: string;
  db: ReturnType<typeof openDatabase>;
  auditPath: string;
  headPath: string;
  hmacKey: Buffer;
  mockProvider: MockModelProvider;
  harness: AgentHarness;
  daemon: DaemonServer;
  addr: DaemonServerAddress;
  cleanup: () => Promise<void>;
}

async function createTestEnv(tools: HarnessTool[] = []): Promise<TestEnv> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t11-'));
  const dbPath = path.join(tmpDir, 'sanctum.db');
  const db = openDatabase({ filename: dbPath });
  const auditPath = path.join(tmpDir, 'audit.jsonl');
  const headPath = path.join(tmpDir, 'audit_head.json');
  const hmacKey = crypto.randomBytes(32);

  const auditLog = new AuditLog({ auditPath, headPath, hmacKey });
  const mockProvider = new MockModelProvider();
  const mockContainer = new MockContainerRuntime();

  const providers = new Map<ProviderId, IModelProvider>([['mock', mockProvider]]);
  const harness = new AgentHarness({
    db,
    providers,
    auditLog,
    containerRuntime: mockContainer,
    tools,
  });

  const daemon = new DaemonServer({ harness, dataDir: tmpDir });
  const addr = await daemon.start();

  return {
    tmpDir,
    dbPath,
    db,
    auditPath,
    headPath,
    hmacKey,
    mockProvider,
    harness,
    daemon,
    addr,
    cleanup: async () => {
      await daemon.stop();
      try {
        db.close();
      } catch {
        // already closed in reopen test
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function requestOverPipe(
  pipePath: string,
  method: string,
  urlPath: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<{ status: number; json: Record<string, unknown>; raw: Buffer; contentType: string }> {
  return new Promise((resolve, reject) => {
    const isBuffer = Buffer.isBuffer(body);
    const payload = isBuffer
      ? body
      : body !== undefined
        ? Buffer.from(JSON.stringify(body), 'utf8')
        : undefined;
    const req = http.request(
      {
        socketPath: pipePath,
        path: urlPath,
        method,
        headers: {
          ...(payload
            ? {
                'content-type': isBuffer ? 'application/octet-stream' : 'application/json',
                'content-length': payload.length,
              }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          const contentType = String(res.headers['content-type'] ?? '');
          let json: Record<string, unknown> = {};
          if (contentType.includes('application/json') && raw.length > 0) {
            json = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
          }
          resolve({
            status: res.statusCode ?? 0,
            json,
            raw,
            contentType,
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
): Promise<{ status: number; json: Record<string, unknown>; raw: Buffer; contentType: string }> {
  const isBuffer = Buffer.isBuffer(body);
  const res = await fetch(`${addr.httpUrl}${urlPath}`, {
    method,
    headers: {
      authorization: `Bearer ${addr.bearerToken}`,
      ...(body !== undefined
        ? { 'content-type': isBuffer ? 'application/octet-stream' : 'application/json' }
        : {}),
    },
    ...(body !== undefined ? { body: isBuffer ? new Uint8Array(body) : JSON.stringify(body) } : {}),
  });
  const raw = Buffer.from(await res.arrayBuffer());
  const contentType = res.headers.get('content-type') ?? '';
  let json: Record<string, unknown> = {};
  if (contentType.includes('application/json') && raw.length > 0) {
    json = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
  }
  return {
    status: res.status,
    json,
    raw,
    contentType,
  };
}

// Valid minimal 1x1 PNG bytes
const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

describe('T-11 Integration: Tabs Persistence, Safe Rerun, Bot Transfer, Backgrounds & FTS5 Search', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('1. persists browser-style tab open/close/reopen/rename/reorder/active state across DB reopen & purges deleted tab', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const bot = env.harness.createBot({
      name: 'Atlas',
      job: 'Tab coordinator',
      instructions: 'Be helpful.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });

    const tab1 = env.harness.createThread({ title: 'Tab One', primaryBotId: bot.id });
    const tab2 = env.harness.createThread({ title: 'Tab Two', primaryBotId: bot.id });
    const tab3 = env.harness.createThread({ title: 'Tab Three', primaryBotId: bot.id });

    env.harness.repos.messages.append({
      threadId: tab1.id,
      senderType: 'user',
      contentMd: 'TabOneSecretPhrase keep me safe',
    });
    env.harness.repos.messages.append({
      threadId: tab3.id,
      senderType: 'user',
      contentMd: 'TabThreePurgedPhrase delete me',
    });

    // Rename tab2, close tab1 (keeps history), set tab2 active
    const patch2 = await requestOverPipe(env.addr.pipePath, 'PATCH', `/v1/threads/${tab2.id}`, {
      title: 'Renamed Two',
      isActiveTab: true,
    });
    expect(patch2.status).toBe(200);

    const close1 = await requestOverPipe(env.addr.pipePath, 'PATCH', `/v1/threads/${tab1.id}`, {
      tabOpen: false,
    });
    expect(close1.status).toBe(200);

    // Reopen tab1 and make it active
    const reopen1 = await requestOverPipe(env.addr.pipePath, 'PATCH', `/v1/threads/${tab1.id}`, {
      tabOpen: true,
      isActiveTab: true,
    });
    expect(reopen1.status).toBe(200);

    // Reorder: [tab3, tab1, tab2]
    const reorderRes = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/bots/${bot.id}/threads/reorder`,
      { orderedThreadIds: [tab3.id, tab1.id, tab2.id] },
    );
    expect(reorderRes.status).toBe(200);

    // Delete tab3
    const del3 = await requestOverPipe(env.addr.pipePath, 'DELETE', `/v1/threads/${tab3.id}`);
    expect(del3.status).toBe(200);

    // Stop daemon and close/reopen DB to prove full persistence across restarts
    await env.daemon.stop();
    env.db.close();

    const reopenedDb = openDatabase({ filename: env.dbPath });
    try {
      const reopenedHarness = new AgentHarness({
        db: reopenedDb,
        providers: new Map<ProviderId, IModelProvider>([['mock', env.mockProvider]]),
        auditLog: new AuditLog({
          auditPath: env.auditPath,
          headPath: env.headPath,
          hmacKey: env.hmacKey,
        }),
      });

      const persistedTabs = reopenedHarness.listThreads(bot.id);
      expect(persistedTabs.map((t) => t.id)).toEqual([tab1.id, tab2.id]);
      expect(persistedTabs[0]?.tabOpen).toBe(true);
      expect(persistedTabs[0]?.isActiveTab).toBe(true);
      expect(persistedTabs[1]?.title).toBe('Renamed Two');
      expect(persistedTabs[1]?.isActiveTab).toBe(false);
      expect(persistedTabs[0]!.tabOrder).toBeLessThan(persistedTabs[1]!.tabOrder);

      // Tab 1 messages still intact
      const tab1Msgs = reopenedHarness.listMessages(tab1.id);
      expect(tab1Msgs).toHaveLength(1);
      expect(tab1Msgs[0]?.contentMd).toContain('TabOneSecretPhrase');

      // Deleted Tab 3 messages purged from FTS5
      const deletedSearch = reopenedHarness.searchMessages({ query: 'TabThreePurgedPhrase' });
      expect(deletedSearch).toHaveLength(0);
    } finally {
      reopenedDb.close();
    }
  });

  it('2. previews bot deletion, atomically transfers chats/memories (respecting 200-note cap)/files, and purges deleted bot from FTS5', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const sourceBot = env.harness.createBot({
      name: 'Sanctum',
      job: 'Legacy bot',
      instructions: 'Migrated bot.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });
    const targetBot = env.harness.createBot({
      name: 'Nova',
      job: 'Active assistant',
      instructions: 'Help user.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });

    const t1 = env.harness.createThread({ title: 'Legacy Chat', primaryBotId: sourceBot.id });
    env.harness.repos.messages.append({
      threadId: t1.id,
      senderType: 'user',
      contentMd: 'TransferableChatToken from Sanctum',
    });
    env.harness.repos.messages.append({
      threadId: t1.id,
      senderType: 'bot',
      senderBotId: sourceBot.id,
      contentMd: 'Bot reply from Sanctum',
    });

    env.harness.createMemory({
      botId: sourceBot.id,
      category: 'fact',
      content: 'Pinned source memory',
      pinned: true,
      provenance: 'user',
    });
    env.harness.createMemory({
      botId: sourceBot.id,
      category: 'fact',
      content: 'Unpinned overflow memory',
      pinned: false,
      provenance: 'user',
    });

    env.harness.repos.routines.upsert({
      botId: sourceBot.id,
      name: 'Legacy Routine',
      prompt: 'Check status',
      triggerType: 'once',
      scheduleJson: '{}',
    });

    // Put 199 memories on targetBot so only 1 slot remains (200-note cap)
    for (let i = 0; i < MAX_MEMORIES_PER_BOT - 1; i++) {
      env.harness.createMemory({
        botId: targetBot.id,
        category: 'fact',
        content: `Target existing note #${i}`,
        provenance: 'user',
      });
    }

    // Create a file in sourceBot's workspace
    const srcFilesDir = path.join(env.tmpDir, 'bots', sourceBot.id, 'files');
    fs.mkdirSync(srcFilesDir, { recursive: true });
    fs.writeFileSync(path.join(srcFilesDir, 'notes.txt'), 'important workspace file', 'utf8');

    // Delete preview
    const previewRes = await requestOverHttp(
      env.addr,
      'GET',
      `/v1/bots/${sourceBot.id}/delete-preview`,
    );
    expect(previewRes.status).toBe(200);
    expect(previewRes.json.preview).toEqual({
      botId: sourceBot.id,
      threadCount: 1,
      messageCount: 2,
      memoryCount: 2,
      routineCount: 1,
      researchJobCount: 0,
    });

    // Transfer over Named Pipe
    const transferRes = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/bots/${sourceBot.id}/transfer`,
      { targetBotId: targetBot.id },
    );
    expect(transferRes.status).toBe(200);
    expect(transferRes.json).toEqual({
      sourceBotId: sourceBot.id,
      targetBotId: targetBot.id,
      movedThreads: 1,
      movedMemories: 1,
      droppedMemories: 1,
      copiedFiles: 1,
    });

    expect(env.harness.getBot(sourceBot.id)).toBeNull();
    expect(env.harness.listThreads(targetBot.id).map((t: Thread) => t.id)).toContain(t1.id);
    expect(env.harness.listMemories(targetBot.id)).toHaveLength(MAX_MEMORIES_PER_BOT);
    expect(
      env.harness.listMemories(targetBot.id).some((m) => m.content === 'Pinned source memory'),
    ).toBe(true);
    expect(
      fs.readFileSync(path.join(env.tmpDir, 'bots', targetBot.id, 'files', 'notes.txt'), 'utf8'),
    ).toBe('important workspace file');

    // Transferred messages remain searchable under targetBot
    const searchAfterTransfer = await requestOverHttp(
      env.addr,
      'GET',
      '/v1/search?q=TransferableChatToken',
    );
    expect(searchAfterTransfer.status).toBe(200);
    const hits = searchAfterTransfer.json.results as SearchResult[];
    expect(hits).toHaveLength(1);
    expect(hits[0]?.botId).toBe(targetBot.id);

    // Delete targetBot over Named Pipe -> FTS5 must return 0 results
    const delTarget = await requestOverPipe(env.addr.pipePath, 'DELETE', `/v1/bots/${targetBot.id}`);
    expect(delTarget.status).toBe(200);
    expect(env.harness.searchMessages({ query: 'TransferableChatToken' })).toHaveLength(0);
  });

  it('3. message edit, delete & safe rerun NEVER auto-repeats a previously executed send tool even on full_access + allowSendAsUser', async () => {
    const sentPayloads: Array<{ to: string; body: string }> = [];
    const sendTool: HarnessTool = {
      name: 'send_email',
      description: 'Send an email on behalf of the user',
      parameters: {
        type: 'object',
        properties: {
          to: { type: 'string' },
          body: { type: 'string' },
        },
        required: ['to', 'body'],
      },
      zodSchema: z.object({ to: z.string().email(), body: z.string().min(1) }),
      riskClass: 'send',
      summarize: (args) => `Send email to ${String(args.to)}`,
      execute: async (args) => {
        sentPayloads.push({ to: String(args.to), body: String(args.body) });
        return `Sent to ${String(args.to)}`;
      },
    };

    const env = await createTestEnv([sendTool]);
    cleanups.push(env.cleanup);

    const bot = env.harness.createBot({
      name: 'AutoMailer',
      job: 'Email sender',
      instructions: 'Send emails when asked.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
      autonomyLevel: 'full_access',
      allowSendAsUser: true,
    });
    const thread = env.harness.createThread({ title: 'Email Tab', primaryBotId: bot.id });

    // Original branch: auto-executes send_email (no approval needed on full_access + allowSendAsUser)
    env.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'call_1',
            name: 'send_email',
            arguments: { to: 'alice@example.com', body: 'Draft v1' },
          },
        ],
      },
      { content: 'Sent Draft v1 to Alice.' },
    ]);

    const first = await env.harness.sendUserMessage(thread.id, 'Please send draft v1 to Alice');
    const firstDone = await first.runHandle.done;
    expect(firstDone.status).toBe('completed');
    expect(sentPayloads).toHaveLength(1);

    // Follow-up user prompt that we will also delete/supersede
    env.mockProvider.enqueueTurn({ content: 'Follow-up acknowledged.' });
    const second = await env.harness.sendUserMessage(thread.id, 'SecondPromptToDelete');
    await second.runHandle.done;

    // Cannot edit a bot message
    const msgsBefore = env.harness.listMessages(thread.id);
    const botMsg = msgsBefore.find((m) => m.senderType === 'bot')!;
    const editBotMsgRes = await requestOverPipe(
      env.addr.pipePath,
      'PATCH',
      `/v1/threads/${thread.id}/messages/${botMsg.id}`,
      { contentMd: 'Tamper' },
    );
    expect(editBotMsgRes.status).toBe(403);

    // Delete second user message over Named Pipe and verify purged from FTS5
    const delSecond = await requestOverPipe(
      env.addr.pipePath,
      'DELETE',
      `/v1/threads/${thread.id}/messages/${second.message.id}`,
    );
    expect(delSecond.status).toBe(200);
    expect(env.harness.searchMessages({ query: 'SecondPromptToDelete' })).toHaveLength(0);

    // Edit first message without rerun first -> updates FTS5
    const editFirst = await requestOverPipe(
      env.addr.pipePath,
      'PATCH',
      `/v1/threads/${thread.id}/messages/${first.message.id}`,
      { contentMd: 'UniqueEditedPromptToken send to Alice' },
    );
    expect(editFirst.status).toBe(200);
    expect(env.harness.searchMessages({ query: 'UniqueEditedPromptToken' })).toHaveLength(1);

    // Now rerun from first user message; model tries send_email again
    env.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'call_rerun_1',
            name: 'send_email',
            arguments: { to: 'alice@example.com', body: 'Draft v2' },
          },
        ],
      },
      { content: 'Sent Draft v2 after your approval.' },
    ]);

    let capturedApprovalId = '';
    let capturedSummary = '';
    const approvalRequestedPromise = new Promise<void>((resolve) => {
      const unsub = env.harness.addThreadEventListener(thread.id, (ev) => {
        if (ev.type === 'approval_requested') {
          capturedApprovalId = ev.approval.id;
          capturedSummary = ev.approval.summaryText;
          unsub();
          resolve();
        }
      });
    });

    const rerunRes = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/threads/${thread.id}/messages/${first.message.id}/rerun`,
      { contentMd: 'Rerun: send Draft v2 to Alice' },
    );
    expect(rerunRes.status).toBe(202);
    expect(rerunRes.json.priorSideEffectsCount).toBe(1);

    // Must pause for explicit approval despite full_access + allowSendAsUser = true!
    await approvalRequestedPromise;
    expect(capturedApprovalId).toBeTruthy();
    expect(capturedSummary).toContain(
      'This action was already taken earlier in this chat — approve to run again?',
    );
    expect(sentPayloads).toHaveLength(1);

    // Superseded bot messages were deleted
    const msgsDuringApproval = env.harness.listMessages(thread.id);
    expect(msgsDuringApproval).toHaveLength(1);
    expect(msgsDuringApproval[0]?.contentMd).toBe('Rerun: send Draft v2 to Alice');

    // Approve over Named Pipe -> now executes the second send
    const approveRes = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/approvals/${capturedApprovalId}/resolve`,
      { decision: 'approved' },
    );
    expect(approveRes.status).toBe(200);

    const rerunRunId = (rerunRes.json.run as { id: string }).id;
    await new Promise<void>((resolve) => {
      const poll = () => {
        const run = env.harness.getRun(rerunRunId);
        if (run?.status === 'completed') resolve();
        else setTimeout(poll, 10);
      };
      poll();
    });

    expect(sentPayloads).toEqual([
      { to: 'alice@example.com', body: 'Draft v1' },
      { to: 'alice@example.com', body: 'Draft v2' },
    ]);
  });

  it('4. validates background uploads, blocks path traversal/non-images, and persists global + per-bot overrides', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const bot = env.harness.createBot({
      name: 'CanvasBot',
      job: 'Designer',
      instructions: 'Design.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });

    // Default global background
    const getDef = await requestOverHttp(env.addr, 'GET', '/v1/settings/background');
    expect(getDef.status).toBe(200);
    expect(getDef.json.background).toEqual({
      kind: 'none',
      presetId: null,
      imageFilename: null,
      dim: 0,
    });

    // Reject non-image upload
    const badUpload = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      '/v1/backgrounds/upload',
      Buffer.from('not-an-image-payload', 'utf8'),
    );
    expect(badUpload.status).toBe(400);
    expect(badUpload.json.code).toBe('validation_error');

    // Upload valid PNG
    const goodUpload = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      '/v1/backgrounds/upload',
      VALID_PNG_BYTES,
    );
    expect(goodUpload.status).toBe(201);
    const filename = String(goodUpload.json.filename);
    expect(filename).toMatch(/^[a-f0-9]{64}\.png$/);

    // Read back uploaded image
    const fetchBg = await requestOverHttp(env.addr, 'GET', `/v1/backgrounds/${filename}`);
    expect(fetchBg.status).toBe(200);
    expect(fetchBg.contentType).toBe('image/png');
    expect(fetchBg.raw.equals(VALID_PNG_BYTES)).toBe(true);

    // Reject path traversal
    const traversal1 = await requestOverHttp(
      env.addr,
      'GET',
      '/v1/backgrounds/..%2F..%2Fsanctum.db',
    );
    expect(traversal1.status).toBe(400);
    const traversal2 = await requestOverHttp(env.addr, 'GET', '/v1/backgrounds/not-a-hash.png');
    expect(traversal2.status).toBe(400);

    // Persist global preset background
    const putGlobal = await requestOverPipe(env.addr.pipePath, 'PUT', '/v1/settings/background', {
      kind: 'preset',
      presetId: 'calm-slate',
      dim: 25,
    });
    expect(putGlobal.status).toBe(200);
    const getGlobal = await requestOverHttp(env.addr, 'GET', '/v1/settings/background');
    expect(getGlobal.json.background).toEqual({
      kind: 'preset',
      presetId: 'calm-slate',
      dim: 25,
    });

    // Reject dim > 80
    const badDim = await requestOverPipe(env.addr.pipePath, 'PUT', '/v1/settings/background', {
      kind: 'preset',
      presetId: 'calm-slate',
      dim: 90,
    });
    expect(badDim.status).toBe(400);

    // Set per-bot image override
    const putBotBg = await requestOverPipe(
      env.addr.pipePath,
      'PUT',
      `/v1/bots/${bot.id}/background`,
      { kind: 'image', imageFilename: filename, dim: 45 },
    );
    expect(putBotBg.status).toBe(200);
    const storedBot = env.harness.getBot(bot.id);
    expect(JSON.parse(storedBot!.backgroundJson!)).toEqual({
      kind: 'image',
      imageFilename: filename,
      dim: 45,
    });

    // Reset per-bot override
    const resetBotBg = await requestOverPipe(
      env.addr.pipePath,
      'PUT',
      `/v1/bots/${bot.id}/background`,
      { reset: true },
    );
    expect(resetBotBg.status).toBe(200);
    expect(env.harness.getBot(bot.id)?.backgroundJson).toBeNull();
  });

  it('5. universal FTS5 search supports sender=user filter, highlights matches, handles special chars, and excludes deleted items', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const botA = env.harness.createBot({
      name: 'Alpha',
      job: 'Analyst',
      instructions: 'Analyze.',
      avatar: 'bot-alpha.webp',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });
    const botB = env.harness.createBot({
      name: 'Beta',
      job: 'Writer',
      instructions: 'Write.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });

    const thrA = env.harness.createThread({ title: 'Alpha Q4', primaryBotId: botA.id });
    const thrB = env.harness.createThread({ title: 'Beta Q4', primaryBotId: botB.id });

    env.harness.repos.messages.append({
      threadId: thrA.id,
      senderType: 'user',
      contentMd: 'Prepare the quarterly revenue breakdown',
    });
    env.harness.repos.messages.append({
      threadId: thrA.id,
      senderType: 'bot',
      senderBotId: botA.id,
      contentMd: 'Here is the quarterly margin analysis',
    });
    const userMsgB = env.harness.repos.messages.append({
      threadId: thrB.id,
      senderType: 'user',
      contentMd: 'Draft quarterly newsletter',
    });

    // All senders
    const allRes = await requestOverHttp(env.addr, 'GET', '/v1/search?q=quarterly&sender=all');
    expect(allRes.status).toBe(200);
    const allHits = allRes.json.results as SearchResult[];
    expect(allHits).toHaveLength(3);
    expect(allHits.some((r) => r.snippet.includes('<mark>'))).toBe(true);

    // My prompts only (sender=user)
    const userOnlyRes = await requestOverHttp(env.addr, 'GET', '/v1/search?q=quarterly&sender=user');
    expect(userOnlyRes.status).toBe(200);
    const userHits = userOnlyRes.json.results as SearchResult[];
    expect(userHits).toHaveLength(2);
    expect(userHits.every((r) => r.senderType === 'user')).toBe(true);

    // Filter by botId
    const botARes = await requestOverHttp(
      env.addr,
      'GET',
      `/v1/search?q=quarterly&botId=${encodeURIComponent(botA.id)}`,
    );
    expect(botARes.status).toBe(200);
    expect((botARes.json.results as SearchResult[]).every((r) => r.botId === botA.id)).toBe(true);

    // Special FTS5 operator characters do not crash
    const weirdRes = await requestOverHttp(
      env.addr,
      'GET',
      `/v1/search?q=${encodeURIComponent('OR (quarterly): *?')}`,
    );
    expect(weirdRes.status).toBe(200);

    // Deleting message removes it from search
    await requestOverPipe(
      env.addr.pipePath,
      'DELETE',
      `/v1/threads/${thrB.id}/messages/${userMsgB.id}`,
    );
    const afterMsgDel = await requestOverHttp(env.addr, 'GET', '/v1/search?q=newsletter');
    expect(afterMsgDel.json.results).toHaveLength(0);
  });

  it('6. rejects ALL T-11 mutations over HTTP Bearer with 403 trusted_channel_required', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const bot1 = env.harness.createBot({
      name: 'Bot1',
      job: 'J1',
      instructions: 'I1',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });
    const bot2 = env.harness.createBot({
      name: 'Bot2',
      job: 'J2',
      instructions: 'I2',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });
    const thr = env.harness.createThread({ title: 'T1', primaryBotId: bot1.id });
    const msg = env.harness.repos.messages.append({
      threadId: thr.id,
      senderType: 'user',
      contentMd: 'Hello',
    });

    const httpMutations: Array<{ method: string; path: string; body?: unknown }> = [
      { method: 'PATCH', path: `/v1/threads/${thr.id}`, body: { title: 'X' } },
      { method: 'DELETE', path: `/v1/threads/${thr.id}` },
      {
        method: 'POST',
        path: `/v1/bots/${bot1.id}/threads/reorder`,
        body: { orderedThreadIds: [thr.id] },
      },
      { method: 'POST', path: `/v1/bots/${bot1.id}/transfer`, body: { targetBotId: bot2.id } },
      { method: 'DELETE', path: `/v1/bots/${bot1.id}` },
      {
        method: 'PATCH',
        path: `/v1/threads/${thr.id}/messages/${msg.id}`,
        body: { contentMd: 'Edit' },
      },
      { method: 'DELETE', path: `/v1/threads/${thr.id}/messages/${msg.id}` },
      { method: 'POST', path: `/v1/threads/${thr.id}/messages/${msg.id}/rerun`, body: {} },
      {
        method: 'PUT',
        path: '/v1/settings/background',
        body: { kind: 'preset', presetId: 'calm-slate', dim: 10 },
      },
      {
        method: 'PUT',
        path: `/v1/bots/${bot1.id}/background`,
        body: { kind: 'preset', presetId: 'calm-slate', dim: 10 },
      },
      { method: 'POST', path: '/v1/backgrounds/upload', body: VALID_PNG_BYTES },
    ];

    for (const req of httpMutations) {
      const res = await requestOverHttp(env.addr, req.method, req.path, req.body);
      expect(res.status, `${req.method} ${req.path} should return 403`).toBe(403);
      expect(res.json.code, `${req.method} ${req.path} code`).toBe('trusted_channel_required');
    }
  });
});
