import { Crown, Moon, Pencil, Plus, Search, Settings, Square, Sun, Trash2, Users } from 'lucide-react';
import type { Bot, RoomSummary } from '@sanctum/contracts';
import logoUrl from '../assets/logo.jpg';
import type { SettingsTabId, ThemeMode } from '../types.js';
import { BotAvatar } from './BotAvatar.js';
import { RoleBadge } from './RoleBadge.js';

interface ContactSidebarProps {
  readonly bots: readonly Bot[];
  readonly rooms?: readonly RoomSummary[];
  readonly selectedBotId: string | null;
  readonly selectedRoomId?: string | null;
  readonly botPreviews: Readonly<Record<string, string>>;
  readonly theme: ThemeMode;
  readonly hasActiveRuns: boolean;
  readonly onOpenSearch: () => void;
  readonly onSelectBot: (botId: string) => void;
  readonly onSelectRoom?: (roomId: string) => void;
  readonly onOpenCreateBot: () => void;
  readonly onOpenCreateRoom?: () => void;
  readonly onEditBot: (bot: Bot) => void;
  readonly onEditRoom?: (room: RoomSummary) => void;
  readonly onDeleteRoom?: (room: RoomSummary) => void;
  readonly onRequestDeleteBot: (bot: Bot) => void;
  readonly onOpenSettings: (tab: SettingsTabId) => void;
  readonly onToggleTheme: () => void;
  readonly onGlobalStop: () => void;
}

function getPreviewLine(bot: Bot, lastPreview?: string): string {
  if (bot.status === 'needs_you') {
    return lastPreview ? `Waiting for you: ${lastPreview}` : 'Waiting for you';
  }
  if (bot.status === 'working') {
    return 'Working...';
  }
  if (bot.status === 'failed') {
    return lastPreview || 'Something went wrong';
  }
  if (bot.status === 'offline') {
    return 'Offline';
  }
  return lastPreview || bot.job || 'Ready to help';
}

export function ContactSidebar({
  bots,
  rooms = [],
  selectedBotId,
  selectedRoomId = null,
  botPreviews,
  theme,
  hasActiveRuns,
  onOpenSearch,
  onSelectBot,
  onSelectRoom,
  onOpenCreateBot,
  onOpenCreateRoom,
  onEditBot,
  onEditRoom,
  onDeleteRoom,
  onRequestDeleteBot,
  onOpenSettings,
  onToggleTheme,
  onGlobalStop,
}: ContactSidebarProps) {
  return (
    <aside className="sidebar" aria-label="Bot contacts">
      <div className="sidebar-top" data-testid="sidebar-top">
        <div className="sidebar-brand" data-testid="sidebar-brand">
          <img src={logoUrl} alt="Sanctum" className="sidebar-brand-logo" />
          <span className="sidebar-brand-title">Sanctum</span>
        </div>
        <div className="sidebar-top-actions">
          <button
            type="button"
            className="icon-circle"
            data-testid="sidebar-search-btn"
            aria-label="Search chats and messages"
            title="Search all chats (Ctrl+K)"
            onClick={onOpenSearch}
          >
            <Search size={16} strokeWidth={1.6} />
          </button>
          <button
            type="button"
            className="icon-circle"
            data-testid="new-bot-btn"
            aria-label="New bot"
            title="Create new bot"
            onClick={onOpenCreateBot}
          >
            <Plus size={16} strokeWidth={1.6} />
          </button>
        </div>
      </div>

      <div className="sidebar-list" role="listbox" aria-label="Your bots">
        <div className="group-label">Bots</div>
        {bots.length === 0 ? (
          <div className="sidebar-empty-hint">No bots yet. Create your first bot.</div>
        ) : (
          [...bots]
            .sort((a, b) => {
              const aChief = a.isChiefOfStaff ? 1 : 0;
              const bChief = b.isChiefOfStaff ? 1 : 0;
              return bChief - aChief;
            })
            .map((bot) => {
            const isSelected = !selectedRoomId && bot.id === selectedBotId;
            const statusClass =
              bot.status === 'needs_you'
                ? 'needs-you'
                : bot.status === 'failed'
                  ? 'failed'
                  : bot.status === 'offline'
                    ? 'offline'
                    : '';
            return (
              <div key={bot.id} className="contact-row-wrap">
                <button
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  data-testid={`contact-row-${bot.id}`}
                  data-bot-name={bot.name}
                  data-bot-status={bot.status}
                  className={`contact-row ${isSelected ? 'active' : ''} ${statusClass}`.trim()}
                  onClick={() => onSelectBot(bot.id)}
                >
                  <BotAvatar bot={bot} theme={theme} size={32} />
                  <div className="contact-meta">
                    <div className="contact-name-row">
                      <span className="contact-name">{bot.name}</span>
                      <RoleBadge roleId={bot.roleId} />
                      {bot.isChiefOfStaff && (
                        <span
                          className="chief-badge"
                          data-testid="chief-badge"
                          title="Chief of staff"
                        >
                          <Crown size={11} strokeWidth={1.8} aria-hidden="true" />
                          <span>Chief</span>
                        </span>
                      )}
                    </div>
                    <div className="contact-preview">
                      {getPreviewLine(bot, botPreviews[bot.id])}
                    </div>
                  </div>
                  {bot.status === 'needs_you' && (
                    <span className="status-dot amber" title="Waiting for you" />
                  )}
                  {bot.status === 'working' && (
                    <span className="status-dot working" title="Working" />
                  )}
                  {bot.status === 'failed' && (
                    <span className="status-badge-fail" title="Failed">
                      !
                    </span>
                  )}
                </button>
                <div className="contact-row-actions">
                  <button
                    type="button"
                    className="icon-mini contact-action-btn"
                    data-testid={`edit-bot-btn-${bot.id}`}
                    aria-label={`Edit ${bot.name}`}
                    title={`Edit ${bot.name}`}
                    onClick={() => onEditBot(bot)}
                  >
                    <Pencil size={13} strokeWidth={1.7} />
                  </button>
                  <button
                    type="button"
                    className="icon-mini icon-mini-danger contact-action-btn"
                    data-testid={`delete-bot-btn-${bot.id}`}
                    aria-label={`Delete ${bot.name}`}
                    title={`Delete ${bot.name}`}
                    onClick={() => onRequestDeleteBot(bot)}
                  >
                    <Trash2 size={13} strokeWidth={1.7} />
                  </button>
                </div>
              </div>
            );
          })
        )}

        <div className="sidebar-section-header">
          <div className="group-label">Rooms</div>
          {onOpenCreateRoom && (
            <button
              type="button"
              className="icon-mini"
              data-testid="new-room-btn"
              aria-label="New multi-bot room"
              title="New multi-bot room"
              disabled={bots.length < 2}
              onClick={onOpenCreateRoom}
            >
              <Plus size={13} strokeWidth={1.8} />
            </button>
          )}
        </div>

        {rooms.length === 0 ? (
          <div className="sidebar-empty-hint">
            {bots.length < 2
              ? 'Create 2+ bots to start a room.'
              : 'Put bots in a room to collaborate.'}
          </div>
        ) : (
          rooms.map((room) => {
            const isRoomSelected = selectedRoomId === room.id;
            return (
              <div key={room.id} className="contact-row-wrap">
                <button
                  type="button"
                  role="option"
                  aria-selected={isRoomSelected}
                  data-testid={`room-row-${room.id}`}
                  className={`contact-row ${isRoomSelected ? 'active' : ''}`.trim()}
                  onClick={() => onSelectRoom?.(room.id)}
                >
                  <span className="room-avatar-badge" aria-hidden="true">
                    <Users size={15} strokeWidth={1.8} />
                  </span>
                  <div className="contact-meta">
                    <div className="contact-name-row">
                      <span className="contact-name">{room.title}</span>
                      <span className="room-count-pill">{room.participantBotIds.length}</span>
                    </div>
                    <div className="contact-preview">
                      {room.lastMessagePreview || `${room.participantBotIds.length} bots`}
                    </div>
                  </div>
                </button>
                <div className="contact-row-actions">
                  {onEditRoom && (
                    <button
                      type="button"
                      className="icon-mini contact-action-btn"
                      aria-label={`Edit ${room.title}`}
                      onClick={() => onEditRoom(room)}
                    >
                      <Pencil size={13} strokeWidth={1.7} />
                    </button>
                  )}
                  {onDeleteRoom && (
                    <button
                      type="button"
                      className="icon-mini icon-mini-danger contact-action-btn"
                      aria-label={`Delete ${room.title}`}
                      onClick={() => onDeleteRoom(room)}
                    >
                      <Trash2 size={13} strokeWidth={1.7} />
                    </button>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      <div className="sidebar-footer">
        <button
          type="button"
          className="icon-circle"
          data-testid="theme-toggle"
          aria-label={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'}
          title={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'}
          onClick={onToggleTheme}
        >
          {theme === 'light' ? (
            <Moon size={16} strokeWidth={1.6} />
          ) : (
            <Sun size={16} strokeWidth={1.6} />
          )}
        </button>

        <button
          type="button"
          className={hasActiveRuns ? 'icon-circle icon-circle-danger' : 'icon-circle'}
          data-testid="global-stop-btn"
          aria-label="Stop all bots (Ctrl+. / Ctrl+Alt+S)"
          title="Stop all bots (Ctrl+. / Ctrl+Alt+S)"
          onClick={onGlobalStop}
          style={hasActiveRuns ? { background: 'var(--status-danger-bg)' } : undefined}
        >
          <Square size={14} strokeWidth={1.8} fill="currentColor" />
        </button>

        <button
          type="button"
          className="icon-circle"
          data-testid="open-settings-btn"
          aria-label="Open Settings"
          title="Settings"
          onClick={() => onOpenSettings('runtimes')}
        >
          <Settings size={16} strokeWidth={1.6} />
        </button>
      </div>
    </aside>
  );
}
