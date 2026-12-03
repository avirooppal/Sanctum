import { z } from 'zod';
import type { RoutineTriggerType } from '@sanctum/contracts';

// --- Schedule Schemas (REQ-009 / 04-data-model.md) ---

const DayOfWeekSchema = z.number().int().min(0).max(6);
const TimeHHMMSchema = z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/, 'Expected HH:MM (00:00..23:59)');
const TimezoneOffsetSchema = z.number().int().min(-720).max(840).default(0);

export const OnceScheduleSchema = z.object({
  runAt: z.string().refine((val) => !Number.isNaN(Date.parse(val)), 'Invalid ISO-8601 runAt timestamp'),
});
export type OnceSchedule = z.infer<typeof OnceScheduleSchema>;

export const DailyWeekdaysScheduleSchema = z.object({
  days: z.array(DayOfWeekSchema).min(1, 'At least one weekday (0..6) is required'),
  hour: z.number().int().min(0).max(23),
  minute: z.number().int().min(0).max(59),
  timezoneOffsetMinutes: TimezoneOffsetSchema.optional(),
});
export type DailyWeekdaysSchedule = z.infer<typeof DailyWeekdaysScheduleSchema>;

export const IntervalWindowScheduleSchema = z
  .object({
    intervalMinutes: z.number().int().min(1),
    windowStart: TimeHHMMSchema,
    windowEnd: TimeHHMMSchema,
    days: z.array(DayOfWeekSchema).min(1).optional(),
    timezoneOffsetMinutes: TimezoneOffsetSchema.optional(),
  })
  .refine(
    (data) => parseHHMM(data.windowStart) <= parseHHMM(data.windowEnd),
    'windowStart must be <= windowEnd',
  );
export type IntervalWindowSchedule = z.infer<typeof IntervalWindowScheduleSchema>;

export const CronScheduleSchema = z.object({
  expression: z.string().min(1).refine((expr) => {
    try {
      parseCronExpression(expr);
      return true;
    } catch {
      return false;
    }
  }, 'Invalid 5-field cron expression'),
  timezoneOffsetMinutes: TimezoneOffsetSchema.optional(),
});
export type CronSchedule = z.infer<typeof CronScheduleSchema>;

export const AppEventScheduleSchema = z.object({
  eventName: z.string().min(1),
  filter: z.record(z.unknown()).optional(),
});
export type AppEventSchedule = z.infer<typeof AppEventScheduleSchema>;

export const WebhookScheduleSchema = z.object({
  path: z.string().min(1),
  bearerToken: z.string().min(1),
});
export type WebhookSchedule = z.infer<typeof WebhookScheduleSchema>;

export type ParsedRoutineSchedule =
  | { readonly triggerType: 'once'; readonly schedule: OnceSchedule }
  | { readonly triggerType: 'daily_weekdays'; readonly schedule: DailyWeekdaysSchedule }
  | { readonly triggerType: 'interval_window'; readonly schedule: IntervalWindowSchedule }
  | { readonly triggerType: 'cron'; readonly schedule: CronSchedule }
  | { readonly triggerType: 'app_event'; readonly schedule: AppEventSchedule }
  | { readonly triggerType: 'webhook'; readonly schedule: WebhookSchedule };

export type RoutineScheduleInput =
  | OnceSchedule
  | DailyWeekdaysSchedule
  | IntervalWindowSchedule
  | CronSchedule
  | AppEventSchedule
  | WebhookSchedule;

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const MAX_MISSED_OCCURRENCES = 10_000;

export function parseHHMM(hhmm: string): number {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (!match) {
    throw new Error(`Invalid HH:MM time "${hhmm}"`);
  }
  return Number(match[1]) * 60 + Number(match[2]);
}

export function normalizeWebhookPath(rawPath: string): string {
  const withoutQuery = rawPath.split('?')[0] ?? rawPath;
  const trimmed = withoutQuery.trim();
  if (!trimmed) return '/';
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withLeading.length > 1 && withLeading.endsWith('/')
    ? withLeading.slice(0, -1)
    : withLeading;
}

// --- 5-Field Cron Parser ---

export interface ParsedCron {
  readonly minutes: Set<number>;
  readonly hours: Set<number>;
  readonly daysOfMonth: Set<number>;
  readonly months: Set<number>;
  readonly daysOfWeek: Set<number>;
  readonly domWildcard: boolean;
  readonly dowWildcard: boolean;
}

function parseCronField(
  raw: string,
  min: number,
  max: number,
  normalizeValue?: (v: number) => number,
): { values: Set<number>; wildcard: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Empty cron field');
  }

  const values = new Set<number>();
  const wildcard = trimmed === '*';
  const parts = trimmed.split(',');

  for (const part of parts) {
    const slashSplit = part.split('/');
    if (slashSplit.length > 2) {
      throw new Error(`Invalid cron segment "${part}"`);
    }

    const rangePart = slashSplit[0]!;
    const stepPart = slashSplit[1];
    let step = 1;

    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) {
        throw new Error(`Invalid cron step "${stepPart}"`);
      }
      step = Number(stepPart);
      if (step < 1) {
        throw new Error(`Cron step must be >= 1, got ${step}`);
      }
    }

    let start: number;
    let end: number;

    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]!) || !/^\d+$/.test(bounds[1]!)) {
        throw new Error(`Invalid cron range "${rangePart}"`);
      }
      start = Number(bounds[0]!);
      end = Number(bounds[1]!);
      if (start < min || end > max || start > end) {
        throw new Error(`Cron range "${rangePart}" out of bounds [${min}..${max}]`);
      }
    } else {
      if (!/^\d+$/.test(rangePart)) {
        throw new Error(`Invalid cron value "${rangePart}"`);
      }
      start = Number(rangePart);
      if (start < min || start > max) {
        throw new Error(`Cron value "${rangePart}" out of bounds [${min}..${max}]`);
      }
      end = stepPart !== undefined ? max : start;
    }

    for (let v = start; v <= end; v += step) {
      values.add(normalizeValue ? normalizeValue(v) : v);
    }
  }

  if (values.size === 0) {
    throw new Error(`Cron field "${raw}" matched no values`);
  }

  return { values, wildcard };
}

export function parseCronExpression(expression: string): ParsedCron {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Expected 5-field cron expression, got ${fields.length} fields`);
  }

  const minField = parseCronField(fields[0]!, 0, 59);
  const hourField = parseCronField(fields[1]!, 0, 23);
  const domField = parseCronField(fields[2]!, 1, 31);
  const monthField = parseCronField(fields[3]!, 1, 12);
  const dowField = parseCronField(fields[4]!, 0, 7, (v) => (v === 7 ? 0 : v));

  return {
    minutes: minField.values,
    hours: hourField.values,
    daysOfMonth: domField.values,
    months: monthField.values,
    daysOfWeek: dowField.values,
    domWildcard: domField.wildcard,
    dowWildcard: dowField.wildcard,
  };
}

function cronDayMatches(cron: ParsedCron, dayOfMonth: number, dayOfWeek: number): boolean {
  const domMatch = cron.daysOfMonth.has(dayOfMonth);
  const dowMatch = cron.daysOfWeek.has(dayOfWeek);
  if (!cron.domWildcard && !cron.dowWildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

// --- Schedule Parser ---

export function parseRoutineSchedule(
  triggerType: RoutineTriggerType,
  scheduleOrJson: string | Record<string, unknown>,
): ParsedRoutineSchedule {
  let raw: unknown = scheduleOrJson;
  if (typeof scheduleOrJson === 'string') {
    try {
      raw = JSON.parse(scheduleOrJson);
    } catch (err) {
      throw new Error(
        `Invalid schedule_json for "${triggerType}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  switch (triggerType) {
    case 'once':
      return { triggerType: 'once', schedule: OnceScheduleSchema.parse(raw) };
    case 'daily_weekdays':
      return { triggerType: 'daily_weekdays', schedule: DailyWeekdaysScheduleSchema.parse(raw) };
    case 'interval_window':
      return { triggerType: 'interval_window', schedule: IntervalWindowScheduleSchema.parse(raw) };
    case 'cron':
      return { triggerType: 'cron', schedule: CronScheduleSchema.parse(raw) };
    case 'app_event':
      return { triggerType: 'app_event', schedule: AppEventScheduleSchema.parse(raw) };
    case 'webhook': {
      const parsed = WebhookScheduleSchema.parse(raw);
      return {
        triggerType: 'webhook',
        schedule: {
          path: normalizeWebhookPath(parsed.path),
          bearerToken: parsed.bearerToken,
        },
      };
    }
  }
}

// --- Next-Run Calculation ---

function nextDailyWeekdays(schedule: DailyWeekdaysSchedule, afterDate: Date): Date | null {
  const offsetMs = (schedule.timezoneOffsetMinutes ?? 0) * MINUTE_MS;
  const afterMs = afterDate.getTime();
  const localAfter = new Date(afterMs + offsetMs);
  const daySet = new Set(schedule.days);

  const baseYear = localAfter.getUTCFullYear();
  const baseMonth = localAfter.getUTCMonth();
  const baseDate = localAfter.getUTCDate();

  for (let dayOffset = 0; dayOffset <= 7; dayOffset++) {
    const localMidnightMs = Date.UTC(baseYear, baseMonth, baseDate + dayOffset, 0, 0, 0, 0);
    const localDay = new Date(localMidnightMs).getUTCDay();
    if (!daySet.has(localDay)) continue;

    const candidateLocalMs = Date.UTC(
      baseYear,
      baseMonth,
      baseDate + dayOffset,
      schedule.hour,
      schedule.minute,
      0,
      0,
    );
    const candidateUtcMs = candidateLocalMs - offsetMs;
    if (candidateUtcMs > afterMs) {
      return new Date(candidateUtcMs);
    }
  }

  return null;
}

function nextIntervalWindow(schedule: IntervalWindowSchedule, afterDate: Date): Date | null {
  const offsetMs = (schedule.timezoneOffsetMinutes ?? 0) * MINUTE_MS;
  const afterMs = afterDate.getTime();
  const localAfter = new Date(afterMs + offsetMs);
  const daySet = new Set(schedule.days ?? [0, 1, 2, 3, 4, 5, 6]);

  const startMin = parseHHMM(schedule.windowStart);
  const endMin = parseHHMM(schedule.windowEnd);
  const intervalMs = schedule.intervalMinutes * MINUTE_MS;

  const baseYear = localAfter.getUTCFullYear();
  const baseMonth = localAfter.getUTCMonth();
  const baseDate = localAfter.getUTCDate();

  for (let dayOffset = 0; dayOffset <= 7; dayOffset++) {
    const localMidnightMs = Date.UTC(baseYear, baseMonth, baseDate + dayOffset, 0, 0, 0, 0);
    const localDay = new Date(localMidnightMs).getUTCDay();
    if (!daySet.has(localDay)) continue;

    const windowStartUtcMs = localMidnightMs + startMin * MINUTE_MS - offsetMs;
    const windowEndUtcMs = localMidnightMs + endMin * MINUTE_MS - offsetMs;

    if (afterMs < windowStartUtcMs) {
      return new Date(windowStartUtcMs);
    }

    if (afterMs < windowEndUtcMs) {
      const elapsedMs = afterMs - windowStartUtcMs;
      const steps = Math.floor(elapsedMs / intervalMs) + 1;
      const candidateUtcMs = windowStartUtcMs + steps * intervalMs;
      if (candidateUtcMs <= windowEndUtcMs) {
        return new Date(candidateUtcMs);
      }
    }
  }

  return null;
}

function nextCron(schedule: CronSchedule, afterDate: Date): Date | null {
  const cron = parseCronExpression(schedule.expression);
  const offsetMs = (schedule.timezoneOffsetMinutes ?? 0) * MINUTE_MS;
  const afterLocalMs = afterDate.getTime() + offsetMs;

  // Start at the next whole minute strictly after afterDate
  let cursorMs = Math.floor(afterLocalMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const maxCursorMs = afterLocalMs + 4 * 366 * DAY_MS;

  while (cursorMs <= maxCursorMs) {
    const d = new Date(cursorMs);
    const year = d.getUTCFullYear();
    const month = d.getUTCMonth() + 1; // 1..12

    if (!cron.months.has(month)) {
      // Jump to 1st of next month at 00:00
      cursorMs = Date.UTC(year, month, 1, 0, 0, 0, 0);
      continue;
    }

    const dom = d.getUTCDate();
    const dow = d.getUTCDay();
    if (!cronDayMatches(cron, dom, dow)) {
      // Jump to next day at 00:00
      cursorMs = Date.UTC(year, month - 1, dom + 1, 0, 0, 0, 0);
      continue;
    }

    const hour = d.getUTCHours();
    if (!cron.hours.has(hour)) {
      // Jump to next hour at :00
      cursorMs = Date.UTC(year, month - 1, dom, hour + 1, 0, 0, 0);
      continue;
    }

    const minute = d.getUTCMinutes();
    if (!cron.minutes.has(minute)) {
      cursorMs += MINUTE_MS;
      continue;
    }

    return new Date(cursorMs - offsetMs);
  }

  return null;
}

/**
 * Compute the next scheduled UTC ISO-8601 run timestamp strictly after `afterDate`.
 * Returns `null` for event-driven triggers (`app_event`, `webhook`) or exhausted `once` schedules.
 */
export function computeNextRun(
  triggerType: RoutineTriggerType,
  scheduleOrJson: string | Record<string, unknown>,
  afterDate: Date,
): string | null {
  const parsed = parseRoutineSchedule(triggerType, scheduleOrJson);

  switch (parsed.triggerType) {
    case 'once': {
      const runAtMs = Date.parse(parsed.schedule.runAt);
      return runAtMs > afterDate.getTime() ? new Date(runAtMs).toISOString() : null;
    }
    case 'daily_weekdays': {
      const next = nextDailyWeekdays(parsed.schedule, afterDate);
      return next ? next.toISOString() : null;
    }
    case 'interval_window': {
      const next = nextIntervalWindow(parsed.schedule, afterDate);
      return next ? next.toISOString() : null;
    }
    case 'cron': {
      const next = nextCron(parsed.schedule, afterDate);
      return next ? next.toISOString() : null;
    }
    case 'app_event':
    case 'webhook':
      return null;
  }
}

/**
 * Compute all missed scheduled occurrences in the half-open interval `(fromExclusive, toInclusive]`.
 */
export function computeMissedOccurrences(
  triggerType: RoutineTriggerType,
  scheduleOrJson: string | Record<string, unknown>,
  fromExclusive: Date,
  toInclusive: Date,
): string[] {
  if (triggerType === 'app_event' || triggerType === 'webhook') {
    return [];
  }

  const parsed = parseRoutineSchedule(triggerType, scheduleOrJson);
  const toMs = toInclusive.getTime();
  if (fromExclusive.getTime() >= toMs) {
    return [];
  }

  if (parsed.triggerType === 'once') {
    const runAtMs = Date.parse(parsed.schedule.runAt);
    if (runAtMs > fromExclusive.getTime() && runAtMs <= toMs) {
      return [new Date(runAtMs).toISOString()];
    }
    return [];
  }

  const occurrences: string[] = [];
  let cursor = fromExclusive;

  for (let i = 0; i < MAX_MISSED_OCCURRENCES; i++) {
    const nextIso = computeNextRun(triggerType, parsed.schedule as Record<string, unknown>, cursor);
    if (!nextIso) break;
    const nextMs = Date.parse(nextIso);
    if (nextMs > toMs) break;
    occurrences.push(nextIso);
    cursor = new Date(nextMs);
  }

  return occurrences;
}
