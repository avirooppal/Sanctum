import type { UsageDaily } from '@sanctum/contracts';

interface UsageViewProps {
  readonly usage: ReadonlyArray<UsageDaily>;
}

export function UsageView({ usage }: UsageViewProps) {
  const totalRuns = usage.reduce((sum, u) => sum + u.runsCount, 0);
  const totalToolCalls = usage.reduce((sum, u) => sum + u.toolCallsCount, 0);
  const totalPrompt = usage.reduce((sum, u) => sum + u.promptTokens, 0);
  const totalCompletion = usage.reduce((sum, u) => sum + u.completionTokens, 0);
  const totalTokens = totalPrompt + totalCompletion;
  const totalMinutes = Math.round(
    usage.reduce((sum, u) => sum + u.containerSeconds, 0) / 60,
  );
  const barPct = Math.min(100, totalTokens > 0 ? Math.max(8, Math.round((totalTokens / 250_000) * 100)) : 0);

  return (
    <div className="panel-stack" data-testid="panel-usage">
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
