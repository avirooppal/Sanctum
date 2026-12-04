import { useRef } from 'react';
import { Moon, Pencil, Plus, Plug, Search, Settings, Square, Sun } from 'lucide-react';
import type { Bot } from '@sanctum/contracts';
import logoUrl from '../assets/logo.jpg';
import type { SettingsTabId, ThemeMode } from '../types.js';
import { BotAvatar } from './BotAvatar.js';

interface ContactSidebarProps {
  readonly bots: readonly Bot[];
  readonly selectedBotId: string | null;
  readonly botPreviews: Readonly<Record<string, string>>;
  readonly theme: ThemeMode;
  readonly searchOpen: boolean;
  readonly searchQuery: string;
  readonly hasActiveRuns: boolean;
  readonly onToggleSearch: () => void;
  readonly onSearchChange: (value: string) => void;
  readonly onSelectBot: (botId: string) => void;
  readonly onOpenCreateBot: () => void;
  readonly onEditBot: (bot: Bot) => void;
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
  selectedBotId,
  botPreviews,
  theme,
  searchOpen,
  searchQuery,
  hasActiveRuns,
  onToggleSearch,
  onSearchChange,
  onSelectBot,
  onOpenCreateBot,
  onEditBot,
  onOpenSettings,
  onToggleTheme,
  onGlobalStop,
}: ContactSidebarProps) {
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const visibleBots = normalizedQuery
    ? bots.filter(
        (b) =>
          b.name.toLowerCase().includes(normalizedQuery) ||
          b.job.toLowerCase().includes(normalizedQuery),
      )
    : bots;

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
            aria-label="Search bots"
            title="Search bots (Ctrl+K)"
            onClick={() => {
              onToggleSearch();
              window.setTimeout(() => searchInputRef.current?.focus(), 0);
            }}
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

      {searchOpen && (
        <div className="sidebar-search-wrap">
          <input
            ref={searchInputRef}
            type="search"
            className="sidebar-search"
            placeholder="Find a bot..."
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            aria-label="Filter bots"
          />
        </div>
      )}

      <div className="sidebar-list" role="listbox" aria-label="Your bots">
        <div className="group-label">Bots</div>
        {visibleBots.length === 0 ? (
          <div className="empty-state" style={{ padding: '20px 10px' }}>
            <div className="empty-state-sub">
              {bots.length === 0 ? 'No bots yet. Create your first bot.' : 'No matching bots.'}
            </div>
          </div>
        ) : (
          visibleBots.map((bot) => {
            const isSelected = bot.id === selectedBotId;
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
                    <div className="contact-name">{bot.name}</div>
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
                <button
                  type="button"
                  className="icon-mini contact-edit-btn"
                  data-testid={`edit-bot-btn-${bot.id}`}
                  aria-label={`Edit ${bot.name}`}
                  title={`Edit ${bot.name}`}
                  onClick={() => onEditBot(bot)}
                >
                  <Pencil size={13} strokeWidth={1.7} />
                </button>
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
          aria-label="Stop all bots (Ctrl+Alt+S)"
          title="Stop all bots (Ctrl+Alt+S)"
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
          onClick={() => onOpenSettings('apps')}
        >
          <Settings size={16} strokeWidth={1.6} />
        </button>

        <button
          type="button"
          className="footer-pill"
          data-testid="connect-apps-btn"
          title="Connect apps & MCP servers"
          onClick={() => onOpenSettings('apps')}
        >
          <span>Connect apps</span>
          <Plug size={15} strokeWidth={1.6} />
        </button>
      </div>
    </aside>
  );
}
