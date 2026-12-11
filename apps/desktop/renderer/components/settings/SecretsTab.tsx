import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Check, KeyRound, Plus, Shield, Trash2 } from 'lucide-react';
import type { Bot, SecretKind, SecretMetadata } from '@sanctum/contracts';
import { UiSelect } from '../UiSelect.js';

interface SecretsTabProps {
  readonly bots: readonly Bot[];
}

const ONE_PASSWORD_KEY = 'sanctum-onepassword-cli-enabled';

function readOnePasswordPref(): boolean {
  try {
    return window.localStorage.getItem(ONE_PASSWORD_KEY) === 'true';
  } catch {
    return false;
  }
}

export function SecretsTab({ bots }: SecretsTabProps) {
  const [secrets, setSecrets] = useState<SecretMetadata[]>([]);
  const [loading, setLoading] = useState(true);
  const [showAddForm, setShowAddForm] = useState(false);
  const [grantedMap, setGrantedMap] = useState<Record<string, Set<string>>>({});
  const [onePasswordEnabled, setOnePasswordEnabled] = useState<boolean>(readOnePasswordPref);

  const [label, setLabel] = useState('');
  const [kind, setKind] = useState<SecretKind>('login');
  const [originDomain, setOriginDomain] = useState('');
  const [username, setUsername] = useState('');
  const [secretValue, setSecretValue] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const loadSecrets = useCallback(async () => {
    if (!window.sanctum) {
      setLoading(false);
      return;
    }
    try {
      const res = await window.sanctum.listSecrets();
      if (res.ok && Array.isArray(res.data.secrets)) {
        setSecrets(res.data.secrets);
      }
      setError(null);
    } catch {
      setError('Could not load saved secrets.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSecrets();
  }, [loadSecrets]);

  const handleToggleOnePassword = () => {
    const next = !onePasswordEnabled;
    setOnePasswordEnabled(next);
    try {
      window.localStorage.setItem(ONE_PASSWORD_KEY, String(next));
    } catch {
      // ignore
    }
  };

  const handleAddSecret = async (e: FormEvent) => {
    e.preventDefault();
    if (!window.sanctum) return;
    if (!label.trim() || !originDomain.trim() || !secretValue) {
      setError('Label, pinned origin domain, and secret value are required.');
      return;
    }

    const rawValue = secretValue;
    // Clear plaintext immediately from React state
    setSecretValue('');
    setSubmitting(true);
    setError(null);
    setStatusMessage(null);

    try {
      const res = await window.sanctum.createSecret({
        label: label.trim(),
        kind,
        originDomain: originDomain.trim(),
        username: username.trim() || null,
        value: rawValue,
      });
      if (!res.ok || !res.data.secret) {
        setError(res.data.message || 'Could not save secret.');
        return;
      }
      setSecrets((prev) => [...prev, res.data.secret!]);
      setLabel('');
      setOriginDomain('');
      setUsername('');
      setKind('login');
      setShowAddForm(false);
      setStatusMessage(
        'Saved encrypted with Windows DPAPI. Secret values are never shown back or sent to models.',
      );
    } catch {
      setError('Could not save secret.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteSecret = async (secretId: string) => {
    if (!window.sanctum) return;
    setError(null);
    const res = await window.sanctum.deleteSecret(secretId);
    if (!res.ok) {
      setError(res.data.message || 'Could not delete secret.');
      return;
    }
    setSecrets((prev) => prev.filter((s) => s.id !== secretId));
    setGrantedMap((prev) => {
      const next = { ...prev };
      delete next[secretId];
      return next;
    });
  };

  const handleToggleGrant = async (botId: string, secretId: string) => {
    if (!window.sanctum) return;
    setError(null);
    const currentSet = grantedMap[secretId] ?? new Set<string>();
    const isGranted = currentSet.has(botId);
    const res = isGranted
      ? await window.sanctum.revokeSecret(botId, secretId)
      : await window.sanctum.grantSecret(botId, secretId);
    if (!res.ok) {
      setError(res.data.message || 'Could not update bot secret grant.');
      return;
    }
    setGrantedMap((prev) => {
      const nextSet = new Set(prev[secretId] ?? []);
      if (isGranted) {
        nextSet.delete(botId);
      } else {
        nextSet.add(botId);
      }
      return { ...prev, [secretId]: nextSet };
    });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }} data-testid="tab-secrets">
      <div className="settings-notice">
        Secrets are encrypted locally with Windows DPAPI and pinned to an exact origin. Bots only
        see opaque labels and inject credentials blindly via <code>fill_secret</code> — plaintext
        never enters chat or prompts.
      </div>

      {error && (
        <div className="settings-notice danger" role="alert">
          {error}
        </div>
      )}
      {statusMessage && <div className="settings-notice success">{statusMessage}</div>}

      <div className="settings-section">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <span className="settings-section-label">Saved secrets</span>
          <button
            type="button"
            className="btn btn-primary"
            data-testid="add-secret-toggle-btn"
            onClick={() => setShowAddForm((prev) => !prev)}
          >
            <Plus size={14} strokeWidth={1.8} />
            <span>Add secret</span>
          </button>
        </div>

        {showAddForm && (
          <form
            className="settings-form-box"
            data-testid="add-secret-form"
            onSubmit={(e) => void handleAddSecret(e)}
          >
            <div className="settings-inline-row">
              <div className="form-field">
                <label htmlFor="secret-label" className="form-label">
                  Label
                </label>
                <input
                  id="secret-label"
                  data-testid="secret-label-input"
                  className="form-input"
                  placeholder="GitHub Personal Token"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  required
                />
              </div>
              <div className="form-field">
                <label htmlFor="secret-kind" className="form-label">
                  Type
                </label>
                <UiSelect
                  id="secret-kind"
                  testId="secret-kind-select"
                  ariaLabel="Type"
                  className="settings-select"
                  value={kind}
                  onChange={(next) => setKind(next as SecretKind)}
                  options={[
                    { value: 'login', label: 'Website login' },
                    { value: 'api_key', label: 'API key / token' },
                    { value: 'app_password', label: 'App password' },
                    { value: 'onepassword_ref', label: '1Password reference' },
                  ]}
                />
              </div>
            </div>

            <div className="settings-inline-row">
              <div className="form-field">
                <label htmlFor="secret-origin" className="form-label">
                  Pinned origin domain
                </label>
                <input
                  id="secret-origin"
                  data-testid="secret-origin-input"
                  className="form-input"
                  placeholder="https://github.com"
                  value={originDomain}
                  onChange={(e) => setOriginDomain(e.target.value)}
                  required
                />
              </div>
              <div className="form-field">
                <label htmlFor="secret-username" className="form-label">
                  Username (optional)
                </label>
                <input
                  id="secret-username"
                  data-testid="secret-username-input"
                  className="form-input"
                  placeholder="you@example.com"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                />
              </div>
            </div>

            <div className="form-field">
              <label htmlFor="secret-value" className="form-label">
                Secret value (encrypted immediately, never displayed again)
              </label>
              <input
                id="secret-value"
                data-testid="secret-value-input"
                type="password"
                autoComplete="new-password"
                className="form-input"
                placeholder={kind === 'onepassword_ref' ? 'op://Vault/Item/password' : '••••••••••••'}
                value={secretValue}
                onChange={(e) => setSecretValue(e.target.value)}
                required
              />
            </div>

            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  setSecretValue('');
                  setShowAddForm(false);
                }}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                data-testid="secret-submit-btn"
                disabled={submitting}
              >
                {submitting ? 'Encrypting...' : 'Save secret'}
              </button>
            </div>
          </form>
        )}

        {loading ? (
          <div className="skeleton-bar" style={{ width: '65%' }} />
        ) : secrets.length === 0 ? (
          <div className="settings-notice">
            No secrets saved yet. Add a login or API key to let approved bots sign in blindly.
          </div>
        ) : (
          <div className="settings-group" data-testid="secrets-list">
            {secrets.map((secret) => (
              <div key={secret.id} className="settings-row" data-testid={`secret-row-${secret.id}`}>
                <div className="settings-row-info">
                  <div
                    className="settings-row-title"
                    style={{ display: 'flex', alignItems: 'center', gap: 8 }}
                  >
                    <KeyRound size={15} strokeWidth={1.6} />
                    <span>{secret.label}</span>
                    <span className="status-pill neutral">{secret.kind}</span>
                  </div>
                  <div className="settings-row-sub">
                    Origin: {secret.originDomain}
                    {secret.username ? ` · ${secret.username}` : ''}
                  </div>
                  {bots.length > 0 && (
                    <div className="bot-toggle-chips" aria-label={`Grant ${secret.label} to bots`}>
                      {bots.map((bot) => {
                        const isGranted = grantedMap[secret.id]?.has(bot.id) ?? false;
                        return (
                          <button
                            key={bot.id}
                            type="button"
                            aria-pressed={isGranted}
                            data-testid={`grant-secret-${secret.label}-${bot.name}`}
                            className={`bot-toggle-chip ${isGranted ? 'enabled' : ''}`}
                            onClick={() => void handleToggleGrant(bot.id, secret.id)}
                          >
                            {isGranted && <Check size={12} strokeWidth={2.2} />}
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
                  aria-label={`Delete ${secret.label}`}
                  data-testid={`delete-secret-${secret.label}`}
                  onClick={() => void handleDeleteSecret(secret.id)}
                >
                  <Trash2 size={15} strokeWidth={1.6} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="settings-section">
        <div className="settings-section-label">1Password CLI integration (optional)</div>
        <div className="settings-group">
          <div className="settings-row">
            <div className="settings-row-info">
              <div
                className="settings-row-title"
                style={{ display: 'flex', alignItems: 'center', gap: 8 }}
              >
                <Shield size={15} strokeWidth={1.6} />
                <span>Use local 1Password CLI (`op`)</span>
              </div>
              <div className="settings-row-sub">
                Reads <code>onepassword_ref</code> items on demand via local <code>op</code> CLI.
                Plaintext is never cached to disk.
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={onePasswordEnabled}
              aria-label="Enable 1Password CLI integration"
              data-testid="onepassword-toggle"
              className="settings-toggle"
              onClick={handleToggleOnePassword}
            >
              <span className="settings-toggle-thumb" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
