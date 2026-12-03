import { useEffect, useState } from 'react';
import { Square } from 'lucide-react';
import type { OverlayStateSnapshot } from '../types.js';

export function OverlayPill() {
  const [state, setState] = useState<OverlayStateSnapshot>({
    visible: false,
    botId: null,
    botName: 'Sanctum',
    status: 'idle',
    text: 'All bots idle',
  });

  useEffect(() => {
    if (!window.sanctum) return;
    const unsub = window.sanctum.onOverlayState((next) => {
      setState(next);
    });
    return unsub;
  }, []);

  return (
    <div className="overlay-root" data-testid="glanceable-overlay">
      <button
        type="button"
        className="overlay-main-btn"
        onClick={() => void window.sanctum?.focusBot(state.botId)}
      >
        <span
          className={`status-dot ${state.status === 'needs_you' ? 'amber' : 'working'}`}
          aria-hidden="true"
        />
        <span className={`overlay-text ${state.status === 'needs_you' ? 'needs-you' : ''}`}>
          {state.text}
        </span>
      </button>
      <button
        type="button"
        className="overlay-stop-btn"
        aria-label="Stop all bots"
        onClick={() => void window.sanctum?.stopAll()}
      >
        <Square size={10} strokeWidth={2} fill="currentColor" />
        <span>Stop</span>
      </button>
    </div>
  );
}
