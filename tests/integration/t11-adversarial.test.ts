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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t11-adv-'));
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

function waitForRunDone(harness: AgentHarness, runId: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const poll = () => {
      const run = harness.getRun(runId);
      if (run && (run.status === 'completed' || run.status === 'failed' || run.status === 'stopped')) {
        resolve(run.status);
        return;
      }
      if (Date.now() - start > 5000) {
        reject(new Error(`Timed out waiting for run ${runId} (status=${run?.status})`));
        return;
      }
      setTimeout(poll, 10);
    };
    poll();
  });
}

function waitForNextApproval(harness: AgentHarness, threadId: string): Promise<{ id: string; summaryText: string; toolName: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsub();
      reject(new Error(`Timed out waiting for approval_requested on thread ${threadId}`));
    }, 5000);
    const unsub = harness.addThreadEventListener(threadId, (ev) => {
      if (ev.type === 'approval_requested') {
        clearTimeout(timer);
        unsub();
        resolve({
          id: ev.approval.id,
          summaryText: ev.approval.summaryText,
          toolName: ev.approval.toolName,
        });
      }
    });
  });
}

// Valid minimal 1x1 PNG bytes
const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

describe('T-11 Adversarial QA Suite', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('1a. Safe Rerun Guard persists across DB reopen, forces approval on unmodified/edited rerun, different args, different send tool, and 2nd rerun', async () => {
    const executedLog: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const sendEmailTool: HarnessTool = {
      name: 'send_email',
      description: 'Send an email',
      parameters: {
        type: 'object',
        properties: { to: { type: 'string' }, body: { type: 'string' } },
        required: ['to', 'body'],
      },
      zodSchema: z.object({ to: z.string(), body: z.string() }),
      riskClass: 'send',
      summarize: (args) => `Send email to ${String(args.to)}`,
      execute: async (args) => {
        executedLog.push({ tool: 'send_email', args });
        return `Email sent to ${String(args.to)}`;
      },
    };
    const sendSlackTool: HarnessTool = {
      name: 'send_slack_message',
      description: 'Send a Slack message (different tool, same send riskClass)',
      parameters: {
        type: 'object',
        properties: { channel: { type: 'string' }, text: { type: 'string' } },
        required: ['channel', 'text'],
      },
      zodSchema: z.object({ channel: z.string(), text: z.string() }),
      riskClass: 'send',
      summarize: (args) => `Post to #${String(args.channel)}`,
      execute: async (args) => {
        executedLog.push({ tool: 'send_slack_message', args });
        return `Posted to #${String(args.channel)}`;
      },
    };

    const env = await createTestEnv([sendEmailTool, sendSlackTool]);
    cleanups.push(env.cleanup);

    const bot = env.harness.createBot({
      name: 'FullAutoMailer',
      job: 'Mailer',
      instructions: 'Send messages.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
      autonomyLevel: 'full_access',
      allowSendAsUser: true,
    });
    const thread = env.harness.createThread({ title: 'Side Effect Tab', primaryBotId: bot.id });

    // Turn 1: send_email auto-executes under full_access + allowSendAsUser=true
    env.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'call_orig',
            name: 'send_email',
            arguments: { to: 'alice@example.com', body: 'Original v1' },
          },
        ],
      },
      { content: 'Sent Original v1.' },
    ]);
    const turn1 = await env.harness.sendUserMessage(thread.id, 'Send Original v1');
    const turn1Run = await turn1.runHandle.done;
    expect(turn1Run.status).toBe('completed');
    expect(executedLog).toHaveLength(1);

    // Unmodified rerun -> MUST ask approval even with different args to send_email
    env.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'call_rerun_unmod',
            name: 'send_email',
            arguments: { to: 'bob@example.com', body: 'Completely different args' },
          },
        ],
      },
      { content: 'Did not resend after denial.' },
    ]);
    const approval1Promise = waitForNextApproval(env.harness, thread.id);
    const rerun1 = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/threads/${thread.id}/messages/${turn1.message.id}/rerun`,
      {},
    );
    expect(rerun1.status).toBe(202);
    const approval1 = await approval1Promise;
    expect(approval1.toolName).toBe('send_email');
    expect(executedLog).toHaveLength(1);

    // Deny the 1st rerun
    const deny1 = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/approvals/${approval1.id}/resolve`,
      { decision: 'denied' },
    );
    expect(deny1.status).toBe(200);
    await waitForRunDone(env.harness, (rerun1.json.run as { id: string }).id);
    expect(executedLog).toHaveLength(1);

    // Close daemon and DB, then reopen from disk to verify persistence of executed_side_effects!
    await env.daemon.stop();
    env.db.close();

    const reopenedDb = openDatabase({ filename: env.dbPath });
    const reopenedHarness = new AgentHarness({
      db: reopenedDb,
      providers: new Map<ProviderId, IModelProvider>([['mock', env.mockProvider]]),
      auditLog: new AuditLog({
        auditPath: env.auditPath,
        headPath: env.headPath,
        hmacKey: env.hmacKey,
      }),
      tools: [sendEmailTool, sendSlackTool],
    });
    const reopenedDaemon = new DaemonServer({ harness: reopenedHarness, dataDir: env.tmpDir });
    const reopenedAddr = await reopenedDaemon.start();

    try {
      // 2nd rerun (with edited text!) after DB reopen trying a DIFFERENT send tool (send_slack_message)
      env.mockProvider.enqueueTurns([
        {
          toolCalls: [
            {
              id: 'call_rerun_2',
              name: 'send_slack_message',
              arguments: { channel: 'general', text: 'Bypass via Slack?' },
            },
          ],
        },
        { content: 'Sent Slack after explicit approval.' },
      ]);

      const approval2Promise = waitForNextApproval(reopenedHarness, thread.id);
      const rerun2 = await requestOverPipe(
        reopenedAddr.pipePath,
        'POST',
        `/v1/threads/${thread.id}/messages/${turn1.message.id}/rerun`,
        { contentMd: 'Edited prompt on 2nd rerun after restart' },
      );
      expect(rerun2.status).toBe(202);
      expect(rerun2.json.priorSideEffectsCount).toBeGreaterThanOrEqual(1);

      const approval2 = await approval2Promise;
      expect(approval2.toolName).toBe('send_slack_message');
      expect(executedLog).toHaveLength(1);

      // Approve 2nd rerun -> completes
      const approve2 = await requestOverPipe(
        reopenedAddr.pipePath,
        'POST',
        `/v1/approvals/${approval2.id}/resolve`,
        { decision: 'approved' },
      );
      expect(approve2.status).toBe(200);
      await waitForRunDone(reopenedHarness, (rerun2.json.run as { id: string }).id);
      expect(executedLog).toHaveLength(2);

      // 3rd rerun after 2nd rerun completed -> STILL forces approval
      env.mockProvider.enqueueTurns([
        {
          toolCalls: [
            {
              id: 'call_rerun_3',
              name: 'send_email',
              arguments: { to: 'carol@example.com', body: '3rd attempt' },
            },
          ],
        },
        { content: 'Stopped 3rd attempt.' },
      ]);
      const approval3Promise = waitForNextApproval(reopenedHarness, thread.id);
      const rerun3 = await requestOverPipe(
        reopenedAddr.pipePath,
        'POST',
        `/v1/threads/${thread.id}/messages/${turn1.message.id}/rerun`,
        {},
      );
      expect(rerun3.status).toBe(202);
      const approval3 = await approval3Promise;
      expect(approval3.toolName).toBe('send_email');
      await requestOverPipe(
        reopenedAddr.pipePath,
        'POST',
        `/v1/approvals/${approval3.id}/resolve`,
        { decision: 'denied' },
      );
      await waitForRunDone(reopenedHarness, (rerun3.json.run as { id: string }).id);
      expect(executedLog).toHaveLength(2);

      // Superseded Turn 2 side effect: create a fresh thread where Turn 1 has no side effect,
      // Turn 2 executes send_email, and rerunning from Turn 1 supersedes Turn 2 -> MUST still ask!
      const thread2 = reopenedHarness.createThread({ title: 'Superseded Turn 2', primaryBotId: bot.id });
      reopenedHarness.updateBot(bot.id, { autonomyLevel: 'full_access', allowSendAsUser: true });
      env.mockProvider.enqueueTurn({ content: 'Turn 1 harmless reply.' });
      const t2m1 = await reopenedHarness.sendUserMessage(thread2.id, 'Just say hi');
      await t2m1.runHandle.done;

      env.mockProvider.enqueueTurns([
        {
          toolCalls: [
            {
              id: 'call_t2_send',
              name: 'send_email',
              arguments: { to: 'dave@example.com', body: 'Turn 2 email' },
            },
          ],
        },
        { content: 'Turn 2 sent.' },
      ]);
      const t2m2 = await reopenedHarness.sendUserMessage(thread2.id, 'Now send email to Dave');
      await t2m2.runHandle.done;
      expect(executedLog).toHaveLength(3);

      // Rerun from Turn 1 (which itself had no side effect, but supersedes Turn 2!)
      env.mockProvider.enqueueTurns([
        {
          toolCalls: [
            {
              id: 'call_t2_rerun_from_m1',
              name: 'send_email',
              arguments: { to: 'dave@example.com', body: 'Sneaky rerun email' },
            },
          ],
        },
        { content: 'Blocked sneaky rerun.' },
      ]);
      const approval4Promise = waitForNextApproval(reopenedHarness, thread2.id);
      const rerunFromM1 = await requestOverPipe(
        reopenedAddr.pipePath,
        'POST',
        `/v1/threads/${thread2.id}/messages/${t2m1.message.id}/rerun`,
        { contentMd: 'Changed Turn 1 to try sneaking email' },
      );
      expect(rerunFromM1.status).toBe(202);
      expect(rerunFromM1.json.priorSideEffectsCount).toBe(1);
      const approval4 = await approval4Promise;
      expect(approval4.toolName).toBe('send_email');
      await requestOverPipe(
        reopenedAddr.pipePath,
        'POST',
        `/v1/approvals/${approval4.id}/resolve`,
        { decision: 'denied' },
      );
      await waitForRunDone(reopenedHarness, (rerunFromM1.json.run as { id: string }).id);
      expect(executedLog).toHaveLength(3);
    } finally {
      await reopenedDaemon.stop();
      reopenedDb.close();
    }
  });

  it('1b. rejects editing, deleting, or rerunning a bot message', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const bot = env.harness.createBot({
      name: 'ReplyBot',
      job: 'Responder',
      instructions: 'Reply.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });
    const thread = env.harness.createThread({ title: 'Guard Tab', primaryBotId: bot.id });
    env.mockProvider.enqueueTurn({ content: 'Immutable bot response' });
    const sent = await env.harness.sendUserMessage(thread.id, 'Hello bot');
    await sent.runHandle.done;

    const botMsg = env.harness.listMessages(thread.id).find((m) => m.senderType === 'bot')!;
    expect(botMsg).toBeDefined();

    // PATCH bot message (edit)
    const patchBot = await requestOverPipe(
      env.addr.pipePath,
      'PATCH',
      `/v1/threads/${thread.id}/messages/${botMsg.id}`,
      { contentMd: 'Forged bot message' },
    );
    expect(patchBot.status).toBe(403);
    expect(patchBot.json.code).toBe('forbidden');

    // PATCH bot message with rerun: true
    const patchRerunBot = await requestOverPipe(
      env.addr.pipePath,
      'PATCH',
      `/v1/threads/${thread.id}/messages/${botMsg.id}`,
      { contentMd: 'Forged rerun', rerun: true },
    );
    expect(patchRerunBot.status).toBe(403);
    expect(patchRerunBot.json.code).toBe('forbidden');

    // DELETE bot message
    const delBot = await requestOverPipe(
      env.addr.pipePath,
      'DELETE',
      `/v1/threads/${thread.id}/messages/${botMsg.id}`,
    );
    expect(delBot.status).toBe(403);
    expect(delBot.json.code).toBe('forbidden');

    // POST rerun on bot message
    const rerunBot = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/threads/${thread.id}/messages/${botMsg.id}/rerun`,
      {},
    );
    expect(rerunBot.status).toBe(403);
    expect(rerunBot.json.code).toBe('forbidden');

    // Bot message content remains untouched
    const after = env.harness.listMessages(thread.id).find((m) => m.id === botMsg.id);
    expect(after?.contentMd).toBe('Immutable bot response');
  });

  it('2. FTS5 search handles adversarial syntax/injection queries, excludes bot replies on sender=user, and leaves 0 orphaned rows after message/tab/bot deletion', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const bot1 = env.harness.createBot({
      name: 'SearchBotOne',
      job: 'Search',
      instructions: 'Search.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });
    const bot2 = env.harness.createBot({
      name: 'SearchBotTwo',
      job: 'Search',
      instructions: 'Search.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });

    const tabKeep = env.harness.createThread({ title: 'KeepTab', primaryBotId: bot1.id });
    const tabDel = env.harness.createThread({ title: 'DeleteTab', primaryBotId: bot1.id });
    const tabBotDel = env.harness.createThread({ title: 'BotDeleteTab', primaryBotId: bot2.id });

    // Shared keyword in both user prompt and bot reply
    env.harness.repos.messages.append({
      threadId: tabKeep.id,
      senderType: 'user',
      contentMd: 'User prompt containing ZebraAlphaKeyword and C++',
    });
    env.harness.repos.messages.append({
      threadId: tabKeep.id,
      senderType: 'bot',
      senderBotId: bot1.id,
      contentMd: 'Bot reply containing BotOnlyOrionKeyword and ZebraAlphaKeyword',
    });

    const delSingleMsg = env.harness.repos.messages.append({
      threadId: tabKeep.id,
      senderType: 'user',
      contentMd: 'SingleMsgPurgeToken991',
    });
    env.harness.repos.messages.append({
      threadId: tabDel.id,
      senderType: 'user',
      contentMd: 'TabPurgeToken882',
    });
    env.harness.repos.messages.append({
      threadId: tabBotDel.id,
      senderType: 'user',
      contentMd: 'BotPurgeToken773',
    });

    // Adversarial FTS5 queries must NEVER throw 500 or SQLite syntax errors
    const adversarialQueries = [
      '',
      '   ',
      'AND OR NOT () * ^ "unclosed',
      'foo:bar',
      'C++',
      'SELECT * FROM secrets; --',
      '</script>',
      '-',
      '---',
      'NEAR(a b)',
      '"\'()*^:',
    ];
    for (const q of adversarialQueries) {
      const res = await requestOverHttp(
        env.addr,
        'GET',
        `/v1/search?q=${encodeURIComponent(q)}`,
      );
      expect(res.status, `Query ${JSON.stringify(q)} must return 200`).toBe(200);
      expect(Array.isArray(res.json.results)).toBe(true);
    }

    // sender=user strictly excludes bot replies even when bot reply has the exact keyword
    const userOnlyShared = await requestOverHttp(
      env.addr,
      'GET',
      '/v1/search?q=ZebraAlphaKeyword&sender=user',
    );
    expect(userOnlyShared.status).toBe(200);
    const sharedHits = userOnlyShared.json.results as SearchResult[];
    expect(sharedHits).toHaveLength(1);
    expect(sharedHits[0]?.senderType).toBe('user');

    const userOnlyBotKeyword = await requestOverHttp(
      env.addr,
      'GET',
      '/v1/search?q=BotOnlyOrionKeyword&sender=user',
    );
    expect(userOnlyBotKeyword.status).toBe(200);
    expect(userOnlyBotKeyword.json.results).toHaveLength(0);

    // 1) Delete single user message
    const delMsgRes = await requestOverPipe(
      env.addr.pipePath,
      'DELETE',
      `/v1/threads/${tabKeep.id}/messages/${delSingleMsg.id}`,
    );
    expect(delMsgRes.status).toBe(200);
    expect(
      (await requestOverHttp(env.addr, 'GET', '/v1/search?q=SingleMsgPurgeToken991')).json.results,
    ).toHaveLength(0);

    // 2) Delete chat tab
    const delTabRes = await requestOverPipe(env.addr.pipePath, 'DELETE', `/v1/threads/${tabDel.id}`);
    expect(delTabRes.status).toBe(200);
    expect(
      (await requestOverHttp(env.addr, 'GET', '/v1/search?q=TabPurgeToken882')).json.results,
    ).toHaveLength(0);

    // 3) Delete bot
    const delBotRes = await requestOverPipe(env.addr.pipePath, 'DELETE', `/v1/bots/${bot2.id}`);
    expect(delBotRes.status).toBe(200);
    expect(
      (await requestOverHttp(env.addr, 'GET', '/v1/search?q=BotPurgeToken773')).json.results,
    ).toHaveLength(0);

    // Verify raw messages_fts has 0 orphaned rows & passes SQLite FTS5 integrity-check
    for (const deletedToken of ['SingleMsgPurgeToken991', 'TabPurgeToken882', 'BotPurgeToken773']) {
      const rawMatches = env.db
        .prepare('SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?')
        .all(`"${deletedToken}"`);
      expect(rawMatches, `Raw messages_fts should have 0 matches for ${deletedToken}`).toHaveLength(0);
    }

    const msgCount = (env.db.prepare('SELECT COUNT(*) AS cnt FROM messages').get() as { cnt: number }).cnt;
    const ftsDocCount = (
      env.db.prepare('SELECT COUNT(*) AS cnt FROM messages_fts_docsize').get() as { cnt: number }
    ).cnt;
    expect(ftsDocCount).toBe(msgCount);

    // SQLite FTS5 integrity-check throws if any index/docsize corruption or orphan exists
    expect(() => {
      env.db.prepare("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')").run();
    }).not.toThrow();
  });

  it('3. rejects fake/oversized/empty background uploads, invalid dim values, and path traversal attempts', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    // Create decoy sensitive files in tmpDir (parent of backgrounds/) to verify no leakage
    fs.writeFileSync(path.join(env.tmpDir, 'audit.key'), 'SUPER_SECRET_AUDIT_KEY', 'utf8');

    // Fake .png containing HTML/JS
    const fakePng = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      '/v1/backgrounds/upload',
      Buffer.from('<script>alert(1)</script>', 'utf8'),
      { 'x-filename': 'evil.png' },
    );
    expect(fakePng.status).toBe(400);
    expect(fakePng.json.code).toBe('validation_error');

    // Empty payload
    const emptyUpload = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      '/v1/backgrounds/upload',
      Buffer.alloc(0),
    );
    expect(emptyUpload.status).toBe(400);
    expect(emptyUpload.json.code).toBe('validation_error');

    // Oversized > 10 MiB payload (10 MiB + 1 byte)
    const oversized = Buffer.alloc(10 * 1024 * 1024 + 1, 0);
    VALID_PNG_BYTES.copy(oversized, 0);
    const oversizedUpload = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      '/v1/backgrounds/upload',
      oversized,
    );
    expect(oversizedUpload.status).toBe(400);
    expect(oversizedUpload.json.code).toBe('validation_error');

    // Invalid dim values (-1, 81, NaN)
    for (const badDim of [-1, 81, 'NaN']) {
      const res = await requestOverPipe(env.addr.pipePath, 'PUT', '/v1/settings/background', {
        kind: 'preset',
        presetId: 'calm-slate',
        dim: badDim,
      });
      expect(res.status, `dim=${String(badDim)} must fail`).toBe(400);
      expect(res.json.code).toBe('validation_error');
    }

    // Path traversal & malformed filenames must return 400/404 and NEVER leak host files
    const traversalPaths = [
      '/v1/backgrounds/..%2F..%2Fsanctum.db',
      '/v1/backgrounds/../../audit.key',
      '/v1/backgrounds/..%2Faudit.key',
      '/v1/backgrounds/not-a-sha256.png',
      '/v1/backgrounds/%00.png',
      '/v1/backgrounds/..%5Caudit.key',
    ];
    for (const p of traversalPaths) {
      const res = await requestOverHttp(env.addr, 'GET', p);
      expect([400, 404]).toContain(res.status);
      expect(res.raw.toString('utf8')).not.toContain('SUPER_SECRET_AUDIT_KEY');
      expect(res.raw.toString('utf8')).not.toContain('SQLite format 3');
    }
  });

  it('4. Bot Transfer handles 150+100 memories (200-cap), 2 threads, nested files, accurate delete-preview, and rejects self-transfer', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const source = env.harness.createBot({
      name: 'SourceBot',
      job: 'Source',
      instructions: 'Source.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });
    const target = env.harness.createBot({
      name: 'TargetBot',
      job: 'Target',
      instructions: 'Target.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });

    // Self-transfer must be rejected
    const selfTransfer = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/bots/${source.id}/transfer`,
      { targetBotId: source.id },
    );
    expect(selfTransfer.status).toBe(400);
    expect(selfTransfer.json.code).toBe('validation_error');

    // Create 2 threads + 3 messages + 2 routines on source
    const thr1 = env.harness.createThread({ title: 'Src Tab 1', primaryBotId: source.id });
    const thr2 = env.harness.createThread({ title: 'Src Tab 2', primaryBotId: source.id });
    env.harness.repos.messages.append({ threadId: thr1.id, senderType: 'user', contentMd: 'M1' });
    env.harness.repos.messages.append({
      threadId: thr1.id,
      senderType: 'bot',
      senderBotId: source.id,
      contentMd: 'M2',
    });
    env.harness.repos.messages.append({ threadId: thr2.id, senderType: 'user', contentMd: 'M3' });

    env.harness.repos.routines.upsert({
      botId: source.id,
      name: 'R1',
      prompt: 'P1',
      triggerType: 'once',
      scheduleJson: '{}',
    });
    env.harness.repos.routines.upsert({
      botId: source.id,
      name: 'R2',
      prompt: 'P2',
      triggerType: 'once',
      scheduleJson: '{}',
    });

    // 150 memories on source (20 pinned, 130 unpinned)
    for (let i = 0; i < 150; i++) {
      env.harness.createMemory({
        botId: source.id,
        category: 'fact',
        content: `Source memory #${i}`,
        pinned: i < 20,
        provenance: 'user',
      });
    }

    // 100 memories on target
    for (let i = 0; i < 100; i++) {
      env.harness.createMemory({
        botId: target.id,
        category: 'fact',
        content: `Target memory #${i}`,
        provenance: 'user',
      });
    }

    // Create workspace files (including nested directory) on source
    const srcFilesDir = path.join(env.tmpDir, 'bots', source.id, 'files');
    fs.mkdirSync(path.join(srcFilesDir, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(srcFilesDir, 'root.txt'), 'root-data', 'utf8');
    fs.writeFileSync(path.join(srcFilesDir, 'nested', 'deep.txt'), 'deep-data', 'utf8');

    // Verify delete-preview accuracy
    const previewRes = await requestOverHttp(
      env.addr,
      'GET',
      `/v1/bots/${source.id}/delete-preview`,
    );
    expect(previewRes.status).toBe(200);
    expect(previewRes.json.preview).toEqual({
      botId: source.id,
      threadCount: 2,
      messageCount: 3,
      memoryCount: 150,
      routineCount: 2,
      researchJobCount: 0,
    });

    // Execute transfer
    const transferRes = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/bots/${source.id}/transfer`,
      { targetBotId: target.id },
    );
    expect(transferRes.status).toBe(200);
    expect(transferRes.json).toEqual({
      sourceBotId: source.id,
      targetBotId: target.id,
      movedThreads: 2,
      movedMemories: 100,
      droppedMemories: 50,
      copiedFiles: 2,
    });

    expect(env.harness.getBot(source.id)).toBeNull();
    expect(env.harness.listMemories(target.id)).toHaveLength(MAX_MEMORIES_PER_BOT);
    // All 20 pinned source memories must survive in target
    const targetMems = env.harness.listMemories(target.id);
    for (let i = 0; i < 20; i++) {
      expect(targetMems.some((m) => m.content === `Source memory #${i}`)).toBe(true);
    }

    const movedThreadIds = env.harness.listThreads(target.id).map((t) => t.id);
    expect(movedThreadIds).toContain(thr1.id);
    expect(movedThreadIds).toContain(thr2.id);

    const dstFilesDir = path.join(env.tmpDir, 'bots', target.id, 'files');
    expect(fs.readFileSync(path.join(dstFilesDir, 'root.txt'), 'utf8')).toBe('root-data');
    expect(fs.readFileSync(path.join(dstFilesDir, 'nested', 'deep.txt'), 'utf8')).toBe('deep-data');
  });

  it('5. Trusted-Channel enforcement: every T-11 mutation fails with 403 trusted_channel_required over HTTP Bearer and succeeds over Named Pipe', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const botA = env.harness.createBot({
      name: 'PipeBotA',
      job: 'Job A',
      instructions: 'A.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });
    const botB = env.harness.createBot({
      name: 'PipeBotB',
      job: 'Job B',
      instructions: 'B.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });
    const thr1 = env.harness.createThread({ title: 'Tab 1', primaryBotId: botA.id });
    const thr2 = env.harness.createThread({ title: 'Tab 2', primaryBotId: botA.id });
    const msg1 = env.harness.repos.messages.append({
      threadId: thr1.id,
      senderType: 'user',
      contentMd: 'Initial prompt',
    });
    const msg2 = env.harness.repos.messages.append({
      threadId: thr1.id,
      senderType: 'user',
      contentMd: 'Prompt to delete',
    });

    // All 11 T-11 mutations MUST return 403 trusted_channel_required over HTTP Bearer
    const httpRequests: Array<{ method: string; path: string; body?: unknown }> = [
      { method: 'PATCH', path: `/v1/threads/${thr1.id}`, body: { title: 'HTTP Tamper' } },
      { method: 'DELETE', path: `/v1/threads/${thr2.id}` },
      {
        method: 'POST',
        path: `/v1/bots/${botA.id}/threads/reorder`,
        body: { orderedThreadIds: [thr2.id, thr1.id] },
      },
      { method: 'POST', path: `/v1/bots/${botA.id}/transfer`, body: { targetBotId: botB.id } },
      { method: 'DELETE', path: `/v1/bots/${botB.id}` },
      {
        method: 'PATCH',
        path: `/v1/threads/${thr1.id}/messages/${msg1.id}`,
        body: { contentMd: 'HTTP Edit' },
      },
      { method: 'DELETE', path: `/v1/threads/${thr1.id}/messages/${msg2.id}` },
      { method: 'POST', path: `/v1/threads/${thr1.id}/messages/${msg1.id}/rerun`, body: {} },
      {
        method: 'PUT',
        path: '/v1/settings/background',
        body: { kind: 'preset', presetId: 'calm-slate', dim: 20 },
      },
      {
        method: 'PUT',
        path: `/v1/bots/${botA.id}/background`,
        body: { kind: 'preset', presetId: 'calm-slate', dim: 20 },
      },
      { method: 'POST', path: '/v1/backgrounds/upload', body: VALID_PNG_BYTES },
    ];

    for (const req of httpRequests) {
      const res = await requestOverHttp(env.addr, req.method, req.path, req.body);
      expect(res.status, `HTTP ${req.method} ${req.path}`).toBe(403);
      expect(res.json.code, `HTTP ${req.method} ${req.path} code`).toBe('trusted_channel_required');
    }

    // Now verify ALL 11 succeed over the Named Pipe
    expect(
      (
        await requestOverPipe(env.addr.pipePath, 'PATCH', `/v1/threads/${thr1.id}`, {
          title: 'Pipe Renamed',
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await requestOverPipe(env.addr.pipePath, 'POST', `/v1/bots/${botA.id}/threads/reorder`, {
          orderedThreadIds: [thr2.id, thr1.id],
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await requestOverPipe(
          env.addr.pipePath,
          'PATCH',
          `/v1/threads/${thr1.id}/messages/${msg1.id}`,
          { contentMd: 'Pipe Edited Prompt' },
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await requestOverPipe(
          env.addr.pipePath,
          'DELETE',
          `/v1/threads/${thr1.id}/messages/${msg2.id}`,
        )
      ).status,
    ).toBe(200);

    env.mockProvider.enqueueTurn({ content: 'Pipe rerun reply' });
    const pipeRerun = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/threads/${thr1.id}/messages/${msg1.id}/rerun`,
      {},
    );
    expect(pipeRerun.status).toBe(202);
    await waitForRunDone(env.harness, (pipeRerun.json.run as { id: string }).id);

    const pipeUpload = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      '/v1/backgrounds/upload',
      VALID_PNG_BYTES,
    );
    expect(pipeUpload.status).toBe(201);

    expect(
      (
        await requestOverPipe(env.addr.pipePath, 'PUT', '/v1/settings/background', {
          kind: 'preset',
          presetId: 'calm-slate',
          dim: 20,
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await requestOverPipe(env.addr.pipePath, 'PUT', `/v1/bots/${botA.id}/background`, {
          kind: 'image',
          imageFilename: String(pipeUpload.json.filename),
          dim: 30,
        })
      ).status,
    ).toBe(200);

    expect(
      (await requestOverPipe(env.addr.pipePath, 'DELETE', `/v1/threads/${thr2.id}`)).status,
    ).toBe(200);

    expect(
      (
        await requestOverPipe(env.addr.pipePath, 'POST', `/v1/bots/${botA.id}/transfer`, {
          targetBotId: botB.id,
        })
      ).status,
    ).toBe(200);

    expect(
      (await requestOverPipe(env.addr.pipePath, 'DELETE', `/v1/bots/${botB.id}`)).status,
    ).toBe(200);
  });
});
