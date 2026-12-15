import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { IModelProvider, ProviderId } from '@sanctum/contracts';
import { openDatabase } from '@sanctum/core/storage';
import { MockModelProvider } from '@sanctum/core/providers';
import { AuditLog } from '@sanctum/core/security';
import { AgentHarness, type HarnessTool } from '@sanctum/core/harness';

describe('Slash command activation (/search, /memory)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('executes /search directly via web_search, records invocation, marks tainted, and injects results into model prompt', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-slash-'));
    tempDirs.push(tmpDir);

    const db = openDatabase({ filename: path.join(tmpDir, 'sanctum.db') });
    const auditLog = new AuditLog({
      auditPath: path.join(tmpDir, 'audit.jsonl'),
      headPath: path.join(tmpDir, 'audit_head.json'),
      hmacKey: crypto.randomBytes(32),
    });

    let lastUserPrompt = '';
    const baseMock = new MockModelProvider({
      models: [{ id: 'mock-4b', name: 'Mock 4B', providerId: 'mock', sizeBytes: 1_000_000 }],
    });
    const spyProvider: IModelProvider = {
      providerId: 'mock',
      listModels: () => baseMock.listModels(),
      getCapabilities: (model) => baseMock.getCapabilities(model),
      unload: (model) => baseMock.unload(model),
      streamChat: async (req, onDelta, signal) => {
        const lastMsg = req.messages[req.messages.length - 1];
        lastUserPrompt = lastMsg?.content ?? '';
        return baseMock.streamChat(req, onDelta, signal);
      },
    };
    const providers = new Map<ProviderId, IModelProvider>([['mock', spyProvider]]);

    let searchedQuery = '';
    const webSearchTool: HarnessTool = {
      name: 'web_search',
      powerId: 'web_search',
      description: 'Search the internet',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      riskClass: 'read',
      untrustedOutput: 'web',
      summarize: (args) => `Searched the web for "${String(args.query ?? '')}"`,
      execute: async (args) => {
        searchedQuery = String(args.query ?? '');
        return JSON.stringify({
          results: [{ title: 'Sanctum Release Notes', url: 'https://example.com/sanctum' }],
        });
      },
    };

    const harness = new AgentHarness({
      db,
      providers,
      auditLog,
      tools: [webSearchTool],
    });

    try {
      const bot = harness.createBot({
        name: 'Researcher',
        job: 'Web researcher',
        instructions: 'Answer concisely.',
        providerId: 'mock',
        modelId: 'mock-4b',
        autonomyLevel: 'auto_safe',
      });
      const thread = harness.createThread({
        title: 'Slash search',
        primaryBotId: bot.id,
        kind: 'direct',
      });

      const { runHandle } = await harness.sendUserMessage(thread.id, '/search latest Sanctum release');
      const finished = await runHandle.done;
      expect(finished.status).toBe('completed');
      expect(finished.tainted).toBe(true);
      expect(searchedQuery).toBe('latest Sanctum release');
      expect(lastUserPrompt).toContain('Sanctum Release Notes');

      const invocations = harness.repos.toolInvocations.listByThread(thread.id);
      expect(invocations.some((i) => i.toolName === 'web_search' && i.status === 'completed')).toBe(true);
    } finally {
      db.close();
    }
  });
});
