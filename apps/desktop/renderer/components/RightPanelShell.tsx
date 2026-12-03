import { useState } from 'react';
import { X } from 'lucide-react';
import type { Bot } from '@sanctum/contracts';
import type { ThemeMode } from '../types.js';
import { BotAvatar } from './BotAvatar.js';

interface RightPanelShellProps {
  readonly bot: Bot | null;
  readonly theme: ThemeMode;
  readonly open: boolean;
  readonly onClose: () => void;
}

type PanelTab = 'overview' | 'computer' | 'settings';

export function RightPanelShell({ bot, theme, open, onClose }: RightPanelShellProps) {
  const [tab, setTab] = useState<PanelTab>('overview');

  if (!open || !bot) {
    return <aside className="bot-panel" aria-hidden="true" />;
  }

  return (
    <aside className="bot-panel" aria-label={`${bot.name} details`} data-testid="right-panel">
      <div className="panel-top">
        <button
          type="button"
          className="icon-circle"
          aria-label="Close bot panel"
          onClick={onClose}
        >
          <X size={16} strokeWidth={1.6} />
        </button>
      </div>

      <div className="panel-body">
        <div className="panel-hero">
          <BotAvatar bot={bot} theme={theme} size={48} />
          <div className="panel-bot-name">{bot.name}</div>
          {bot.job && <div className="panel-bot-job">{bot.job}</div>}
        </div>

        <div className="panel-tabs" role="tablist" aria-label="Bot sections">
          {(['overview', 'computer', 'settings'] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={tab === t}
              className={`panel-tab ${tab === t ? 'active' : ''}`}
              onClick={() => setTab(t)}
            >
              {t === 'overview' ? 'Overview' : t === 'computer' ? 'Computer' : 'Settings'}
            </button>
          ))}
        </div>

        {tab === 'overview' && (
          <div className="panel-card">
            <div className="panel-row">
              <div>
                <div className="row-title">Model</div>
                <div className="row-sub">{bot.modelId}</div>
              </div>
            </div>
            <div className="panel-row">
              <div>
                <div className="row-title">Before it acts</div>
                <div className="row-sub">
                  {bot.autonomyLevel === 'ask_first'
                    ? 'Ask before acting'
                    : bot.autonomyLevel === 'auto_read_only'
                      ? 'Auto read-only'
                      : bot.autonomyLevel === 'auto_safe'
                        ? 'Auto safe actions'
                        : 'Full access'}
                </div>
              </div>
            </div>
            <div className="panel-row">
              <div>
                <div className="row-title">Routines, Memory &amp; Usage</div>
                <div className="row-sub">Full controls arrive in T-09.</div>
              </div>
            </div>
          </div>
        )}

        {tab === 'computer' && (
          <div className="panel-card">
            <div className="panel-row">
              <div>
                <div className="row-title">{bot.name}&apos;s computer</div>
                <div className="row-sub">
                  Starts automatically when needed. Live view &amp; Take Control wired in T-09.
                </div>
              </div>
            </div>
          </div>
        )}

        {tab === 'settings' && (
          <div className="panel-card">
            <div className="panel-row">
              <div>
                <div className="row-title">Instructions</div>
                <div className="row-sub">{bot.instructions || 'Default instructions'}</div>
              </div>
            </div>
            <div className="panel-row">
              <div>
                <div className="row-title">Send in my name</div>
                <div className="row-sub">{bot.allowSendAsUser ? 'Allowed' : 'Always ask'}</div>
              </div>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
