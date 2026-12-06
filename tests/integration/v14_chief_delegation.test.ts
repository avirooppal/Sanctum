import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ChatRequest,
  IModelProvider,
  ModelCapabilities,
  ModelInfo,
  ProviderId,
  StreamDelta,
  TurnResult,
} from '@sanctum/contracts';
import { DaemonServer } from '@sanctum/daemon';
import {
  AgentHarness,
  CHIEF_DELEGATION_TOOL_NAMES,
  type HarnessTool,
} from '@sanctum/core/harness';
import { AuditLog } from '@sanctum/core/security';
import { openDatabase, runMigrations } from '@sanctum/core/storage';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t25-chief-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup race on Windows
    }
  }
});

/**
 * Scripted mock provider that records every request (including offered tool names)
 * and returns scripted TurnResults per call.
 */
class ScriptedModelProvider implements IModelProvider {
  public readonly providerId: ProviderId = 'mock';
  public readonly requests: ChatRequest[] = [];
  private readonly handler: (req: ChatRequest, callIndex: number) => TurnResult;

  constructor(handler: (req: ChatRequest, callIndex: number) => TurnResult) {
    this.handler = handler;
  }

  public async listModels(): Promise<ModelInfo[]> {
    return [
      {
        id: 'mock-chief-4b',
        name: 'Mock Chief 4B',
        providerId: 'mock',
        parameterSize: '4B',
      },
    ];
  }

  public async getCapabilities(): Promise<ModelCapabilities> {
    return {
      tools: true,
      vision: false,
      thinking: false,
      contextLength: 16384,
      sizeBytes: 2_500_000_000,
    };
  }

  public async streamChat(
    req: ChatRequest,
    onDelta: (delta: StreamDelta) => void,
    _signal: AbortSignal,
  ): Promise<TurnResult> {
    const idx = this.requests.length;
    this.requests.push(req);
    const result = this.handler(req, idx);
    if (result.content) {
      onDelta({ type: 'text', text: result.content });
    }
    for (const tc of result.toolCalls) {
      onDelta({ type: 'tool_call', toolCall: tc });
    }
    return result;
  }

  public async unload(): Promise<void> {}
}

function makeDummyNonDelegationTools(): HarnessTool[] {
  return [
    {
      name: 'read_file',
      description: 'Read a file from working folder',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
      riskClass: 'read',
      execute: async () => 'secret file content',
    },
    {
      name: 'sandbox_run',
      description: 'Run shell command in sandbox',
      parameters: { type: 'object', properties: { command: { type: 'string' } } },
      riskClass: 'container_exec',
      execute: async () => 'shell output',
    },
    {
      name: 'web_search',
      description: 'Search the web',
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
      riskClass: 'read',
      execute: async () => 'web results',
    },
  ];
}

function sendRawRequest(
  opts: http.RequestOptions,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        ...opts,
        headers: {
          ...(opts.headers ?? {}),
          ...(payload !== undefined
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
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

describe('T-25: Chief of Staff Delegation Engine & Single-Chief Enforcement', () => {
  it('exposes ONLY the 5 delegation tools to the Chief (0 file/command/web tools) and wraps worker reply as untrusted data', async () => {
    const dir = createTempDir();
    const db = openDatabase({ filename: path.join(dir, 'sanctum.db') });
    runMigrations(db);
    const auditLog = new AuditLog({
      auditPath: path.join(dir, 'audit.jsonl'),
      hmacKey: Buffer.alloc(32, 1),
    });

    let workerBotId = '';
    const provider = new ScriptedModelProvider((req) => {
      const sys = req.messages[0]?.content ?? '';
      // Worker turn
      if (!sys.includes('You are the Chief of Staff')) {
        return {
          content: 'Worker result: computed 42.',
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 20, completionTokens: 10 },
        };
      }
      // Chief turn 1: list_bots
      const toolMsgs = req.messages.filter((m) => m.role === 'tool');
      if (toolMsgs.length === 0) {
        return {
          content: '',
          toolCalls: [{ id: 'tc_list', name: 'list_bots', arguments: {} }],
          finishReason: 'tool_calls',
          usage: { promptTokens: 30, completionTokens: 10 },
        };
      }
      // Chief turn 2: delegate_task
      if (toolMsgs.length === 1) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'tc_del',
              name: 'delegate_task',
              arguments: { workerBotId, task: 'Compute the answer' },
            },
          ],
          finishReason: 'tool_calls',
          usage: { promptTokens: 40, completionTokens: 15 },
        };
      }
      // Chief turn 3: final summary
      return {
        content: 'Coder completed the calculation: 42.',
        toolCalls: [],
        finishReason: 'stop',
        usage: { promptTokens: 50, completionTokens: 12 },
      };
    });

    const harness = new AgentHarness({
      db,
      providers: new Map([['mock', provider]]),
      auditLog,
      tools: makeDummyNonDelegationTools(),
      maxConcurrentInferences: 1,
    });

    const chief = harness.repos.bots.create({
      name: 'Chief',
      job: 'Coordinator',
      instructions: 'Coordinate work.',
      providerId: 'mock',
      modelId: 'mock-chief-4b',
      autonomyLevel: 'full_access',
      isChiefOfStaff: true,
      askBeforeContactingBots: false,
    });
    const worker = harness.repos.bots.create({
      name: 'Poh',
      job: 'Python coding specialist',
      instructions: 'Write and run Python code.',
      providerId: 'mock',
      modelId: 'mock-chief-4b',
      autonomyLevel: 'ask_first',
    });
    workerBotId = worker.id;
    harness.repos.memories.create({
      botId: worker.id,
      category: 'fact',
      content: 'PRIVATE_WORKER_MEMORY_DO_NOT_LEAK',
      provenance: 'user',
    });

    const thread = harness.repos.threads.create({
      kind: 'direct',
      title: 'Chief Chat',
      primaryBotId: chief.id,
    });

    const { runHandle } = await harness.sendUserMessage(thread.id, 'Ask Poh to compute 42');
    const finalRun = await runHandle.done;

    expect(finalRun.status).toBe('completed');
    // Chief run MUST be tainted after receiving worker reply
    expect(finalRun.tainted).toBe(true);

    // Verify Chief saw ONLY the 5 delegation tools (0 file/command/web tools)
    const chiefReqs = provider.requests.filter((r) =>
      (r.messages[0]?.content ?? '').includes('You are the Chief of Staff'),
    );
    expect(chiefReqs.length).toBeGreaterThanOrEqual(2);
    const offeredNames = (chiefReqs[0]?.tools ?? []).map((t) => t.name).sort();
    expect(offeredNames).toEqual([...CHIEF_DELEGATION_TOOL_NAMES].sort());
    expect(offeredNames).not.toContain('read_file');
    expect(offeredNames).not.toContain('sandbox_run');
    expect(offeredNames).not.toContain('web_search');

    // Verify list_bots did NOT leak worker memory
    const listBotsToolMsg = chiefReqs[1]?.messages.find((m) => m.role === 'tool');
    expect(listBotsToolMsg?.content).toContain('Poh');
    expect(listBotsToolMsg?.content).not.toContain('PRIVATE_WORKER_MEMORY_DO_NOT_LEAK');

    // Verify worker reply was wrapped in <untrusted_bot_message_content source="bot:Poh">
    const delegateToolMsg = chiefReqs[2]?.messages.filter((m) => m.role === 'tool')[1];
    expect(delegateToolMsg?.content).toContain('<untrusted_bot_message_content source="bot:Poh">');
    expect(delegateToolMsg?.content).toContain('Worker result: computed 42.');
    expect(delegateToolMsg?.content).toContain('</untrusted_bot_message_content>');

    // Verify delegated_tasks persisted as completed
    const tasks = harness.repos.delegatedTasks.listByChiefRun(finalRun.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.status).toBe('completed');

    db.close();
  });

  it('enforces Always-Ask on propose_new_bot even under full_access', async () => {
    const dir = createTempDir();
    const db = openDatabase({ filename: path.join(dir, 'sanctum.db') });
    runMigrations(db);
    const auditLog = new AuditLog({
      auditPath: path.join(dir, 'audit.jsonl'),
      hmacKey: Buffer.alloc(32, 1),
    });

    const provider = new ScriptedModelProvider((req) => {
      const toolMsgs = req.messages.filter((m) => m.role === 'tool');
      if (toolMsgs.length === 0) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'tc_prop',
              name: 'propose_new_bot',
              arguments: {
                name: 'TaxBot',
                role: 'Tax filing helper',
                instructions: 'Help organize tax receipts.',
              },
            },
          ],
          finishReason: 'tool_calls',
          usage: { promptTokens: 20, completionTokens: 15 },
        };
      }
      return {
        content: 'Proposed TaxBot.',
        toolCalls: [],
        finishReason: 'stop',
        usage: { promptTokens: 30, completionTokens: 8 },
      };
    });

    const harness = new AgentHarness({
      db,
      providers: new Map([['mock', provider]]),
      auditLog,
    });

    const chief = harness.repos.bots.create({
      name: 'Chief',
      job: 'Coordinator',
      instructions: 'Coordinate work.',
      providerId: 'mock',
      modelId: 'mock-chief-4b',
      autonomyLevel: 'full_access',
      isChiefOfStaff: true,
    });
    const thread = harness.repos.threads.create({
      kind: 'direct',
      title: 'Chief Chat',
      primaryBotId: chief.id,
    });

    let capturedApprovalId: string | null = null;
    harness.addThreadEventListener(thread.id, (ev) => {
      if (ev.type === 'approval_requested') {
        capturedApprovalId = ev.approval.id;
        // Approve the new bot creation after waitForApproval registers
        setImmediate(() => harness.resolveApproval(ev.approval.id, 'approved'));
      }
    });

    const { runHandle } = await harness.sendUserMessage(thread.id, 'I need a tax specialist bot');
    const finalRun = await runHandle.done;

    expect(finalRun.status).toBe('completed');
    expect(capturedApprovalId).not.toBeNull();
    const createdBot = harness.repos.bots.list().find((b) => b.name === 'TaxBot');
    expect(createdBot).toBeDefined();
    expect(createdBot?.isChiefOfStaff).toBe(false);

    db.close();
  });

  it('enforces askBeforeContactingBots approval gate, max 5 tasks cap, duplicate loop breaker, and depth=1', async () => {
    const dir = createTempDir();
    const db = openDatabase({ filename: path.join(dir, 'sanctum.db') });
    runMigrations(db);
    const auditLog = new AuditLog({
      auditPath: path.join(dir, 'audit.jsonl'),
      hmacKey: Buffer.alloc(32, 1),
    });

    let workerBotId = '';
    let chiefTurn = 0;
    const provider = new ScriptedModelProvider((req) => {
      const sys = req.messages[0]?.content ?? '';
      if (!sys.includes('You are the Chief of Staff')) {
        return {
          content: 'Done.',
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 10, completionTokens: 5 },
        };
      }
      chiefTurn += 1;
      if (chiefTurn === 1) {
        // Task 1
        return {
          content: '',
          toolCalls: [{ id: 'tc_1', name: 'delegate_task', arguments: { workerBotId, task: 'Task 1' } }],
          finishReason: 'tool_calls',
          usage: { promptTokens: 10, completionTokens: 10 },
        };
      }
      if (chiefTurn === 2) {
        // Duplicate of Task 1 -> should trigger loop breaker
        return {
          content: '',
          toolCalls: [
            { id: 'tc_dup', name: 'delegate_task', arguments: { workerBotId, task: '  task   1 ' } },
          ],
          finishReason: 'tool_calls',
          usage: { promptTokens: 10, completionTokens: 10 },
        };
      }
      if (chiefTurn >= 3 && chiefTurn <= 7) {
        // Tasks 2, 3, 4, 5 (allowed) and Task 6 (should hit max 5 cap!)
        const n = chiefTurn - 1;
        return {
          content: '',
          toolCalls: [
            { id: `tc_${n}`, name: 'delegate_task', arguments: { workerBotId, task: `Task ${n}` } },
          ],
          finishReason: 'tool_calls',
          usage: { promptTokens: 10, completionTokens: 10 },
        };
      }
      return {
        content: 'All done.',
        toolCalls: [],
        finishReason: 'stop',
        usage: { promptTokens: 10, completionTokens: 5 },
      };
    });

    const harness = new AgentHarness({
      db,
      providers: new Map([['mock', provider]]),
      auditLog,
    });

    const chief = harness.repos.bots.create({
      name: 'Chief',
      job: 'Coordinator',
      instructions: 'Coordinate.',
      providerId: 'mock',
      modelId: 'mock-chief-4b',
      autonomyLevel: 'full_access',
      isChiefOfStaff: true,
      askBeforeContactingBots: true,
    });
    const worker = harness.repos.bots.create({
      name: 'WorkerA',
      job: 'Helper',
      instructions: 'Help.',
      providerId: 'mock',
      modelId: 'mock-chief-4b',
      autonomyLevel: 'ask_first',
    });
    workerBotId = worker.id;

    const thread = harness.repos.threads.create({
      kind: 'direct',
      title: 'Chief Caps Test',
      primaryBotId: chief.id,
    });

    let approvalCount = 0;
    harness.addThreadEventListener(thread.id, (ev) => {
      if (ev.type === 'approval_requested') {
        approvalCount += 1;
        setImmediate(() => harness.resolveApproval(ev.approval.id, 'approved'));
      }
    });

    const { runHandle } = await harness.sendUserMessage(thread.id, 'Run 6 tasks');
    const finalRun = await runHandle.done;

    expect(finalRun.status).toBe('completed');
    // askBeforeContactingBots = true triggered approvals
    expect(approvalCount).toBeGreaterThanOrEqual(1);

    // Exactly 5 delegated tasks persisted (6th was rejected by cap, duplicate rejected by loop breaker)
    const tasks = harness.repos.delegatedTasks.listByChiefRun(finalRun.id);
    expect(tasks).toHaveLength(5);

    const lastChiefReq = provider.requests
      .filter((r) => (r.messages[0]?.content ?? '').includes('You are the Chief of Staff'))
      .pop();
    const allToolOutputs = (lastChiefReq?.messages ?? [])
      .filter((m) => m.role === 'tool')
      .map((m) => m.content)
      .join('\n');
    expect(allToolOutputs).toContain('delegation_loop_detected');
    expect(allToolOutputs).toContain('delegation_cap_exceeded');

    // Direct depth=1 check: worker bot cannot call delegate_task
    const delegateTool = harness.delegationManager
      .getChiefTools()
      .find((t) => t.name === 'delegate_task')!;
    const depthRes = await delegateTool.execute(
      { workerBotId: worker.id, task: 'Nested task' },
      {
        bot: worker,
        threadId: thread.id,
        runId: 'run_worker_nested',
        callId: 'call_nested',
        signal: new AbortController().signal,
      },
    );
    expect(depthRes).toContain('delegation_depth_exceeded');

    db.close();
  });

  it('enforces atomic single-chief transfer and removal over Named Pipe and returns 403 over HTTP', async () => {
    const dir = createTempDir();
    const db = openDatabase({ filename: path.join(dir, 'sanctum.db') });
    runMigrations(db);
    const auditLog = new AuditLog({
      auditPath: path.join(dir, 'audit.jsonl'),
      hmacKey: Buffer.alloc(32, 1),
    });
    const provider = new ScriptedModelProvider(() => ({
      content: 'ok',
      toolCalls: [],
      finishReason: 'stop',
      usage: { promptTokens: 5, completionTokens: 2 },
    }));

    const harness = new AgentHarness({
      db,
      providers: new Map([['mock', provider]]),
      auditLog,
    });

    const botA = harness.repos.bots.create({
      name: 'Alpha',
      job: 'First bot',
      instructions: 'Help.',
      providerId: 'mock',
      modelId: 'mock-chief-4b',
    });
    const botB = harness.repos.bots.create({
      name: 'Beta',
      job: 'Second bot',
      instructions: 'Help.',
      providerId: 'mock',
      modelId: 'mock-chief-4b',
    });

    const server = new DaemonServer({ harness, dataDir: dir });
    const addr = await server.start();

    try {
      // 1. HTTP PUT /v1/bots/:id/chief MUST fail with 403 trusted_channel_required
      const httpPut = await sendRawRequest({
        hostname: '127.0.0.1',
        port: addr.httpPort,
        path: `/v1/bots/${botA.id}/chief`,
        method: 'PUT',
        headers: { authorization: `Bearer ${addr.bearerToken}` },
      });
      expect(httpPut.status).toBe(403);
      expect(httpPut.json.code).toBe('trusted_channel_required');

      // 2. HTTP DELETE /v1/bots/:id/chief MUST fail with 403 trusted_channel_required
      const httpDel = await sendRawRequest({
        hostname: '127.0.0.1',
        port: addr.httpPort,
        path: `/v1/bots/${botA.id}/chief`,
        method: 'DELETE',
        headers: { authorization: `Bearer ${addr.bearerToken}` },
      });
      expect(httpDel.status).toBe(403);
      expect(httpDel.json.code).toBe('trusted_channel_required');

      // 3. Named Pipe PUT promotes botA
      const pipePromoteA = await sendRawRequest({
        socketPath: addr.pipePath,
        path: `/v1/bots/${botA.id}/chief`,
        method: 'PUT',
      });
      expect(pipePromoteA.status).toBe(200);
      expect((pipePromoteA.json.chiefBot as { id: string; isChiefOfStaff: boolean }).id).toBe(botA.id);
      expect(pipePromoteA.json.previousChiefBotId).toBeNull();

      // 4. Named Pipe PUT transfers chief atomically from botA -> botB
      const pipePromoteB = await sendRawRequest({
        socketPath: addr.pipePath,
        path: `/v1/bots/${botB.id}/chief`,
        method: 'PUT',
      });
      expect(pipePromoteB.status).toBe(200);
      expect((pipePromoteB.json.chiefBot as { id: string }).id).toBe(botB.id);
      expect(pipePromoteB.json.previousChiefBotId).toBe(botA.id);
      expect(harness.repos.bots.getById(botA.id)?.isChiefOfStaff).toBe(false);
      expect(harness.repos.bots.getById(botB.id)?.isChiefOfStaff).toBe(true);

      // 5. GET /v1/chief/metadata returns chiefBotId = botB.id
      const meta = await sendRawRequest({
        hostname: '127.0.0.1',
        port: addr.httpPort,
        path: '/v1/chief/metadata',
        method: 'GET',
        headers: { authorization: `Bearer ${addr.bearerToken}` },
      });
      expect(meta.status).toBe(200);
      expect(meta.json.chiefBotId).toBe(botB.id);
      expect(typeof meta.json.minRecommendedParamsB).toBe('number');

      // 6. Named Pipe DELETE removes chief status from botB
      const pipeRemoveB = await sendRawRequest({
        socketPath: addr.pipePath,
        path: `/v1/bots/${botB.id}/chief`,
        method: 'DELETE',
      });
      expect(pipeRemoveB.status).toBe(200);
      expect(harness.repos.bots.getById(botB.id)?.isChiefOfStaff).toBe(false);
      expect(harness.repos.bots.getChiefOfStaff()).toBeNull();
    } finally {
      await server.stop();
      db.close();
    }
  });
});
