import { z } from 'zod';
import type { Bot, DelegatedTask, DelegatedTaskStatus } from '@sanctum/contracts';
import { wrapUntrustedContent } from '../security/index.js';
import type { AgentHarness, HarnessTool, ToolExecutionContext } from './agent-harness.js';

export const MAX_DELEGATED_TASKS_PER_RUN = 5;
export const MAX_DELEGATION_DEPTH = 1;
export const DEFAULT_DELEGATION_TIMEOUT_MS = 90_000;

export interface ChiefMeasuredModel {
  readonly modelId: string;
  readonly paramsB: number | null;
  readonly passed: number;
  readonly total: number;
}

/**
 * Minimum recommended parameter size (in billions) for Chief of Staff.
 * Empirically calibrated by `npm run verify:chief-live` on local Ollama:
 * - qwen3:1.7b (~2B): 2/3 (code=PASS, research=FAIL, propose=PASS)
 * - smollm2:135m (0.135B): 0/3
 * - nsn-benchmark-qwen3-4b-nothink:latest (4B), qwen3:4b (4B), qwen3:8b (8.2B): 0/3 (hit 60s CPU timeout)
 */
export const DEFAULT_CHIEF_MIN_PARAMS_B = 2;

export const CHIEF_MEASURED_MODELS: ReadonlyArray<ChiefMeasuredModel> = [
  { modelId: 'qwen3:1.7b', paramsB: 2, passed: 2, total: 3 },
  { modelId: 'smollm2:135m', paramsB: 0.135, passed: 0, total: 3 },
  { modelId: 'nsn-benchmark-qwen3-4b-nothink:latest', paramsB: 4, passed: 0, total: 3 },
  { modelId: 'qwen3:4b', paramsB: 4, passed: 0, total: 3 },
  { modelId: 'qwen3:8b', paramsB: 8.2, passed: 0, total: 3 },
];

export const CHIEF_DELEGATION_TOOL_NAMES = [
  'list_bots',
  'delegate_task',
  'check_task_status',
  'read_task_result',
  'propose_new_bot',
] as const;

export const CHIEF_OF_STAFF_INSTRUCTIONS =
  'You are the Chief of Staff. You NEVER do file, coding, web, or app work yourself. Always call list_bots first, then delegate_task to the best-fitting specialist bot. If no bot fits, call propose_new_bot. Return only concise decisions, blockers, and final results.';

const ListBotsArgsSchema = z.object({}).passthrough();

const DelegateTaskArgsSchema = z.object({
  workerBotId: z.string().min(1),
  task: z.string().min(1),
});

const CheckTaskStatusArgsSchema = z.object({
  taskId: z.string().min(1),
});

const ReadTaskResultArgsSchema = z.object({
  taskId: z.string().min(1),
});

const ProposeNewBotArgsSchema = z.object({
  name: z.string().min(1).max(80),
  role: z.string().min(1).max(200),
  instructions: z.string().min(1).max(4000),
});

function normalizeTaskText(task: string): string {
  return task.trim().toLowerCase().replace(/\s+/g, ' ');
}

function truncateShort(text: string, maxLen = 72): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length <= maxLen ? oneLine : `${oneLine.slice(0, maxLen - 1)}…`;
}

export interface DelegationManagerOptions {
  readonly delegationTimeoutMs?: number;
}

/**
 * Chief of Staff Delegation Engine (`T-25`).
 *
 * Exposes exactly 5 delegation-only tools for the Chief of Staff bot:
 *   1. list_bots
 *   2. delegate_task
 *   3. check_task_status
 *   4. read_task_result
 *   5. propose_new_bot (hard Always-Ask floor)
 *
 * Enforces:
 *   - 1-level delegation depth (workers cannot delegate)
 *   - Max 5 delegated tasks per chief run
 *   - Duplicate (workerBotId, normalizedTask) loop breaker
 *   - Serialized worker execution via AgentHarness inference queue
 *   - Worker isolation (worker keeps own approval level, folder, memory)
 *   - Untrusted wrapping (`<untrusted_bot_message_content>`) + chief run tainting
 */
export class DelegationManager {
  private readonly harness: AgentHarness;
  private readonly delegationTimeoutMs: number;
  private readonly activeWorkerRunIds = new Set<string>();
  private readonly workerRunToDelegation = new Map<
    string,
    { taskId: string; chiefBotId: string; chiefThreadId: string; workerBotId: string; workerBotName: string }
  >();

  constructor(harness: AgentHarness, options: DelegationManagerOptions = {}) {
    this.harness = harness;
    this.delegationTimeoutMs = options.delegationTimeoutMs ?? DEFAULT_DELEGATION_TIMEOUT_MS;
  }

  public isDelegatedWorkerRun(runId: string): boolean {
    return this.activeWorkerRunIds.has(runId);
  }

  public getDelegationContextForWorkerRun(
    workerRunId: string,
  ):
    | {
        taskId: string;
        chiefBotId: string;
        chiefThreadId: string;
        workerBotId: string;
        workerBotName: string;
      }
    | undefined {
    return this.workerRunToDelegation.get(workerRunId);
  }

  public getChiefTools(): HarnessTool[] {
    return [
      this.buildListBotsTool(),
      this.buildDelegateTaskTool(),
      this.buildCheckTaskStatusTool(),
      this.buildReadTaskResultTool(),
      this.buildProposeNewBotTool(),
    ];
  }

  private buildListBotsTool(): HarnessTool {
    return {
      name: 'list_bots',
      description:
        'List all available specialist worker bots (id, name, role, modelId). Does not expose memories, secrets, or folders.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      zodSchema: ListBotsArgsSchema,
      riskClass: 'read',
      summarize: () => 'Listed available worker bots',
      execute: async (_args, ctx) => {
        const bots = this.harness.repos.bots
          .list()
          .filter((b) => !b.isChiefOfStaff && b.id !== ctx.bot.id)
          .map((b) => ({
            id: b.id,
            name: b.name,
            role: b.job,
            modelId: b.modelId,
          }));
        return JSON.stringify({ bots });
      },
    };
  }

  private buildDelegateTaskTool(): HarnessTool {
    return {
      name: 'delegate_task',
      description:
        'Delegate a task to a specialist worker bot by workerBotId. Runs the worker with its own permissions, working folder, and memory, and returns the worker reply as untrusted data.',
      parameters: {
        type: 'object',
        properties: {
          workerBotId: {
            type: 'string',
            description: 'The ID of the worker bot from list_bots.',
          },
          task: {
            type: 'string',
            description: 'Clear, self-contained task description for the worker bot.',
          },
        },
        required: ['workerBotId', 'task'],
        additionalProperties: false,
      },
      zodSchema: DelegateTaskArgsSchema,
      riskClass: 'delegate_task',
      summarize: (args) => {
        const workerId = String(args.workerBotId ?? '');
        const worker = this.harness.repos.bots.getById(workerId);
        const workerLabel = worker?.name ?? workerId;
        const shortTask = truncateShort(String(args.task ?? ''));
        return `Asked ${workerLabel} to ${shortTask}`;
      },
      execute: async (args, ctx) => this.executeDelegateTask(args, ctx),
    };
  }

  private buildCheckTaskStatusTool(): HarnessTool {
    return {
      name: 'check_task_status',
      description: 'Check the current status of a delegated task by taskId.',
      parameters: {
        type: 'object',
        properties: {
          taskId: {
            type: 'string',
            description: 'The delegated task ID.',
          },
        },
        required: ['taskId'],
        additionalProperties: false,
      },
      zodSchema: CheckTaskStatusArgsSchema,
      riskClass: 'read',
      summarize: (args) => `Checked status of delegated task ${String(args.taskId ?? '')}`,
      execute: async (args, ctx) => {
        const taskId = String(args.taskId ?? '').trim();
        const task = this.harness.repos.delegatedTasks.getById(taskId);
        if (!task || task.chiefBotId !== ctx.bot.id) {
          return JSON.stringify({ error: 'not_found', message: `Delegated task "${taskId}" not found.` });
        }
        const worker = this.harness.repos.bots.getById(task.workerBotId);
        return JSON.stringify({
          taskId: task.id,
          workerBotId: task.workerBotId,
          workerBotName: worker?.name ?? task.workerBotId,
          status: task.status,
          createdAt: task.createdAt,
          finishedAt: task.finishedAt,
        });
      },
    };
  }

  private buildReadTaskResultTool(): HarnessTool {
    return {
      name: 'read_task_result',
      description:
        'Read the result of a completed delegated task by taskId. The worker output is wrapped as untrusted data.',
      parameters: {
        type: 'object',
        properties: {
          taskId: {
            type: 'string',
            description: 'The delegated task ID.',
          },
        },
        required: ['taskId'],
        additionalProperties: false,
      },
      zodSchema: ReadTaskResultArgsSchema,
      riskClass: 'read',
      summarize: (args) => `Read result of delegated task ${String(args.taskId ?? '')}`,
      execute: async (args, ctx) => {
        const taskId = String(args.taskId ?? '').trim();
        const task = this.harness.repos.delegatedTasks.getById(taskId);
        if (!task || task.chiefBotId !== ctx.bot.id) {
          return JSON.stringify({ error: 'not_found', message: `Delegated task "${taskId}" not found.` });
        }
        if (task.status !== 'completed') {
          return JSON.stringify({
            taskId: task.id,
            status: task.status,
            message: `Task is not completed (current status: ${task.status}).`,
          });
        }
        const worker = this.harness.repos.bots.getById(task.workerBotId);
        const workerName = worker?.name ?? task.workerBotId;
        const wrapped = this.wrapWorkerReply(ctx.bot.id, ctx.runId, workerName, task.resultSummary ?? '');
        return wrapped;
      },
    };
  }

  private buildProposeNewBotTool(): HarnessTool {
    return {
      name: 'propose_new_bot',
      description:
        'Propose creating a new specialist bot when no existing worker bot fits the user request. Always requires explicit user approval.',
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Short display name for the new specialist bot.',
          },
          role: {
            type: 'string',
            description: 'Plain-English role description for the new bot.',
          },
          instructions: {
            type: 'string',
            description: 'System instructions for the new bot.',
          },
        },
        required: ['name', 'role', 'instructions'],
        additionalProperties: false,
      },
      zodSchema: ProposeNewBotArgsSchema,
      riskClass: 'propose_bot',
      summarize: (args) =>
        `Create new specialist bot "${String(args.name ?? '')}" (${String(args.role ?? '')})`,
      execute: async (args, ctx) => {
        const name = String(args.name ?? '').trim();
        const role = String(args.role ?? '').trim();
        const instructions = String(args.instructions ?? '').trim();
        if (!name || !role || !instructions) {
          return JSON.stringify({
            error: 'validation_error',
            message: 'name, role, and instructions are all required.',
          });
        }
        const defaults = this.harness.repos.settings.getNewBotDefaults();
        const created = this.harness.repos.bots.create({
          name,
          job: role,
          instructions,
          providerId: ctx.bot.providerId,
          modelId: ctx.bot.modelId,
          autonomyLevel: defaults.autonomyLevel,
          sendPolicy: defaults.sendPolicy,
          sendDailyLimit: defaults.sendDailyLimit,
          askBeforeContactingBots: defaults.askBeforeContactingBots,
          isChiefOfStaff: false,
        });
        this.harness.auditLog.append(
          'chief_created_bot',
          { chiefBotId: ctx.bot.id, createdBotId: created.id, name: created.name, role: created.job },
          { botId: ctx.bot.id, runId: ctx.runId },
        );
        return JSON.stringify({
          created: true,
          bot: {
            id: created.id,
            name: created.name,
            role: created.job,
            modelId: created.modelId,
          },
        });
      },
    };
  }

  private wrapWorkerReply(
    chiefBotId: string,
    chiefRunId: string,
    workerName: string,
    rawReply: string,
  ): string {
    this.harness.repos.runs.markTainted(chiefRunId);
    this.harness.auditLog.append(
      'run_tainted',
      { toolName: 'delegate_task', kind: 'bot_message', workerName },
      { botId: chiefBotId, runId: chiefRunId },
    );
    // Avoid double-wrapping if already wrapped in untrusted_bot_message_content
    if (rawReply.startsWith('<untrusted_bot_message_content ')) {
      return rawReply;
    }
    return wrapUntrustedContent('bot_message', `bot:${workerName}`, rawReply);
  }

  private async executeDelegateTask(
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ): Promise<string> {
    // 1. Depth enforcement (max depth = 1)
    if (this.isDelegatedWorkerRun(ctx.runId) || !ctx.bot.isChiefOfStaff) {
      return JSON.stringify({
        error: 'delegation_depth_exceeded',
        message: 'Only the Chief of Staff can delegate tasks (max delegation depth is 1).',
      });
    }

    const workerBotId = String(args.workerBotId ?? '').trim();
    const taskPrompt = String(args.task ?? '').trim();
    if (!workerBotId || !taskPrompt) {
      return JSON.stringify({
        error: 'validation_error',
        message: 'workerBotId and task are required.',
      });
    }

    // 2. Validate worker bot exists and is not chief
    const workerBot: Bot | null = this.harness.repos.bots.getById(workerBotId);
    if (!workerBot) {
      return JSON.stringify({
        error: 'not_found',
        message: `Worker bot "${workerBotId}" not found. Call list_bots first.`,
      });
    }
    if (workerBot.id === ctx.bot.id || workerBot.isChiefOfStaff) {
      return JSON.stringify({
        error: 'invalid_worker',
        message: 'Chief of Staff cannot delegate to itself.',
      });
    }

    // 3. Enforce max 5 delegated tasks per chief run
    const existingTasks: DelegatedTask[] = this.harness.repos.delegatedTasks.listByChiefRun(ctx.runId);
    if (existingTasks.length >= MAX_DELEGATED_TASKS_PER_RUN) {
      return JSON.stringify({
        error: 'delegation_cap_exceeded',
        message: `Maximum of ${MAX_DELEGATED_TASKS_PER_RUN} delegated tasks per request reached.`,
      });
    }

    // 4. Loop detection: reject duplicate (workerBotId, normalizedTask) in the same chief run
    const normalized = normalizeTaskText(taskPrompt);
    const duplicate = existingTasks.find(
      (t) => t.workerBotId === workerBot.id && normalizeTaskText(t.taskPrompt) === normalized,
    );
    if (duplicate) {
      return JSON.stringify({
        error: 'delegation_loop_detected',
        message: `Already delegated this exact task to ${workerBot.name} in this run (taskId: ${duplicate.id}).`,
      });
    }

    // 5. Create delegated_tasks record & dedicated isolated worker thread
    const workerThread = this.harness.repos.threads.create({
      kind: 'direct',
      title: `Delegated: ${truncateShort(taskPrompt, 48)}`,
      primaryBotId: workerBot.id,
      tabOpen: false,
      workspaceSlot: null,
      approvalLevelSnapshot: workerBot.autonomyLevel,
    });

    const taskRow = this.harness.repos.delegatedTasks.create({
      chiefBotId: ctx.bot.id,
      chiefRunId: ctx.runId,
      chiefThreadId: ctx.threadId,
      workerBotId: workerBot.id,
      workerThreadId: workerThread.id,
      taskPrompt,
      status: 'queued',
    });

    ctx.setInvocationMeta?.({
      detail: {
        delegatedTaskId: taskRow.id,
        workerBotId: workerBot.id,
        workerBotName: workerBot.name,
        task: taskPrompt,
      },
    });

    this.harness.auditLog.append(
      'delegation_started',
      {
        delegatedTaskId: taskRow.id,
        chiefBotId: ctx.bot.id,
        workerBotId: workerBot.id,
        workerBotName: workerBot.name,
      },
      { botId: ctx.bot.id, runId: ctx.runId },
    );

    // 6. Execute worker serialized through the harness inference queue (release chief's slot while waiting)
    return this.harness.withReleasedInferenceSlot(ctx.runId, ctx.signal, async () => {
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      let timedOut = false;
      let workerRunId: string | null = null;

      try {
        // Post user message into the isolated worker thread and start worker run
        this.harness.repos.messages.append({
          threadId: workerThread.id,
          senderType: 'user',
          contentMd: taskPrompt,
        });

        const runHandle = await this.harness.startRun(
          workerBot.id,
          workerThread.id,
          taskPrompt,
          'handoff',
        );
        workerRunId = runHandle.run.id;
        this.activeWorkerRunIds.add(workerRunId);
        this.workerRunToDelegation.set(workerRunId, {
          taskId: taskRow.id,
          chiefBotId: ctx.bot.id,
          chiefThreadId: ctx.threadId,
          workerBotId: workerBot.id,
          workerBotName: workerBot.name,
        });

        this.harness.repos.delegatedTasks.updateStatus(taskRow.id, 'running', {
          workerRunId,
          workerThreadId: workerThread.id,
        });

        // Forward chief abort signal to worker run
        const onChiefAbort = () => {
          if (workerRunId) {
            this.harness.stopRun(workerRunId);
          }
        };
        if (ctx.signal.aborted) {
          onChiefAbort();
        } else {
          ctx.signal.addEventListener('abort', onChiefAbort, { once: true });
        }

        // Enforce delegation timeout
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          if (workerRunId) {
            this.harness.stopRun(workerRunId);
          }
        }, this.delegationTimeoutMs);

        // Subscribe to worker status changes to reflect needs_approval on delegated_tasks
        const unsubscribe = this.harness.addThreadEventListener(workerThread.id, (ev) => {
          if (ev.type === 'run_status_changed' && ev.runId === workerRunId) {
            if (ev.status === 'waiting_approval') {
              this.harness.repos.delegatedTasks.updateStatus(taskRow.id, 'needs_approval');
            } else if (ev.status === 'running') {
              this.harness.repos.delegatedTasks.updateStatus(taskRow.id, 'running');
            }
          }
        });

        let finalWorkerRun;
        try {
          finalWorkerRun = await runHandle.done;
        } finally {
          unsubscribe();
          ctx.signal.removeEventListener('abort', onChiefAbort);
        }

        let finalStatus: DelegatedTaskStatus = 'completed';
        if (timedOut) {
          finalStatus = 'timed_out';
        } else if (finalWorkerRun.status === 'stopped') {
          finalStatus = 'stopped';
        } else if (finalWorkerRun.status === 'failed') {
          finalStatus = 'failed';
        }

        const workerMessages = this.harness.repos.messages
          .listByThread(workerThread.id)
          .filter((m) => m.senderType === 'bot');
        const lastReply = workerMessages[workerMessages.length - 1]?.contentMd ?? '';

        if (finalStatus !== 'completed') {
          const errMsg =
            finalWorkerRun.errorMessage ??
            (finalStatus === 'timed_out'
              ? `Delegated task timed out after ${Math.round(this.delegationTimeoutMs / 1000)}s.`
              : `Worker ${workerBot.name} ${finalStatus}.`);
          this.harness.repos.delegatedTasks.updateStatus(taskRow.id, finalStatus, {
            resultSummary: errMsg,
          });
          return JSON.stringify({
            taskId: taskRow.id,
            workerBotId: workerBot.id,
            workerBotName: workerBot.name,
            status: finalStatus,
            error: errMsg,
          });
        }

        const wrappedReply = this.wrapWorkerReply(ctx.bot.id, ctx.runId, workerBot.name, lastReply);
        this.harness.repos.delegatedTasks.updateStatus(taskRow.id, 'completed', {
          resultSummary: wrappedReply,
        });

        this.harness.auditLog.append(
          'delegation_completed',
          {
            delegatedTaskId: taskRow.id,
            chiefBotId: ctx.bot.id,
            workerBotId: workerBot.id,
            workerRunId,
          },
          { botId: ctx.bot.id, runId: ctx.runId },
        );

        return `Delegated task ${taskRow.id} completed by ${workerBot.name}:\n${wrappedReply}`;
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (workerRunId) {
          this.activeWorkerRunIds.delete(workerRunId);
          this.workerRunToDelegation.delete(workerRunId);
        }
      }
    });
  }
}
