import type { ActivityEvent, ActivityEventKind } from '@sanctum/contracts';

interface ActivityLogViewProps {
  readonly events: ReadonlyArray<ActivityEvent>;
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

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export function ActivityLogView({ events }: ActivityLogViewProps) {
  return (
    <div className="panel-stack" data-testid="panel-activity">
      {events.length === 0 ? (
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
      )}
    </div>
  );
}
