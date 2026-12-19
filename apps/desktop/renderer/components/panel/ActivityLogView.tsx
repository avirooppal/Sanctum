import { useState } from 'react';
import type { ActivityEvent, ActivityEventKind, RunTrace } from '@sanctum/contracts';

interface ActivityLogViewProps {
  readonly events: ReadonlyArray<ActivityEvent>;
  readonly traces?: ReadonlyArray<RunTrace>;
}

function kindLabel(kind: ActivityEventKind): string {
  switch (kind) {
    case 'tool_call':
      return 'Tool';
    case 'approval':
      return 'Approval';
    case 'egress':
      return 'Web';
    case 'takeover':
      return 'Takeover';
    case 'routine':
      return 'Routine';
    case 'global_stop':
      return 'Stop';
    case 'error':
      return 'Error';
  }
}

function traceKindLabel(kind: RunTrace['kind']): string {
  switch (kind) {
    case 'llm_turn':
      return 'Model';
    case 'tool_call':
      return 'Tool';
    case 'retry':
      return 'Retry';
  }
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function ActivityLogView({ events, traces = [] }: ActivityLogViewProps) {
  const [tab, setTab] = useState<'events' | 'traces'>('events');

  return (
    <div className="panel-stack" data-testid="panel-activity">
      <div className="panel-row" style={{ gap: '6px' }}>
        <button
          type="button"
          className={`btn-secondary ${tab === 'events' ? 'active' : ''}`}
          aria-pressed={tab === 'events'}
          data-testid="activity-tab-events"
          onClick={() => setTab('events')}
        >
          Events ({events.length})
        </button>
        <button
          type="button"
          className={`btn-secondary ${tab === 'traces' ? 'active' : ''}`}
          aria-pressed={tab === 'traces'}
          data-testid="activity-tab-traces"
          onClick={() => setTab('traces')}
        >
          Traces ({traces.length})
        </button>
      </div>

      {tab === 'events' ? (
        events.length === 0 ? (
          <div className="panel-empty">
            <div className="row-title">No activity yet</div>
            <div className="row-sub">
              Tool calls, approvals, routines, and control handoffs appear here.
            </div>
          </div>
        ) : (
          <div className="panel-card" data-testid="activity-list">
            {events.map((ev) => (
              <div key={ev.id} className="panel-row panel-row-col" data-testid="activity-item">
                <div className="activity-head">
                  <span
                    className={`micro-tag ${ev.kind === 'error' || ev.kind === 'global_stop' ? 'danger' : ''}`}
                  >
                    {kindLabel(ev.kind)}
                  </span>
                  <span className="activity-time tabular-nums">{formatTime(ev.createdAt)}</span>
                </div>
                <div className="activity-summary">{ev.summary}</div>
              </div>
            ))}
          </div>
        )
      ) : traces.length === 0 ? (
        <div className="panel-empty">
          <div className="row-title">No run traces yet</div>
          <div className="row-sub">
            Prompts, replies, tool calls, results, retries, and timing appear here.
          </div>
        </div>
      ) : (
        <div className="panel-card" data-testid="trace-list">
          {traces.map((tr) => (
            <details key={tr.id} className="panel-row panel-row-col" data-testid="trace-item">
              <summary className="activity-head" style={{ cursor: 'pointer' }}>
                <span className={`micro-tag ${!tr.ok || tr.kind === 'retry' ? 'danger' : ''}`}>
                  {traceKindLabel(tr.kind)}
                </span>
                <span className="activity-summary" style={{ flex: 1 }}>
                  {tr.toolName ?? tr.stage ?? tr.modelId ?? 'step'}
                  {tr.retryCount > 0 ? ` · retries: ${tr.retryCount}` : ''}
                </span>
                <span className="activity-time tabular-nums">
                  {formatDuration(tr.durationMs)} · {formatTime(tr.createdAt)}
                </span>
              </summary>
              <div
                style={{
                  marginTop: '6px',
                  fontFamily: 'var(--font-mono, "JetBrains Mono", monospace)',
                  fontSize: '11px',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '6px',
                }}
              >
                {tr.modelId && <div>Model: {tr.modelId}</div>}
                {tr.promptJson && (
                  <div>
                    <strong>Prompt:</strong>
                    <pre style={{ margin: '2px 0', maxHeight: '140px', overflow: 'auto' }}>
                      {tr.promptJson}
                    </pre>
                  </div>
                )}
                {tr.thinkingText && (
                  <div>
                    <strong>Thinking:</strong>
                    <pre style={{ margin: '2px 0', maxHeight: '100px', overflow: 'auto' }}>
                      {tr.thinkingText}
                    </pre>
                  </div>
                )}
                {tr.replyText && (
                  <div>
                    <strong>Reply:</strong>
                    <pre style={{ margin: '2px 0', maxHeight: '140px', overflow: 'auto' }}>
                      {tr.replyText}
                    </pre>
                  </div>
                )}
                {tr.toolArgsJson && (
                  <div>
                    <strong>Tool args:</strong>
                    <pre style={{ margin: '2px 0', maxHeight: '100px', overflow: 'auto' }}>
                      {tr.toolArgsJson}
                    </pre>
                  </div>
                )}
                {tr.toolResultText && (
                  <div>
                    <strong>Tool result:</strong>
                    <pre style={{ margin: '2px 0', maxHeight: '140px', overflow: 'auto' }}>
                      {tr.toolResultText}
                    </pre>
                  </div>
                )}
                {tr.errorText && (
                  <div>
                    <strong>Error:</strong> {tr.errorText}
                  </div>
                )}
              </div>
            </details>
          ))}
        </div>
      )}
    </div>
  );
}
