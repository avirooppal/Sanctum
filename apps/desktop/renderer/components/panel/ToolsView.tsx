import { useState } from 'react';
import type { BotIntegration, Integration } from '@sanctum/contracts';
import { PanelSwitch } from './PanelSwitch.js';

interface ToolsViewProps {
  readonly botName: string;
  readonly integrations: ReadonlyArray<Integration>;
  readonly botIntegrations: ReadonlyArray<BotIntegration>;
  readonly onToggleIntegration: (integrationId: string, enabled: boolean) => Promise<void>;
}

export function ToolsView({
  botName,
  integrations,
  botIntegrations,
  onToggleIntegration,
}: ToolsViewProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const isIntegrationEnabled = (integrationId: string): boolean => {
    return botIntegrations.some((bi) => bi.integrationId === integrationId);
  };

  const handleToggle = async (integrationId: string, next: boolean) => {
    setBusyId(integrationId);
    setError(null);
    try {
      await onToggleIntegration(integrationId, next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update tool access.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="panel-stack" data-testid="panel-tools">
      <div>
        <div className="panel-section-label">Connected apps &amp; MCP</div>
        <div className="panel-card" data-testid="tools-integrations-card">
          {integrations.length === 0 ? (
            <div className="panel-row">
              <div className="row-sub">
                No external apps or MCP servers connected yet. Built-in tools are always ready
                automatically; connect apps in Settings.
              </div>
            </div>
          ) : (
            integrations.map((integration) => {
              const enabled = isIntegrationEnabled(integration.id);
              return (
                <div
                  key={integration.id}
                  className="panel-row"
                  data-testid={`tool-integration-${integration.id}`}
                >
                  <div className="panel-row-main">
                    <div className="row-title">{integration.name}</div>
                    <div className="row-sub">
                      {integration.kind === 'builtin_app' ? integration.provider : 'MCP server'}
                    </div>
                  </div>
                  <PanelSwitch
                    checked={enabled}
                    ariaLabel={`Allow ${botName} to use ${integration.name}`}
                    testId={`tool-integration-toggle-${integration.id}`}
                    disabled={busyId === integration.id || !integration.enabled}
                    onChange={(next) => void handleToggle(integration.id, next)}
                  />
                </div>
              );
            })
          )}
        </div>
      </div>

      {error && (
        <div className="panel-error-inline" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
