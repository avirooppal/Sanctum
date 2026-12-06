import { ChevronRight } from 'lucide-react';
import type {
  ActivityEvent,
  AutonomyLevel,
  Bot,
  BotMemory,
  Routine,
  SuperpowerStatus,
  UsageDaily,
} from '@sanctum/contracts';
import { MAX_MEMORIES_PER_BOT } from '@sanctum/contracts';
import { formatSuperpowersSummary } from '../SuperpowersList.js';
import { PanelSwitch } from './PanelSwitch.js';

export type PanelDrillView =
  | null
  | 'superpowers'
  | 'routines'
  | 'memory'
  | 'permissions'
  | 'usage'
  | 'activity'
  | 'instructions'
  | 'skills'
  | 'model'
  | 'background';

export function formatAutonomyLabel(level: AutonomyLevel): string {
  switch (level) {
    case 'ask_first':
      return 'Ask before acting';
    case 'auto_read_only':
      return 'Auto read-only';
    case 'auto_safe':
      return 'Auto safe actions';
    case 'full_access':
      return 'Full access';
  }
}

export function formatRoutineSchedule(routine: Routine): string {
  try {
    const parsed = JSON.parse(routine.scheduleJson) as Record<string, unknown>;
    switch (routine.triggerType) {
      case 'once':
        return typeof parsed.runAt === 'string' ? `Once · ${parsed.runAt}` : 'Runs once';
      case 'daily_weekdays': {
        if (typeof parsed.hour === 'number' && typeof parsed.minute === 'number') {
          const hh = String(parsed.hour).padStart(2, '0');
          const mm = String(parsed.minute).padStart(2, '0');
          return `Weekdays at ${hh}:${mm}`;
        }
        return typeof parsed.time === 'string' ? `Weekdays at ${parsed.time}` : 'Weekdays';
      }
      case 'interval_window': {
        const mins =
          typeof parsed.intervalMinutes === 'number'
            ? parsed.intervalMinutes
            : typeof parsed.everyMinutes === 'number'
              ? parsed.everyMinutes
              : 60;
        const unit =
          mins >= 60 && mins % 60 === 0
            ? `Every ${mins / 60} hour${mins / 60 === 1 ? '' : 's'}`
            : `Every ${mins} min`;
        const start =
          typeof parsed.windowStart === 'string'
            ? parsed.windowStart
            : typeof parsed.start === 'string'
              ? parsed.start
              : '';
        const end =
          typeof parsed.windowEnd === 'string'
            ? parsed.windowEnd
            : typeof parsed.end === 'string'
              ? parsed.end
              : '';
        const win = start && end ? `, ${start}–${end}` : '';
        return `${unit}${win}`;
      }
      case 'cron':
        return typeof parsed.expression === 'string'
          ? `Schedule · ${parsed.expression}`
          : 'Custom schedule';
      case 'app_event': {
        const evName =
          typeof parsed.eventName === 'string'
            ? parsed.eventName
            : typeof parsed.event === 'string'
              ? parsed.event
              : '';
        return evName ? `When ${evName}` : 'When another app triggers';
      }
      case 'webhook':
        return typeof parsed.path === 'string'
          ? `Local webhook · ${parsed.path}`
          : 'Local webhook trigger';
    }
  } catch {
    return routine.triggerType.replace(/_/g, ' ');
  }
}

interface OverviewTabProps {
  readonly bot: Bot;
  readonly superpowers: ReadonlyArray<SuperpowerStatus>;
  readonly routines: ReadonlyArray<Routine>;
  readonly memories: ReadonlyArray<BotMemory>;
  readonly usage: ReadonlyArray<UsageDaily>;
  readonly activity: ReadonlyArray<ActivityEvent>;
  readonly onDrill: (view: PanelDrillView) => void;
  readonly onToggleRoutine: (routine: Routine, enabled: boolean) => void;
}

export function OverviewTab({
  bot,
  superpowers,
  routines,
  memories,
  usage,
  activity,
  onDrill,
  onToggleRoutine,
}: OverviewTabProps) {
  const enabledRoutinesCount = routines.filter((r) => r.enabled).length;
  const totalRuns = usage.reduce((sum, u) => sum + u.runsCount, 0);
  const totalTokens = usage.reduce((sum, u) => sum + u.promptTokens + u.completionTokens, 0);
  const usagePct = Math.min(100, totalTokens > 0 ? Math.max(6, Math.round((totalTokens / 250_000) * 100)) : 0);

  return (
    <div className="panel-stack" data-testid="panel-overview">
      <div>
        <div className="panel-section-label">Routines</div>
        <div className="panel-card">
          {routines.length === 0 ? (
            <button
              type="button"
              className="panel-row clickable"
              data-testid="overview-routines-row"
              onClick={() => onDrill('routines')}
            >
              <div>
                <div className="row-title">Routines</div>
                <div className="row-sub">No routines yet</div>
              </div>
              <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
            </button>
          ) : (
            <>
              {routines.slice(0, 2).map((routine) => (
                <div key={routine.id} className="panel-row">
                  <button
                    type="button"
                    className="panel-row-main"
                    onClick={() => onDrill('routines')}
                  >
                    <div className="row-title">{routine.name}</div>
                    <div className="row-sub">{formatRoutineSchedule(routine)}</div>
                  </button>
                  <PanelSwitch
                    checked={routine.enabled}
                    ariaLabel={`Toggle routine ${routine.name}`}
                    testId={`overview-routine-toggle-${routine.id}`}
                    onChange={(next) => onToggleRoutine(routine, next)}
                  />
                </div>
              ))}
              <button
                type="button"
                className="panel-row clickable"
                data-testid="overview-routines-row"
                onClick={() => onDrill('routines')}
              >
                <div>
                  <div className="row-title">All routines</div>
                  <div className="row-sub">
                    {enabledRoutinesCount} of {routines.length} active
                  </div>
                </div>
                <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
              </button>
            </>
          )}
        </div>
      </div>

      <div className="panel-card">
        <button
          type="button"
          className="panel-row clickable"
          data-testid="overview-superpowers-row"
          onClick={() => onDrill('superpowers')}
        >
          <div>
            <div className="row-title">Superpowers</div>
            <div className="row-sub">{formatSuperpowersSummary(superpowers)}</div>
          </div>
          <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
        </button>

        <button
          type="button"
          className="panel-row clickable"
          data-testid="overview-memory-row"
          onClick={() => onDrill('memory')}
        >
          <div>
            <div className="row-title">What it remembers</div>
            <div className="row-sub">
              {memories.length} / {MAX_MEMORIES_PER_BOT} notes
            </div>
          </div>
          <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
        </button>

        <button
          type="button"
          className="panel-row clickable"
          data-testid="overview-permissions-row"
          onClick={() => onDrill('permissions')}
        >
          <div>
            <div className="row-title">Before it acts</div>
            <div className="row-sub">{formatAutonomyLabel(bot.autonomyLevel)}</div>
          </div>
          <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
        </button>
      </div>

      <div className="panel-card">
        <button
          type="button"
          className="panel-row clickable"
          data-testid="overview-model-row"
          onClick={() => onDrill('model')}
        >
          <div className="row-title">Model</div>
          <div className="row-trailing">
            <span className="pill-select" data-testid="overview-model-value">
              {bot.modelId}
            </span>
            <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
          </div>
        </button>

        <button
          type="button"
          className="panel-row clickable panel-row-col"
          data-testid="overview-usage-row"
          onClick={() => onDrill('usage')}
        >
          <div className="panel-row-top">
            <div>
              <div className="row-title">Usage</div>
              <div className="row-sub tabular-nums">
                {totalRuns} {totalRuns === 1 ? 'run' : 'runs'} · {totalTokens.toLocaleString()} tokens
              </div>
            </div>
            <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
          </div>
          <div className="usage-bar" aria-hidden="true">
            <div className="usage-fill" style={{ width: `${usagePct}%` }} />
          </div>
        </button>
      </div>

      <div className="panel-card">
        <button
          type="button"
          className="panel-row clickable"
          data-testid="overview-activity-row"
          onClick={() => onDrill('activity')}
        >
          <div>
            <div className="row-title">Activity log</div>
            <div className="row-sub">
              {activity.length === 0
                ? 'No recent activity'
                : `${activity.length} recent ${activity.length === 1 ? 'entry' : 'entries'}`}
            </div>
          </div>
          <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
        </button>
      </div>
    </div>
  );
}
