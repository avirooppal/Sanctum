import { useState } from 'react';
import { Archive, Bot as BotIcon, Brain, Cpu, Download, Image, KeyRound, Plug, Shield, X } from 'lucide-react';
import type { Bot, ChatBackground, ProviderId } from '@sanctum/contracts';
import type { SettingsTabId, ThemeMode } from '../types.js';
import { BackgroundSettingsPanel } from './BackgroundSettingsPanel.js';
import { BackupTab } from './settings/BackupTab.js';
import { BotsDefaultsTab } from './settings/BotsDefaultsTab.js';
import { ConnectAppsTab } from './settings/ConnectAppsTab.js';
import { LocalRuntimesTab } from './settings/LocalRuntimesTab.js';
import { MemoryStackTab } from './settings/MemoryStackTab.js';
import { MoveInTab } from './settings/MoveInTab.js';
import { PrivacyUpdatesTab } from './settings/PrivacyUpdatesTab.js';
import { SecretsTab } from './settings/SecretsTab.js';

interface SettingsModalProps {
  readonly initialTab: SettingsTabId;
  readonly theme: ThemeMode;
  readonly bots: readonly Bot[];
  readonly offlineMode: boolean;
  readonly defaultProviderId: ProviderId;
  readonly defaultModelId: string;
  readonly globalBackground: ChatBackground;
  readonly resolvedImageUrls: Readonly<Record<string, string>>;
  readonly onEnsureImageUrl: (filename: string) => void;
  readonly onUpdateGlobalBackground: (next: ChatBackground) => Promise<void>;
  readonly onClose: () => void;
  readonly onOfflineModeChanged: (enabled: boolean) => void;
  readonly onBotCreated: (bot: Bot) => void;
  readonly onOpenOnboarding: () => void;
  readonly onDataErased?: () => void;
}

const NAV_ITEMS: ReadonlyArray<{
  readonly id: SettingsTabId;
  readonly label: string;
  readonly title: string;
  readonly icon: typeof Plug;
}> = [
  { id: 'runtimes', label: 'Runtimes & Remote', title: 'Runtimes & Remote', icon: Cpu },
  { id: 'apps', label: 'Connect apps', title: 'Connect apps & MCP', icon: Plug },
  { id: 'bots', label: 'Bots', title: 'Defaults for new bots', icon: BotIcon },
  { id: 'memory', label: 'Memory stack', title: 'Memory stack', icon: Brain },
  { id: 'appearance', label: 'Chat background', title: 'Chat background', icon: Image },
  { id: 'secrets', label: 'Secrets Vault', title: 'Secrets Vault', icon: KeyRound },
  { id: 'move_in', label: 'Move In', title: 'Move in from ChatGPT or Claude', icon: Download },
  { id: 'backup', label: 'Backup & Restore', title: 'Backup & Restore', icon: Archive },
  { id: 'privacy', label: 'Privacy & Updates', title: 'Privacy & Updates', icon: Shield },
];

export function SettingsModal({
  initialTab,
  theme,
  bots,
  offlineMode,
  defaultProviderId,
  defaultModelId,
  globalBackground,
  resolvedImageUrls,
  onEnsureImageUrl,
  onUpdateGlobalBackground,
  onClose,
  onOfflineModeChanged,
  onBotCreated,
  onOpenOnboarding,
  onDataErased,
}: SettingsModalProps) {
  const [activeTab, setActiveTab] = useState<SettingsTabId>(initialTab);
  const currentMeta = NAV_ITEMS.find((n) => n.id === activeTab) ?? NAV_ITEMS[0]!;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-modal-title"
      data-testid="settings-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="settings-sheet">
        <nav className="settings-rail" aria-label="Settings sections">
          <div className="settings-rail-title">Settings</div>
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = item.id === activeTab;
            return (
              <button
                key={item.id}
                type="button"
                className={`settings-nav-item ${isActive ? 'active' : ''}`}
                aria-current={isActive ? 'page' : undefined}
                data-testid={`settings-nav-${item.id}`}
                onClick={() => setActiveTab(item.id)}
              >
                <Icon size={16} strokeWidth={1.6} />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <section className="settings-main" aria-label={currentMeta.title}>
          <header className="settings-main-header">
            <h2 id="settings-modal-title" className="settings-main-title">
              {currentMeta.title}
            </h2>
            <button
              type="button"
              className="icon-circle"
              aria-label="Close settings"
              data-testid="settings-close-btn"
              onClick={onClose}
            >
              <X size={16} strokeWidth={1.6} />
            </button>
          </header>

          <div className="settings-main-body">
            {(activeTab === 'runtimes' || activeTab === 'remote') && <LocalRuntimesTab />}
            {activeTab === 'apps' && <ConnectAppsTab bots={bots} />}
            {activeTab === 'bots' && <BotsDefaultsTab />}
            {activeTab === 'memory' && <MemoryStackTab bots={bots} onBotUpdated={onBotCreated} />}
            {activeTab === 'appearance' && (
              <BackgroundSettingsPanel
                mode="global"
                theme={theme}
                value={globalBackground}
                globalBackground={globalBackground}
                resolvedImageUrls={resolvedImageUrls}
                onEnsureImageUrl={onEnsureImageUrl}
                onChange={async (next) => {
                  if (next) await onUpdateGlobalBackground(next);
                }}
              />
            )}
            {activeTab === 'secrets' && <SecretsTab bots={bots} />}
            {activeTab === 'move_in' && (
              <MoveInTab
                defaultProviderId={defaultProviderId}
                defaultModelId={defaultModelId}
                onBotImported={onBotCreated}
              />
            )}
            {activeTab === 'backup' && <BackupTab />}
            {activeTab === 'privacy' && (
              <PrivacyUpdatesTab
                offlineMode={offlineMode}
                defaultProviderId={defaultProviderId}
                defaultModelId={defaultModelId}
                onOfflineModeChanged={onOfflineModeChanged}
                onBotMigrated={onBotCreated}
                onOpenOnboarding={() => {
                  onClose();
                  onOpenOnboarding();
                }}
                onDataErased={() => {
                  onClose();
                  onDataErased?.();
                }}
              />
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
