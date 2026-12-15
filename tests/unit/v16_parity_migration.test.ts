import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BUILTIN_SKILLS,
  CheckpointStore,
  HostFolderSandbox,
  createLocalSuperpowerTools,
  getBuiltinSkillById,
} from '@sanctum/core/capabilities';
import { AgentHarness } from '@sanctum/core/harness';
import { MockModelProvider } from '@sanctum/core/providers';
import { AuditLog } from '@sanctum/core/security';
import { listAppliedMigrations, openDatabase, runMigrations } from '@sanctum/core/storage';

describe('v1.6 Parity Migration 006, ask_user choice cards & built-in skills', () => {
  it('applies migration 006 idempotently and supports local_runtimes and bot voice columns', () => {
    const db = openDatabase({ filename: ':memory:' });
    expect(runMigrations(db)).toEqual([]);
    const applied = listAppliedMigrations(db);
    expect(applied.some((m) => m.id === '006')).toBe(true);

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const tableNames = new Set(tables.map((t) => t.name));
    expect(tableNames.has('local_runtimes')).toBe(true);
    expect(tableNames.has('pairing_codes')).toBe(true);
    expect(tableNames.has('paired_sessions')).toBe(true);
    expect(tableNames.has('ssh_tunnels')).toBe(true);
    db.close();
  });

  it('pauses on ask_user with choices and resumes cleanly when resolved via edited_approved', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-ask-test-'));
    try {
      const db = openDatabase({ filename: ':memory:' });
      const auditLog = new AuditLog({
        auditPath: path.join(tmpDir, 'audit.jsonl'),
        headPath: path.join(tmpDir, 'audit_head.json'),
        hmacKey: Buffer.alloc(32, 9),
      });

      const mockProvider = new MockModelProvider({
        scriptedTurns: [
          {
            content: '',
            toolCalls: [
              {
                id: 'call_ask_1',
                name: 'ask_user',
                arguments: {
                  question: 'Which subject line should I use?',
                  choices: ['Spring drop is here', 'New ceramics arrived'],
                },
              },
            ],
          },
          {
            content: 'Great, using "New ceramics arrived"!',
          },
        ],
      });

      const harness = new AgentHarness({
        db,
        providers: new Map([['mock', mockProvider]]),
        auditLog,
      });

      const localTools = createLocalSuperpowerTools({
        repos: harness.repos,
        folderSandbox: new HostFolderSandbox(harness.repos, { dataDir: tmpDir }),
        checkpointStore: new CheckpointStore(tmpDir),
      });
      for (const tool of localTools) {
        harness.registerTool(tool);
      }

      const bot = harness.createBot({
        name: 'Quill',
        job: 'Writer',
        instructions: 'Ask before sending.',
        providerId: 'mock',
        modelId: 'mock-model',
        autonomyLevel: 'full_access',
      });
      const thread = harness.createThread({
        title: 'Newsletter',
        primaryBotId: bot.id,
      });

      let requestedApprovalId: string | null = null;
      const unsub = harness.addThreadEventListener(thread.id, (ev) => {
        if (ev.type === 'approval_requested') {
          requestedApprovalId = ev.approval.id;
          expect(ev.approval.riskCategory).toBe('question');
          void harness.resolveApproval(ev.approval.id, 'edited_approved', {
            question: 'Which subject line should I use?',
            choices: ['Spring drop is here', 'New ceramics arrived'],
            selectedChoice: 'New ceramics arrived',
          });
        }
      });

      const { runHandle } = await harness.sendUserMessage(thread.id, 'Draft newsletter');
      const finished = await runHandle.done;
      unsub();

      expect(requestedApprovalId).toBeTruthy();
      expect(finished.status).toBe('completed');
      const msgs = harness.repos.messages.listByThread(thread.id);
      expect(msgs[msgs.length - 1]?.contentMd).toContain('New ceramics arrived');
      db.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('ships original MIT built-in skill definitions', () => {
    expect(BUILTIN_SKILLS.length).toBeGreaterThanOrEqual(5);
    expect(getBuiltinSkillById('data-dashboards')?.name).toBe('Data & Tables');
  });
});
