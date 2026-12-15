import { useCallback, useEffect, useState } from 'react';
import { Copy, Cpu, PlugZap, Plus, RefreshCw, Trash2, Unplug } from 'lucide-react';
import type {
  DiscoveredRuntime,
  LocalRuntime,
  LocalRuntimeKind,
  PairedSession,
  PairingCodeInfo,
  SshTunnelConfig,
  SshTunnelStatus,
} from '@sanctum/contracts';
import { UiSelect } from '../UiSelect.js';

const RUNTIME_KIND_LABELS: Record<LocalRuntimeKind, string> = {
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
  llamacpp: 'llama.cpp server',
  vllm: 'vLLM',
  koboldcpp: 'KoboldCpp',
  localai: 'LocalAI',
  'openai-compatible': 'OpenAI-compatible',
};

export function LocalRuntimesTab() {
  // Local runtimes state
  const [discovered, setDiscovered] = useState<DiscoveredRuntime[]>([]);
  const [registered, setRegistered] = useState<LocalRuntime[]>([]);
  const [probing, setProbing] = useState(false);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<LocalRuntimeKind>('llamacpp');
  const [baseUrl, setBaseUrl] = useState('http://127.0.0.1:8080');

  // SSH tunnels & pairing state
  const [tunnels, setTunnels] = useState<SshTunnelConfig[]>([]);
  const [statuses, setStatuses] = useState<SshTunnelStatus[]>([]);
  const [commands, setCommands] = useState<Record<string, string>>({});
  const [tunnelName, setTunnelName] = useState('');
  const [sshHost, setSshHost] = useState('');
  const [sshUser, setSshUser] = useState('sanctum');
  const [sshPort, setSshPort] = useState('22');
  const [localPort, setLocalPort] = useState('18799');
  const [remotePort, setRemotePort] = useState('8799');
  const [identityFile, setIdentityFile] = useState('');

  const [pairingCode, setPairingCode] = useState<PairingCodeInfo | null>(null);
  const [pairLabel, setPairLabel] = useState('Local MCP client');
  const [sessions, setSessions] = useState<PairedSession[]>([]);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refreshAll = useCallback(async () => {
    if (!window.sanctum) return;
    setProbing(true);
    setError(null);
    try {
      const [rtRes, sessRes, tunRes] = await Promise.all([
        window.sanctum.discoverRuntimes(),
        window.sanctum.listPairedSessions(),
        window.sanctum.listSshTunnels(),
      ]);
      if (rtRes.ok) {
        setDiscovered(rtRes.data.discovered ?? []);
        setRegistered(rtRes.data.runtimes ?? []);
      }
      if (sessRes.ok) {
        setSessions(sessRes.data.sessions ?? []);
      }
      if (tunRes.ok) {
        setTunnels(tunRes.data.tunnels ?? []);
        setStatuses(tunRes.data.statuses ?? []);
        setCommands(tunRes.data.commands ?? {});
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not refresh runtimes.');
    } finally {
      setProbing(false);
    }
  }, []);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const handleAddRuntime = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!window.sanctum) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await window.sanctum.upsertRuntime({
        name: name.trim() || RUNTIME_KIND_LABELS[kind],
        kind,
        baseUrl: baseUrl.trim(),
        enabled: true,
      });
      if (!res.ok) {
        setError(res.data.message ?? 'Could not save runtime.');
        return;
      }
      setName('');
      setNotice('Runtime saved.');
      await refreshAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save runtime.');
    } finally {
      setBusy(false);
    }
  };

  const handleRegisterDiscovered = async (rt: DiscoveredRuntime) => {
    if (!window.sanctum) return;
    setBusy(true);
    setError(null);
    try {
      const res = await window.sanctum.upsertRuntime({
        id: rt.id,
        name: rt.name,
        kind: rt.kind,
        baseUrl: rt.baseUrl,
        enabled: true,
        defaultModelId: rt.loadedModels[0] ?? rt.models[0]?.id ?? null,
      });
      if (!res.ok) {
        setError(res.data.message ?? 'Could not pin runtime.');
        return;
      }
      setNotice(`Pinned ${rt.name}.`);
      await refreshAll();
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteRuntime = async (id: string) => {
    if (!window.sanctum) return;
    setBusy(true);
    setError(null);
    try {
      await window.sanctum.deleteRuntime(id);
      await refreshAll();
    } finally {
      setBusy(false);
    }
  };

  const handleAddTunnel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!window.sanctum) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await window.sanctum.createSshTunnel({
        name: tunnelName.trim() || `${sshUser}@${sshHost}`,
        sshHost: sshHost.trim(),
        sshUser: sshUser.trim(),
        sshPort: Number(sshPort) || 22,
        remotePort: Number(remotePort) || 8799,
        localPort: Number(localPort) || 18799,
        identityFile: identityFile.trim() || null,
      });
      if (!res.ok) {
        setError(res.data.message ?? 'Could not save SSH tunnel.');
        return;
      }
      setTunnelName('');
      setSshHost('');
      setNotice('SSH tunnel saved.');
      await refreshAll();
    } finally {
      setBusy(false);
    }
  };

  const handleTunnelAction = async (id: string, action: 'connect' | 'disconnect' | 'delete') => {
    if (!window.sanctum) return;
    setBusy(true);
    setError(null);
    try {
      if (action === 'connect') await window.sanctum.connectSshTunnel(id);
      else if (action === 'disconnect') await window.sanctum.disconnectSshTunnel(id);
      else await window.sanctum.deleteSshTunnel(id);
      await refreshAll();
    } finally {
      setBusy(false);
    }
  };

  const handleGenerateCode = async () => {
    if (!window.sanctum) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await window.sanctum.createPairingCode(pairLabel.trim() || 'Paired client');
      if (!res.ok || !res.data.pairing) {
        setError(res.data.message ?? 'Could not create pairing code.');
        return;
      }
      setPairingCode(res.data.pairing);
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeSession = async (id: string) => {
    if (!window.sanctum) return;
    setBusy(true);
    try {
      await window.sanctum.revokePairedSession(id);
      await refreshAll();
    } finally {
      setBusy(false);
    }
  };

  const copyText = (value: string, label: string) => {
    void navigator.clipboard?.writeText(value);
    setNotice(`Copied ${label}.`);
  };

  const onlineRuntimes = discovered.filter((d) => d.online);
  const statusById = new Map(statuses.map((s) => [s.id, s]));

  return (
    <div className="settings-stack" data-testid="settings-runtimes-tab">
      {notice && <div className="panel-success-inline">{notice}</div>}
      {error && (
        <div className="panel-error-inline" role="alert">
          {error}
        </div>
      )}

      {/* 1. Local & SSH-tunneled model runtimes */}
      <div className="settings-card">
        <div className="settings-card-header">
          <div>
            <div className="settings-card-title">Local model runtimes</div>
            <div className="settings-card-sub">Loopback only (127.0.0.1 / localhost).</div>
          </div>
          <button
            type="button"
            className="btn btn-neutral btn-sm"
            disabled={probing}
            onClick={() => void refreshAll()}
            data-testid="discover-runtimes-btn"
          >
            <RefreshCw size={13} strokeWidth={1.8} />
            <span>{probing ? 'Scanning...' : 'Scan'}</span>
          </button>
        </div>

        <div className="runtime-list">
          {onlineRuntimes.length === 0 && registered.length === 0 && !probing && (
            <div className="row-sub">No active local runtimes detected.</div>
          )}

          {onlineRuntimes.map((rt) => {
            const isRegistered = registered.some((r) => r.baseUrl === rt.baseUrl);
            return (
              <div key={rt.id} className="runtime-row" data-testid={`runtime-online-${rt.id}`}>
                <div className="runtime-row-main">
                  <div className="runtime-row-title">
                    <Cpu size={14} strokeWidth={1.7} />
                    <span>{rt.name}</span>
                    <span className="status-pill success">Online · {rt.latencyMs}ms</span>
                  </div>
                  <div className="row-sub">
                    {rt.baseUrl} · {rt.models.length} model{rt.models.length === 1 ? '' : 's'}
                  </div>
                </div>
                {!isRegistered && (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busy}
                    onClick={() => void handleRegisterDiscovered(rt)}
                  >
                    Pin
                  </button>
                )}
              </div>
            );
          })}

          {registered.map((rt) => (
            <div key={rt.id} className="runtime-row" data-testid={`runtime-registered-${rt.id}`}>
              <div className="runtime-row-main">
                <div className="runtime-row-title">
                  <span>{rt.name}</span>
                  <span className="status-pill neutral">{RUNTIME_KIND_LABELS[rt.kind]}</span>
                </div>
                <div className="row-sub">{rt.baseUrl}</div>
              </div>
              <button
                type="button"
                className="icon-circle"
                aria-label={`Remove ${rt.name}`}
                disabled={busy}
                onClick={() => void handleDeleteRuntime(rt.id)}
              >
                <Trash2 size={14} strokeWidth={1.6} />
              </button>
            </div>
          ))}
        </div>

        <form className="modal-form" onSubmit={(e) => void handleAddRuntime(e)}>
          <div className="settings-grid-2">
            <label className="field-label">
              <span>Name</span>
              <input
                type="text"
                className="field-input"
                placeholder="Workstation llama.cpp"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label className="field-label">
              <span>Runtime</span>
              <UiSelect
                className="field-input"
                ariaLabel="Runtime"
                value={kind}
                onChange={(next) => setKind(next as LocalRuntimeKind)}
                options={Object.entries(RUNTIME_KIND_LABELS).map(([value, label]) => ({ value, label }))}
              />
            </label>
          </div>
          <div className="settings-inline-row">
            <label className="field-label" style={{ flex: 1 }}>
              <span>Endpoint URL</span>
              <input
                type="url"
                className="field-input"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="http://127.0.0.1:8080"
                required
              />
            </label>
            <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
              <Plus size={13} strokeWidth={2} />
              <span>Add</span>
            </button>
          </div>
        </form>
      </div>

      {/* 2. SSH tunnels */}
      <div className="settings-card">
        <div>
          <div className="settings-card-title">SSH tunnels</div>
          <div className="settings-card-sub">Forward a remote machine onto 127.0.0.1 via OpenSSH.</div>
        </div>

        {tunnels.length > 0 && (
          <div className="runtime-list">
            {tunnels.map((tun) => {
              const st = statusById.get(tun.id);
              const isConnected = st?.state === 'connected';
              const cmd = commands[tun.id] ?? '';
              return (
                <div key={tun.id} className="runtime-row" data-testid={`ssh-tunnel-${tun.id}`}>
                  <div className="runtime-row-main">
                    <div className="runtime-row-title">
                      <span>{tun.name}</span>
                      <span className={`status-pill ${isConnected ? 'success' : 'neutral'}`}>
                        {st?.state ?? 'disconnected'}
                      </span>
                    </div>
                    <div className="row-sub">
                      {tun.sshUser}@{tun.sshHost}:{tun.sshPort} · :{tun.localPort} → :{tun.remotePort}
                    </div>
                    {st?.error && (
                      <div className="row-sub" style={{ color: 'var(--status-danger)' }}>
                        {st.error}
                      </div>
                    )}
                  </div>
                  <div className="panel-inline-actions">
                    {cmd && (
                      <button
                        type="button"
                        className="icon-circle"
                        title="Copy SSH command"
                        onClick={() => copyText(cmd, 'SSH command')}
                      >
                        <Copy size={13} strokeWidth={1.6} />
                      </button>
                    )}
                    {isConnected ? (
                      <button
                        type="button"
                        className="btn btn-neutral btn-sm"
                        disabled={busy}
                        onClick={() => void handleTunnelAction(tun.id, 'disconnect')}
                      >
                        <Unplug size={13} strokeWidth={1.7} />
                        <span>Disconnect</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={busy}
                        onClick={() => void handleTunnelAction(tun.id, 'connect')}
                      >
                        <PlugZap size={13} strokeWidth={1.7} />
                        <span>Connect</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="icon-circle"
                      aria-label={`Delete ${tun.name}`}
                      disabled={busy}
                      onClick={() => void handleTunnelAction(tun.id, 'delete')}
                    >
                      <Trash2 size={13} strokeWidth={1.6} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <form className="modal-form" onSubmit={(e) => void handleAddTunnel(e)}>
          <div className="settings-grid-2">
            <label className="field-label">
              <span>Label</span>
              <input
                type="text"
                className="field-input"
                placeholder="Home Linux Box"
                value={tunnelName}
                onChange={(e) => setTunnelName(e.target.value)}
              />
            </label>
            <label className="field-label">
              <span>SSH host</span>
              <input
                type="text"
                className="field-input"
                placeholder="192.168.1.50"
                value={sshHost}
                onChange={(e) => setSshHost(e.target.value)}
                required
              />
            </label>
          </div>
          <div className="settings-grid-3">
            <label className="field-label">
              <span>User</span>
              <input
                type="text"
                className="field-input"
                value={sshUser}
                onChange={(e) => setSshUser(e.target.value)}
                required
              />
            </label>
            <label className="field-label">
              <span>SSH port</span>
              <input
                type="number"
                className="field-input"
                value={sshPort}
                onChange={(e) => setSshPort(e.target.value)}
              />
            </label>
            <label className="field-label">
              <span>Local → Remote</span>
              <div className="field-row">
                <input
                  type="number"
                  className="field-input"
                  value={localPort}
                  onChange={(e) => setLocalPort(e.target.value)}
                  title="Local port"
                />
                <input
                  type="number"
                  className="field-input"
                  value={remotePort}
                  onChange={(e) => setRemotePort(e.target.value)}
                  title="Remote port"
                />
              </div>
            </label>
          </div>
          <div className="settings-inline-row">
            <label className="field-label" style={{ flex: 1 }}>
              <span>Key path (optional)</span>
              <input
                type="text"
                className="field-input"
                placeholder="~/.ssh/id_ed25519"
                value={identityFile}
                onChange={(e) => setIdentityFile(e.target.value)}
              />
            </label>
            <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
              <Plus size={13} strokeWidth={2} />
              <span>Add</span>
            </button>
          </div>
        </form>
      </div>

      {/* 3. Client pairing */}
      <div className="settings-card">
        <div>
          <div className="settings-card-title">Client pairing</div>
          <div className="settings-card-sub">Single-use code for local CLI or MCP clients.</div>
        </div>

        <div className="settings-inline-row">
          <input
            type="text"
            className="field-input"
            value={pairLabel}
            onChange={(e) => setPairLabel(e.target.value)}
            placeholder="Client label"
          />
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busy}
            onClick={() => void handleGenerateCode()}
            data-testid="generate-pairing-code-btn"
          >
            Generate code
          </button>
        </div>

        {pairingCode && (
          <div className="pairing-code-box" data-testid="pairing-code-display">
            <div>
              <div className="pairing-code-value">{pairingCode.code}</div>
              <div className="row-sub">
                Expires {new Date(pairingCode.expiresAt).toLocaleTimeString()}
              </div>
            </div>
            <button
              type="button"
              className="btn btn-neutral btn-sm"
              onClick={() => copyText(pairingCode.code, 'pairing code')}
            >
              <Copy size={13} strokeWidth={1.7} />
              <span>Copy</span>
            </button>
          </div>
        )}

        {sessions.length > 0 && (
          <div className="runtime-list">
            {sessions.map((sess) => {
              const revoked = Boolean(sess.revokedAt);
              return (
                <div key={sess.id} className="runtime-row" data-testid={`paired-session-${sess.id}`}>
                  <div className="runtime-row-main">
                    <div className="runtime-row-title">
                      <span>{sess.label}</span>
                      <span className={`status-pill ${revoked ? 'neutral' : 'success'}`}>
                        {revoked ? 'Revoked' : 'Active'}
                      </span>
                    </div>
                    <div className="row-sub">
                      Expires {new Date(sess.expiresAt).toLocaleDateString()}
                    </div>
                  </div>
                  {!revoked && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={busy}
                      onClick={() => void handleRevokeSession(sess.id)}
                    >
                      Revoke
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
