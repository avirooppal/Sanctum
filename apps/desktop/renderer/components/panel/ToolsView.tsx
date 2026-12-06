import { useState } from 'react';
import type {
  BotIntegration,
  CompanionName,
  CompanionStatus,
  Integration,
} from '@sanctum/contracts';
import { PanelSwitch } from './PanelSwitch.js';

interface ToolsViewProps {
  readonly botName: string;
  readonly integrations: ReadonlyArray<Integration>;
  readonly botIntegrations: ReadonlyArray<BotIntegration>;
  readonly companions: ReadonlyArray<CompanionStatus>;
  readonly onToggleIntegration: (integrationId: string, enabled: boolean) => Promise<void>;
  readonly onStartCompanion: (name: CompanionName) => Promise<void>;
}

interface LocalServiceRow {
  readonly id: string;
  readonly label: string;
  readonly companionName: CompanionName;
  readonly readyText: string;
  readonly fixHint: string;
}

const LOCAL_SERVICES: ReadonlyArray<LocalServiceRow> = [
  {
    id: 'web_search',
    label: 'Web search',
    companionName: 'searxng',
    readyText: 'Local SearXNG is running.',
    fixHint: 'Start local SearXNG to search the web privately.',
  },
  {
    id: 'web_reading',
    label: 'Web reading',
    companionName: 'firecrawl',
    readyText: 'Local Firecrawl is running.',
    fixHint: 'Start local Firecrawl to read web pages cleanly.',
  },
  {
    id: 'sandbox',
    label: 'Sandbox',
    companionName: 'docker',
    readyText: 'Local container runtime is ready.',
    fixHint: 'Start Docker Desktop or Podman to run commands in a sandbox.',
  },
];

export function ToolsView({
  botName,
  integrations,
  botIntegrations,
  companions,
  onToggleIntegration,
  onStartCompanion,
}: ToolsViewProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [startingCompanion, setStartingCompanion] = useState<CompanionName | null>(null);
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

  const handleStart = async (name: CompanionName) => {
    setStartingCompanion(name);
    setError(null);
    try {
      await onStartCompanion(name);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start local service.');
    } finally {
      setStartingCompanion(null);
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
                No apps or MCP servers connected yet. Add them in Global Settings.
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

      <div>
        <div className="panel-section-label">Local services</div>
        <div className="panel-card" data-testid="tools-local-services-card">
          {LOCAL_SERVICES.map((service) => {
            const statusObj = companions.find((c) => c.name === service.companionName);
            const isReady = statusObj?.status === 'running';
            const isStarting =
              statusObj?.status === 'starting' || startingCompanion === service.companionName;
            const detail = isReady
              ? service.readyText
              : statusObj?.detail || service.fixHint;

            return (
              <div
                key={service.id}
                className="panel-row"
                data-testid={`local-service-${service.id}`}
              >
                <div className="panel-row-main">
                  <div className="row-title">{service.label}</div>
                  <div className="row-sub">{detail}</div>
                </div>
                <div className="row-trailing">
                  <span
                    className={`status-pill ${isReady ? 'ok' : 'neutral'}`}
                    data-testid={`local-service-status-${service.id}`}
                  >
                    {isReady ? 'Ready' : isStarting ? 'Starting...' : 'Unavailable'}
                  </span>
                  {!isReady && (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      data-testid={`local-service-start-${service.id}`}
                      disabled={isStarting}
                      onClick={() => void handleStart(service.companionName)}
                    >
                      {isStarting ? 'Starting...' : 'Start'}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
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
