import { z } from 'zod';
import { RoutineTriggerTypeSchema, type SuperpowerId } from '@sanctum/contracts';
import type { HarnessTool } from '../harness/index.js';
import type { RoutineEngine } from './routine-engine.js';

export const CreateRoutineToolInputSchema = z.object({
  name: z.string().min(1).max(120),
  prompt: z.string().min(1).max(4000),
  triggerType: RoutineTriggerTypeSchema,
  schedule: z.record(z.unknown()),
  keepAwakeAc: z.boolean().optional(),
  catchupLimitHours: z.number().int().min(0).max(168).optional(),
  enabled: z.boolean().optional(),
});

export type CreateRoutineToolInput = z.infer<typeof CreateRoutineToolInputSchema>;

/**
 * Ready-to-register HarnessTool (`create_routine`) so bots can create routines from chat (REQ-009).
 * Uses `riskClass: 'routine_create'`, ensuring tainted runs always require user approval.
 */
export function createRoutineTool(
  engine: RoutineEngine,
  opts?: { powerId?: SuperpowerId },
): HarnessTool {
  return {
    name: 'create_routine',
    ...(opts?.powerId ? { powerId: opts.powerId } : {}),
    description:
      'Create a scheduled, event-driven, or localhost webhook routine for the current bot.',
    parameters: {
      type: 'object',
      required: ['name', 'prompt', 'triggerType', 'schedule'],
      properties: {
        name: { type: 'string', description: 'Short plain-English name for the routine.' },
        prompt: { type: 'string', description: 'Instruction the bot runs when triggered.' },
        triggerType: {
          type: 'string',
          enum: ['once', 'daily_weekdays', 'interval_window', 'cron', 'app_event', 'webhook'],
        },
        schedule: {
          type: 'object',
          description:
            'Schedule configuration matching triggerType (e.g., { runAt }, { days, hour, minute }, { intervalMinutes, windowStart, windowEnd }, { expression }, { eventName, filter }, or { path }).',
        },
        keepAwakeAc: {
          type: 'boolean',
          description: 'Opt-in AC-only wake-lock 5 min before due time (default false).',
        },
        catchupLimitHours: {
          type: 'integer',
          description: 'Coalesced catch-up window in hours (default 12).',
        },
        enabled: {
          type: 'boolean',
          description: 'Whether the routine starts enabled (default true).',
        },
      },
    },
    zodSchema: CreateRoutineToolInputSchema as unknown as z.ZodType<Record<string, unknown>>,
    riskClass: 'routine_create',
    summarize: (args) => {
      const name = typeof args.name === 'string' ? args.name : 'unnamed routine';
      const triggerType = typeof args.triggerType === 'string' ? args.triggerType : 'scheduled';
      return `Create routine "${name}" (${triggerType})`;
    },
    execute: async (args, ctx) => {
      const parsed = CreateRoutineToolInputSchema.parse(args);
      const saved = engine.upsert({
        botId: ctx.bot.id,
        name: parsed.name,
        prompt: parsed.prompt,
        triggerType: parsed.triggerType,
        schedule: parsed.schedule,
        keepAwakeAc: parsed.keepAwakeAc,
        catchupLimitHours: parsed.catchupLimitHours,
        enabled: parsed.enabled,
      });

      return JSON.stringify({
        ok: true,
        routineId: saved.id,
        name: saved.name,
        triggerType: saved.triggerType,
        enabled: saved.enabled,
        keepAwakeAc: saved.keepAwakeAc,
        catchupLimitHours: saved.catchupLimitHours,
        nextRunAt: saved.nextRunAt,
      });
    },
  };
}

export function createListRoutinesTool(
  engine: RoutineEngine,
  opts?: { powerId?: SuperpowerId },
): HarnessTool {
  return {
    name: 'list_routines',
    ...(opts?.powerId ? { powerId: opts.powerId } : {}),
    description: 'List all configured routines for the current bot.',
    parameters: {
      type: 'object',
      properties: {},
    },
    riskClass: 'read',
    summarize: () => 'List bot routines',
    execute: async (_args, ctx) => {
      const routines = engine.listForBot(ctx.bot.id);
      return JSON.stringify({
        routines: routines.map((r) => ({
          id: r.id,
          name: r.name,
          triggerType: r.triggerType,
          enabled: r.enabled,
          nextRunAt: r.nextRunAt,
          lastRunAt: r.lastRunAt,
        })),
      });
    },
  };
}
