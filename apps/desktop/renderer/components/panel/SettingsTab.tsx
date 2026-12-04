import { ChevronRight } from 'lucide-react';
import type { Bot, BotSkill } from '@sanctum/contracts';
import { formatAutonomyLabel, type PanelDrillView } from './OverviewTab.js';

interface SettingsTabProps {
  readonly bot: Bot;
  readonly skills: ReadonlyArray<BotSkill>;
  readonly onDrill: (view: PanelDrillView) => void;
}

export function SettingsTab({ bot, skills, onDrill }: SettingsTabProps) {
  const enabledSkills = skills.filter((s) => s.enabled && s.skillId !== 'memory').length;

  return (
    <div className="panel-stack" data-testid="panel-settings">
      <div className="panel-card">
        <button
          type="button"
          className="panel-row clickable"
          data-testid="settings-instructions-row"
          onClick={() => onDrill('instructions')}
        >
          <div className="panel-row-main">
            <div className="row-title">Instructions</div>
            <div className="row-sub row-truncate">
              {bot.instructions.trim() || 'Default instructions'}
            </div>
          </div>
          <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
        </button>

        <button
          type="button"
          className="panel-row clickable"
          data-testid="settings-skills-row"
          onClick={() => onDrill('skills')}
        >
          <div className="panel-row-main">
            <div className="row-title">Skills</div>
            <div className="row-sub">
              {enabledSkills > 0 ? `${enabledSkills} enabled` : 'RAG, OCR, Speech-to-Text, Plan Mode'}
            </div>
          </div>
          <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
        </button>

        <button
          type="button"
          className="panel-row clickable"
          data-testid="settings-model-row"
          onClick={() => onDrill('model')}
        >
          <div className="panel-row-main">
            <div className="row-title">Model</div>
            <div className="row-sub">{bot.modelId}</div>
          </div>
          <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
        </button>

        <button
          type="button"
          className="panel-row clickable"
          data-testid="settings-permissions-row"
          onClick={() => onDrill('permissions')}
        >
          <div className="panel-row-main">
            <div className="row-title">Permissions</div>
            <div className="row-sub">
              {formatAutonomyLabel(bot.autonomyLevel)}
              {bot.allowSendAsUser ? ' · Can send as you' : ''}
            </div>
          </div>
          <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
        </button>
      </div>
    </div>
  );
}
