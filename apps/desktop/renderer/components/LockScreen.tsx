import { useState, type FormEvent } from 'react';
import { Eye, EyeOff, Fingerprint, Lock } from 'lucide-react';
import type { AppLockStatus } from '@sanctum/contracts';
import sanctumLogo from '../assets/logo.jpg';

interface LockScreenProps {
  readonly status: AppLockStatus;
  readonly onUnlocked: (nextStatus: AppLockStatus) => void;
}

export function LockScreen({ status, onUnlocked }: LockScreenProps) {
  const [passphrase, setPassphrase] = useState('');
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canUsePassphrase = status.mode === 'passphrase' || status.mode === 'both';
  const canUseHello =
    status.windowsHelloAvailable && (status.mode === 'windows_hello' || status.mode === 'both');

  const handlePassphraseSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!passphrase || busy || !window.sanctum?.unlockApp) return;
    setBusy(true);
    setError(null);
    try {
      const res = await window.sanctum.unlockApp({ method: 'passphrase', passphrase });
      if (res.ok && res.data.status && !res.data.status.locked) {
        setPassphrase('');
        onUnlocked(res.data.status);
      } else {
        setError(res.data.message ?? 'Incorrect passphrase.');
      }
    } catch {
      setError('Could not reach local Sanctum daemon.');
    } finally {
      setBusy(false);
    }
  };

  const handleWindowsHello = async () => {
    if (busy || !window.sanctum?.unlockApp) return;
    setBusy(true);
    setError(null);
    try {
      const res = await window.sanctum.unlockApp({ method: 'windows_hello' });
      if (res.ok && res.data.status && !res.data.status.locked) {
        onUnlocked(res.data.status);
      } else {
        setError(res.data.message ?? 'Windows Hello verification failed.');
      }
    } catch {
      setError('Windows Hello verification failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="v24-lock-screen"
      role="dialog"
      aria-modal="true"
      aria-labelledby="sanctum-lock-title"
      data-testid="app-lock-screen"
    >
      <div className="v24-lock-card">
        <img src={sanctumLogo} alt="Sanctum" className="v24-lock-logo" />
        <div className="v24-lock-heading">
          <Lock size={16} aria-hidden="true" />
          <h1 id="sanctum-lock-title">Sanctum is locked</h1>
        </div>
        <p className="v24-lock-sub">
          Your local chats, memories, and secrets are protected by the local daemon.
        </p>

        {canUsePassphrase && (
          <form onSubmit={(e) => void handlePassphraseSubmit(e)} className="v24-lock-form">
            <label htmlFor="sanctum-lock-pass" className="sr-only">
              Passphrase
            </label>
            <div className="v24-lock-input-wrap">
              <input
                id="sanctum-lock-pass"
                type={showPassphrase ? 'text' : 'password'}
                className="v24-lock-input"
                placeholder="Enter passphrase"
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
                autoFocus
                disabled={busy}
                data-testid="lock-passphrase-input"
              />
              <button
                type="button"
                className="v24-lock-eye"
                onClick={() => setShowPassphrase((v) => !v)}
                aria-label={showPassphrase ? 'Hide passphrase' : 'Show passphrase'}
              >
                {showPassphrase ? <EyeOff size={15} /> : <Eye size={15} />}
              </button>
            </div>
            <button
              type="submit"
              className="btn-primary v24-lock-submit"
              disabled={busy || !passphrase}
              data-testid="lock-unlock-btn"
            >
              {busy ? 'Unlocking...' : 'Unlock'}
            </button>
          </form>
        )}

        {canUseHello && (
          <button
            type="button"
            className="btn-secondary v24-lock-hello"
            disabled={busy}
            onClick={() => void handleWindowsHello()}
            data-testid="lock-hello-btn"
          >
            <Fingerprint size={15} aria-hidden="true" />
            <span>Unlock with Windows Hello</span>
          </button>
        )}

        {error && (
          <div className="v24-lock-error" role="alert" data-testid="lock-error">
            {error}
          </div>
        )}
      </div>
    </div>
  );
}
