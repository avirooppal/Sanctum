import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentHarness } from '@sanctum/core/harness';
import { MockModelProvider } from '@sanctum/core/providers';
import { AuditLog } from '@sanctum/core/security';
import {
  CORE_MIGRATIONS,
  INITIAL_SCHEMA_MIGRATION,
  V11_TABS_BACKGROUNDS_RERUN_MIGRATION,
  V12_WORKSPACE_SLOTS_MIGRATION,
  V13_SUPERPOWERS_MIGRATION,
  V14_SETTINGS_CHIEF_SKILLS_MIGRATION,
  listAppliedMigrations,
  openDatabase,
  runMigrations,
  StorageRepositories,
  type Migration,
} from '@sanctum/core/storage';
import { DaemonServer } from '@sanctum/daemon';

const V13_MIGRATIONS: readonly Migration[] = [
  INITIAL_SCHEMA_MIGRATION,
  V11_TABS_BACKGROUNDS_RERUN_MIGRATION,
  V12_WORKSPACE_SLOTS_MIGRATION,
  V13_SUPERPOWERS_MIGRATION,
];

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sanctum-v14-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function httpJsonRequest(
  opts: { host?: string; port?: number; socketPath?: string },
  method: string,
  pathname: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        ...(opts.socketPath
          ? { socketPath: opts.socketPath }
          : { host: opts.host ?? '127.0.0.1', port: opts.port }),
        path: pathname,
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(payload
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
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

function seedV13Database(dbPath: string, folderOlder: string, folderNewer: string): void {
  const db = openDatabase({ filename: dbPath, migrations: V13_MIGRATIONS });
  const now = '2026-01-15T10:00:00.000Z';

  // Bot 1: full_access + all allow superpowers -> MUST be capped at auto_edits (NEVER full_access)
  db.prepare(
    `INSERT INTO bots (id, name, job, instructions, provider_id, model_id, autonomy_level, allow_send_as_user, status, computer_enabled, created_at, updated_at)
     VALUES ('bot_full', 'FullBot', 'Coder', 'Write code', 'mock', 'mock-model', 'full_access', 0, 'idle', 1, ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO bot_superpowers (bot_id, power_id, mode, updated_at) VALUES
     ('bot_full', 'read_files', 'allow', ?),
     ('bot_full', 'write_files', 'allow', ?),
     ('bot_full', 'run_commands', 'allow', ?)`,
  ).run(now, now, now);
  db.prepare(
    `INSERT INTO bot_folder_grants (id, bot_id, folder_path, created_at) VALUES
     ('fld_1', 'bot_full', ?, '2026-01-10T10:00:00.000Z'),
     ('fld_2', 'bot_full', ?, '2026-01-12T10:00:00.000Z')`,
  ).run(folderOlder, folderNewer);

  // Bot 2: auto_safe + write_files = ask -> MUST clamp to ask_first
  db.prepare(
    `INSERT INTO bots (id, name, job, instructions, provider_id, model_id, autonomy_level, allow_send_as_user, status, computer_enabled, created_at, updated_at)
     VALUES ('bot_ask', 'AskBot', 'Helper', 'Be careful', 'mock', 'mock-model', 'auto_safe', 0, 'idle', 1, ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO bot_superpowers (bot_id, power_id, mode, updated_at) VALUES
     ('bot_ask', 'read_files', 'allow', ?),
     ('bot_ask', 'write_files', 'ask', ?)`,
  ).run(now, now);

  // Bot 3: auto_safe + only read_files = allow -> MUST clamp to read_only
  db.prepare(
    `INSERT INTO bots (id, name, job, instructions, provider_id, model_id, autonomy_level, allow_send_as_user, status, computer_enabled, created_at, updated_at)
     VALUES ('bot_ro', 'ReadOnlyBot', 'Reader', 'Read only', 'mock', 'mock-model', 'auto_safe', 0, 'idle', 1, ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO bot_superpowers (bot_id, power_id, mode, updated_at) VALUES
     ('bot_ro', 'read_files', 'allow', ?)`,
  ).run(now);

  // Threads, messages, memories, routines
  db.prepare(
    `INSERT INTO threads (id, kind, title, primary_bot_id, tab_open, tab_order, workspace_slot, is_active_tab, max_turns_per_msg, max_ping_pong, created_at, updated_at)
     VALUES
     ('thr_full', 'direct', 'Full Chat', 'bot_full', 1, 0, 1, 1, 8, 2, ?, ?),
     ('thr_ask', 'direct', 'Ask Chat', 'bot_ask', 1, 0, 1, 1, 8, 2, ?, ?),
     ('thr_ro', 'direct', 'RO Chat', 'bot_ro', 1, 0, 1, 1, 8, 2, ?, ?)`,
  ).run(now, now, now, now, now, now);

  db.prepare(
    `INSERT INTO messages (id, thread_id, seq, sender_type, content_md, created_at)
     VALUES ('msg_1', 'thr_full', 1, 'user', 'Hello from v1.3', ?)`,
  ).run(now);

  db.prepare(
    `INSERT INTO bot_memories (id, bot_id, category, content, pinned, provenance, created_at, updated_at)
     VALUES ('mem_1', 'bot_full', 'fact', 'User prefers TypeScript', 1, 'user', ?, ?)`,
  ).run(now, now);

  db.prepare(
    `INSERT INTO routines (id, bot_id, name, prompt, trigger_type, schedule_json, keep_awake_ac, catchup_limit_hours, enabled, created_at)
     VALUES ('rtn_1', 'bot_full', 'Daily check', 'Check status', 'daily_weekdays', '{}', 0, 12, 1, ?)`,
  ).run(now);

  db.close();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup races on Windows
    }
  }
});

describe('T-22: v1.4 Data Model, Contracts & Non-Destructive Migration 005', () => {
  it('creates pre-migration backup and performs lossless v1.3 -> v1.4 upgrade without ever yielding full_access', () => {
    const dir = makeTempDir('lossless');
    const dbPath = path.join(dir, 'sanctum.db');
    const folderOlder = path.join(dir, 'older');
    const folderNewer = path.join(dir, 'newer');
    fs.mkdirSync(folderOlder);
    fs.mkdirSync(folderNewer);

    seedV13Database(dbPath, folderOlder, folderNewer);

    // Upgrade by opening with CORE_MIGRATIONS (includes 005)
    const db = openDatabase({ filename: dbPath, migrations: CORE_MIGRATIONS });
    const repos = new StorageRepositories(db);

    // 1. Pre-migration backup file exists and is a valid v1.3 SQLite DB
    const backupPath = `${dbPath}.pre-v14.bak`;
    expect(fs.existsSync(backupPath)).toBe(true);
    const bakDb = new Database(backupPath, { readonly: true });
    const bakMigrations = listAppliedMigrations(bakDb).map((m) => m.id);
    expect(bakMigrations).toEqual(['001', '002', '003', '004']);
    bakDb.close();

    // 2. Migration 005+ applied, deprecated tables dropped
    expect(listAppliedMigrations(db).map((m) => m.id)).toEqual(['001', '002', '003', '004', '005', '006', '007', '008', '009', '010']);
    const droppedTables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('bot_superpowers', 'bot_folder_grants')",
      )
      .all();
    expect(droppedTables).toHaveLength(0);

    // 3. Autonomy conversion NEVER yields full_access and picks strictest matching level
    const botFull = repos.bots.getById('bot_full')!;
    const botAsk = repos.bots.getById('bot_ask')!;
    const botRo = repos.bots.getById('bot_ro')!;
    expect(botFull.autonomyLevel).toBe('auto_edits');
    expect(botFull.autonomyLevel).not.toBe('full_access');
    expect(botAsk.autonomyLevel).toBe('ask_first');
    expect(botRo.autonomyLevel).toBe('read_only');

    // 4. Folder grants converted to single working_folder_path (most recent grant)
    expect(botFull.workingFolderMode).toBe('custom');
    expect(botFull.workingFolderPath).toBe(folderNewer);
    expect(botAsk.workingFolderMode).toBe('private');
    expect(botAsk.workingFolderPath).toBeNull();

    // 5. Existing threads snapshot their bot's strictest migrated level
    expect(repos.threads.getById('thr_full')?.approvalLevelSnapshot).toBe('auto_edits');
    expect(repos.threads.getById('thr_ask')?.approvalLevelSnapshot).toBe('ask_first');
    expect(repos.threads.getById('thr_ro')?.approvalLevelSnapshot).toBe('read_only');

    // 6. 100% of chats, memories, routines survive
    expect(repos.messages.listByThread('thr_full')).toHaveLength(1);
    expect(repos.messages.listByThread('thr_full')[0]?.contentMd).toBe('Hello from v1.3');
    expect(repos.memories.listByBot('bot_full')).toHaveLength(1);
    expect(repos.routines.listByBot('bot_full')).toHaveLength(1);

    db.close();
  });

  it('rolls back cleanly on simulated mid-migration failure and preserves restorable backup', () => {
    const dir = makeTempDir('rollback');
    const dbPath = path.join(dir, 'sanctum.db');
    const folderA = path.join(dir, 'a');
    const folderB = path.join(dir, 'b');
    fs.mkdirSync(folderA);
    fs.mkdirSync(folderB);

    seedV13Database(dbPath, folderA, folderB);

    const failing005: Migration = {
      ...V14_SETTINGS_CHIEF_SKILLS_MIGRATION,
      run(db) {
        V14_SETTINGS_CHIEF_SKILLS_MIGRATION.run!(db);
        throw new Error('Simulated mid-migration disk failure');
      },
    };

    const db = openDatabase({ filename: dbPath, runMigrations: false });
    expect(() => runMigrations(db, [...V13_MIGRATIONS, failing005])).toThrow(
      'Simulated mid-migration disk failure',
    );

    // DB must still be on v1.3 with bot_superpowers intact and 005 not applied
    expect(listAppliedMigrations(db).map((m) => m.id)).toEqual(['001', '002', '003', '004']);
    const spCount = (db.prepare('SELECT COUNT(*) AS cnt FROM bot_superpowers').get() as { cnt: number }).cnt;
    expect(spCount).toBeGreaterThan(0);
    expect(fs.existsSync(`${dbPath}.pre-v14.bak`)).toBe(true);
    db.close();
  });

  it('enforces single Chief of Staff via partial unique index', () => {
    const db = openDatabase({ filename: ':memory:' });
    const repos = new StorageRepositories(db);

    const chief1 = repos.bots.create({
      name: 'Chief One',
      job: 'Coordinator',
      instructions: 'Lead',
      providerId: 'mock',
      modelId: 'mock-model',
      isChiefOfStaff: true,
    });
    expect(chief1.isChiefOfStaff).toBe(true);

    // Creating a second chief must fail with SQLite UNIQUE constraint error
    expect(() =>
      repos.bots.create({
        name: 'Chief Two',
        job: 'Coordinator',
        instructions: 'Lead',
        providerId: 'mock',
        modelId: 'mock-model',
        isChiefOfStaff: true,
      }),
    ).toThrow(/UNIQUE constraint failed/i);

    // Non-chief bots can still be created freely
    const worker1 = repos.bots.create({
      name: 'Worker 1',
      job: 'Helper',
      instructions: 'Help',
      providerId: 'mock',
      modelId: 'mock-model',
      isChiefOfStaff: false,
    });
    const worker2 = repos.bots.create({
      name: 'Worker 2',
      job: 'Helper',
      instructions: 'Help',
      providerId: 'mock',
      modelId: 'mock-model',
      isChiefOfStaff: false,
    });
    expect(worker1.isChiefOfStaff).toBe(false);
    expect(worker2.isChiefOfStaff).toBe(false);

    db.close();
  });

  it('live daemon proof: boots real DaemonServer on migrated v1.3 DB, enforces 403 on HTTP and succeeds on Named Pipe for duplicate & delete conversations', async () => {
    const dir = makeTempDir('live-daemon');
    const dbPath = path.join(dir, 'sanctum.db');
    const folderA = path.join(dir, 'a');
    const folderB = path.join(dir, 'b');
    fs.mkdirSync(folderA);
    fs.mkdirSync(folderB);

    seedV13Database(dbPath, folderA, folderB);

    // Open migrated DB and boot real DaemonServer
    const db = openDatabase({ filename: dbPath, migrations: CORE_MIGRATIONS });
    const repos = new StorageRepositories(db);
    const auditLog = new AuditLog({
      auditPath: path.join(dir, 'audit.jsonl'),
      hmacKey: Buffer.alloc(32, 1),
    });
    const harness = new AgentHarness({
      db,
      providers: new Map([['mock', new MockModelProvider()]]),
      auditLog,
    });

    const pipePath = `\\\\.\\pipe\\sanctum-t22-test-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const daemon = new DaemonServer({
      harness,
      dataDir: dir,
      pipePath,
    });

    const addr = await daemon.start();
    try {
      // 1. GET /v1/bots over HTTP returns all 3 migrated bots with zero data loss
      const botsRes = await httpJsonRequest({ port: addr.httpPort }, 'GET', '/v1/bots', addr.bearerToken);
      expect(botsRes.status).toBe(200);
      const bots = botsRes.json.bots as Array<{ id: string; autonomyLevel: string }>;
      expect(bots).toHaveLength(3);
      expect(bots.find((b) => b.id === 'bot_full')?.autonomyLevel).toBe('auto_edits');

      // 2. GET /v1/bots/:id/threads returns migrated thread with approvalLevelSnapshot
      const threadsRes = await httpJsonRequest(
        { port: addr.httpPort },
        'GET',
        '/v1/bots/bot_full/threads',
        addr.bearerToken,
      );
      expect(threadsRes.status).toBe(200);
      const threads = threadsRes.json.threads as Array<{ id: string; approvalLevelSnapshot: string }>;
      expect(threads).toHaveLength(1);
      expect(threads[0]?.approvalLevelSnapshot).toBe('auto_edits');

      // 3. POST /v1/bots/:id/duplicate fails 403 over HTTP
      const dupHttp = await httpJsonRequest(
        { port: addr.httpPort },
        'POST',
        '/v1/bots/bot_full/duplicate',
        addr.bearerToken,
      );
      expect(dupHttp.status).toBe(403);
      expect(dupHttp.json.code).toBe('trusted_channel_required');

      // 4. DELETE /v1/bots/:id/conversations fails 403 over HTTP
      const delHttp = await httpJsonRequest(
        { port: addr.httpPort },
        'DELETE',
        '/v1/bots/bot_full/conversations',
        addr.bearerToken,
      );
      expect(delHttp.status).toBe(403);
      expect(delHttp.json.code).toBe('trusted_channel_required');

      // 5. POST /v1/bots/:id/duplicate succeeds over Named Pipe
      const dupPipe = await httpJsonRequest(
        { socketPath: pipePath },
        'POST',
        '/v1/bots/bot_full/duplicate',
        addr.bearerToken,
      );
      expect(dupPipe.status).toBe(201);
      const cloned = dupPipe.json.bot as { id: string; name: string; workingFolderPath: string; isChiefOfStaff: boolean };
      expect(cloned.name).toBe('FullBot (Copy)');
      expect(cloned.workingFolderPath).toBe(folderB);
      expect(cloned.isChiefOfStaff).toBe(false);
      // Cloned bot does NOT copy threads or memories
      expect(repos.threads.listByBot(cloned.id)).toHaveLength(0);
      expect(repos.memories.listByBot(cloned.id)).toHaveLength(0);

      // 6. DELETE /v1/bots/:id/conversations succeeds over Named Pipe and keeps memories intact
      const delPipe = await httpJsonRequest(
        { socketPath: pipePath },
        'DELETE',
        '/v1/bots/bot_full/conversations',
        addr.bearerToken,
      );
      expect(delPipe.status).toBe(200);
      expect(delPipe.json.deletedThreads).toBe(1);
      expect(delPipe.json.deletedMessages).toBe(1);
      expect(repos.threads.listByBot('bot_full')).toHaveLength(0);
      expect(repos.memories.listByBot('bot_full')).toHaveLength(1);
    } finally {
      await daemon.stop();
      db.close();
    }
  });
});
