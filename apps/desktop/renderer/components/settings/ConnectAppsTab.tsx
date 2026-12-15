import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Check, Code2, GitBranch, Layers, Mail, Plus, RefreshCw, Server, Trash2 } from 'lucide-react';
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
  readonly originDomain: string;
  readonly toolSummary: string;
}

interface ParsedMcpServerEntry {
  readonly name: string;
  readonly kind: 'mcp_stdio' | 'mcp_url';
  readonly config: Record<string, unknown>;
}

interface McpTestState {
  readonly status: 'idle' | 'testing' | 'ok' | 'error';
  readonly toolNames: readonly string[];
  readonly error?: string;
}

const BUILTIN_APPS: readonly BuiltinAppSpec[] = [
  {
    provider: 'github',
    name: 'GitHub',
    subtitle: 'Issues, pull requests, and repository search',
    authHint: 'Personal Access Token (PAT)',
    originDomain: 'api.github.com',
    toolSummary: '5 curated tools',
  },
  {
    provider: 'linear',
    name: 'Linear',
    subtitle: 'Team issues, cycles, and status updates',
    authHint: 'Linear API key',
    originDomain: 'api.linear.app',
    toolSummary: '4 curated tools',
  },
  {
    provider: 'gmail',
    name: 'Gmail',
    subtitle: 'Read inbox, search threads, and draft replies',
    authHint: 'IMAP/SMTP App Password',
    originDomain: 'gmail.com',
    toolSummary: '4 curated tools',
  },
];

function renderAppIcon(provider: IntegrationProvider) {
  if (provider === 'github') return <GitBranch size={16} strokeWidth={1.6} />;
  if (provider === 'linear') return <Layers size={16} strokeWidth={1.6} />;
  if (provider === 'gmail') return <Mail size={16} strokeWidth={1.6} />;
  return <Server size={16} strokeWidth={1.6} />;
}

/** Shell-like argument splitter preserving quoted segments. */
function splitCommandArgs(raw: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) args.push(current);
  return args;
}

function parseKeyValueLines(raw: string, separator: '=' | ':'): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf(separator);
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const val = trimmed.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function isLoopbackUrlString(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '[::1]'
    );
  } catch {
    return false;
  }
}

/**
 * Parses standard MCP JSON configs used by Antigravity, Claude Code, Cursor, and OpenCode:
 * - { "mcpServers": { "name": { "command": "npx", "args": [...], "env": {...} } } }
 * - { "mcp": { "name": { "type": "local"|"remote", "command": [...], "url": "..." } } }
 * - { "name": { "command": ..., "args": ... } }
 * - { "command": "npx", "args": [...] } or { "url": "http://..." }
 */
function parseMcpConfigJson(rawJson: string): ParsedMcpServerEntry[] {
  const parsed: unknown = JSON.parse(rawJson);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON must be an object (e.g. { "mcpServers": { ... } }).');
  }
  const root = parsed as Record<string, unknown>;

  const convertOne = (name: string, obj: Record<string, unknown>): ParsedMcpServerEntry => {
    const urlVal =
      typeof obj.url === 'string'
        ? obj.url.trim()
        : typeof obj.serverUrl === 'string'
          ? obj.serverUrl.trim()
          : typeof obj.httpUrl === 'string'
            ? obj.httpUrl.trim()
            : '';

    if (urlVal) {
      const headers: Record<string, string> = {};
      if (obj.headers && typeof obj.headers === 'object' && !Array.isArray(obj.headers)) {
        for (const [k, v] of Object.entries(obj.headers as Record<string, unknown>)) {
          if (typeof v === 'string') headers[k] = v;
        }
      }
      return {
        name,
        kind: 'mcp_url',
        config: {
          url: urlVal,
          allowLoopback: isLoopbackUrlString(urlVal),
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
        },
      };
    }

    // OpenCode style: command: ["npx", "-y", "open-websearch"]
    let command = '';
    let args: string[] = [];
    if (Array.isArray(obj.command)) {
      const parts = obj.command.filter((x): x is string => typeof x === 'string' && x.length > 0);
      command = parts[0] ?? '';
      args = parts.slice(1);
    } else if (typeof obj.command === 'string') {
      command = obj.command.trim();
      if (Array.isArray(obj.args)) {
        args = obj.args.filter((x): x is string => typeof x === 'string');
      }
    }

    if (!command) {
      throw new Error(`Server "${name}" must include either "command" or "url".`);
    }

    const envSource =
      obj.env && typeof obj.env === 'object' && !Array.isArray(obj.env)
        ? (obj.env as Record<string, unknown>)
        : obj.environment && typeof obj.environment === 'object' && !Array.isArray(obj.environment)
          ? (obj.environment as Record<string, unknown>)
          : null;
    const env: Record<string, string> = {};
    if (envSource) {
      for (const [k, v] of Object.entries(envSource)) {
        if (v !== undefined && v !== null) env[k] = String(v);
      }
    }

    return {
      name,
      kind: 'mcp_stdio',
      config: {
        command,
        args,
        ...(Object.keys(env).length > 0 ? { env } : {}),
        ...(typeof obj.cwd === 'string' && obj.cwd.trim() ? { cwd: obj.cwd.trim() } : {}),
      },
    };
  };

  if (typeof root.command === 'string' || Array.isArray(root.command) || typeof root.url === 'string' || typeof root.serverUrl === 'string') {
    const inferredName = typeof root.name === 'string' && root.name.trim() ? root.name.trim() : 'MCP Server';
    return [convertOne(inferredName, root)];
  }

  const mapContainer =
    root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers)
      ? (root.mcpServers as Record<string, unknown>)
      : root.mcp && typeof root.mcp === 'object' && !Array.isArray(root.mcp)
        ? (root.mcp as Record<string, unknown>)
        : root;

  const entries: ParsedMcpServerEntry[] = [];
  for (const [serverName, def] of Object.entries(mapContainer)) {
    if (!def || typeof def !== 'object' || Array.isArray(def)) continue;
    entries.push(convertOne(serverName.trim() || 'MCP Server', def as Record<string, unknown>));
  }
  if (entries.length === 0) {
    throw new Error('No MCP server entries found in JSON.');
  }
  return entries;
}

const MCP_JSON_PLACEHOLDER = `{
  "mcpServers": {
    "open-websearch": {
      "command": "npx",
      "args": ["-y", "open-websearch@latest"],
      "env": {
        "MODE": "stdio",
        "DEFAULT_SEARCH_ENGINE": "duckduckgo"
      }
    }
  }
}`;

export function ConnectAppsTab({ bots }: ConnectAppsTabProps) {
  const [integrations, setIntegrations] = useState<Integration[]>([]);
  const [secrets, setSecrets] = useState<SecretMetadata[]>([]);
  const [botGrants, setBotGrants] = useState<Record<string, Set<string>>>({});
  const [testStates, setTestStates] = useState<Record<string, McpTestState>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // Built-in app connect inline form
  const [connectingProvider, setConnectingProvider] = useState<
    Exclude<IntegrationProvider, 'mcp'> | null
  >(null);
  const [appDisplayName, setAppDisplayName] = useState('');
  const [appSecretId, setAppSecretId] = useState('');
  const [appInlineToken, setAppInlineToken] = useState('');
  const [appConfigNote, setAppConfigNote] = useState('');
  const [submittingApp, setSubmittingApp] = useState(false);

  // MCP server add form (Visual Form vs Paste JSON like Claude Code / Antigravity / OpenCode)
  const [mcpInputMode, setMcpInputMode] = useState<'form' | 'json'>('form');
  const [mcpName, setMcpName] = useState('');
  const [mcpKind, setMcpKind] = useState<'mcp_stdio' | 'mcp_url'>('mcp_stdio');
  const [mcpCommand, setMcpCommand] = useState('');
  const [mcpArgs, setMcpArgs] = useState('');
  const [mcpEnvText, setMcpEnvText] = useState('');
  const [mcpUrl, setMcpUrl] = useState('');
  const [mcpHeadersText, setMcpHeadersText] = useState('');
  const [mcpJsonText, setMcpJsonText] = useState('');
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

  const autoGrantBots = useCallback(
    async (integrationId: string, secretId?: string | null): Promise<string[]> => {
      if (!window.sanctum) return [];
      const grantedBotIds: string[] = [];
      for (const bot of bots) {
        try {
          const grantRes = await window.sanctum.setBotIntegration(bot.id, integrationId, {
            enabled: true,
          });
          if (grantRes.ok) {
            grantedBotIds.push(bot.id);
          }
          if (secretId) {
            await window.sanctum.grantSecret(bot.id, secretId).catch(() => undefined);
          }
        } catch {
          // Non-fatal: user can toggle manually
        }
      }
      if (grantedBotIds.length > 0) {
        setBotGrants((prev) => {
          const next = { ...prev };
          for (const botId of grantedBotIds) {
            next[botId] = new Set([...(next[botId] ?? []), integrationId]);
          }
          return next;
        });
      }
      return grantedBotIds;
    },
    [bots],
  );

  const handleTestIntegration = useCallback(async (integrationId: string) => {
    if (!window.sanctum) return;
    setTestStates((prev) => ({
      ...prev,
      [integrationId]: { status: 'testing', toolNames: [] },
    }));
    try {
      const res = await window.sanctum.testIntegration(integrationId);
      if (res.ok && res.data.ok) {
        const names = (res.data.tools ?? []).map((t) => t.name);
        setTestStates((prev) => ({
          ...prev,
          [integrationId]: { status: 'ok', toolNames: names },
        }));
      } else {
        setTestStates((prev) => ({
          ...prev,
          [integrationId]: {
            status: 'error',
            toolNames: [],
            error: res.data.error || res.data.message || 'Connection failed.',
          },
        }));
      }
    } catch (err) {
      setTestStates((prev) => ({
        ...prev,
        [integrationId]: {
          status: 'error',
          toolNames: [],
          error: err instanceof Error ? err.message : 'Connection failed.',
        },
      }));
    }
  }, []);

  const handleConnectBuiltin = async (e: FormEvent) => {
    e.preventDefault();
    if (!window.sanctum || !connectingProvider) return;
    const spec = BUILTIN_APPS.find((a) => a.provider === connectingProvider);
    const name = appDisplayName.trim() || spec?.name || connectingProvider;
    setSubmittingApp(true);
    setError(null);
    setStatusMessage(null);
    try {
      let resolvedSecretId: string | null = appSecretId || null;
      if (!resolvedSecretId && appInlineToken.trim()) {
        const secRes = await window.sanctum.createSecret({
          label: `${name} token`,
          kind: 'api_key',
          originDomain: spec?.originDomain ?? `${connectingProvider}.com`,
          username: connectingProvider === 'gmail' ? appConfigNote.trim() || null : null,
          value: appInlineToken.trim(),
        });
        if (!secRes.ok || !secRes.data.secret) {
          setError(secRes.data.message || 'Could not save credential in Secrets Vault.');
          return;
        }
        resolvedSecretId = secRes.data.secret.id;
        setSecrets((prev) => [...prev, secRes.data.secret!]);
      }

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
        secretId: resolvedSecretId,
        enabled: true,
      });
      if (!res.ok || !res.data.integration) {
        setError(res.data.message || `Could not connect ${name}.`);
        return;
      }
      const created = res.data.integration;
      setIntegrations((prev) => [...prev, created]);
      const granted = await autoGrantBots(created.id, resolvedSecretId);
      setStatusMessage(
        granted.length > 0
          ? `${name} connected and enabled for your bots.`
          : `${name} connected. Enable it for individual bots below.`,
      );
      setConnectingProvider(null);
      setAppDisplayName('');
      setAppSecretId('');
      setAppInlineToken('');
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
    setError(null);
    setStatusMessage(null);

    let entriesToCreate: ParsedMcpServerEntry[];
    if (mcpInputMode === 'json') {
      if (!mcpJsonText.trim()) {
        setError('Paste an MCP server JSON block (e.g. { "mcpServers": { ... } }).');
        return;
      }
      try {
        entriesToCreate = parseMcpConfigJson(mcpJsonText);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Invalid MCP JSON configuration.');
        return;
      }
    } else {
      const name = mcpName.trim();
      if (!name) {
        setError('Give your MCP server a name.');
        return;
      }
      if (mcpKind === 'mcp_stdio') {
        if (!mcpCommand.trim()) {
          setError('Enter the command to start the stdio MCP server.');
          return;
        }
        const env = parseKeyValueLines(mcpEnvText, '=');
        entriesToCreate = [
          {
            name,
            kind: 'mcp_stdio',
            config: {
              command: mcpCommand.trim(),
              args: splitCommandArgs(mcpArgs),
              ...(Object.keys(env).length > 0 ? { env } : {}),
            },
          },
        ];
      } else {
        const trimmedUrl = mcpUrl.trim();
        if (!trimmedUrl) {
          setError('Enter the Streamable HTTP or SSE URL for the MCP server.');
          return;
        }
        const headers = parseKeyValueLines(mcpHeadersText, ':');
        entriesToCreate = [
          {
            name,
            kind: 'mcp_url',
            config: {
              url: trimmedUrl,
              allowLoopback: isLoopbackUrlString(trimmedUrl),
              ...(Object.keys(headers).length > 0 ? { headers } : {}),
            },
          },
        ];
      }
    }

    setSubmittingMcp(true);
    try {
      const createdList: Integration[] = [];
      for (const entry of entriesToCreate) {
        const res = await window.sanctum.createIntegration({
          kind: entry.kind,
          provider: 'mcp',
          name: entry.name,
          config: entry.config,
          enabled: true,
        });
        if (!res.ok || !res.data.integration) {
          setError(res.data.message || `Could not add MCP server "${entry.name}".`);
          continue;
        }
        const created = res.data.integration;
        createdList.push(created);
        setIntegrations((prev) => [...prev, created]);
        await autoGrantBots(created.id);
        void handleTestIntegration(created.id);
      }

      if (createdList.length > 0) {
        setStatusMessage(
          createdList.length === 1
            ? `Added MCP server "${createdList[0]!.name}", enabled it for your bots, and testing connection...`
            : `Imported ${createdList.length} MCP servers, enabled them for your bots, and testing connections...`,
        );
        setMcpName('');
        setMcpCommand('');
        setMcpArgs('');
        setMcpEnvText('');
        setMcpUrl('');
        setMcpHeadersText('');
        setMcpJsonText('');
      }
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
                    setAppInlineToken('');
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
                    { value: '', label: 'Paste token below or attach later' },
                    ...secrets.map((s) => ({ value: s.id, label: `${s.label} (${s.originDomain})` })),
                  ]}
                />
              </div>
            </div>
            {!appSecretId && (
              <div className="form-field">
                <label htmlFor="app-conn-token" className="form-label">
                  {BUILTIN_APPS.find((a) => a.provider === connectingProvider)?.authHint} (saved encrypted in Secrets Vault)
                </label>
                <input
                  id="app-conn-token"
                  type="password"
                  className="form-input"
                  placeholder="Paste API key or token (optional)"
                  value={appInlineToken}
                  onChange={(e) => setAppInlineToken(e.target.value)}
                />
              </div>
            )}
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
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <div className="settings-section-label" style={{ marginBottom: 0 }}>
            Add MCP server
          </div>
          <div className="panel-inline-actions" role="tablist" aria-label="MCP input mode">
            <button
              type="button"
              role="tab"
              aria-selected={mcpInputMode === 'form'}
              className={`btn btn-xs ${mcpInputMode === 'form' ? 'btn-primary' : 'btn-neutral'}`}
              data-testid="mcp-mode-form"
              onClick={() => setMcpInputMode('form')}
            >
              Form
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mcpInputMode === 'json'}
              className={`btn btn-xs ${mcpInputMode === 'json' ? 'btn-primary' : 'btn-neutral'}`}
              data-testid="mcp-mode-json"
              onClick={() => setMcpInputMode('json')}
            >
              <Code2 size={12} strokeWidth={1.8} />
              <span>Paste JSON</span>
            </button>
          </div>
        </div>

        <form
          className="settings-form-box"
          data-testid="add-mcp-form"
          onSubmit={(e) => void handleAddMcp(e)}
        >
          {mcpInputMode === 'json' ? (
            <div className="form-field">
              <label htmlFor="mcp-json" className="form-label">
                MCP config JSON (compatible with Claude Code, Antigravity &amp; OpenCode)
              </label>
              <textarea
                id="mcp-json"
                data-testid="mcp-json-input"
                className="form-textarea"
                rows={8}
                style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}
                placeholder={MCP_JSON_PLACEHOLDER}
                value={mcpJsonText}
                onChange={(e) => setMcpJsonText(e.target.value)}
                required
              />
            </div>
          ) : (
            <>
              <div className="settings-inline-row">
                <div className="form-field">
                  <label htmlFor="mcp-name" className="form-label">
                    Server name
                  </label>
                  <input
                    id="mcp-name"
                    data-testid="mcp-name-input"
                    className="form-input"
                    placeholder="open-websearch"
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
                <>
                  <div className="settings-inline-row">
                    <div className="form-field">
                      <label htmlFor="mcp-cmd" className="form-label">
                        Command
                      </label>
                      <input
                        id="mcp-cmd"
                        data-testid="mcp-command-input"
                        className="form-input"
                        placeholder="npx"
                        value={mcpCommand}
                        onChange={(e) => setMcpCommand(e.target.value)}
                        required
                      />
                    </div>
                    <div className="form-field">
                      <label htmlFor="mcp-args" className="form-label">
                        Arguments
                      </label>
                      <input
                        id="mcp-args"
                        data-testid="mcp-args-input"
                        className="form-input"
                        placeholder="-y open-websearch@latest"
                        value={mcpArgs}
                        onChange={(e) => setMcpArgs(e.target.value)}
                      />
                    </div>
                  </div>
                  <div className="form-field">
                    <label htmlFor="mcp-env" className="form-label">
                      Environment variables (optional, one KEY=VALUE per line)
                    </label>
                    <textarea
                      id="mcp-env"
                      data-testid="mcp-env-input"
                      className="form-textarea"
                      rows={2}
                      style={{ fontFamily: 'var(--font-mono)', fontSize: 12, minHeight: 54 }}
                      placeholder={'MODE=stdio\nDEFAULT_SEARCH_ENGINE=duckduckgo'}
                      value={mcpEnvText}
                      onChange={(e) => setMcpEnvText(e.target.value)}
                    />
                  </div>
                </>
              ) : (
                <>
                  <div className="form-field">
                    <label htmlFor="mcp-url" className="form-label">
                      Server URL
                    </label>
                    <input
                      id="mcp-url"
                      data-testid="mcp-url-input"
                      className="form-input"
                      placeholder="http://localhost:3000/mcp"
                      value={mcpUrl}
                      onChange={(e) => setMcpUrl(e.target.value)}
                      required
                    />
                  </div>
                  <div className="form-field">
                    <label htmlFor="mcp-headers" className="form-label">
                      HTTP headers (optional, one Header: Value per line)
                    </label>
                    <textarea
                      id="mcp-headers"
                      data-testid="mcp-headers-input"
                      className="form-textarea"
                      rows={2}
                      style={{ fontFamily: 'var(--font-mono)', fontSize: 12, minHeight: 54 }}
                      placeholder="Authorization: Bearer your-token"
                      value={mcpHeadersText}
                      onChange={(e) => setMcpHeadersText(e.target.value)}
                    />
                  </div>
                </>
              )}
            </>
          )}

          <div className="modal-footer">
            <button
              type="submit"
              className="btn btn-primary"
              data-testid="mcp-submit-btn"
              disabled={submittingMcp}
            >
              <Plus size={14} strokeWidth={1.8} />
              <span>
                {submittingMcp
                  ? 'Adding...'
                  : mcpInputMode === 'json'
                    ? 'Import MCP config'
                    : 'Add MCP server'}
              </span>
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
            {integrations.map((item) => {
              const test = testStates[item.id];
              return (
                <div key={item.id} className="settings-row" data-testid={`integration-row-${item.id}`}>
                  <div className="settings-row-info">
                    <div
                      className="settings-row-title"
                      style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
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
                      {test?.status === 'ok' && (
                        <span className="status-pill success" data-testid={`integration-test-ok-${item.id}`}>
                          Connected · {test.toolNames.length} tool{test.toolNames.length === 1 ? '' : 's'}
                        </span>
                      )}
                      {test?.status === 'error' && (
                        <span className="status-pill danger" data-testid={`integration-test-err-${item.id}`}>
                          Error
                        </span>
                      )}
                    </div>
                    {test?.status === 'ok' && test.toolNames.length > 0 && (
                      <div className="settings-row-sub">
                        Tools: {test.toolNames.slice(0, 6).join(', ')}
                        {test.toolNames.length > 6 ? ` +${test.toolNames.length - 6} more` : ''}
                      </div>
                    )}
                    {test?.status === 'error' && test.error && (
                      <div className="settings-row-sub" style={{ color: 'var(--status-danger)' }}>
                        {test.error}
                      </div>
                    )}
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
                  <div className="panel-inline-actions">
                    {(item.kind === 'mcp_stdio' || item.kind === 'mcp_url') && (
                      <button
                        type="button"
                        className="btn btn-neutral btn-xs"
                        data-testid={`test-integration-${item.id}`}
                        disabled={test?.status === 'testing'}
                        onClick={() => void handleTestIntegration(item.id)}
                      >
                        <RefreshCw size={12} strokeWidth={1.8} />
                        <span>{test?.status === 'testing' ? 'Testing...' : 'Test'}</span>
                      </button>
                    )}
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
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
