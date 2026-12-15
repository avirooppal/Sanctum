import { useState } from 'react';
import { ChevronRight, Copy, ShieldOff, Trash2 } from 'lucide-react';
import { getRoleProfile, type Bot, type BotMemory, type BotSkill, type Thread } from '@sanctum/contracts';
import { parseBotBackground } from '../../utils/chat-background.js';
import { formatRoleLabel, RoleBadge } from '../RoleBadge.js';
import { TOOL_SKILL_IDS } from './builtinTools.js';
import { formatAutonomyLabel, type PanelDrillView } from './OverviewTab.js';

interface SettingsTabProps {
  readonly bot: Bot;
  readonly memories: ReadonlyArray<BotMemory>;
  readonly skills: ReadonlyArray<BotSkill>;
  readonly threads: ReadonlyArray<Thread>;
  readonly onDrill: (view: PanelDrillView) => void;
  readonly onEditBot: (bot: Bot) => void;
  readonly onRemoveChiefOfStaff?: (bot: Bot) => Promise<void>;
  readonly onDuplicateBot: (bot: Bot) => Promise<void>;
  readonly onDeleteAllConversations: (bot: Bot) => Promise<void>;
  readonly onRequestDeleteBot: (bot: Bot) => void;
}

function getFolderBasename(folderPath: string | null | undefined): string {
  if (!folderPath) return 'Private';
  const normalized = folderPath.replace(/[\\/]+$/, '');
  const parts = normalized.split(/[\\/]/);
  return parts[parts.length - 1] || folderPath;
}

export function SettingsTab({
  bot,
  memories,
  skills,
  threads,
  onDrill,
  onEditBot,
  onRemoveChiefOfStaff,
  onDuplicateBot,
  onDeleteAllConversations,
  onRequestDeleteBot,
}: SettingsTabProps) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // Skills row counts added skills.sh skills only — built-in tools and
  // local-service toggles live under Tools and must not inflate this.
  const enabledSkillsCount = skills.filter(
    (s) => s.enabled && s.skillId !== 'memory' && !TOOL_SKILL_IDS.has(s.skillId),
  ).length;
  const activeSessionsCount = threads.filter(
    (t) => t.workspaceSlot !== null && t.workspaceSlot >= 1 && t.workspaceSlot <= 5,
  ).length;
  const botBg = parseBotBackground(bot.backgroundJson);
  const bgSummary = botBg && botBg.kind !== 'none' ? 'Custom' : 'Using global default';
  const instructionsSnippet = bot.instructions.trim()
    ? bot.instructions.trim().slice(0, 36) + (bot.instructions.trim().length > 36 ? '...' : '')
    : 'None';
  const folderLabel =
    bot.workingFolderMode === 'custom' && bot.workingFolderPath
      ? getFolderBasename(bot.workingFolderPath)
      : 'Private';
  const permissionsSummary = bot.isChiefOfStaff
    ? 'Chief of staff'
    : formatAutonomyLabel(bot.autonomyLevel);

  const handleDuplicate = async () => {
    setBusyAction('duplicate');
    setActionError(null);
    try {
      await onDuplicateBot(bot);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not duplicate bot.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmDeleteAll = async () => {
    setBusyAction('delete-all');
    setActionError(null);
    try {
      await onDeleteAllConversations(bot);
      setConfirmClearOpen(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not delete conversations.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRemoveChief = async () => {
    if (!onRemoveChiefOfStaff) return;
    setBusyAction('remove-chief');
    setActionError(null);
    try {
      await onRemoveChiefOfStaff(bot);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not remove chief of staff.');
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="panel-stack" data-testid="panel-settings">
      {/* Bio card */}
      <div className="bot-settings-bio" data-testid="settings-bot-bio">
        <div className="bot-settings-bio-head">
          <span className="bot-settings-bio-label">Bio</span>
          <RoleBadge roleId={bot.roleId} />
        </div>
        <div className="bot-settings-bio-text">
          {bot.job.trim() ||
            getRoleProfile(bot.roleId ?? 'custom')?.job ||
            'Personal desktop assistant'}
        </div>
      </div>

      {/* Group 1: This bot */}
      <div data-testid="settings-group-this-bot">
        <div className="panel-section-label">This bot</div>
        <div className="panel-card">
          <button
            type="button"
            className="panel-row clickable"
            data-testid="settings-name-role-row"
            onClick={() => onEditBot(bot)}
          >
            <div className="panel-row-main">
              <div className="row-title">Name and role</div>
            </div>
            <div className="row-trailing">
              <span className="row-sub row-truncate">{bot.name}</span>
              <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
            </div>
          </button>

          {bot.roleId && bot.roleId !== 'custom' && (
            <>
              <button
                type="button"
                className="panel-row clickable"
                data-testid="settings-role-settings-row"
                onClick={() => onDrill('role-settings')}
              >
                <div className="panel-row-main">
                  <div className="row-title">Role personality</div>
                </div>
                <div className="row-trailing">
                  <span className="row-sub">{formatRoleLabel(bot.roleId)}</span>
                  <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
                </div>
              </button>
              {bot.roleId !== 'assistant' && (
                <button
                  type="button"
                  className="panel-row clickable"
                  data-testid="settings-role-workspace-row"
                  onClick={() => onDrill('role-workspace')}
                >
                  <div className="panel-row-main">
                    <div className="row-title">
                      {bot.roleId === 'researcher'
                        ? 'Research reports'
                        : bot.roleId === 'inbox_helper'
                          ? 'Inbox digests & voice'
                          : 'Coding sessions & reviews'}
                    </div>
                  </div>
                  <div className="row-trailing">
                    <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
                  </div>
                </button>
              )}
            </>
          )}

          <button
            type="button"
            className="panel-row clickable"
            data-testid="settings-instructions-row"
            onClick={() => onDrill('instructions')}
          >
            <div className="panel-row-main">
              <div className="row-title">Instructions</div>
            </div>
            <div className="row-trailing">
              <span className="row-sub row-truncate">{instructionsSnippet}</span>
              <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
            </div>
          </button>

          <button
            type="button"
            className="panel-row clickable"
            data-testid="settings-memory-row"
            onClick={() => onDrill('memory')}
          >
            <div className="panel-row-main">
              <div className="row-title">What it remembers</div>
            </div>
            <div className="row-trailing">
              <span className="row-sub">
                {memories.length > 0
                  ? `${memories.length} ${memories.length === 1 ? 'note' : 'notes'}`
                  : 'Nothing yet'}
              </span>
              <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
            </div>
          </button>

          <button
            type="button"
            className="panel-row clickable"
            data-testid="settings-skills-row"
            onClick={() => onDrill('skills')}
          >
            <div className="panel-row-main">
              <div className="row-title">Skills</div>
            </div>
            <div className="row-trailing">
              <span className="row-sub">
                {enabledSkillsCount > 0 ? `${enabledSkillsCount} enabled` : 'None'}
              </span>
              <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
            </div>
          </button>

          <button
            type="button"
            className="panel-row clickable"
            data-testid="settings-sessions-row"
            onClick={() => onDrill('sessions')}
          >
            <div className="panel-row-main">
              <div className="row-title">Sessions</div>
            </div>
            <div className="row-trailing">
              <span className="row-sub">{activeSessionsCount} active</span>
              <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
            </div>
          </button>

          <button
            type="button"
            className="panel-row clickable"
            data-testid="settings-background-row"
            onClick={() => onDrill('background')}
          >
            <div className="panel-row-main">
              <div className="row-title">Chat background</div>
            </div>
            <div className="row-trailing">
              <span className="row-sub">{bgSummary}</span>
              <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
            </div>
          </button>

          <button
            type="button"
            className="panel-row clickable"
            data-testid="settings-voice-row"
            onClick={() => onDrill('voice')}
          >
            <div className="panel-row-main">
              <div className="row-title">Voice</div>
            </div>
            <div className="row-trailing">
              <span className="row-sub">
                {bot.voiceEnabled
                  ? bot.voiceProvider === 'local_tts'
                    ? 'Local TTS'
                    : 'Browser speech'
                  : 'Off'}
              </span>
              <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
            </div>
          </button>
        </div>
      </div>

      {/* Group 2: Access */}
      <div data-testid="settings-group-access">
        <div className="panel-section-label">Access</div>
        <div className="panel-card">
          <button
            type="button"
            className="panel-row clickable"
            data-testid="settings-tools-row"
            onClick={() => onDrill('tools')}
          >
            <div className="panel-row-main">
              <div className="row-title">Tools</div>
            </div>
            <div className="row-trailing">
              <span className="row-sub">Apps &amp; MCP</span>
              <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
            </div>
          </button>

          <button
            type="button"
            className="panel-row clickable"
            data-testid="settings-permissions-row"
            onClick={() => onDrill('permissions')}
          >
            <div className="panel-row-main">
              <div className="row-title">Permissions</div>
            </div>
            <div className="row-trailing">
              <span className="row-sub">{permissionsSummary}</span>
              <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
            </div>
          </button>

          <button
            type="button"
            className="panel-row clickable"
            data-testid="settings-working-folder-row"
            onClick={() => onDrill('working-folder')}
          >
            <div className="panel-row-main">
              <div className="row-title">Working folder</div>
            </div>
            <div className="row-trailing">
              <span className="row-sub row-truncate">{folderLabel}</span>
              <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
            </div>
          </button>

          <button
            type="button"
            className="panel-row clickable"
            data-testid="settings-backup-model-row"
            onClick={() => onDrill('backup-model')}
          >
            <div className="panel-row-main">
              <div className="row-title">Backup model</div>
            </div>
            <div className="row-trailing">
              <span className="row-sub row-truncate">{bot.backupModelId || 'Off'}</span>
              <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
            </div>
          </button>
        </div>
      </div>

      {/* Group 3: Actions */}
      <div data-testid="settings-group-actions">
        <div className="panel-section-label">Actions</div>
        <div className="panel-card">
          {bot.isChiefOfStaff && (
            <button
              type="button"
              className="panel-row clickable"
              data-testid="settings-remove-chief-row"
              disabled={busyAction !== null}
              onClick={() => void handleRemoveChief()}
            >
              <div className="panel-row-main">
                <div className="row-title">Remove chief of staff</div>
                <div className="row-sub">Return {bot.name} to a regular bot</div>
              </div>
              <ShieldOff size={15} strokeWidth={1.7} className="row-chevron" />
            </button>
          )}

          <button
            type="button"
            className="panel-row clickable"
            data-testid="settings-duplicate-bot-row"
            disabled={busyAction !== null}
            onClick={() => void handleDuplicate()}
          >
            <div className="panel-row-main">
              <div className="row-title">
                {busyAction === 'duplicate' ? 'Duplicating...' : 'Duplicate bot'}
              </div>
              <div className="row-sub">Copy settings and instructions to a new bot</div>
            </div>
            <Copy size={15} strokeWidth={1.7} className="row-chevron" />
          </button>

          <button
            type="button"
            className="panel-row clickable panel-row-danger"
            data-testid="settings-delete-all-conversations-row"
            disabled={busyAction !== null}
            onClick={() => setConfirmClearOpen(true)}
          >
            <div className="panel-row-main">
              <div className="row-title row-title-danger">Delete all conversations</div>
              <div className="row-sub">
                {threads.length === 0
                  ? 'No conversations to delete'
                  : `Remove all ${threads.length} ${threads.length === 1 ? 'chat' : 'chats'} for ${bot.name}`}
              </div>
            </div>
            <Trash2 size={15} strokeWidth={1.7} className="row-title-danger" />
          </button>

          <button
            type="button"
            className="panel-row clickable panel-row-danger"
            data-testid="panel-delete-bot-btn"
            disabled={busyAction !== null}
            onClick={() => onRequestDeleteBot(bot)}
          >
            <div className="panel-row-main">
              <div className="row-title row-title-danger">Delete bot</div>
              <div className="row-sub">Permanently remove {bot.name}, its chats, and memories</div>
            </div>
            <Trash2 size={15} strokeWidth={1.7} className="row-title-danger" />
          </button>
        </div>
      </div>

      {actionError && (
        <div className="panel-error-inline" role="alert">
          {actionError}
        </div>
      )}

      {confirmClearOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="confirm-clear-chats-title"
          data-testid="confirm-delete-all-conversations-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget && busyAction === null) {
              setConfirmClearOpen(false);
            }
          }}
        >
          <div className="modal-card">
            <div className="modal-header">
              <h2 id="confirm-clear-chats-title" className="modal-title">
                Delete all conversations?
              </h2>
            </div>
            <p className="row-sub" style={{ margin: '0 0 16px' }}>
              This will permanently delete{' '}
              <strong>
                {threads.length} {threads.length === 1 ? 'conversation' : 'conversations'}
              </strong>{' '}
              for {bot.name}. Memories and bot settings will be kept.
            </p>
            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busyAction !== null}
                onClick={() => setConfirmClearOpen(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger"
                data-testid="confirm-delete-all-conversations-btn"
                disabled={busyAction !== null}
                onClick={() => void handleConfirmDeleteAll()}
              >
                {busyAction === 'delete-all' ? 'Deleting...' : 'Delete all'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
