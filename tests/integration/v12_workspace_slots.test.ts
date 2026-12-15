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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t14-'));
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

describe('T-14 Integration: Workspace Slots Schema, Overflow Migration & Slot Persistence', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('1. migration 003 keeps 5 most recent open threads in slots 1..5, moves >5 overflow non-destructively to History, and syncs active slot', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t14-mig-'));
    const dbPath = path.join(tmpDir, 'sanctum.db');
    cleanups.push(async () => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // Open DB with only 001 + 002 migrations to simulate a v1.1 database
    const db = openDatabase({
      filename: dbPath,
      migrations: [INITIAL_SCHEMA_MIGRATION, V11_TABS_BACKGROUNDS_RERUN_MIGRATION],
    });

    try {
      const insertBot = db.prepare(
        `INSERT INTO bots (id, name, job, instructions, provider_id, model_id, autonomy_level, allow_send_as_user, status, computer_enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'mock', 'mock-qwen3:4b', 'auto_read_only', 0, 'idle', 1, ?, ?)`,
      );
      const insertThread = db.prepare(
        `INSERT INTO threads (id, kind, title, primary_bot_id, tab_open, tab_order, is_active_tab, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertMsg = db.prepare(
        `INSERT INTO messages (id, thread_id, seq, sender_type, content_md, created_at)
         VALUES (?, ?, 1, 'user', ?, ?)`,
      );

      insertBot.run('bot_a', 'Alpha', 'Test', 'Help', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
      insertBot.run('bot_b', 'Beta', 'Test', 'Help', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
      insertBot.run('bot_c', 'Gamma', 'Test', 'Help', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');

      // Bot A: 8 open threads (t1 oldest .. t8 newest) + 2 already closed threads.
      // t7 (2nd newest, will become slot 2) is currently active.
      for (let i = 1; i <= 8; i += 1) {
        const ts = `2026-12-01T00:0${i}:00.000Z`;
        insertThread.run(
          `thr_a_${i}`,
          'direct',
          `Alpha Open ${i}`,
          'bot_a',
          1,
          i - 1,
          i === 7 ? 1 : 0,
          ts,
          ts,
        );
        insertMsg.run(`msg_a_${i}`, `thr_a_${i}`, `Preserved message for Alpha Open ${i}`, ts);
      }
      for (let i = 9; i <= 10; i += 1) {
        const ts = `2026-12-01T00:1${i - 9}:00.000Z`;
        insertThread.run(`thr_a_${i}`, 'direct', `Alpha Closed ${i}`, 'bot_a', 0, i - 1, 0, ts, ts);
        insertMsg.run(`msg_a_${i}`, `thr_a_${i}`, `Preserved closed message ${i}`, ts);
      }

      // Bot B: 6 open threads where the OLDEST (thr_b_1, overflow) had is_active_tab = 1.
      for (let i = 1; i <= 6; i += 1) {
        const ts = `2026-12-02T00:0${i}:00.000Z`;
        insertThread.run(
          `thr_b_${i}`,
          'direct',
          `Beta Open ${i}`,
          'bot_b',
          1,
          i - 1,
          i === 1 ? 1 : 0,
          ts,
          ts,
        );
        insertMsg.run(`msg_b_${i}`, `thr_b_${i}`, `Preserved Beta message ${i}`, ts);
      }

      // Bot C: 2 closed threads, 0 open threads.
      insertThread.run(
        'thr_c_1',
        'direct',
        'Gamma Closed 1',
        'bot_c',
        0,
        0,
        0,
        '2026-12-03T00:01:00.000Z',
        '2026-12-03T00:01:00.000Z',
      );
      insertThread.run(
        'thr_c_2',
        'direct',
        'Gamma Closed 2',
        'bot_c',
        0,
        1,
        0,
        '2026-12-03T00:02:00.000Z',
        '2026-12-03T00:02:00.000Z',
      );

      // Room thread (primary_bot_id IS NULL) should remain untouched
      insertThread.run(
        'thr_room',
        'room',
        'Shared Room',
        null,
        1,
        0,
        0,
        '2026-12-03T00:05:00.000Z',
        '2026-12-03T00:05:00.000Z',
      );

      // Apply migrations 003..006
      const appliedNow = runMigrations(db, CORE_MIGRATIONS);
      expect(appliedNow).toEqual(['003', '004', '005', '006', '007', '008', '009', '010']);
      expect(listAppliedMigrations(db).map((m) => m.id)).toEqual(['001', '002', '003', '004', '005', '006', '007', '008', '009', '010']);

      // Re-running is idempotent
      expect(runMigrations(db, CORE_MIGRATIONS)).toEqual([]);

      // Bot A assertions: 5 most recent open threads (8, 7, 6, 5, 4) in slots 1..5; active slot = 2 (thr_a_7)
      const botA = db.prepare('SELECT active_workspace_slot FROM bots WHERE id = ?').get('bot_a') as {
        active_workspace_slot: number;
      };
      expect(botA.active_workspace_slot).toBe(2);

      const botAThreads = db
        .prepare(
          'SELECT id, workspace_slot, tab_open, tab_order, is_active_tab FROM threads WHERE primary_bot_id = ? ORDER BY id ASC',
        )
        .all('bot_a') as Array<{
        id: string;
        workspace_slot: number | null;
        tab_open: number;
        tab_order: number;
        is_active_tab: number;
      }>;
      expect(botAThreads).toHaveLength(10);

      const byIdA = new Map(botAThreads.map((t) => [t.id, t]));
      expect(byIdA.get('thr_a_8')).toMatchObject({ workspace_slot: 1, tab_open: 1, tab_order: 0, is_active_tab: 0 });
      expect(byIdA.get('thr_a_7')).toMatchObject({ workspace_slot: 2, tab_open: 1, tab_order: 1, is_active_tab: 1 });
      expect(byIdA.get('thr_a_6')).toMatchObject({ workspace_slot: 3, tab_open: 1, tab_order: 2, is_active_tab: 0 });
      expect(byIdA.get('thr_a_5')).toMatchObject({ workspace_slot: 4, tab_open: 1, tab_order: 3, is_active_tab: 0 });
      expect(byIdA.get('thr_a_4')).toMatchObject({ workspace_slot: 5, tab_open: 1, tab_order: 4, is_active_tab: 0 });
      for (const overflowId of ['thr_a_1', 'thr_a_2', 'thr_a_3', 'thr_a_9', 'thr_a_10']) {
        expect(byIdA.get(overflowId)).toMatchObject({
          workspace_slot: null,
          tab_open: 0,
          is_active_tab: 0,
        });
      }

      // Zero messages lost across all 10 threads
      const msgCountA = (
        db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM messages WHERE thread_id IN (SELECT id FROM threads WHERE primary_bot_id = 'bot_a')",
          )
          .get() as { cnt: number }
      ).cnt;
      expect(msgCountA).toBe(10);

      // Bot B assertions: active overflowed thread moved to History, active_workspace_slot falls back to 1 (thr_b_6)
      const botB = db.prepare('SELECT active_workspace_slot FROM bots WHERE id = ?').get('bot_b') as {
        active_workspace_slot: number;
      };
      expect(botB.active_workspace_slot).toBe(1);
      const thrB1 = db
        .prepare('SELECT workspace_slot, tab_open, is_active_tab FROM threads WHERE id = ?')
        .get('thr_b_1') as { workspace_slot: number | null; tab_open: number; is_active_tab: number };
      expect(thrB1).toEqual({ workspace_slot: null, tab_open: 0, is_active_tab: 0 });
      const thrB6 = db
        .prepare('SELECT workspace_slot, tab_open, is_active_tab FROM threads WHERE id = ?')
        .get('thr_b_6') as { workspace_slot: number | null; tab_open: number; is_active_tab: number };
      expect(thrB6).toEqual({ workspace_slot: 1, tab_open: 1, is_active_tab: 1 });

      // Bot C assertions: 0 open threads -> active_workspace_slot = 1, closed threads stay in History
      const botC = db.prepare('SELECT active_workspace_slot FROM bots WHERE id = ?').get('bot_c') as {
        active_workspace_slot: number;
      };
      expect(botC.active_workspace_slot).toBe(1);

      // Room thread untouched
      const room = db
        .prepare('SELECT workspace_slot, tab_open FROM threads WHERE id = ?')
        .get('thr_room') as { workspace_slot: number | null; tab_open: number };
      expect(room).toEqual({ workspace_slot: null, tab_open: 1 });

      // Partial unique index rejects duplicate (primary_bot_id, workspace_slot)
      expect(() =>
        db
          .prepare(
            `INSERT INTO threads (id, kind, title, primary_bot_id, tab_open, tab_order, workspace_slot, is_active_tab, created_at, updated_at)
             VALUES ('thr_dup', 'direct', 'Dup', 'bot_a', 1, 0, 1, 0, '2026-12-03T00:00:00.000Z', '2026-12-03T00:00:00.000Z')`,
          )
          .run(),
      ).toThrow();
    } finally {
      db.close();
    }
  });

  it('2. persists activeWorkspaceSlot per bot across DB reopen and enforces trusted Named Pipe on workspace-slot mutations', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    // Create bot over HTTP -> defaults to activeWorkspaceSlot = 1
    const createBotRes = await requestOverHttp(env.addr, 'POST', '/v1/bots', {
      name: 'SlotBot',
      job: 'Slot persistence test',
      instructions: 'Be concise.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });
    expect(createBotRes.status).toBe(201);
    const createdBot = createBotRes.json.bot as Bot;
    expect(createdBot.activeWorkspaceSlot).toBe(1);

    const t1 = env.harness.createThread({ title: 'Slot 1 Chat', primaryBotId: createdBot.id });
    const t2 = env.harness.createThread({ title: 'Slot 2 Chat', primaryBotId: createdBot.id });
    const t3 = env.harness.createThread({ title: 'Slot 3 Chat', primaryBotId: createdBot.id });
    expect(t1.workspaceSlot).toBe(1);
    expect(t2.workspaceSlot).toBe(2);
    expect(t3.workspaceSlot).toBe(3);

    // HTTP attempt must fail with 403 trusted_channel_required
    const httpSwitch = await requestOverHttp(
      env.addr,
      'PATCH',
      `/v1/bots/${createdBot.id}/workspace-slot`,
      { activeSlot: 3 },
    );
    expect(httpSwitch.status).toBe(403);
    expect(httpSwitch.json.code).toBe('trusted_channel_required');

    // Invalid slot numbers over Named Pipe -> 400 validation_error
    for (const badSlot of [0, 6, 1.5, '2', null]) {
      const badRes = await requestOverPipe(
        env.addr.pipePath,
        'PATCH',
        `/v1/bots/${createdBot.id}/workspace-slot`,
        { activeSlot: badSlot },
      );
      expect(badRes.status).toBe(400);
      expect(badRes.json.code).toBe('validation_error');
    }

    // Unknown bot -> 404
    const missingRes = await requestOverPipe(
      env.addr.pipePath,
      'PATCH',
      '/v1/bots/bot_does_not_exist/workspace-slot',
      { activeSlot: 2 },
    );
    expect(missingRes.status).toBe(404);

    // Switch to occupied slot 3 over Named Pipe -> syncs isActiveTab
    const switch3 = await requestOverPipe(
      env.addr.pipePath,
      'PATCH',
      `/v1/bots/${createdBot.id}/workspace-slot`,
      { activeSlot: 3 },
    );
    expect(switch3.status).toBe(200);
    expect((switch3.json.bot as Bot).activeWorkspaceSlot).toBe(3);

    let threads = env.harness.listThreads(createdBot.id);
    expect(threads.find((t) => t.id === t1.id)?.isActiveTab).toBe(false);
    expect(threads.find((t) => t.id === t3.id)?.isActiveTab).toBe(true);

    // Switch to empty slot 5 over Named Pipe -> persists activeSlot = 5, clears isActiveTab on all
    const switch5 = await requestOverPipe(
      env.addr.pipePath,
      'PATCH',
      `/v1/bots/${createdBot.id}/workspace-slot`,
      { activeSlot: 5 },
    );
    expect(switch5.status).toBe(200);
    expect((switch5.json.bot as Bot).activeWorkspaceSlot).toBe(5);

    threads = env.harness.listThreads(createdBot.id);
    expect(threads.every((t) => !t.isActiveTab)).toBe(true);

    // Switch back to slot 2 before restart
    const switch2 = await requestOverPipe(
      env.addr.pipePath,
      'PATCH',
      `/v1/bots/${createdBot.id}/workspace-slot`,
      { activeSlot: 2 },
    );
    expect(switch2.status).toBe(200);

    // GET /v1/bots and GET /v1/bots/:id reflect activeWorkspaceSlot
    const listBotsRes = await requestOverHttp(env.addr, 'GET', '/v1/bots');
    expect(listBotsRes.status).toBe(200);
    expect((listBotsRes.json.bots as Bot[])[0]?.activeWorkspaceSlot).toBe(2);

    const getBotRes = await requestOverHttp(env.addr, 'GET', `/v1/bots/${createdBot.id}`);
    expect(getBotRes.status).toBe(200);
    expect((getBotRes.json.bot as Bot).activeWorkspaceSlot).toBe(2);

    // Reopen DB to verify persistence across restarts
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

      const persistedBot = reopenedHarness.getBot(createdBot.id);
      expect(persistedBot?.activeWorkspaceSlot).toBe(2);

      const persistedThreads = reopenedHarness.listThreads(createdBot.id);
      expect(persistedThreads.find((t) => t.id === t2.id)?.isActiveTab).toBe(true);
      expect(persistedThreads.find((t) => t.id === t1.id)?.isActiveTab).toBe(false);
      expect(persistedThreads.find((t) => t.id === t3.id)?.isActiveTab).toBe(false);
    } finally {
      reopenedDb.close();
    }
  });

  it('3. handles POST/PATCH /v1/threads workspaceSlot validation, overflow to History, and assign-slot collision vs displaceToHistory', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const bot = env.harness.createBot({
      name: 'AssignBot',
      job: 'Workspace manager',
      instructions: 'Help.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });

    // Reject invalid workspaceSlot on POST /v1/threads
    for (const invalidSlot of [0, 6, -1, 2.2, '3']) {
      const badCreate = await requestOverPipe(env.addr.pipePath, 'POST', '/v1/threads', {
        title: 'Bad Slot',
        primaryBotId: bot.id,
        workspaceSlot: invalidSlot,
      });
      expect(badCreate.status).toBe(400);
      expect(badCreate.json.code).toBe('validation_error');
    }

    // Create 5 threads filling slots 1..5 automatically
    const slotted: Thread[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const res = await requestOverPipe(env.addr.pipePath, 'POST', '/v1/threads', {
        title: `Chat ${i}`,
        primaryBotId: bot.id,
      });
      expect(res.status).toBe(201);
      const thr = res.json.thread as Thread;
      expect(thr.workspaceSlot).toBe(i);
      expect(thr.tabOpen).toBe(true);
      expect(thr.tabOrder).toBe(i - 1);
      slotted.push(thr);
    }

    // Creating a 6th thread without workspaceSlot cleanly overflows to History (never fails)
    const overflowRes = await requestOverPipe(env.addr.pipePath, 'POST', '/v1/threads', {
      title: 'Overflow History Chat',
      primaryBotId: bot.id,
    });
    expect(overflowRes.status).toBe(201);
    const overflowThread = overflowRes.json.thread as Thread;
    expect(overflowThread.workspaceSlot).toBeNull();
    expect(overflowThread.tabOpen).toBe(false);
    expect(overflowThread.isActiveTab).toBe(false);

    env.harness.repos.messages.append({
      threadId: slotted[2]!.id,
      senderType: 'user',
      contentMd: 'Important message in slot 3 before displacement',
    });

    // Creating with explicit occupied slot 3 -> 409 slot_occupied
    const dupCreate = await requestOverPipe(env.addr.pipePath, 'POST', '/v1/threads', {
      title: 'Collide Slot 3',
      primaryBotId: bot.id,
      workspaceSlot: 3,
    });
    expect(dupCreate.status).toBe(409);
    expect(dupCreate.json.code).toBe('slot_occupied');

    // PATCH /v1/threads/:id validation & collision checks
    const badPatch = await requestOverPipe(env.addr.pipePath, 'PATCH', `/v1/threads/${overflowThread.id}`, {
      workspaceSlot: 6,
    });
    expect(badPatch.status).toBe(400);

    const reopenFull = await requestOverPipe(
      env.addr.pipePath,
      'PATCH',
      `/v1/threads/${overflowThread.id}`,
      { tabOpen: true },
    );
    expect(reopenFull.status).toBe(409);
    expect(reopenFull.json.code).toBe('slot_occupied');

    // assign-slot over HTTP -> 403 trusted_channel_required
    const httpAssign = await requestOverHttp(
      env.addr,
      'POST',
      `/v1/bots/${bot.id}/threads/${overflowThread.id}/assign-slot`,
      { slot: 3, displaceToHistory: true },
    );
    expect(httpAssign.status).toBe(403);
    expect(httpAssign.json.code).toBe('trusted_channel_required');

    // assign-slot WITHOUT displaceToHistory on occupied slot 3 -> 409 slot_occupied
    const conflictAssign = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/bots/${bot.id}/threads/${overflowThread.id}/assign-slot`,
      { slot: 3 },
    );
    expect(conflictAssign.status).toBe(409);
    expect(conflictAssign.json.code).toBe('slot_occupied');
    expect(env.harness.getThread(slotted[2]!.id)?.workspaceSlot).toBe(3);
    expect(env.harness.getThread(overflowThread.id)?.workspaceSlot).toBeNull();

    // assign-slot WITH displaceToHistory: true -> moves slot 3 thread safely to History
    const displaceAssign = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/bots/${bot.id}/threads/${overflowThread.id}/assign-slot`,
      { slot: 3, displaceToHistory: true },
    );
    expect(displaceAssign.status).toBe(200);
    const placed = displaceAssign.json.thread as Thread;
    const displaced = displaceAssign.json.displacedThread as Thread;

    expect(placed.id).toBe(overflowThread.id);
    expect(placed.workspaceSlot).toBe(3);
    expect(placed.tabOpen).toBe(true);
    expect(placed.tabOrder).toBe(2);
    expect(placed.isActiveTab).toBe(true);

    expect(displaced.id).toBe(slotted[2]!.id);
    expect(displaced.workspaceSlot).toBeNull();
    expect(displaced.tabOpen).toBe(false);
    expect(displaced.isActiveTab).toBe(false);

    // Displaced thread's messages remain 100% intact
    const displacedMsgs = env.harness.listMessages(slotted[2]!.id);
    expect(displacedMsgs).toHaveLength(1);
    expect(displacedMsgs[0]?.contentMd).toContain('Important message in slot 3');

    // Bot activeWorkspaceSlot updated to 3
    expect(env.harness.getBot(bot.id)?.activeWorkspaceSlot).toBe(3);

    // Clearing slot 4 via PATCH { workspaceSlot: null } frees slot 4
    const clear4 = await requestOverPipe(env.addr.pipePath, 'PATCH', `/v1/threads/${slotted[3]!.id}`, {
      workspaceSlot: null,
    });
    expect(clear4.status).toBe(200);
    expect((clear4.json.thread as Thread).workspaceSlot).toBeNull();
    expect((clear4.json.thread as Thread).tabOpen).toBe(false);

    // Now moving the displaced thread into freed slot 4 via PATCH works
    const reuse4 = await requestOverPipe(env.addr.pipePath, 'PATCH', `/v1/threads/${displaced.id}`, {
      workspaceSlot: 4,
      isActiveTab: true,
    });
    expect(reuse4.status).toBe(200);
    expect((reuse4.json.thread as Thread).workspaceSlot).toBe(4);
    expect((reuse4.json.thread as Thread).tabOpen).toBe(true);
    expect(env.harness.getBot(bot.id)?.activeWorkspaceSlot).toBe(4);
  });

  it('4. transferData fills remaining free target slots (1..5) and moves overflow threads to History without UNIQUE conflicts', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const sourceBot = env.harness.createBot({
      name: 'Source',
      job: 'Legacy',
      instructions: 'Legacy.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });
    const targetBot = env.harness.createBot({
      name: 'Target',
      job: 'Destination',
      instructions: 'Help.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });

    // Target occupies slots 1, 2, 4 -> slots 3 and 5 are free
    env.harness.createThread({ title: 'Target S1', primaryBotId: targetBot.id, workspaceSlot: 1 });
    env.harness.createThread({ title: 'Target S2', primaryBotId: targetBot.id, workspaceSlot: 2 });
    env.harness.createThread({ title: 'Target S4', primaryBotId: targetBot.id, workspaceSlot: 4 });

    // Source has 4 slotted threads + 1 History thread = 5 threads
    const s1 = env.harness.createThread({ title: 'Source S1', primaryBotId: sourceBot.id, workspaceSlot: 1 });
    const s2 = env.harness.createThread({ title: 'Source S2', primaryBotId: sourceBot.id, workspaceSlot: 2 });
    const s3 = env.harness.createThread({ title: 'Source S3', primaryBotId: sourceBot.id, workspaceSlot: 3 });
    const s4 = env.harness.createThread({ title: 'Source S4', primaryBotId: sourceBot.id, workspaceSlot: 4 });
    const sHist = env.harness.createThread({
      title: 'Source History',
      primaryBotId: sourceBot.id,
      workspaceSlot: null,
    });

    env.harness.repos.messages.append({
      threadId: s4.id,
      senderType: 'user',
      contentMd: 'OverflowTransferredSearchToken from source slot 4',
    });

    const transferRes = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/bots/${sourceBot.id}/transfer`,
      { targetBotId: targetBot.id },
    );
    expect(transferRes.status).toBe(200);
    expect(transferRes.json.movedThreads).toBe(5);
    expect(env.harness.getBot(sourceBot.id)).toBeNull();

    const targetThreads = env.harness.listThreads(targetBot.id);
    expect(targetThreads).toHaveLength(8);

    const slottedTarget = targetThreads.filter((t) => t.workspaceSlot !== null);
    const historyTarget = targetThreads.filter((t) => t.workspaceSlot === null);
    expect(slottedTarget).toHaveLength(5);
    expect(slottedTarget.map((t) => t.workspaceSlot).sort()).toEqual([1, 2, 3, 4, 5]);
    expect(historyTarget).toHaveLength(3);
    expect(historyTarget.every((t) => !t.tabOpen && !t.isActiveTab)).toBe(true);

    // First two source slotted threads took free slots 3 & 5; remaining moved to History
    expect(env.harness.getThread(s1.id)?.workspaceSlot).toBe(3);
    expect(env.harness.getThread(s2.id)?.workspaceSlot).toBe(5);
    expect(env.harness.getThread(s3.id)?.workspaceSlot).toBeNull();
    expect(env.harness.getThread(s4.id)?.workspaceSlot).toBeNull();
    expect(env.harness.getThread(sHist.id)?.workspaceSlot).toBeNull();

    // Transferred overflow message remains intact & searchable under targetBot
    const searchHits = env.harness.searchMessages({
      query: 'OverflowTransferredSearchToken',
      botId: targetBot.id,
    });
    expect(searchHits).toHaveLength(1);
    expect(searchHits[0]?.threadId).toBe(s4.id);
  });
});
