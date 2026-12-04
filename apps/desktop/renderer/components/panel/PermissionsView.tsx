import { useState } from 'react';
import { Check, ShieldCheck } from 'lucide-react';
import type { AutonomyLevel, Bot } from '@sanctum/contracts';
import { PanelSwitch } from './PanelSwitch.js';

interface PermissionsViewProps {
  readonly bot: Bot;
  readonly onUpdatePermissions: (patch: {
    autonomyLevel?: AutonomyLevel;
    allowSendAsUser?: boolean;
  }) => Promise<void>;
}

const AUTONOMY_OPTIONS: ReadonlyArray<{
  readonly value: AutonomyLevel;
  readonly title: string;
  readonly desc: string;
}> = [
  {
    value: 'ask_first',
    title: 'Ask before acting',
    desc: 'Checks with you before reading files, browsing, or running tools.',
  },
  {
    value: 'auto_read_only',
    title: 'Auto read-only',
    desc: 'Reads and searches freely; asks before changing anything.',
  },
  {
    value: 'auto_safe',
    title: 'Auto safe actions',
    desc: 'Runs safe local steps automatically; asks before external actions.',
  },
  {
    value: 'full_access',
    title: 'Full access',
    desc: 'Acts autonomously within built-in safety limits.',
  },
];

export function PermissionsView({ bot, onUpdatePermissions }: PermissionsViewProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSelectAutonomy = async (level: AutonomyLevel) => {
    if (level === bot.autonomyLevel || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onUpdatePermissions({ autonomyLevel: level });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update permission level.');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleSend = async (next: boolean) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onUpdatePermissions({ allowSendAsUser: next });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update sending permission.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel-stack" data-testid="panel-permissions">
      <div>
        <div className="panel-section-label">Before it acts</div>
        <div className="panel-card" role="radiogroup" aria-label="Approval level">
          {AUTONOMY_OPTIONS.map((opt) => {
            const selected = bot.autonomyLevel === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={busy}
                data-testid={`autonomy-option-${opt.value}`}
                className={`panel-row clickable ${selected ? 'selected-row' : ''}`}
                onClick={() => void handleSelectAutonomy(opt.value)}
              >
                <div className="panel-row-main">
                  <div className="row-title">{opt.title}</div>
                  <div className="row-sub">{opt.desc}</div>
                </div>
                <span className={`radio-check ${selected ? 'on' : ''}`} aria-hidden="true">
                  {selected && <Check size={12} strokeWidth={2.5} />}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <div>
        <div className="panel-section-label">Sending on your behalf</div>
        <div className="panel-card">
          <div className="panel-row">
            <div>
              <div className="row-title">Send in my name</div>
              <div className="row-sub">
                Emails, messages, or posts without asking each time.
              </div>
            </div>
            <PanelSwitch
              checked={bot.allowSendAsUser}
              ariaLabel="Send in my name"
              testId="send-as-user-toggle"
              disabled={busy}
              onChange={(next) => void handleToggleSend(next)}
            />
          </div>
        </div>
      </div>

      {error && (
        <div className="panel-error-inline" role="alert">
          {error}
        </div>
      )}

      <div className="panel-reassurance">
        <ShieldCheck size={15} strokeWidth={1.7} />
        <span>
          Sign-ins, purchases, destructive deletes, and actions after reading untrusted web content
          always ask first.
        </span>
      </div>
    </div>
  );
}
