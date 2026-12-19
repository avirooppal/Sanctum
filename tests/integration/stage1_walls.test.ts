import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  roleBotDefaults,
  roleToolAllowlist,
  type ChatRequest,
  type IModelProvider,
  type StreamDelta,
  type ToolCall,
  type TurnResult,
} from '@sanctum/contracts';
import { AgentHarness, type HarnessTool } from '@sanctum/core/harness';
import { AuditLog } from '@sanctum/core/security';
import { openDatabase } from '@sanctum/core/storage';

class InspectingProvider implements IModelProvider {
  public readonly providerId = 'mock' as const;
  public readonly seenRequests: ChatRequest[] = [];
  private readonly scriptedCalls: ToolCall[];
  private readonly customEditResponse?: string;
  private turn = 0;

  constructor(scriptedCalls: ToolCall[] = [], customEditResponse?: string) {
    this.scriptedCalls = scriptedCalls;
    this.customEditResponse = customEditResponse;
  }

  public async listModels() {
    return [{ id: 'm', name: 'm', providerId: 'mock' as const }];
  }
  public async getCapabilities() {
    return { tools: true, vision: false, thinking: false, contextLength: 8192, sizeBytes: 0 };
  }
  public async unload() {}

  public async streamChat(req: ChatRequest, onDelta: (d: StreamDelta) => void): Promise<TurnResult> {
    this.seenRequests.push(req);
    const sys = req.messages[0]?.content ?? '';
    if (sys.includes('[stage:code_plan]')) {
      const out = JSON.stringify({
        files: ['math.js'],
        steps: ['Fix add()'],
        risks: [],
        testCommand: null,
      });
      onDelta({ type: 'text', text: out });
      return { content: out, toolCalls: [], finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1 } };
    }
    if (sys.includes('[stage:code_edit]')) {
      const out =
        this.customEditResponse ??
        JSON.stringify({
          edits: [{ relPath: 'math.js', search: 'return a - b;', replace: 'return a + b;' }],
          done: true,
          summary: 'Fixed add()',
        });
      onDelta({ type: 'text', text: out });
      return { content: out, toolCalls: [], finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1 } };
    }
    if (this.turn === 0 && this.scriptedCalls.length > 0) {
      this.turn += 1;
      return {
        content: '',
        toolCalls: this.scriptedCalls,
        finishReason: 'tool_calls',
        usage: { promptTokens: 1, completionTokens: 1 },
      };
    }
    onDelta({ type: 'text', text: 'Done.' });
    return { content: 'Done.', toolCalls: [], finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1 } };
  }
}

function makeStubTool(
  name: string,
  riskClass: HarnessTool['riskClass'],
  onExec?: (args: Record<string, unknown>) => void,
): HarnessTool {
  return {
    name,
    description: `Stub tool ${name}`,
    parameters: { type: 'object', properties: { query: { type: 'string' }, content: { type: 'string' }, category: { type: 'string' } } },
    riskClass,
    execute: async (args) => {
      onExec?.(args);
      return JSON.stringify({ ok: true, tool: name });
    },
  };
}

describe('Stage 1 Walls — Safety First', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  function makeHarness(provider: IModelProvider, tools: HarnessTool[] = []) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-stage1-'));
    tempDirs.push(tmp);
    const db = openDatabase({ filename: ':memory:' });
    const auditLog = new AuditLog({
      auditPath: path.join(tmp, 'audit.jsonl'),
      headPath: path.join(tmp, 'audit_head.json'),
      hmacKey: crypto.randomBytes(32),
    });
    const harness = new AgentHarness({
      db,
      providers: new Map([['mock', provider]]),
      auditLog,
      tools,
    });
    return { tmp, db, harness };
  }

  it('Forge shows unified diff and refuses to write to disk when user denies approval', async () => {
    const provider = new InspectingProvider();
    const { tmp, db, harness } = makeHarness(provider);
    const repoDir = path.join(tmp, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const mathPath = path.join(repoDir, 'math.js');
    fs.writeFileSync(mathPath, 'export function add(a, b) {\n  return a - b;\n}\n', 'utf8');

    try {
      const forge = harness.createBot({
        ...roleBotDefaults('coding_buddy'),
        providerId: 'mock',
        modelId: 'm',
        workingFolderPath: repoDir,
      });
      const thread = harness.createThread({ kind: 'direct', title: 'Forge deny', primaryBotId: forge.id });

      let approvalSummary = '';
      harness.addThreadEventListener(thread.id, (ev) => {
        if (ev.type === 'approval_requested') {
          approvalSummary = ev.approval.summaryText;
          void harness.resolveApproval(ev.approval.id, 'denied');
        }
      });

      const run = await (await harness.startRun(forge.id, thread.id, 'Fix add()')).done;
      expect(run.status).toBe('completed');
      expect(approvalSummary).toContain('-  return a - b;');
      expect(approvalSummary).toContain('+  return a + b;');
      // File on disk MUST remain untouched after denial
      expect(fs.readFileSync(mathPath, 'utf8')).toContain('return a - b;');
      expect(fs.readFileSync(mathPath, 'utf8')).not.toContain('return a + b;');
    } finally {
      db.close();
    }
  });

  it('Slash commands (/memory) go through SecurityGate and block execution when denied', async () => {
    const provider = new InspectingProvider();
    let executedCount = 0;
    const memTool = makeStubTool('memory_save', 'memory', () => {
      executedCount += 1;
    });
    const { db, harness } = makeHarness(provider, [memTool]);

    try {
      const bot = harness.createBot({
        name: 'CarefulBot',
        job: 'Helper',
        instructions: 'Be helpful.',
        providerId: 'mock',
        modelId: 'm',
        autonomyLevel: 'ask_first',
      });
      const thread = harness.createThread({ kind: 'direct', title: 'Slash gate', primaryBotId: bot.id });

      // 1. Deny approval -> tool MUST NOT execute
      let sawApproval = false;
      const unsubDeny = harness.addThreadEventListener(thread.id, (ev) => {
        if (ev.type === 'approval_requested' && ev.approval.toolName === 'memory_save') {
          sawApproval = true;
          void harness.resolveApproval(ev.approval.id, 'denied');
        }
      });
      const run1 = await (await harness.sendUserMessage(thread.id, '/memory user likes tea')).runHandle.done;
      unsubDeny();
      expect(run1.status).toBe('completed');
      expect(sawApproval).toBe(true);
      expect(executedCount).toBe(0);

      // 2. Approve -> tool executes once
      const unsubApprove = harness.addThreadEventListener(thread.id, (ev) => {
        if (ev.type === 'approval_requested' && ev.approval.toolName === 'memory_save') {
          void harness.resolveApproval(ev.approval.id, 'approved');
        }
      });
      const run2 = await (await harness.sendUserMessage(thread.id, '/memory user likes coffee')).runHandle.done;
      unsubApprove();
      expect(run2.status).toBe('completed');
      expect(executedCount).toBe(1);
    } finally {
      db.close();
    }
  });

  it('Each bot sees only its allowed tools; Dawn has zero send or delete tools and blocks hallucinated calls', async () => {
    let forbiddenExecutions = 0;
    const allTools: HarnessTool[] = [
      makeStubTool('list_dir', 'read'),
      makeStubTool('read_file', 'read'),
      makeStubTool('edit_file', 'bot_local_write'),
      makeStubTool('delete_file', 'delete', () => { forbiddenExecutions += 1; }),
      makeStubTool('sandbox_run', 'container_exec', () => { forbiddenExecutions += 1; }),
      makeStubTool('web_search', 'read'),
      makeStubTool('gmail_list_messages', 'read'),
      makeStubTool('gmail_create_draft', 'app_write'),
      makeStubTool('gmail_send_message', 'send', () => { forbiddenExecutions += 1; }),
      makeStubTool('memory_save', 'memory'),
      makeStubTool('memory_delete', 'delete', () => { forbiddenExecutions += 1; }),
    ];

    // 1. Dawn (inbox_helper) — even if model tries to call gmail_send_message & delete_file directly
    const dawnProvider = new InspectingProvider([
      { id: 'c1', name: 'gmail_send_message', arguments: {} },
      { id: 'c2', name: 'delete_file', arguments: {} },
    ]);
    const envDawn = makeHarness(dawnProvider, allTools);
    try {
      expect(roleToolAllowlist('inbox_helper')).not.toContain('mail_send');
      const dawn = envDawn.harness.createBot({ ...roleBotDefaults('inbox_helper'), providerId: 'mock', modelId: 'm' });
      const thread = envDawn.harness.createThread({ kind: 'direct', title: 'Dawn', primaryBotId: dawn.id });
      await (await envDawn.harness.startRun(dawn.id, thread.id, 'Check mail')).done;
      const dawnToolNames = (dawnProvider.seenRequests[0]?.tools ?? []).map((t) => t.name);
      expect(dawnToolNames).toContain('gmail_list_messages');
      expect(dawnToolNames).toContain('gmail_create_draft');
      expect(dawnToolNames).not.toContain('gmail_send_message');
      expect(dawnToolNames).not.toContain('delete_file');
      expect(dawnToolNames).not.toContain('memory_delete');
      expect(dawnToolNames).not.toContain('sandbox_run');
      expect(dawnToolNames).not.toContain('edit_file');
      expect(forbiddenExecutions).toBe(0);
    } finally {
      envDawn.db.close();
    }

    // 2. Scout (researcher)
    const scoutProvider = new InspectingProvider();
    const envScout = makeHarness(scoutProvider, allTools);
    try {
      const scout = envScout.harness.createBot({ ...roleBotDefaults('researcher'), providerId: 'mock', modelId: 'm' });
      const thread = envScout.harness.createThread({ kind: 'direct', title: 'Scout', primaryBotId: scout.id });
      await (await envScout.harness.startRun(scout.id, thread.id, 'Hello')).done;
      const scoutTools = (scoutProvider.seenRequests[0]?.tools ?? []).map((t) => t.name);
      expect(scoutTools).toContain('web_search');
      expect(scoutTools).not.toContain('sandbox_run');
      expect(scoutTools).not.toContain('delete_file');
      expect(scoutTools).not.toContain('gmail_send_message');
    } finally {
      envScout.db.close();
    }

    // 3. Sage (assistant) — web lookup off by default
    const sageProvider = new InspectingProvider();
    const envSage = makeHarness(sageProvider, allTools);
    try {
      const sage = envSage.harness.createBot({ ...roleBotDefaults('assistant'), providerId: 'mock', modelId: 'm' });
      const thread = envSage.harness.createThread({ kind: 'direct', title: 'Sage', primaryBotId: sage.id });
      await (await envSage.harness.startRun(sage.id, thread.id, 'Hi')).done;
      const sageTools = (sageProvider.seenRequests[0]?.tools ?? []).map((t) => t.name);
      expect(sageTools).toContain('read_file');
      expect(sageTools).not.toContain('web_search');
      expect(sageTools).not.toContain('sandbox_run');
      expect(sageTools).not.toContain('delete_file');
    } finally {
      envSage.db.close();
    }

    // 4. Custom bot with explicit user-picked tools
    const customProvider = new InspectingProvider();
    const envCustom = makeHarness(customProvider, allTools);
    try {
      const custom = envCustom.harness.createBot({
        name: 'Picker',
        job: 'Custom',
        instructions: 'Help',
        providerId: 'mock',
        modelId: 'm',
        roleSettings: { allowedTools: ['read_file', 'list_dir'] },
      });
      const thread = envCustom.harness.createThread({ kind: 'direct', title: 'Custom', primaryBotId: custom.id });
      await (await envCustom.harness.startRun(custom.id, thread.id, 'Hi')).done;
      const customTools = (customProvider.seenRequests[0]?.tools ?? []).map((t) => t.name);
      expect(customTools.sort()).toEqual(['list_dir', 'read_file']);
    } finally {
      envCustom.db.close();
    }
  });

  it('Forge append and insert_after show diff, require approval, and keep existing functions intact', async () => {
    // 1. mode: "append" — deny first (file unchanged), then approve (keeps add() and adds multiply())
    const appendJson = JSON.stringify({
      edits: [
        {
          relPath: 'math.js',
          mode: 'append',
          search: '',
          replace: 'export function multiply(a, b) {\n  return a * b;\n}\n',
        },
      ],
      done: true,
      summary: 'Added multiply()',
    });
    const provider = new InspectingProvider([], appendJson);
    const { tmp, db, harness } = makeHarness(provider);
    const repoDir = path.join(tmp, 'repo-append');
    fs.mkdirSync(repoDir, { recursive: true });
    const mathPath = path.join(repoDir, 'math.js');
    fs.writeFileSync(mathPath, 'export function add(a, b) {\n  return a + b;\n}\n', 'utf8');

    try {
      const forge = harness.createBot({
        ...roleBotDefaults('coding_buddy'),
        providerId: 'mock',
        modelId: 'm',
        workingFolderPath: repoDir,
      });
      const thread = harness.createThread({ kind: 'direct', title: 'Forge append', primaryBotId: forge.id });

      let denyDiff = '';
      const unsubDeny = harness.addThreadEventListener(thread.id, (ev) => {
        if (ev.type === 'approval_requested') {
          denyDiff = ev.approval.summaryText;
          void harness.resolveApproval(ev.approval.id, 'denied');
        }
      });
      await (await harness.startRun(forge.id, thread.id, 'Add multiply(a, b) to math.js')).done;
      unsubDeny();
      expect(denyDiff).toContain('+export function multiply(a, b)');
      expect(fs.readFileSync(mathPath, 'utf8')).not.toContain('multiply');
      expect(fs.readFileSync(mathPath, 'utf8')).toContain('export function add(a, b)');

      let approveDiff = '';
      const unsubApprove = harness.addThreadEventListener(thread.id, (ev) => {
        if (ev.type === 'approval_requested') {
          approveDiff = ev.approval.summaryText;
          void harness.resolveApproval(ev.approval.id, 'approved');
        }
      });
      await (await harness.startRun(forge.id, thread.id, 'Add multiply(a, b) to math.js')).done;
      unsubApprove();
      expect(approveDiff).toContain('+export function multiply(a, b)');
      const afterAppend = fs.readFileSync(mathPath, 'utf8');
      expect(afterAppend).toContain('export function add(a, b)');
      expect(afterAppend).toContain('export function multiply(a, b)');
    } finally {
      db.close();
    }

    // 2. mode: "insert_after" — inserts subtract() after add() while keeping add() and multiply()
    const insertJson = JSON.stringify({
      edits: [
        {
          relPath: 'math.js',
          mode: 'insert_after',
          search: 'export function add(a, b) {\n  return a + b;\n}',
          replace: 'export function subtract(a, b) {\n  return a - b;\n}',
        },
      ],
      done: true,
      summary: 'Inserted subtract()',
    });
    const provider2 = new InspectingProvider([], insertJson);
    const env2 = makeHarness(provider2);
    const repoDir2 = path.join(env2.tmp, 'repo-insert');
    fs.mkdirSync(repoDir2, { recursive: true });
    const mathPath2 = path.join(repoDir2, 'math.js');
    fs.writeFileSync(
      mathPath2,
      'export function add(a, b) {\n  return a + b;\n}\nexport function multiply(a, b) {\n  return a * b;\n}\n',
      'utf8',
    );
    try {
      const forge2 = env2.harness.createBot({
        ...roleBotDefaults('coding_buddy'),
        providerId: 'mock',
        modelId: 'm',
        workingFolderPath: repoDir2,
      });
      const thread2 = env2.harness.createThread({ kind: 'direct', title: 'Forge insert', primaryBotId: forge2.id });
      let sawInsertDiff = '';
      env2.harness.addThreadEventListener(thread2.id, (ev) => {
        if (ev.type === 'approval_requested') {
          sawInsertDiff = ev.approval.summaryText;
          void env2.harness.resolveApproval(ev.approval.id, 'approved');
        }
      });
      await (await env2.harness.startRun(forge2.id, thread2.id, 'Insert subtract(a, b)')).done;
      expect(sawInsertDiff).toContain('+export function subtract(a, b)');
      const afterInsert = fs.readFileSync(mathPath2, 'utf8');
      expect(afterInsert).toContain('export function add(a, b)');
      expect(afterInsert).toContain('export function subtract(a, b)');
      expect(afterInsert).toContain('export function multiply(a, b)');
    } finally {
      env2.db.close();
    }
  });
});
