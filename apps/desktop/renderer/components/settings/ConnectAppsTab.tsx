import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Check, GitBranch, Layers, Mail, Plus, Server, Trash2 } from 'lucide-react';
import type { Bot, Integration, IntegrationProvider, SecretMetadata } from '@sanctum/contracts';
import { UiSelect } from '../UiSelect.js';

interface ConnectAppsTabProps {
  readonly bots: readonly Bot[];
}

interface BuiltinAppSpec {
  readonly provider: Exclude<IntegrationProvider, 'mcp'>;
  readonly name: string;
  readonly subtitle: string;
  readonly authHint: string;
  readonly toolSummary: string;
}

const BUILTIN_APPS: readonly BuiltinAppSpec[] = [
  {
    provider: 'github',
    name: 'GitHub',
    subtitle: 'Issues, pull requests, and repository search',
    authHint: 'Personal Access Token (PAT)',
    toolSummary: '5 curated tools',
  },
  {
    provider: 'linear',
    name: 'Linear',
    subtitle: 'Team issues, cycles, and status updates',
    authHint: 'Linear API key',
    toolSummary: '4 curated tools',
  },
  {
    provider: 'gmail',
    name: 'Gmail',
    subtitle: 'Read inbox, search threads, and draft replies',
    authHint: 'IMAP/SMTP App Password',
    toolSummary: '4 curated tools',
  },
];

function renderAppIcon(provider: IntegrationProvider) {
  if (provider === 'github') return <GitBranch size={16} strokeWidth={1.6} />;
  if (provider === 'linear') return <Layers size={16} strokeWidth={1.6} />;
  if (provider === 'gmail') return <Mail size={16} strokeWidth={1.6} />;
  return <Server size={16} strokeWidth={1.6} />;
}

export function ConnectAppsTab({ bots }: ConnectAppsTabProps) {
  const [integrations, setIntegrations] = useState<Integration[]>([]);
  const [secrets, setSecrets] = useState<SecretMetadata[]>([]);
  const [botGrants, setBotGrants] = useState<Record<string, Set<string>>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // Built-in app connect inline form
  const [connectingProvider, setConnectingProvider] = useState<
    Exclude<IntegrationProvider, 'mcp'> | null
  >(null);
  const [appDisplayName, setAppDisplayName] = useState('');
  const [appSecretId, setAppSecretId] = useState('');
  const [appConfigNote, setAppConfigNote] = useState('');
  const [submittingApp, setSubmittingApp] = useState(false);

  // MCP server add form
  const [mcpName, setMcpName] = useState('');
  const [mcpKind, setMcpKind] = useState<'mcp_stdio' | 'mcp_url'>('mcp_stdio');
  const [mcpCommand, setMcpCommand] = useState('');
  const [mcpArgs, setMcpArgs] = useState('');
  const [mcpUrl, setMcpUrl] = useState('');
  const [submittingMcp, setSubmittingMcp] = useState(false);

  const loadAll = useCallback(async () => {
    if (!window.sanctum) {
      setLoading(false);
      return;
    }
    try {
      const [intRes, secRes] = await Promise.all([
        window.sanctum.listIntegrations(),
        window.sanctum.listSecrets(),
      ]);
      if (intRes.ok && Array.isArray(intRes.data.integrations)) {
        setIntegrations(intRes.data.integrations);
      }
      if (secRes.ok && Array.isArray(secRes.data.secrets)) {
        setSecrets(secRes.data.secrets);
      }
      // Load per-bot grants for all bots
      const grantMap: Record<string, Set<string>> = {};
      await Promise.all(
        bots.map(async (bot) => {
          const botIntRes = await window.sanctum.listIntegrations(bot.id);
          const enabledSet = new Set<string>();
          if (botIntRes.ok && Array.isArray(botIntRes.data.botIntegrations)) {
            for (const bi of botIntRes.data.botIntegrations) {
              enabledSet.add(bi.integrationId);
            }
          }
          grantMap[bot.id] = enabledSet;
        }),
      );
      setBotGrants(grantMap);
      setError(null);
    } catch {
      setError('Could not load connected apps.');
    } finally {
      setLoading(false);
    }
  }, [bots]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleConnectBuiltin = async (e: FormEvent) => {
    e.preventDefault();
    if (!window.sanctum || !connectingProvider) return;
    const spec = BUILTIN_APPS.find((a) => a.provider === connectingProvider);
    const name = appDisplayName.trim() || spec?.name || connectingProvider;
    setSubmittingApp(true);
    setError(null);
    setStatusMessage(null);
    try {
      const config: Record<string, unknown> = {};
      if (connectingProvider === 'github' && appConfigNote.trim()) {
        config.defaultRepo = appConfigNote.trim();
      } else if (connectingProvider === 'gmail' && appConfigNote.trim()) {
        config.email = appConfigNote.trim();
      } else if (connectingProvider === 'linear' && appConfigNote.trim()) {
        config.teamKey = appConfigNote.trim();
      }

      const res = await window.sanctum.createIntegration({
        kind: 'builtin_app',
        provider: connectingProvider,
        name,
        config,
        secretId: appSecretId || null,
        enabled: true,
      });
      if (!res.ok || !res.data.integration) {
        setError(res.data.message || `Could not connect ${name}.`);
        return;
      }
      setIntegrations((prev) => [...prev, res.data.integration!]);
      setStatusMessage(`${name} connected. Enable it for individual bots below.`);
      setConnectingProvider(null);
      setAppDisplayName('');
      setAppSecretId('');
      setAppConfigNote('');
    } catch {
      setError('Could not connect app.');
    } finally {
      setSubmittingApp(false);
    }
  };

  const handleAddMcp = async (e: FormEvent) => {
    e.preventDefault();
    if (!window.sanctum) return;
    const name = mcpName.trim();
    if (!name) {
      setError('Give your MCP server a name.');
      return;
    }
    const config: Record<string, unknown> =
      mcpKind === 'mcp_stdio'
        ? {
            command: mcpCommand.trim(),
            args: mcpArgs
              .split(/\s+/)
              .map((s) => s.trim())
              .filter(Boolean),
          }
        : {
            url: mcpUrl.trim(),
          };
    if (mcpKind === 'mcp_stdio' && !mcpCommand.trim()) {
      setError('Enter the command to start the stdio MCP server.');
      return;
    }
    if (mcpKind === 'mcp_url' && !mcpUrl.trim()) {
      setError('Enter the Streamable HTTP or SSE URL for the MCP server.');
      return;
    }

    setSubmittingMcp(true);
    setError(null);
    setStatusMessage(null);
    try {
      const res = await window.sanctum.createIntegration({
        kind: mcpKind,
        provider: 'mcp',
        name,
        config,
        enabled: true,
      });
      if (!res.ok || !res.data.integration) {
        setError(res.data.message || 'Could not add MCP server.');
        return;
      }
      const created = res.data.integration;
      setIntegrations((prev) => [...prev, created]);
      // Plug-and-play: automatically enable newly added MCP server for existing bots
      const grantedBotIds: string[] = [];
      for (const bot of bots) {
        try {
          const grantRes = await window.sanctum.setBotIntegration(bot.id, created.id, {
            enabled: true,
          });
          if (grantRes.ok) {
            grantedBotIds.push(bot.id);
          }
        } catch {
          // Non-fatal: user can still toggle manually below
        }
      }
      if (grantedBotIds.length > 0) {
        setBotGrants((prev) => {
          const next = { ...prev };
          for (const botId of grantedBotIds) {
            next[botId] = new Set([...(next[botId] ?? []), created.id]);
          }
          return next;
        });
      }
      setStatusMessage(
        grantedBotIds.length > 0
          ? `Added MCP server "${name}" and enabled it for your bots.`
          : `Added MCP server "${name}". Enable it per bot below.`,
      );
      setMcpName('');
      setMcpCommand('');
      setMcpArgs('');
      setMcpUrl('');
    } catch {
      setError('Could not add MCP server.');
    } finally {
      setSubmittingMcp(false);
    }
  };

  const handleDeleteIntegration = async (integrationId: string) => {
    if (!window.sanctum) return;
    setError(null);
    const res = await window.sanctum.deleteIntegration(integrationId);
    if (!res.ok) {
      setError(res.data.message || 'Could not remove integration.');
      return;
    }
    setIntegrations((prev) => prev.filter((item) => item.id !== integrationId));
    setBotGrants((prev) => {
      const next: Record<string, Set<string>> = {};
      for (const [botId, set] of Object.entries(prev)) {
        const copy = new Set(set);
        copy.delete(integrationId);
        next[botId] = copy;
      }
      return next;
    });
  };

  const handleToggleBotIntegration = async (
    botId: string,
    integrationId: string,
    currentlyEnabled: boolean,
  ) => {
    if (!window.sanctum) return;
    setError(null);
    const nextEnabled = !currentlyEnabled;
    const res = await window.sanctum.setBotIntegration(botId, integrationId, {
      enabled: nextEnabled,
    });
    if (!res.ok) {
      setError(res.data.message || 'Could not update bot access.');
      return;
    }
    setBotGrants((prev) => {
      const copy = new Set(prev[botId] ?? []);
      if (nextEnabled) {
        copy.add(integrationId);
      } else {
        copy.delete(integrationId);
      }
      return { ...prev, [botId]: copy };
    });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }} data-testid="tab-apps">
      {error && (
        <div className="settings-notice danger" role="alert">
          {error}
        </div>
      )}
      {statusMessage && <div className="settings-notice success">{statusMessage}</div>}

      <div className="settings-section">
        <div className="settings-section-label">Built-in apps</div>
        <div className="settings-group">
          {BUILTIN_APPS.map((app) => {
            const connected = integrations.some(
              (i) => i.kind === 'builtin_app' && i.provider === app.provider,
            );
            return (
              <div key={app.provider} className="settings-row">
                <div className="settings-row-info">
                  <div
                    className="settings-row-title"
                    style={{ display: 'flex', alignItems: 'center', gap: 8 }}
                  >
                    {renderAppIcon(app.provider)}
                    <span>{app.name}</span>
                    {connected && <span className="status-pill success">Connected</span>}
                  </div>
                  <div className="settings-row-sub">
                    {app.subtitle} &middot; {app.authHint} &middot; {app.toolSummary}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-neutral"
                  data-testid={`connect-builtin-${app.provider}`}
                  onClick={() => {
                    setConnectingProvider(app.provider);
                    setAppDisplayName(app.name);
                    setAppSecretId('');
                    setAppConfigNote('');
                  }}
                >
                  <Plus size={14} strokeWidth={1.8} />
                  <span>{connected ? 'Add another' : 'Connect'}</span>
                </button>
              </div>
            );
          })}
        </div>

        {connectingProvider && (
          <form
            className="settings-form-box"
            data-testid="builtin-connect-form"
            onSubmit={(e) => void handleConnectBuiltin(e)}
          >
            <div className="settings-row-title">
              Connect {BUILTIN_APPS.find((a) => a.provider === connectingProvider)?.name}
            </div>
            <div className="settings-inline-row">
              <div className="form-field">
                <label htmlFor="app-conn-name" className="form-label">
                  Connection name
                </label>
                <input
                  id="app-conn-name"
                  data-testid="builtin-conn-name"
                  className="form-input"
                  value={appDisplayName}
                  onChange={(e) => setAppDisplayName(e.target.value)}
                  required
                />
              </div>
              <div className="form-field">
                <label htmlFor="app-conn-secret" className="form-label">
                  Saved secret (optional)
                </label>
                <UiSelect
                  id="app-conn-secret"
                  ariaLabel="Saved secret (optional)"
                  className="settings-select"
                  value={appSecretId}
                  onChange={(next) => setAppSecretId(next)}
                  options={[
                    { value: '', label: 'Attach later from Secrets Vault' },
                    ...secrets.map((s) => ({ value: s.id, label: `${s.label} (${s.originDomain})` })),
                  ]}
                />
              </div>
            </div>
            <div className="form-field">
              <label htmlFor="app-conn-note" className="form-label">
                {connectingProvider === 'github'
                  ? 'Default repository (optional, e.g. owner/repo)'
                  : connectingProvider === 'gmail'
                    ? 'Mailbox address (optional)'
                    : 'Default team key (optional)'}
              </label>
              <input
                id="app-conn-note"
                className="form-input"
                value={appConfigNote}
                onChange={(e) => setAppConfigNote(e.target.value)}
              />
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setConnectingProvider(null)}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                data-testid="builtin-conn-submit"
                disabled={submittingApp}
              >
                {submittingApp ? 'Connecting...' : 'Save connection'}
              </button>
            </div>
          </form>
        )}
      </div>

      <div className="settings-section">
        <div className="settings-section-label">Add MCP server</div>
        <form
          className="settings-form-box"
          data-testid="add-mcp-form"
          onSubmit={(e) => void handleAddMcp(e)}
        >
          <div className="settings-inline-row">
            <div className="form-field">
              <label htmlFor="mcp-name" className="form-label">
                Server name
              </label>
              <input
                id="mcp-name"
                data-testid="mcp-name-input"
                className="form-input"
                placeholder="Local Notes MCP"
                value={mcpName}
                onChange={(e) => setMcpName(e.target.value)}
                required
              />
            </div>
            <div className="form-field">
              <label htmlFor="mcp-kind" className="form-label">
                Transport
              </label>
              <UiSelect
                id="mcp-kind"
                testId="mcp-kind-select"
                ariaLabel="Transport"
                className="settings-select"
                value={mcpKind}
                onChange={(next) => setMcpKind(next as 'mcp_stdio' | 'mcp_url')}
                options={[
                  { value: 'mcp_stdio', label: 'Local command (stdio)' },
                  { value: 'mcp_url', label: 'Streamable HTTP / SSE URL' },
                ]}
              />
            </div>
          </div>

          {mcpKind === 'mcp_stdio' ? (
            <div className="settings-inline-row">
              <div className="form-field">
                <label htmlFor="mcp-cmd" className="form-label">
                  Command
                </label>
                <input
                  id="mcp-cmd"
                  data-testid="mcp-command-input"
                  className="form-input"
                  placeholder="node"
                  value={mcpCommand}
                  onChange={(e) => setMcpCommand(e.target.value)}
                  required
                />
              </div>
              <div className="form-field">
                <label htmlFor="mcp-args" className="form-label">
                  Arguments (space-separated)
                </label>
                <input
                  id="mcp-args"
                  data-testid="mcp-args-input"
                  className="form-input"
                  placeholder="./server.js --read-only"
                  value={mcpArgs}
                  onChange={(e) => setMcpArgs(e.target.value)}
                />
              </div>
            </div>
          ) : (
            <div className="form-field">
              <label htmlFor="mcp-url" className="form-label">
                Server URL
              </label>
              <input
                id="mcp-url"
                data-testid="mcp-url-input"
                className="form-input"
                placeholder="http://127.0.0.1:8787/mcp"
                value={mcpUrl}
                onChange={(e) => setMcpUrl(e.target.value)}
                required
              />
            </div>
          )}

          <div className="modal-footer">
            <button
              type="submit"
              className="btn btn-primary"
              data-testid="mcp-submit-btn"
              disabled={submittingMcp}
            >
              <Plus size={14} strokeWidth={1.8} />
              <span>{submittingMcp ? 'Adding...' : 'Add MCP server'}</span>
            </button>
          </div>
        </form>
      </div>

      <div className="settings-section">
        <div className="settings-section-label">Connected apps &amp; per-bot access</div>
        {loading ? (
          <div className="skeleton-bar" style={{ width: '70%' }} />
        ) : integrations.length === 0 ? (
          <div className="settings-notice">
            No apps or MCP servers connected yet. Bots only see integrations you explicitly turn on
            for them.
          </div>
        ) : (
          <div className="settings-group" data-testid="integrations-list">
            {integrations.map((item) => (
              <div key={item.id} className="settings-row" data-testid={`integration-row-${item.id}`}>
                <div className="settings-row-info">
                  <div
                    className="settings-row-title"
                    style={{ display: 'flex', alignItems: 'center', gap: 8 }}
                  >
                    {renderAppIcon(item.provider)}
                    <span>{item.name}</span>
                    <span className="status-pill neutral">
                      {item.kind === 'builtin_app'
                        ? item.provider
                        : item.kind === 'mcp_stdio'
                          ? 'MCP stdio'
                          : 'MCP URL'}
                    </span>
                  </div>
                  {bots.length > 0 && (
                    <div className="bot-toggle-chips" aria-label={`Enable ${item.name} per bot`}>
                      {bots.map((bot) => {
                        const isEnabled = botGrants[bot.id]?.has(item.id) ?? false;
                        return (
                          <button
                            key={bot.id}
                            type="button"
                            aria-pressed={isEnabled}
                            data-testid={`toggle-integration-${item.name}-${bot.name}`}
                            className={`bot-toggle-chip ${isEnabled ? 'enabled' : ''}`}
                            onClick={() =>
                              void handleToggleBotIntegration(bot.id, item.id, isEnabled)
                            }
                          >
                            {isEnabled && <Check size={12} strokeWidth={2.2} />}
                            <span>{bot.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  className="icon-circle"
                  aria-label={`Delete ${item.name}`}
                  data-testid={`delete-integration-${item.id}`}
                  onClick={() => void handleDeleteIntegration(item.id)}
                >
                  <Trash2 size={15} strokeWidth={1.6} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
