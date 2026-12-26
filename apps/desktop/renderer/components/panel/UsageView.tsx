import { useEffect, useState } from 'react';
import type { ContextBreakdown, ContextSlotName, UsageDaily } from '@sanctum/contracts';

interface UsageViewProps {
  readonly usage: ReadonlyArray<UsageDaily>;
  readonly activeThreadId?: string | null;
}

const SLOT_LABELS: Record<ContextSlotName, string> = {
  system: 'System & instructions',
  user_profile: 'User profile',
  bot_memory: 'Bot memory',
  entity_graph: 'Known entities',
  rolling_summary: 'Rolling summary',
  rag_web: 'Web & docs',
  recent_turns: 'Recent turns',
};

export function UsageView({ usage, activeThreadId }: UsageViewProps) {
  const [breakdown, setBreakdown] = useState<ContextBreakdown | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!activeThreadId || !window.sanctum?.getThreadContext) {
      setBreakdown(null);
      return;
    }
    void window.sanctum
      .getThreadContext(activeThreadId)
      .then((res) => {
        if (!cancelled && res.ok) {
          setBreakdown(res.data.breakdown ?? null);
        }
      })
      .catch(() => {
        if (!cancelled) setBreakdown(null);
      });
    return () => {
      cancelled = true;
    };
  }, [activeThreadId]);

  const totalRuns = usage.reduce((sum, u) => sum + u.runsCount, 0);
  const totalToolCalls = usage.reduce((sum, u) => sum + u.toolCallsCount, 0);
  const totalPrompt = usage.reduce((sum, u) => sum + u.promptTokens, 0);
  const totalCompletion = usage.reduce((sum, u) => sum + u.completionTokens, 0);
  const totalTokens = totalPrompt + totalCompletion;
  const totalMinutes = Math.round(
    usage.reduce((sum, u) => sum + u.containerSeconds, 0) / 60,
  );
  const barPct = Math.min(100, totalTokens > 0 ? Math.max(8, Math.round((totalTokens / 250_000) * 100)) : 0);

  const ctxPct = breakdown
    ? Math.min(100, Math.round((breakdown.totalUsedTokens / Math.max(1, breakdown.contextLimitTokens)) * 100))
    : 0;

  return (
    <div className="panel-stack" data-testid="panel-usage">
      {breakdown && (
        <div data-testid="context-inspector">
          <div className="panel-section-label">Context inspector (latest turn)</div>
          <div className="panel-card">
            <div className="panel-row panel-row-col">
              <div className="panel-row-top">
                <div className="row-title">Context window</div>
                <span className="row-sub tabular-nums" data-testid="context-inspector-total">
                  {breakdown.totalUsedTokens.toLocaleString()} / {breakdown.contextLimitTokens.toLocaleString()} tok ({ctxPct}%)
                </span>
              </div>
              <div className="usage-bar" aria-hidden="true">
                <div className="usage-fill" style={{ width: `${Math.max(4, ctxPct)}%` }} />
              </div>
            </div>
            {breakdown.slots
              .filter((s) => s.usedTokens > 0 || s.slot === 'system' || s.slot === 'recent_turns')
              .map((slot) => (
                <div key={slot.slot} className="panel-row">
                  <span className="row-sub">
                    {SLOT_LABELS[slot.slot]}
                    {slot.tainted ? ' (untrusted)' : ''}
                  </span>
                  <span className="row-title tabular-nums">
                    {slot.usedTokens.toLocaleString()} / {slot.allocatedTokens.toLocaleString()}
                  </span>
                </div>
              ))}
          </div>
        </div>
      )}

      <div className="panel-card">
        <div className="panel-row panel-row-col">
          <div className="panel-row-top">
            <div className="row-title">Local activity</div>
            <span className="row-sub tabular-nums" data-testid="usage-total-tokens">
              {totalTokens.toLocaleString()} tokens
            </span>
          </div>
          <div className="usage-bar" aria-hidden="true">
            <div className="usage-fill" style={{ width: `${barPct}%` }} />
          </div>
        </div>
        <div className="panel-row">
          <span className="row-sub">Runs</span>
          <span className="row-title tabular-nums" data-testid="usage-runs-count">
            {totalRuns.toLocaleString()}
          </span>
        </div>
        <div className="panel-row">
          <span className="row-sub">Tool calls</span>
          <span className="row-title tabular-nums" data-testid="usage-tools-count">
            {totalToolCalls.toLocaleString()}
          </span>
        </div>
        <div className="panel-row">
          <span className="row-sub">Prompt / Completion</span>
          <span className="row-title tabular-nums">
            {totalPrompt.toLocaleString()} / {totalCompletion.toLocaleString()}
          </span>
        </div>
        <div className="panel-row">
          <span className="row-sub">Computer time</span>
          <span className="row-title tabular-nums">{totalMinutes} min</span>
        </div>
      </div>

      {usage.length > 0 && (
        <div>
          <div className="panel-section-label">Daily breakdown</div>
          <div className="panel-card">
            {usage.slice(0, 14).map((row) => (
              <div key={`${row.dateUtc}-${row.modelId}`} className="panel-row">
                <div>
                  <div className="row-title tabular-nums">{row.dateUtc}</div>
                  <div className="row-sub">{row.modelId}</div>
                </div>
                <div className="usage-day-meta tabular-nums">
                  <div className="row-title">{row.runsCount} runs</div>
                  <div className="row-sub">
                    {(row.promptTokens + row.completionTokens).toLocaleString()} tok
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
