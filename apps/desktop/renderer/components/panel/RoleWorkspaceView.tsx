import { useCallback, useEffect, useState } from 'react';
import { Check, Clock, FileText, Mail, RefreshCw, Trash2, X } from 'lucide-react';
import type {
  Bot,
  CodeSession,
  InboxDigest,
  ResearchJob,
  ReviewFinding,
  VoiceProfile,
} from '@sanctum/contracts';

interface RoleWorkspaceViewProps {
  readonly bot: Bot;
}

export function RoleWorkspaceView({ bot }: RoleWorkspaceViewProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Researcher state
  const [researchJobs, setResearchJobs] = useState<ResearchJob[]>([]);
  const [selectedReport, setSelectedReport] = useState<{ title: string; md: string } | null>(null);

  // Inbox state
  const [digests, setDigests] = useState<InboxDigest[]>([]);
  const [voiceProfile, setVoiceProfile] = useState<VoiceProfile | null>(null);

  // Coding state
  const [codeSessions, setCodeSessions] = useState<CodeSession[]>([]);
  const [selectedFindings, setSelectedFindings] = useState<ReviewFinding[]>([]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      if (bot.roleId === 'researcher' && window.sanctum.listResearchJobs) {
        const res = await window.sanctum.listResearchJobs(bot.id);
        setResearchJobs(res.ok ? (res.data.jobs ?? []) : []);
      } else if (bot.roleId === 'inbox_helper') {
        const [dRes, vRes] = await Promise.all([
          window.sanctum.listInboxDigests?.(bot.id),
          window.sanctum.getInboxVoiceProfile?.(bot.id),
        ]);
        setDigests(dRes?.ok ? (dRes.data.digests ?? []) : []);
        setVoiceProfile(vRes?.ok ? (vRes.data.profile ?? null) : null);
      } else if (bot.roleId === 'coding_buddy' && window.sanctum.listCodeSessions) {
        const res = await window.sanctum.listCodeSessions(bot.id);
        const sessions = res.ok ? (res.data.sessions ?? []) : [];
        setCodeSessions(sessions);
        if (sessions[0] && window.sanctum.getCodeSession) {
          const detail = await window.sanctum.getCodeSession(bot.id, sessions[0].id);
          setSelectedFindings(detail.ok ? (detail.data.findings ?? []) : []);
        } else {
          setSelectedFindings([]);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load role activity.');
    } finally {
      setLoading(false);
    }
  }, [bot.id, bot.roleId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (loading) {
    return (
      <div className="panel-section">
        <div className="skeleton-bar" style={{ width: '70%' }} />
        <div className="skeleton-bar" style={{ width: '52%' }} />
      </div>
    );
  }

  if (bot.roleId === 'researcher') {
    return (
      <div className="panel-section" data-testid="research-panel-view">
        {selectedReport ? (
          <>
            <button
              type="button"
              className="btn btn-neutral"
              onClick={() => setSelectedReport(null)}
            >
              Back to history
            </button>
            <div className="panel-row-title" style={{ marginTop: 8 }}>
              {selectedReport.title}
            </div>
            <pre className="role-report-preview">{selectedReport.md}</pre>
          </>
        ) : researchJobs.length === 0 ? (
          <div className="panel-empty">
            No research reports yet. Ask Scout a question to start a cited report.
          </div>
        ) : (
          <div className="panel-list">
            {researchJobs.map((job) => (
              <button
                key={job.id}
                type="button"
                className="panel-list-item"
                onClick={async () => {
                  if (!window.sanctum.getResearchJob) return;
                  const detail = await window.sanctum.getResearchJob(job.id);
                  if (detail.ok && detail.data.reportMarkdown) {
                    setSelectedReport({
                      title: job.brief.question,
                      md: detail.data.reportMarkdown,
                    });
                  }
                }}
              >
                <FileText size={14} strokeWidth={1.6} aria-hidden="true" />
                <div className="panel-list-item-body">
                  <div className="panel-row-title">{job.brief.question}</div>
                  <div className="panel-row-sub">
                    {job.brief.depth} · {job.status} · {job.budget.sourceCount} source(s)
                  </div>
                </div>
              </button>
            ))}
          </div>
        )}
        {error && <div className="panel-error">{error}</div>}
      </div>
    );
  }

  if (bot.roleId === 'inbox_helper') {
    return (
      <div className="panel-section" data-testid="inbox-panel-view">
        <div className="panel-group-title">Voice profile</div>
        {voiceProfile ? (
          <div className="panel-info-note">
            <div>
              <strong>Greetings:</strong> {voiceProfile.greetingHabits.join(', ') || 'Neutral'} ·{' '}
              <strong>Sign-offs:</strong> {voiceProfile.signoffHabits.join(', ') || 'Best'}
            </div>
            <div>
              Avg length: ~{voiceProfile.avgLengthWords} words · Sampled {voiceProfile.sampleCount} sent mail(s)
            </div>
            <div className="panel-actions-row" style={{ marginTop: 8 }}>
              <button
                type="button"
                className="btn btn-neutral"
                onClick={async () => {
                  setNotice(null);
                  const res = await window.sanctum.buildInboxVoiceProfile?.(bot.id, false);
                  if (res?.ok && res.data.profile) {
                    setVoiceProfile(res.data.profile);
                    setNotice('Voice profile rebuilt.');
                  } else {
                    setError(res?.data.message ?? 'Connect Gmail to rebuild voice profile.');
                  }
                }}
              >
                <RefreshCw size={12} strokeWidth={1.7} />
                <span>Rebuild</span>
              </button>
              <button
                type="button"
                className="btn btn-neutral"
                onClick={async () => {
                  await window.sanctum.deleteInboxVoiceProfile?.(bot.id);
                  setVoiceProfile(null);
                  setNotice('Voice profile deleted.');
                }}
              >
                <Trash2 size={12} strokeWidth={1.7} />
                <span>Delete</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="panel-info-note">
            <div>No voice profile yet. Dawn can learn your greeting and sign-off style locally from sent mail.</div>
            <div className="panel-actions-row" style={{ marginTop: 8 }}>
              <button
                type="button"
                className="btn btn-primary"
                onClick={async () => {
                  setError(null);
                  const res = await window.sanctum.buildInboxVoiceProfile?.(bot.id, false);
                  if (res?.ok && res.data.profile) {
                    setVoiceProfile(res.data.profile);
                    setNotice('Voice profile built locally.');
                  } else {
                    setError(res?.data.message ?? 'Connect Gmail first in Settings > Connect apps.');
                  }
                }}
              >
                <Mail size={13} strokeWidth={1.7} />
                <span>Build voice profile</span>
              </button>
            </div>
          </div>
        )}

        <div className="panel-group-title" style={{ marginTop: 12 }}>
          Morning schedule
        </div>
        <button
          type="button"
          className="btn btn-neutral"
          onClick={async () => {
            setError(null);
            const res = await window.sanctum.createDefaultInboxRoutine?.(bot.id);
            if (res?.ok) setNotice('Daily 07:30 morning digest routine created.');
            else setError(res?.data.message ?? 'Could not create routine.');
          }}
        >
          <Clock size={13} strokeWidth={1.7} />
          <span>Enable daily 07:30 digest</span>
        </button>

        <div className="panel-group-title" style={{ marginTop: 12 }}>
          Recent digests ({digests.length})
        </div>
        {digests.length === 0 ? (
          <div className="panel-empty">No digests yet.</div>
        ) : (
          <div className="panel-list">
            {digests.map((d) => (
              <div key={d.id} className="panel-list-item">
                <div className="panel-list-item-body">
                  <div className="panel-row-title">
                    {d.needsYouCount} need you · {d.draftCount} draft(s)
                  </div>
                  <div className="panel-row-sub">
                    {d.messageCount} reviewed · {d.createdAt.slice(0, 16).replace('T', ' ')}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
        {notice && <div className="panel-info-note" role="status">{notice}</div>}
        {error && <div className="panel-error">{error}</div>}
      </div>
    );
  }

  if (bot.roleId === 'coding_buddy') {
    return (
      <div className="panel-section" data-testid="coding-panel-view">
        <div className="panel-group-title">Recent sessions ({codeSessions.length})</div>
        {codeSessions.length === 0 ? (
          <div className="panel-empty">No coding or review sessions yet.</div>
        ) : (
          <div className="panel-list">
            {codeSessions.map((ses) => (
              <button
                key={ses.id}
                type="button"
                className="panel-list-item"
                onClick={async () => {
                  const detail = await window.sanctum.getCodeSession?.(bot.id, ses.id);
                  if (detail?.ok) setSelectedFindings(detail.data.findings ?? []);
                }}
              >
                <div className="panel-list-item-body">
                  <div className="panel-row-title">
                    {ses.mode === 'review' ? 'Review' : 'Build'} · {ses.status}
                    {ses.verdict ? ` (${ses.verdict.replace('_', ' ')})` : ''}
                  </div>
                  <div className="panel-row-sub">{ses.createdAt.slice(0, 16).replace('T', ' ')}</div>
                </div>
              </button>
            ))}
          </div>
        )}

        {selectedFindings.length > 0 && (
          <>
            <div className="panel-group-title" style={{ marginTop: 12 }}>
              Review findings ({selectedFindings.length})
            </div>
            <div className="panel-list">
              {selectedFindings.map((f) => (
                <div key={f.id} className="panel-list-item">
                  <div className="panel-list-item-body">
                    <div className="panel-row-title">
                      [{f.severity}] {f.title}
                    </div>
                    <div className="panel-row-sub">
                      {f.filePath}:{f.lineStart} · {f.status}
                    </div>
                    {f.status === 'open' && (
                      <div className="panel-actions-row" style={{ marginTop: 6 }}>
                        <button
                          type="button"
                          className="btn btn-neutral"
                          onClick={async () => {
                            await window.sanctum.updateCodeFindingStatus?.(bot.id, f.id, 'applied');
                            setSelectedFindings((prev) =>
                              prev.map((x) => (x.id === f.id ? { ...x, status: 'applied' } : x)),
                            );
                          }}
                        >
                          <Check size={12} strokeWidth={1.8} />
                          <span>Applied</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-neutral"
                          onClick={async () => {
                            await window.sanctum.updateCodeFindingStatus?.(bot.id, f.id, 'dismissed');
                            setSelectedFindings((prev) =>
                              prev.map((x) => (x.id === f.id ? { ...x, status: 'dismissed' } : x)),
                            );
                          }}
                        >
                          <X size={12} strokeWidth={1.8} />
                          <span>Dismiss</span>
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
        {error && <div className="panel-error">{error}</div>}
      </div>
    );
  }

  return (
    <div className="panel-section">
      <div className="panel-empty">No extra workspace items for this role.</div>
    </div>
  );
}
