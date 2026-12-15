import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type Bot,
  type IModelProvider,
  type ProviderId,
  type Thread,
} from '@sanctum/contracts';
import {
  CORE_MIGRATIONS,
  INITIAL_SCHEMA_MIGRATION,
  V11_TABS_BACKGROUNDS_RERUN_MIGRATION,
  listAppliedMigrations,
  openDatabase,
  runMigrations,
} from '@sanctum/core/storage';
import { MockModelProvider } from '@sanctum/core/providers';
import { MockContainerRuntime } from '@sanctum/core/computer';
import { AuditLog } from '@sanctum/core/security';
import { AgentHarness } from '@sanctum/core/harness';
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

async function createTestEnv(): Promise<TestEnv> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t14-adv-'));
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
        // already closed in reopen check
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
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : undefined;
    const req = http.request(
      {
        socketPath: pipePath,
        path: urlPath,
        method,
        headers: payload
          ? {
              'content-type': 'application/json',
              'content-length': payload.length,
            }
          : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          const json = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
          resolve({ status: res.statusCode ?? 0, json });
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
  const json = text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {};
  return { status: res.status, json };
}

describe('T-14 Adversarial: Workspace Slots Validation, Security, Migration & Zero-Loss Guarantees', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('rejects all invalid slot values (0, -1, 6, 1.5, "1", null where forbidden, room threads) across all 4 endpoints', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const bot = env.harness.createBot({
      name: 'Validator',
      job: 'Boundary tester',
      instructions: 'Be strict.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });

    const thread = env.harness.createThread({
      title: 'Valid Slot 1',
      primaryBotId: bot.id,
      workspaceSlot: 1,
    });

    const roomThread = env.harness.createThread({
      kind: 'room',
      title: 'Shared Room',
      primaryBotId: null,
    });

    const forbiddenValues: unknown[] = [0, -1, 6, 1.5, '1', null, true];
    for (const bad of forbiddenValues) {
      const patchBot = await requestOverPipe(
        env.addr.pipePath,
        'PATCH',
        `/v1/bots/${bot.id}/workspace-slot`,
        { activeSlot: bad },
      );
      expect(patchBot.status).toBe(400);
      expect(patchBot.json.code).toBe('validation_error');

      const assignSlot = await requestOverPipe(
        env.addr.pipePath,
        'POST',
        `/v1/bots/${bot.id}/threads/${thread.id}/assign-slot`,
        { slot: bad },
      );
      expect(assignSlot.status).toBe(400);
      expect(assignSlot.json.code).toBe('validation_error');
    }

    // Missing slot / activeSlot fields (undefined)
    const missingBotSlot = await requestOverPipe(
      env.addr.pipePath,
      'PATCH',
      `/v1/bots/${bot.id}/workspace-slot`,
      {},
    );
    expect(missingBotSlot.status).toBe(400);
    expect(missingBotSlot.json.code).toBe('validation_error');

    const missingAssignSlot = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/bots/${bot.id}/threads/${thread.id}/assign-slot`,
      {},
    );
    expect(missingAssignSlot.status).toBe(400);
    expect(missingAssignSlot.json.code).toBe('validation_error');

    // Invalid slot values on POST /v1/threads and PATCH /v1/threads/:id (null is valid here -> History)
    const invalidThreadSlots: unknown[] = [0, -1, 6, 1.5, '1', false];
    for (const bad of invalidThreadSlots) {
      const postThr = await requestOverPipe(env.addr.pipePath, 'POST', '/v1/threads', {
        title: 'Invalid Create',
        primaryBotId: bot.id,
        workspaceSlot: bad,
      });
      expect(postThr.status).toBe(400);
      expect(postThr.json.code).toBe('validation_error');

      const patchThr = await requestOverPipe(
        env.addr.pipePath,
        'PATCH',
        `/v1/threads/${thread.id}`,
        { workspaceSlot: bad },
      );
      expect(patchThr.status).toBe(400);
      expect(patchThr.json.code).toBe('validation_error');
    }

    // Contradictory workspaceSlot + tabOpen: false rejected on both POST and PATCH
    const badComboCreate = await requestOverPipe(env.addr.pipePath, 'POST', '/v1/threads', {
      title: 'Contradictory Create',
      primaryBotId: bot.id,
      workspaceSlot: 2,
      tabOpen: false,
    });
    expect(badComboCreate.status).toBe(400);
    expect(badComboCreate.json.code).toBe('validation_error');

    const badComboPatch = await requestOverPipe(
      env.addr.pipePath,
      'PATCH',
      `/v1/threads/${thread.id}`,
      { workspaceSlot: 2, tabOpen: false },
    );
    expect(badComboPatch.status).toBe(400);
    expect(badComboPatch.json.code).toBe('validation_error');

    // Room threads (primaryBotId === null) cannot be assigned a workspaceSlot on POST or PATCH
    const roomCreateWithSlot = await requestOverPipe(env.addr.pipePath, 'POST', '/v1/threads', {
      kind: 'room',
      title: 'Bad Room',
      primaryBotId: null,
      workspaceSlot: 2,
    });
    expect(roomCreateWithSlot.status).toBe(400);
    expect(roomCreateWithSlot.json.code).toBe('validation_error');

    const roomPatchWithSlot = await requestOverPipe(
      env.addr.pipePath,
      'PATCH',
      `/v1/threads/${roomThread.id}`,
      { workspaceSlot: 2 },
    );
    expect(roomPatchWithSlot.status).toBe(400);
    expect(roomPatchWithSlot.json.code).toBe('validation_error');
    expect(env.harness.getThread(roomThread.id)?.workspaceSlot).toBeNull();

    // Non-existent primaryBotId on POST /v1/threads returns 404 (never 500)
    const missingBotCreate = await requestOverPipe(env.addr.pipePath, 'POST', '/v1/threads', {
      title: 'Orphan',
      primaryBotId: 'bot_nonexistent',
    });
    expect(missingBotCreate.status).toBe(404);
    expect(missingBotCreate.json.code).toBe('not_found');

    // Verify original bot & thread were completely unmutated by all invalid requests
    expect(env.harness.getBot(bot.id)?.activeWorkspaceSlot).toBe(1);
    expect(env.harness.getThread(thread.id)?.workspaceSlot).toBe(1);
  });

  it('enforces trusted Named Pipe (403 trusted_channel_required over HTTP) with zero mutation for all T-14 mutations', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const bot = env.harness.createBot({
      name: 'SecBot',
      job: 'Security gatekeeper',
      instructions: 'Stay safe.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });

    const thr1 = env.harness.createThread({
      title: 'Slot 1 Thread',
      primaryBotId: bot.id,
      workspaceSlot: 1,
    });
    const thrHist = env.harness.createThread({
      title: 'History Thread',
      primaryBotId: bot.id,
      workspaceSlot: null,
    });

    // 1. All 4 high-risk routes MUST fail with 403 trusted_channel_required over HTTP bearer
    const httpWorkspaceSlot = await requestOverHttp(
      env.addr,
      'PATCH',
      `/v1/bots/${bot.id}/workspace-slot`,
      { activeSlot: 4 },
    );
    expect(httpWorkspaceSlot.status).toBe(403);
    expect(httpWorkspaceSlot.json.code).toBe('trusted_channel_required');

    const httpAssignSlot = await requestOverHttp(
      env.addr,
      'POST',
      `/v1/bots/${bot.id}/threads/${thrHist.id}/assign-slot`,
      { slot: 1, displaceToHistory: true },
    );
    expect(httpAssignSlot.status).toBe(403);
    expect(httpAssignSlot.json.code).toBe('trusted_channel_required');

    const httpPatchThread = await requestOverHttp(env.addr, 'PATCH', `/v1/threads/${thr1.id}`, {
      title: 'Tampered Over HTTP',
      workspaceSlot: 3,
    });
    expect(httpPatchThread.status).toBe(403);
    expect(httpPatchThread.json.code).toBe('trusted_channel_required');

    const httpDeleteThread = await requestOverHttp(env.addr, 'DELETE', `/v1/threads/${thr1.id}`);
    expect(httpDeleteThread.status).toBe(403);
    expect(httpDeleteThread.json.code).toBe('trusted_channel_required');

    // Zero side-effects from any HTTP request
    expect(env.harness.getBot(bot.id)?.activeWorkspaceSlot).toBe(1);
    expect(env.harness.getThread(thr1.id)?.title).toBe('Slot 1 Thread');
    expect(env.harness.getThread(thr1.id)?.workspaceSlot).toBe(1);
    expect(env.harness.getThread(thrHist.id)?.workspaceSlot).toBeNull();

    // 2. Same 4 operations MUST succeed over Named Pipe
    const pipeWorkspaceSlot = await requestOverPipe(
      env.addr.pipePath,
      'PATCH',
      `/v1/bots/${bot.id}/workspace-slot`,
      { activeSlot: 4 },
    );
    expect(pipeWorkspaceSlot.status).toBe(200);
    expect((pipeWorkspaceSlot.json.bot as Bot).activeWorkspaceSlot).toBe(4);

    const pipeAssignSlot = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/bots/${bot.id}/threads/${thrHist.id}/assign-slot`,
      { slot: 1, displaceToHistory: true },
    );
    expect(pipeAssignSlot.status).toBe(200);
    expect((pipeAssignSlot.json.thread as Thread).workspaceSlot).toBe(1);
    expect((pipeAssignSlot.json.displacedThread as Thread).id).toBe(thr1.id);

    const pipePatchThread = await requestOverPipe(
      env.addr.pipePath,
      'PATCH',
      `/v1/threads/${thrHist.id}`,
      { title: 'Renamed Over Pipe', workspaceSlot: 3 },
    );
    expect(pipePatchThread.status).toBe(200);
    expect((pipePatchThread.json.thread as Thread).title).toBe('Renamed Over Pipe');
    expect((pipePatchThread.json.thread as Thread).workspaceSlot).toBe(3);

    const pipeDeleteThread = await requestOverPipe(
      env.addr.pipePath,
      'DELETE',
      `/v1/threads/${thr1.id}`,
    );
    expect(pipeDeleteThread.status).toBe(200);
    expect(pipeDeleteThread.json.ok).toBe(true);
    expect(env.harness.getThread(thr1.id)).toBeNull();
  });

  it('blocks cross-bot thread assignment attack without mutating either bot or thread', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const botA = env.harness.createBot({
      name: 'BotA',
      job: 'A',
      instructions: 'A',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });
    const botB = env.harness.createBot({
      name: 'BotB',
      job: 'B',
      instructions: 'B',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });

    const botAThread = env.harness.createThread({
      title: 'Bot A Slot 1',
      primaryBotId: botA.id,
      workspaceSlot: 1,
    });
    const botBThread = env.harness.createThread({
      title: 'Bot B Slot 2',
      primaryBotId: botB.id,
      workspaceSlot: 2,
    });
    const roomThread = env.harness.createThread({
      kind: 'room',
      title: 'Shared Room',
      primaryBotId: null,
    });

    const botAActiveBefore = env.harness.getBot(botA.id)?.activeWorkspaceSlot;
    const botBActiveBefore = env.harness.getBot(botB.id)?.activeWorkspaceSlot;

    // Attack: assign Bot B's thread into Bot A's slot 1 (even with displaceToHistory: true)
    const crossBotAttack = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/bots/${botA.id}/threads/${botBThread.id}/assign-slot`,
      { slot: 1, displaceToHistory: true },
    );
    expect([400, 404]).toContain(crossBotAttack.status);

    // Attack: assign Room thread into Bot A's slot 3
    const roomAttack = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/bots/${botA.id}/threads/${roomThread.id}/assign-slot`,
      { slot: 3 },
    );
    expect([400, 404]).toContain(roomAttack.status);

    // Missing bot / missing thread
    const missingBotRes = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/bots/bot_missing/threads/${botAThread.id}/assign-slot`,
      { slot: 2 },
    );
    expect(missingBotRes.status).toBe(404);

    const missingThreadRes = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/bots/${botA.id}/threads/thr_missing/assign-slot`,
      { slot: 2 },
    );
    expect(missingThreadRes.status).toBe(404);

    // Verify neither bot nor thread changed
    expect(env.harness.getThread(botAThread.id)?.primaryBotId).toBe(botA.id);
    expect(env.harness.getThread(botAThread.id)?.workspaceSlot).toBe(1);
    expect(env.harness.getThread(botAThread.id)?.tabOpen).toBe(true);

    expect(env.harness.getThread(botBThread.id)?.primaryBotId).toBe(botB.id);
    expect(env.harness.getThread(botBThread.id)?.workspaceSlot).toBe(2);
    expect(env.harness.getThread(botBThread.id)?.tabOpen).toBe(true);

    expect(env.harness.getBot(botA.id)?.activeWorkspaceSlot).toBe(botAActiveBefore);
    expect(env.harness.getBot(botB.id)?.activeWorkspaceSlot).toBe(botBActiveBefore);
  });

  it('guarantees zero data loss on slot collisions and FTS5 integrity across displacement and thread deletion', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const bot = env.harness.createBot({
      name: 'ZeroLossBot',
      job: 'Archivist',
      instructions: 'Never lose data.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });

    const slotThreads: Thread[] = [];
    for (let s = 1; s <= 5; s += 1) {
      const thr = env.harness.createThread({
        title: `Slot ${s}`,
        primaryBotId: bot.id,
        workspaceSlot: s,
      });
      env.harness.repos.messages.append({
        threadId: thr.id,
        senderType: 'user',
        contentMd: `UniqueUserMsgSlot${s} alphaToken`,
      });
      env.harness.repos.messages.append({
        threadId: thr.id,
        senderType: 'bot',
        senderBotId: bot.id,
        contentMd: `UniqueBotReplySlot${s} betaToken`,
      });
      slotThreads.push(thr);
    }

    const histThread = env.harness.createThread({
      title: 'History Candidate',
      primaryBotId: bot.id,
      workspaceSlot: null,
    });
    env.harness.repos.messages.append({
      threadId: histThread.id,
      senderType: 'user',
      contentMd: 'CandidateHistoryPromptToken',
    });

    const slot2Before = env.harness.getThread(slotThreads[1]!.id)!;

    // 1. Collision without displaceToHistory MUST fail with 409 slot_occupied and ZERO mutation
    const collisionAssign = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/bots/${bot.id}/threads/${histThread.id}/assign-slot`,
      { slot: 2 },
    );
    expect(collisionAssign.status).toBe(409);
    expect(collisionAssign.json.code).toBe('slot_occupied');

    const collisionPatch = await requestOverPipe(
      env.addr.pipePath,
      'PATCH',
      `/v1/threads/${histThread.id}`,
      { workspaceSlot: 2 },
    );
    expect(collisionPatch.status).toBe(409);
    expect(collisionPatch.json.code).toBe('slot_occupied');

    expect(env.harness.getThread(slotThreads[1]!.id)).toEqual(slot2Before);
    expect(env.harness.getThread(histThread.id)?.workspaceSlot).toBeNull();
    expect(env.harness.getBot(bot.id)?.activeWorkspaceSlot).toBe(1);

    // 2. Assigning with displaceToHistory: true moves slot 2 thread safely to History with 0 lost messages & FTS5 preserved
    const displaceRes = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/bots/${bot.id}/threads/${histThread.id}/assign-slot`,
      { slot: 2, displaceToHistory: true },
    );
    expect(displaceRes.status).toBe(200);

    const displaced = env.harness.getThread(slotThreads[1]!.id)!;
    expect(displaced.workspaceSlot).toBeNull();
    expect(displaced.tabOpen).toBe(false);
    expect(displaced.isActiveTab).toBe(false);

    const displacedMsgs = env.harness.listMessages(displaced.id);
    expect(displacedMsgs).toHaveLength(2);
    expect(displacedMsgs[0]?.contentMd).toContain('UniqueUserMsgSlot2');
    expect(displacedMsgs[1]?.contentMd).toContain('UniqueBotReplySlot2');

    // Verify FTS5 search still returns both user and bot messages of displaced thread via HTTP /v1/search
    const searchDisplacedUser = await requestOverHttp(
      env.addr,
      'GET',
      `/v1/search?q=UniqueUserMsgSlot2&botId=${bot.id}`,
    );
    expect(searchDisplacedUser.status).toBe(200);
    expect((searchDisplacedUser.json.results as Array<{ threadId: string }>)).toHaveLength(1);
    expect((searchDisplacedUser.json.results as Array<{ threadId: string }>)[0]?.threadId).toBe(
      displaced.id,
    );

    const searchDisplacedBot = await requestOverHttp(
      env.addr,
      'GET',
      `/v1/search?q=UniqueBotReplySlot2&botId=${bot.id}`,
    );
    expect(searchDisplacedBot.status).toBe(200);
    expect((searchDisplacedBot.json.results as Array<{ threadId: string }>)).toHaveLength(1);

    // 3. Re-assigning a slotted thread to its OWN current slot succeeds without displacing itself
    const selfAssign = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/bots/${bot.id}/threads/${histThread.id}/assign-slot`,
      { slot: 2, displaceToHistory: true },
    );
    expect(selfAssign.status).toBe(200);
    expect(selfAssign.json.displacedThread).toBeNull();
    expect((selfAssign.json.thread as Thread).workspaceSlot).toBe(2);

    // 4. Deleting a slotted thread frees its slot and purges FTS5 results
    const delSlot5 = await requestOverPipe(
      env.addr.pipePath,
      'DELETE',
      `/v1/threads/${slotThreads[4]!.id}`,
    );
    expect(delSlot5.status).toBe(200);
    expect(env.harness.searchMessages({ query: 'UniqueUserMsgSlot5' })).toEqual([]);

    // Freed slot 5 can now accept displaced thread via PATCH
    const reuseSlot5 = await requestOverPipe(
      env.addr.pipePath,
      'PATCH',
      `/v1/threads/${displaced.id}`,
      { workspaceSlot: 5 },
    );
    expect(reuseSlot5.status).toBe(200);
    expect((reuseSlot5.json.thread as Thread).workspaceSlot).toBe(5);
    expect((reuseSlot5.json.thread as Thread).tabOpen).toBe(true);
  });

  it('migrates v11 DB with Bot A (8 open tabs, active on oldest #8) + Bot B (2 open + 2 closed) + Room thread with 0 lost data and reopen persistence', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t14-adv-mig-'));
    const dbPath = path.join(tmpDir, 'sanctum.db');
    cleanups.push(async () => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const v11Db = openDatabase({
      filename: dbPath,
      migrations: [INITIAL_SCHEMA_MIGRATION, V11_TABS_BACKGROUNDS_RERUN_MIGRATION],
    });

    try {
      const insertBot = v11Db.prepare(
        `INSERT INTO bots (id, name, job, instructions, provider_id, model_id, autonomy_level, allow_send_as_user, status, computer_enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'mock', 'mock-qwen3:4b', 'auto_read_only', 0, 'idle', 1, ?, ?)`,
      );
      const insertThread = v11Db.prepare(
        `INSERT INTO threads (id, kind, title, primary_bot_id, tab_open, tab_order, is_active_tab, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertMsg = v11Db.prepare(
        `INSERT INTO messages (id, thread_id, seq, sender_type, sender_bot_id, content_md, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );

      insertBot.run('bot_a', 'Alpha', 'Bot A', 'Help A', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
      insertBot.run('bot_b', 'Beta', 'Bot B', 'Help B', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');

      // Bot A: 8 open tabs where OLDEST (#1 = thr_a_1) has is_active_tab = 1!
      for (let i = 1; i <= 8; i += 1) {
        const ts = `2026-12-01T01:0${i}:00.000Z`;
        insertThread.run(
          `thr_a_${i}`,
          'direct',
          `Alpha Tab ${i}`,
          'bot_a',
          1,
          i - 1,
          i === 1 ? 1 : 0,
          ts,
          ts,
        );
        insertMsg.run(`msg_a_${i}_u`, `thr_a_${i}`, 1, 'user', null, `AlphaUserMsg_${i}`, ts);
        insertMsg.run(`msg_a_${i}_b`, `thr_a_${i}`, 2, 'bot', 'bot_a', `AlphaBotMsg_${i}`, ts);
      }

      // Bot B: 2 open tabs (thr_b_open_1 older, thr_b_open_2 newer & active) + 2 closed tabs
      insertThread.run(
        'thr_b_open_1',
        'direct',
        'Beta Open 1',
        'bot_b',
        1,
        0,
        0,
        '2026-12-02T01:01:00.000Z',
        '2026-12-02T01:01:00.000Z',
      );
      insertMsg.run('msg_b_1', 'thr_b_open_1', 1, 'user', null, 'BetaOpenMsg1', '2026-12-02T01:01:00.000Z');

      insertThread.run(
        'thr_b_open_2',
        'direct',
        'Beta Open 2',
        'bot_b',
        1,
        1,
        1,
        '2026-12-02T01:02:00.000Z',
        '2026-12-02T01:02:00.000Z',
      );
      insertMsg.run('msg_b_2', 'thr_b_open_2', 1, 'user', null, 'BetaOpenMsg2', '2026-12-02T01:02:00.000Z');

      insertThread.run(
        'thr_b_closed_1',
        'direct',
        'Beta Closed 1',
        'bot_b',
        0,
        2,
        0,
        '2026-12-02T01:03:00.000Z',
        '2026-12-02T01:03:00.000Z',
      );
      insertMsg.run('msg_b_3', 'thr_b_closed_1', 1, 'user', null, 'BetaClosedMsg1', '2026-12-02T01:03:00.000Z');

      insertThread.run(
        'thr_b_closed_2',
        'direct',
        'Beta Closed 2',
        'bot_b',
        0,
        3,
        0,
        '2026-12-02T01:04:00.000Z',
        '2026-12-02T01:04:00.000Z',
      );
      insertMsg.run('msg_b_4', 'thr_b_closed_2', 1, 'user', null, 'BetaClosedMsg2', '2026-12-02T01:04:00.000Z');

      // Room thread (primary_bot_id = NULL)
      insertThread.run(
        'thr_room_shared',
        'room',
        'Shared Room',
        null,
        1,
        0,
        0,
        '2026-12-02T02:00:00.000Z',
        '2026-12-02T02:00:00.000Z',
      );
      insertMsg.run('msg_room_1', 'thr_room_shared', 1, 'user', null, 'RoomMsg1', '2026-12-02T02:00:00.000Z');

      // Apply migrations 003..006
      const applied = runMigrations(v11Db, CORE_MIGRATIONS);
      expect(applied).toEqual(['003', '004', '005', '006', '007', '008', '009', '010']);
      expect(listAppliedMigrations(v11Db).map((m) => m.id)).toEqual(['001', '002', '003', '004', '005', '006', '007', '008', '009', '010']);
    } finally {
      v11Db.close();
    }

    // Reopen DB cleanly (simulating app restart) and inspect everything via AgentHarness
    const reopenedDb = openDatabase({ filename: dbPath });
    try {
      const harness = new AgentHarness({
        db: reopenedDb,
        providers: new Map<ProviderId, IModelProvider>([['mock', new MockModelProvider()]]),
        auditLog: new AuditLog({
          auditPath: path.join(tmpDir, 'audit.jsonl'),
          headPath: path.join(tmpDir, 'audit_head.json'),
          hmacKey: crypto.randomBytes(32),
        }),
      });

      const botA = harness.getBot('bot_a')!;
      const botB = harness.getBot('bot_b')!;

      // Active slots must be valid (1..5) and persisted across DB reopen
      expect(botA.activeWorkspaceSlot).toBeGreaterThanOrEqual(1);
      expect(botA.activeWorkspaceSlot).toBeLessThanOrEqual(5);
      // Oldest #8 (thr_a_1) overflowed to History, so Bot A falls back cleanly to slot 1
      expect(botA.activeWorkspaceSlot).toBe(1);
      // Bot B's active tab was thr_b_open_2 (newest -> slot 1)
      expect(botB.activeWorkspaceSlot).toBe(1);

      const threadsA = harness.listThreads('bot_a');
      expect(threadsA).toHaveLength(8);
      const byIdA = new Map(threadsA.map((t) => [t.id, t]));

      // 5 most recent (8, 7, 6, 5, 4) in slots 1..5
      expect(byIdA.get('thr_a_8')).toMatchObject({ workspaceSlot: 1, tabOpen: true, isActiveTab: true });
      expect(byIdA.get('thr_a_7')).toMatchObject({ workspaceSlot: 2, tabOpen: true, isActiveTab: false });
      expect(byIdA.get('thr_a_6')).toMatchObject({ workspaceSlot: 3, tabOpen: true, isActiveTab: false });
      expect(byIdA.get('thr_a_5')).toMatchObject({ workspaceSlot: 4, tabOpen: true, isActiveTab: false });
      expect(byIdA.get('thr_a_4')).toMatchObject({ workspaceSlot: 5, tabOpen: true, isActiveTab: false });

      // 3 older (1, 2, 3) moved non-destructively to History
      for (const oldId of ['thr_a_1', 'thr_a_2', 'thr_a_3']) {
        expect(byIdA.get(oldId)).toMatchObject({
          workspaceSlot: null,
          tabOpen: false,
          isActiveTab: false,
        });
      }

      // Bot B: 2 most recent open in slots 1..2 (newest thr_b_open_2 in slot 1), 2 closed in History
      const threadsB = harness.listThreads('bot_b');
      expect(threadsB).toHaveLength(4);
      const byIdB = new Map(threadsB.map((t) => [t.id, t]));
      expect(byIdB.get('thr_b_open_2')).toMatchObject({ workspaceSlot: 1, tabOpen: true, isActiveTab: true });
      expect(byIdB.get('thr_b_open_1')).toMatchObject({ workspaceSlot: 2, tabOpen: true, isActiveTab: false });
      expect(byIdB.get('thr_b_closed_1')).toMatchObject({ workspaceSlot: null, tabOpen: false, isActiveTab: false });
      expect(byIdB.get('thr_b_closed_2')).toMatchObject({ workspaceSlot: null, tabOpen: false, isActiveTab: false });

      // Room thread untouched
      const room = harness.getThread('thr_room_shared')!;
      expect(room.kind).toBe('room');
      expect(room.primaryBotId).toBeNull();
      expect(room.workspaceSlot).toBeNull();
      expect(room.tabOpen).toBe(true);

      // Zero lost messages across all 13 threads (16 + 4 + 1 = 21 messages)
      let totalMessages = 0;
      for (const t of [...threadsA, ...threadsB, room]) {
        totalMessages += harness.listMessages(t.id).length;
      }
      expect(totalMessages).toBe(21);

      // FTS5 search still finds overflowed oldest thread thr_a_1
      const hits = harness.searchMessages({ query: 'AlphaUserMsg_1', botId: 'bot_a' });
      expect(hits).toHaveLength(1);
      expect(hits[0]?.threadId).toBe('thr_a_1');
    } finally {
      reopenedDb.close();
    }
  });

  it('transfers >5 combined threads across source & target bots with 0 UNIQUE errors, 0 lost messages, and synced active slot', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const source = env.harness.createBot({
      name: 'SourceHeavy',
      job: 'Heavy source',
      instructions: 'Transfer me.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });
    const target = env.harness.createBot({
      name: 'TargetHeavy',
      job: 'Heavy target',
      instructions: 'Receive all.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });

    // Target occupies slots 2, 3, 4, 5 and has activeWorkspaceSlot = 1 (currently empty) + 1 History thread
    for (const s of [2, 3, 4, 5]) {
      const t = env.harness.createThread({
        title: `Target Slot ${s}`,
        primaryBotId: target.id,
        workspaceSlot: s,
      });
      env.harness.repos.messages.append({
        threadId: t.id,
        senderType: 'user',
        contentMd: `TargetKeepMsg_${s}`,
      });
    }
    await requestOverPipe(env.addr.pipePath, 'PATCH', `/v1/bots/${target.id}/workspace-slot`, {
      activeSlot: 1,
    });
    const targetHist = env.harness.createThread({
      title: 'Target Hist',
      primaryBotId: target.id,
      workspaceSlot: null,
    });
    env.harness.repos.messages.append({
      threadId: targetHist.id,
      senderType: 'user',
      contentMd: 'TargetHistMsg',
    });

    // Source has 5 slotted threads + 2 History threads (7 threads total -> 12 combined!)
    const sourceSlotted: Thread[] = [];
    for (let s = 1; s <= 5; s += 1) {
      const t = env.harness.createThread({
        title: `Source Slot ${s}`,
        primaryBotId: source.id,
        workspaceSlot: s,
      });
      env.harness.repos.messages.append({
        threadId: t.id,
        senderType: 'user',
        contentMd: `SourceMsgSlot_${s}_SearchKey`,
      });
      env.harness.repos.messages.append({
        threadId: t.id,
        senderType: 'bot',
        senderBotId: source.id,
        contentMd: `SourceReplySlot_${s}`,
      });
      sourceSlotted.push(t);
    }
    const sourceHist1 = env.harness.createThread({
      title: 'Source Hist 1',
      primaryBotId: source.id,
      workspaceSlot: null,
    });
    const sourceHist2 = env.harness.createThread({
      title: 'Source Hist 2',
      primaryBotId: source.id,
      workspaceSlot: null,
    });
    env.harness.repos.messages.append({
      threadId: sourceHist1.id,
      senderType: 'user',
      contentMd: 'SourceHistMsg_1',
    });
    env.harness.repos.messages.append({
      threadId: sourceHist2.id,
      senderType: 'user',
      contentMd: 'SourceHistMsg_2',
    });

    const transferRes = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/bots/${source.id}/transfer`,
      { targetBotId: target.id },
    );
    expect(transferRes.status).toBe(200);
    expect(transferRes.json.movedThreads).toBe(7);
    expect(env.harness.getBot(source.id)).toBeNull();

    const targetThreads = env.harness.listThreads(target.id);
    expect(targetThreads).toHaveLength(12);

    const slotted = targetThreads.filter((t) => t.workspaceSlot !== null);
    const history = targetThreads.filter((t) => t.workspaceSlot === null);
    expect(slotted).toHaveLength(5);
    expect(slotted.map((t) => t.workspaceSlot).sort()).toEqual([1, 2, 3, 4, 5]);
    expect(history).toHaveLength(7);
    expect(history.every((t) => !t.tabOpen && !t.isActiveTab)).toBe(true);

    // Slot 1 received sourceSlotted[0] AND is synced as active tab matching target.activeWorkspaceSlot === 1
    const updatedTarget = env.harness.getBot(target.id)!;
    expect(updatedTarget.activeWorkspaceSlot).toBe(1);
    expect(env.harness.getThread(sourceSlotted[0]!.id)).toMatchObject({
      primaryBotId: target.id,
      workspaceSlot: 1,
      tabOpen: true,
      isActiveTab: true,
    });
    expect(slotted.filter((t) => t.isActiveTab)).toHaveLength(1);

    // Source slots 2..5 and Source Hist 1..2 went cleanly to History
    for (const overflow of [...sourceSlotted.slice(1), sourceHist1, sourceHist2]) {
      expect(env.harness.getThread(overflow.id)).toMatchObject({
        primaryBotId: target.id,
        workspaceSlot: null,
        tabOpen: false,
        isActiveTab: false,
      });
    }

    // Zero lost messages (5 target + 12 source = 17 messages)
    let totalMsgs = 0;
    for (const t of targetThreads) {
      totalMsgs += env.harness.listMessages(t.id).length;
    }
    expect(totalMsgs).toBe(17);

    // Every source message is searchable under targetBot via FTS5
    for (let s = 1; s <= 5; s += 1) {
      const hits = env.harness.searchMessages({
        query: `SourceMsgSlot_${s}_SearchKey`,
        botId: target.id,
      });
      expect(hits).toHaveLength(1);
      expect(hits[0]?.threadId).toBe(sourceSlotted[s - 1]!.id);
    }
  });
});
