import { useEffect, useState } from 'react';
import { Hand, Maximize2, Monitor, Play, Power, RotateCcw, X } from 'lucide-react';
import type { Bot, ComputerSession } from '@sanctum/contracts';

type ComputerSessionWithOptionalUrl = ComputerSession & {
  readonly novncUrl?: string | null;
};

/**
 * Validates that a noVNC iframe URL is strictly loopback HTTP (127.0.0.1 or localhost
 * with an explicit port). Rejects external hosts, non-HTTP schemes, credentials, and missing ports.
 */
function validateLocalNovncHttpUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost') return null;
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function resolveNovncIframeUrl(session: ComputerSessionWithOptionalUrl | null): string | null {
  if (!session) return null;
  if (typeof session.novncUrl === 'string' && session.novncUrl.trim().length > 0) {
    return validateLocalNovncHttpUrl(session.novncUrl);
  }
  // Mock container runtime has no live HTTP noVNC server unless an explicit novncUrl is supplied
  if (session.containerId.startsWith('mock-')) return null;
  if (!session.novncWsUrl) return null;
  try {
    const wsParsed = new URL(session.novncWsUrl);
    if (wsParsed.protocol !== 'ws:' && wsParsed.protocol !== 'http:') return null;
    if (wsParsed.username || wsParsed.password) return null;
    const host = wsParsed.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost') return null;
    const portNum = Number(wsParsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
    const httpUrl = new URL(wsParsed.toString());
    httpUrl.protocol = 'http:';
    httpUrl.pathname = '/vnc.html';
    httpUrl.search = '?autoconnect=true&resize=scale';
    httpUrl.hash = '';
    return validateLocalNovncHttpUrl(httpUrl.toString());
  } catch {
    return null;
  }
}

interface ComputerTabProps {
  readonly bot: Bot;
  readonly available: boolean;
  readonly session: ComputerSessionWithOptionalUrl | null;
  readonly status: 'running' | 'paused_for_human' | 'stopped';
  readonly busy: boolean;
  readonly error: string | null;
  readonly onStart: () => void;
  readonly onTakeover: () => void;
  readonly onHandback: () => void;
  readonly onStop: () => void;
}

export function ComputerTab({
  bot,
  available,
  session,
  status,
  busy,
  error,
  onStart,
  onTakeover,
  onHandback,
  onStop,
}: ComputerTabProps) {
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setExpanded(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [expanded]);

  const statusLabel =
    status === 'paused_for_human'
      ? 'Paused — You have control'
      : status === 'running'
        ? 'Running'
        : 'Asleep';

  const statusPillClass =
    status === 'paused_for_human'
      ? 'status-pill amber'
      : status === 'running'
        ? 'status-pill success'
        : 'status-pill neutral';

  const novncIframeUrl = status !== 'stopped' ? resolveNovncIframeUrl(session) : null;

  const renderViewport = (large: boolean) => (
    <div
      className={`screen-bezel ${large ? 'screen-bezel-large' : ''}`}
      data-testid={large ? 'computer-expanded-viewport' : 'computer-viewport'}
    >
      {status === 'stopped' ? (
        <div className="screen-asleep">
          <Monitor size={24} strokeWidth={1.5} />
          <div className="screen-asleep-text">
            {bot.name}&apos;s computer starts automatically when needed.
          </div>
          {available && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              data-testid="computer-start-btn"
              disabled={busy}
              onClick={onStart}
            >
              <Play size={13} strokeWidth={2} />
              <span>Start now</span>
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="screen-browser">
            <div className="screen-url">
              {novncIframeUrl ?? session?.novncWsUrl ?? 'ws://127.0.0.1:6080/websockify'}
            </div>
            {novncIframeUrl ? (
              <iframe
                className="screen-novnc-iframe"
                data-testid={large ? 'computer-novnc-iframe-expanded' : 'computer-novnc-iframe'}
                src={novncIframeUrl}
                title={`${bot.name}'s isolated desktop`}
                sandbox="allow-scripts allow-same-origin"
              />
            ) : (
              <div className="screen-live-body">
                <Monitor size={large ? 28 : 20} strokeWidth={1.5} />
                <div className="screen-live-title">
                  {status === 'paused_for_human'
                    ? `You are controlling ${bot.name}'s screen`
                    : `${bot.name}'s isolated desktop`}
                </div>
                <div className="screen-live-sub">
                  {status === 'paused_for_human'
                    ? 'Bot loop paused until you hand control back.'
                    : 'Localhost noVNC stream active · zero host access'}
                </div>
              </div>
            )}
          </div>
          <div className="screen-dock" aria-hidden="true">
            <span />
            <span />
            <span />
          </div>
        </>
      )}
    </div>
  );

  return (
    <div className="panel-stack" data-testid="panel-computer">
      {renderViewport(false)}

      <div className="screen-meta-row">
        <span className="screen-caption">{bot.name}&apos;s screen</span>
        <span className={statusPillClass} data-testid="computer-status-pill">
          {statusLabel}
        </span>
      </div>

      {status === 'paused_for_human' && (
        <div className="taint-note" data-testid="computer-takeover-banner">
          You are in control — {bot.name} is paused until you hand back.
        </div>
      )}

      {error && (
        <div className="panel-error-inline" role="alert">
          {error}
        </div>
      )}

      {status !== 'stopped' && (
        <div className="computer-controls">
          {status === 'running' ? (
            <button
              type="button"
              className="btn btn-primary"
              data-testid="computer-takeover-btn"
              disabled={busy}
              onClick={onTakeover}
            >
              <Hand size={14} strokeWidth={1.8} />
              <span>Take control</span>
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-amber"
              data-testid="computer-handback-btn"
              disabled={busy}
              onClick={onHandback}
            >
              <RotateCcw size={14} strokeWidth={1.8} />
              <span>Hand back</span>
            </button>
          )}

          <button
            type="button"
            className="btn btn-neutral"
            data-testid="computer-expand-btn"
            onClick={() => setExpanded(true)}
          >
            <Maximize2 size={14} strokeWidth={1.7} />
            <span>Expand</span>
          </button>

          <button
            type="button"
            className="btn btn-ghost"
            data-testid="computer-stop-btn"
            disabled={busy}
            onClick={onStop}
          >
            <Power size={14} strokeWidth={1.7} />
            <span>Put to sleep</span>
          </button>
        </div>
      )}

      {!available && (
        <div className="panel-hint">
          Container runtime is not connected. Start WSL2 with Podman or Docker to run bot computers.
        </div>
      )}

      {expanded && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`${bot.name}'s screen expanded`}
          onClick={() => setExpanded(false)}
        >
          <div className="modal-card modal-card-wide" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div className="modal-title">{bot.name}&apos;s computer</div>
              <button
                type="button"
                className="icon-circle"
                aria-label="Close expanded screen"
                onClick={() => setExpanded(false)}
              >
                <X size={16} strokeWidth={1.6} />
              </button>
            </div>
            {renderViewport(true)}
            <div className="modal-footer">
              {status === 'running' ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={onTakeover}
                >
                  <Hand size={14} strokeWidth={1.8} />
                  <span>Take control</span>
                </button>
              ) : status === 'paused_for_human' ? (
                <button
                  type="button"
                  className="btn btn-amber"
                  disabled={busy}
                  onClick={onHandback}
                >
                  <RotateCcw size={14} strokeWidth={1.8} />
                  <span>Hand back</span>
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn-neutral"
                onClick={() => setExpanded(false)}
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
