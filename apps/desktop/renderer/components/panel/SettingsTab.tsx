import { ChevronRight, Trash2 } from 'lucide-react';
import type { Bot, BotSkill, SuperpowerStatus } from '@sanctum/contracts';
import { describeBackground, parseBotBackground } from '../../utils/chat-background.js';
import { formatSuperpowersSummary } from '../SuperpowersList.js';
import { formatAutonomyLabel, type PanelDrillView } from './OverviewTab.js';

interface SettingsTabProps {
  readonly bot: Bot;
  readonly skills: ReadonlyArray<BotSkill>;
  readonly superpowers: ReadonlyArray<SuperpowerStatus>;
  readonly onDrill: (view: PanelDrillView) => void;
  readonly onRequestDeleteBot: (bot: Bot) => void;
}

export function SettingsTab({
  bot,
  skills,
  superpowers,
  onDrill,
  onRequestDeleteBot,
}: SettingsTabProps) {
  const enabledSkills = skills.filter((s) => s.enabled && s.skillId !== 'memory').length;
  const botBg = parseBotBackground(bot.backgroundJson);

  return (
    <div className="panel-stack" data-testid="panel-settings">
      <div className="panel-card">
        <button
          type="button"
          className="panel-row clickable"
          data-testid="settings-superpowers-row"
          onClick={() => onDrill('superpowers')}
        >
          <div className="panel-row-main">
            <div className="row-title">Superpowers</div>
            <div className="row-sub">{formatSuperpowersSummary(superpowers)}</div>
          </div>
          <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
        </button>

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

        <button
          type="button"
          className="panel-row clickable"
          data-testid="settings-background-row"
          onClick={() => onDrill('background')}
        >
          <div className="panel-row-main">
            <div className="row-title">Chat background</div>
            <div className="row-sub">{describeBackground(botBg)}</div>
          </div>
          <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
        </button>
      </div>

      <div className="panel-card">
        <button
          type="button"
          className="panel-row clickable panel-row-danger"
          data-testid="panel-delete-bot-btn"
          onClick={() => onRequestDeleteBot(bot)}
        >
          <div className="panel-row-main">
            <div className="row-title row-title-danger">Delete bot...</div>
            <div className="row-sub">Permanently remove {bot.name}, its chats, and memories</div>
          </div>
          <Trash2 size={15} strokeWidth={1.7} className="row-title-danger" />
        </button>
      </div>
    </div>
  );
}
