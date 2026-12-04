import { useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import type { Routine, RoutineTriggerType } from '@sanctum/contracts';
import type { CreateRoutineInput, UpdateRoutineInput } from '../../types.js';
import { formatRoutineSchedule } from './OverviewTab.js';
import { PanelSwitch } from './PanelSwitch.js';

interface RoutinesViewProps {
  readonly botId: string;
  readonly routines: ReadonlyArray<Routine>;
  readonly onCreate: (input: CreateRoutineInput) => Promise<void>;
  readonly onUpdate: (routineId: string, patch: UpdateRoutineInput) => Promise<void>;
  readonly onDelete: (routineId: string) => Promise<void>;
}

const TRIGGER_OPTIONS: ReadonlyArray<{ readonly value: RoutineTriggerType; readonly label: string }> = [
  { value: 'daily_weekdays', label: 'Daily on weekdays' },
  { value: 'interval_window', label: 'Every N minutes (window)' },
  { value: 'once', label: 'Run once' },
  { value: 'cron', label: 'Custom cron' },
  { value: 'app_event', label: 'When another app triggers' },
  { value: 'webhook', label: 'Localhost webhook' },
];

interface RoutineFormState {
  id: string | null;
  name: string;
  prompt: string;
  triggerType: RoutineTriggerType;
  scheduleValue: string;
  windowStart: string;
  windowEnd: string;
  keepAwakeAc: boolean;
  catchupLimitHours: number;
  enabled: boolean;
}

function defaultForm(): RoutineFormState {
  return {
    id: null,
    name: '',
    prompt: '',
    triggerType: 'daily_weekdays',
    scheduleValue: '09:00',
    windowStart: '07:00',
    windowEnd: '23:00',
    keepAwakeAc: false,
    catchupLimitHours: 12,
    enabled: true,
  };
}

function formFromRoutine(routine: Routine): RoutineFormState {
  let scheduleValue = '09:00';
  let windowStart = '07:00';
  let windowEnd = '23:00';
  try {
    const parsed = JSON.parse(routine.scheduleJson) as Record<string, unknown>;
    if (routine.triggerType === 'daily_weekdays') {
      if (typeof parsed.hour === 'number' && typeof parsed.minute === 'number') {
        scheduleValue = `${String(parsed.hour).padStart(2, '0')}:${String(parsed.minute).padStart(2, '0')}`;
      } else if (typeof parsed.time === 'string') {
        scheduleValue = parsed.time;
      }
    } else if (routine.triggerType === 'interval_window') {
      scheduleValue = String(parsed.intervalMinutes ?? parsed.everyMinutes ?? 120);
      if (typeof parsed.windowStart === 'string') windowStart = parsed.windowStart;
      if (typeof parsed.windowEnd === 'string') windowEnd = parsed.windowEnd;
    } else if (routine.triggerType === 'once' && typeof parsed.runAt === 'string') {
      scheduleValue = parsed.runAt;
    } else if (routine.triggerType === 'cron' && typeof parsed.expression === 'string') {
      scheduleValue = parsed.expression;
    } else if (routine.triggerType === 'app_event') {
      scheduleValue =
        typeof parsed.eventName === 'string'
          ? parsed.eventName
          : typeof parsed.event === 'string'
            ? parsed.event
            : 'new_email';
    } else if (routine.triggerType === 'webhook') {
      scheduleValue = typeof parsed.path === 'string' ? parsed.path : '/local-trigger';
    }
  } catch {
    // keep defaults
  }

  return {
    id: routine.id,
    name: routine.name,
    prompt: routine.prompt,
    triggerType: routine.triggerType,
    scheduleValue,
    windowStart,
    windowEnd,
    keepAwakeAc: routine.keepAwakeAc,
    catchupLimitHours: routine.catchupLimitHours,
    enabled: routine.enabled,
  };
}

function buildSchedule(form: RoutineFormState): Record<string, unknown> {
  switch (form.triggerType) {
    case 'daily_weekdays': {
      const match = /^(\d{1,2}):(\d{2})$/.exec(form.scheduleValue.trim());
      const hour = match ? Math.min(23, Math.max(0, Number(match[1]))) : 9;
      const minute = match ? Math.min(59, Math.max(0, Number(match[2]))) : 0;
      return { days: [1, 2, 3, 4, 5], hour, minute };
    }
    case 'interval_window': {
      const mins = Math.max(1, Number.parseInt(form.scheduleValue, 10) || 120);
      return {
        intervalMinutes: mins,
        windowStart: form.windowStart.trim() || '07:00',
        windowEnd: form.windowEnd.trim() || '23:00',
      };
    }
    case 'once':
      return { runAt: form.scheduleValue.trim() || new Date(Date.now() + 3600_000).toISOString() };
    case 'cron':
      return { expression: form.scheduleValue.trim() || '0 9 * * 1-5' };
    case 'app_event':
      return { eventName: form.scheduleValue.trim() || 'new_email' };
    case 'webhook':
      return {
        path: form.scheduleValue.trim() || '/local-trigger',
        bearerToken: `local-${Date.now().toString(36)}`,
      };
  }
}

export function RoutinesView({
  botId,
  routines,
  onCreate,
  onUpdate,
  onDelete,
}: RoutinesViewProps) {
  const [editing, setEditing] = useState<RoutineFormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSave = async () => {
    if (!editing) return;
    const name = editing.name.trim();
    const prompt = editing.prompt.trim();
    if (!name || !prompt) {
      setError('Give this routine a name and instructions.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const schedule = buildSchedule(editing);
      const catchup = Number.isFinite(editing.catchupLimitHours)
        ? Math.max(0, Math.min(72, Math.floor(editing.catchupLimitHours)))
        : 12;
      if (editing.id) {
        await onUpdate(editing.id, {
          name,
          prompt,
          triggerType: editing.triggerType,
          schedule,
          keepAwakeAc: editing.keepAwakeAc,
          catchupLimitHours: catchup,
          enabled: editing.enabled,
        });
      } else {
        await onCreate({
          botId,
          name,
          prompt,
          triggerType: editing.triggerType,
          schedule,
          keepAwakeAc: editing.keepAwakeAc,
          catchupLimitHours: catchup,
          enabled: editing.enabled,
        });
      }
      setEditing(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save routine.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    setSaving(true);
    setError(null);
    try {
      await onDelete(id);
      setEditing(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete routine.');
    } finally {
      setSaving(false);
    }
  };

  if (editing) {
    const scheduleLabel =
      editing.triggerType === 'daily_weekdays'
        ? 'Time (HH:MM)'
        : editing.triggerType === 'interval_window'
          ? 'Every N minutes'
          : editing.triggerType === 'once'
            ? 'Run at (ISO or date/time)'
            : editing.triggerType === 'cron'
              ? 'Cron expression'
              : editing.triggerType === 'app_event'
                ? 'App event name'
                : 'Local webhook slug';

    return (
      <div className="panel-stack" data-testid="routine-editor">
        <div className="form-field">
          <label className="form-label" htmlFor="routine-name">
            Name
          </label>
          <input
            id="routine-name"
            data-testid="routine-name-input"
            className="form-input"
            value={editing.name}
            placeholder="Monday price check"
            onChange={(e) => setEditing({ ...editing, name: e.target.value })}
          />
        </div>

        <div className="form-field">
          <label className="form-label" htmlFor="routine-prompt">
            What should it do?
          </label>
          <textarea
            id="routine-prompt"
            data-testid="routine-prompt-input"
            className="form-textarea"
            value={editing.prompt}
            placeholder="Check competitor prices and summarize changes."
            onChange={(e) => setEditing({ ...editing, prompt: e.target.value })}
          />
        </div>

        <div className="form-field">
          <label className="form-label" htmlFor="routine-trigger">
            When to run
          </label>
          <select
            id="routine-trigger"
            data-testid="routine-trigger-select"
            className="form-input"
            value={editing.triggerType}
            onChange={(e) =>
              setEditing({
                ...editing,
                triggerType: e.target.value as RoutineTriggerType,
              })
            }
          >
            {TRIGGER_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div className="form-field">
          <label className="form-label" htmlFor="routine-schedule">
            {scheduleLabel}
          </label>
          <input
            id="routine-schedule"
            className="form-input"
            value={editing.scheduleValue}
            onChange={(e) => setEditing({ ...editing, scheduleValue: e.target.value })}
          />
        </div>

        {editing.triggerType === 'interval_window' && (
          <div className="form-row-2">
            <div className="form-field">
              <label className="form-label" htmlFor="routine-win-start">
                From
              </label>
              <input
                id="routine-win-start"
                className="form-input"
                value={editing.windowStart}
                onChange={(e) => setEditing({ ...editing, windowStart: e.target.value })}
              />
            </div>
            <div className="form-field">
              <label className="form-label" htmlFor="routine-win-end">
                Until
              </label>
              <input
                id="routine-win-end"
                className="form-input"
                value={editing.windowEnd}
                onChange={(e) => setEditing({ ...editing, windowEnd: e.target.value })}
              />
            </div>
          </div>
        )}

        <div className="panel-card">
          <div className="panel-row">
            <div>
              <div className="row-title">Keep awake on AC</div>
              <div className="row-sub">Prevents sleep while plugged in, 5 min before due.</div>
            </div>
            <PanelSwitch
              checked={editing.keepAwakeAc}
              ariaLabel="Keep awake on AC power"
              testId="routine-keep-awake-toggle"
              onChange={(next) => setEditing({ ...editing, keepAwakeAc: next })}
            />
          </div>
          <div className="panel-row">
            <div>
              <div className="row-title">Catch-up limit (hours)</div>
              <div className="row-sub">Missed runs within this window coalesce once.</div>
            </div>
            <input
              type="number"
              min={0}
              max={72}
              aria-label="Catch-up limit in hours"
              data-testid="routine-catchup-input"
              className="form-input form-input-compact"
              value={editing.catchupLimitHours}
              onChange={(e) =>
                setEditing({
                  ...editing,
                  catchupLimitHours: Number.parseInt(e.target.value, 10) || 0,
                })
              }
            />
          </div>
        </div>

        {error && (
          <div className="panel-error-inline" role="alert">
            {error}
          </div>
        )}

        <div className="panel-actions-row">
          {editing.id && (
            <button
              type="button"
              className="btn btn-ghost btn-danger-text"
              data-testid="routine-delete-btn"
              disabled={saving}
              onClick={() => void handleDelete(editing.id!)}
            >
              <Trash2 size={14} strokeWidth={1.7} />
              <span>Delete</span>
            </button>
          )}
          <div className="panel-actions-end">
            <button
              type="button"
              className="btn btn-neutral"
              disabled={saving}
              onClick={() => {
                setEditing(null);
                setError(null);
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              data-testid="routine-save-btn"
              disabled={saving}
              onClick={() => void handleSave()}
            >
              Save
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="panel-stack" data-testid="panel-routines">
      {routines.length === 0 ? (
        <div className="panel-empty">
          <div className="row-title">No routines yet</div>
          <div className="row-sub">
            Schedule recurring checks or triggers that run locally on your PC.
          </div>
        </div>
      ) : (
        <div className="panel-card">
          {routines.map((routine) => (
            <div key={routine.id} className="panel-row" data-testid={`routine-row-${routine.id}`}>
              <button
                type="button"
                className="panel-row-main"
                onClick={() => setEditing(formFromRoutine(routine))}
              >
                <div className="row-title">{routine.name}</div>
                <div className="row-sub">{formatRoutineSchedule(routine)}</div>
              </button>
              <PanelSwitch
                checked={routine.enabled}
                ariaLabel={`Toggle ${routine.name}`}
                testId={`routine-toggle-${routine.id}`}
                onChange={(next) => {
                  void onUpdate(routine.id, { enabled: next });
                }}
              />
            </div>
          ))}
        </div>
      )}

      <button
        type="button"
        className="btn btn-neutral btn-full"
        data-testid="new-routine-btn"
        onClick={() => {
          setError(null);
          setEditing(defaultForm());
        }}
      >
        <Plus size={15} strokeWidth={1.8} />
        <span>New routine</span>
      </button>
    </div>
  );
}
