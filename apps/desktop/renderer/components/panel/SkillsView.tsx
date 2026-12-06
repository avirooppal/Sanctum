import { useState } from 'react';
import { AlertTriangle, Download, Globe, RefreshCw, Search, Trash2, X } from 'lucide-react';
import type { BotSkill, InstalledSkill } from '@sanctum/contracts';
import type {
  SkillDirectoryItemPayload,
  SkillPreviewPayload,
  SkillUpdateCheckPayload,
} from '../../types.js';
import { PanelSwitch } from './PanelSwitch.js';

interface SkillsViewProps {
  readonly botId: string;
  readonly offlineMode: boolean;
  readonly skills: ReadonlyArray<BotSkill>;
  readonly installedSkills: ReadonlyArray<InstalledSkill>;
  readonly onToggleSkill: (skillId: string, enabled: boolean) => Promise<void>;
  readonly onInstalledSkillsChanged: () => Promise<void>;
}

const BUILTIN_SKILLS: ReadonlyArray<{
  readonly id: string;
  readonly title: string;
  readonly desc: string;
}> = [
  {
    id: 'rag_vault',
    title: 'RAG Document Vault',
    desc: 'Search and cite your local documents privately.',
  },
  {
    id: 'ocr',
    title: 'Offline OCR',
    desc: 'Read text from images and scanned PDFs locally.',
  },
  {
    id: 'stt',
    title: 'Speech-to-Text',
    desc: 'Transcribe voice notes and audio recordings offline.',
  },
  {
    id: 'plan_mode',
    title: 'Plan Mode',
    desc: 'Draft a clear step-by-step plan before complex tasks.',
  },
];

const MAX_ADDED_SKILLS_PER_BOT = 5;

export function SkillsView({
  offlineMode,
  skills,
  installedSkills,
  onToggleSkill,
  onInstalledSkillsChanged,
}: SkillsViewProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<SkillDirectoryItemPayload[]>([]);
  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<SkillPreviewPayload | null>(null);
  const [installing, setInstalling] = useState(false);

  const [checkingUpdateId, setCheckingUpdateId] = useState<string | null>(null);
  const [updateCheck, setUpdateCheck] = useState<SkillUpdateCheckPayload | null>(null);
  const [applyingUpdate, setApplyingUpdate] = useState(false);
  const [updateNotice, setUpdateNotice] = useState<string | null>(null);

  const isEnabled = (id: string): boolean => {
    const match = skills.find((s) => s.skillId === id);
    return match ? match.enabled : false;
  };

  const enabledAddedCount = installedSkills.filter((s) => isEnabled(s.id)).length;
  const atAddedCap = enabledAddedCount >= MAX_ADDED_SKILLS_PER_BOT;

  const handleToggle = async (skillId: string, next: boolean) => {
    setBusyId(skillId);
    setError(null);
    try {
      await onToggleSkill(skillId, next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update skill.');
    } finally {
      setBusyId(null);
    }
  };

  const handleSearch = async () => {
    if (!window.sanctum || offlineMode) return;
    const trimmed = query.trim();
    if (!trimmed) return;
    setSearching(true);
    setError(null);
    setUpdateNotice(null);
    try {
      const res = await window.sanctum.searchSkillsDirectory(trimmed);
      if (!res.ok) {
        setError(res.data.message || 'Could not search skills directory.');
        return;
      }
      setSearchResults(Array.isArray(res.data.items) ? res.data.items : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not search skills directory.');
    } finally {
      setSearching(false);
    }
  };

  const handlePreview = async (source: string) => {
    if (!window.sanctum || offlineMode) return;
    const trimmed = source.trim();
    if (!trimmed) return;
    setPreviewing(true);
    setError(null);
    setUpdateNotice(null);
    try {
      const res = await window.sanctum.previewSkill(trimmed);
      if (!res.ok || !res.data.preview) {
        setError(res.data.message || 'Could not preview skill.');
        return;
      }
      setPreview(res.data.preview);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not preview skill.');
    } finally {
      setPreviewing(false);
    }
  };

  const handleInstall = async () => {
    if (!window.sanctum || !preview) return;
    setInstalling(true);
    setError(null);
    try {
      const res = await window.sanctum.installSkill(preview);
      if (!res.ok || !res.data.skill) {
        setError(res.data.message || 'Could not install skill.');
        return;
      }
      setPreview(null);
      setQuery('');
      setSearchResults([]);
      await onInstalledSkillsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not install skill.');
    } finally {
      setInstalling(false);
    }
  };

  const handleCheckUpdate = async (skillId: string) => {
    if (!window.sanctum || offlineMode) return;
    setCheckingUpdateId(skillId);
    setError(null);
    setUpdateNotice(null);
    try {
      const res = await window.sanctum.checkSkillUpdate(skillId);
      if (!res.ok) {
        setError(res.data.message || 'Could not check for updates.');
        return;
      }
      if (res.data.hasUpdate) {
        setUpdateCheck(res.data);
      } else {
        setUpdateNotice('Skill is already up to date.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not check for updates.');
    } finally {
      setCheckingUpdateId(null);
    }
  };

  const handleApplyUpdate = async () => {
    if (!window.sanctum || !updateCheck) return;
    setApplyingUpdate(true);
    setError(null);
    try {
      const res = await window.sanctum.applySkillUpdate(
        updateCheck.skillId,
        updateCheck.preview,
      );
      if (!res.ok) {
        setError(res.data.message || 'Could not apply skill update.');
        return;
      }
      setUpdateCheck(null);
      setUpdateNotice('Skill updated.');
      await onInstalledSkillsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not apply skill update.');
    } finally {
      setApplyingUpdate(false);
    }
  };

  const handleUninstall = async (skillId: string) => {
    if (!window.sanctum) return;
    setBusyId(skillId);
    setError(null);
    try {
      const res = await window.sanctum.uninstallSkill(skillId);
      if (!res.ok) {
        setError(res.data.message || 'Could not remove skill.');
        return;
      }
      await onInstalledSkillsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove skill.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="panel-stack" data-testid="panel-skills">
      {/* Group 1: Built in */}
      <div>
        <div className="panel-section-label">Built in</div>
        <div className="panel-card" data-testid="skills-builtin-card">
          {BUILTIN_SKILLS.map((skill) => {
            const enabled = isEnabled(skill.id);
            return (
              <div key={skill.id} className="panel-row">
                <div className="panel-row-main">
                  <div className="row-title">{skill.title}</div>
                  <div className="row-sub">{skill.desc}</div>
                </div>
                <PanelSwitch
                  checked={enabled}
                  ariaLabel={`Toggle ${skill.title}`}
                  testId={`skill-toggle-${skill.id}`}
                  disabled={busyId === skill.id}
                  onChange={(next) => void handleToggle(skill.id, next)}
                />
              </div>
            );
          })}
        </div>
      </div>

      {/* Group 2: Added (skills.sh) */}
      <div>
        <div
          className="panel-section-label"
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}
        >
          <span>Added (skills.sh)</span>
          <span
            className="status-pill neutral"
            data-testid="skills-uses-internet-badge"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
          >
            <Globe size={11} strokeWidth={1.7} />
            Uses internet
          </span>
        </div>

        <div className="panel-card" data-testid="skills-added-search-card">
          <div className="panel-row panel-row-col" style={{ gap: 8 }}>
            <input
              type="text"
              className="form-input"
              data-testid="skills-search-input"
              placeholder="Search skills.sh or paste owner/repo or GitHub URL"
              value={query}
              disabled={offlineMode}
              onChange={(e) => setQuery(e.target.value)}
            />
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="btn btn-secondary"
                data-testid="skills-search-btn"
                disabled={offlineMode || searching || !query.trim()}
                onClick={() => void handleSearch()}
              >
                <Search size={14} strokeWidth={1.6} />
                <span>{searching ? 'Searching...' : 'Search'}</span>
              </button>
              <button
                type="button"
                className="btn btn-primary"
                data-testid="skills-preview-btn"
                disabled={offlineMode || previewing || !query.trim()}
                onClick={() => void handlePreview(query)}
              >
                <Download size={14} strokeWidth={1.6} />
                <span>{previewing ? 'Loading...' : 'Preview'}</span>
              </button>
            </div>
            {offlineMode && (
              <div className="row-sub" data-testid="skills-offline-notice">
                Offline Mode is on. Turn off Offline Mode to search or preview skills from skills.sh.
              </div>
            )}
          </div>

          {searchResults.length > 0 && (
            <div data-testid="skills-search-results">
              {searchResults.map((item) => (
                <div key={item.slug} className="panel-row">
                  <div className="panel-row-main">
                    <div className="row-title">{item.name}</div>
                    <div className="row-sub row-truncate">{item.description || item.sourceRepo}</div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    data-testid={`skills-result-preview-${item.slug}`}
                    disabled={offlineMode || previewing}
                    onClick={() => void handlePreview(item.sourceRepo)}
                  >
                    Preview
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Installed skills list */}
      <div>
        <div
          className="panel-section-label"
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}
        >
          <span>Installed skills</span>
          <span className="row-sub tabular-nums" data-testid="skills-added-cap-label">
            {enabledAddedCount} / {MAX_ADDED_SKILLS_PER_BOT} enabled
          </span>
        </div>
        <div className="panel-card" data-testid="skills-installed-card">
          {installedSkills.length === 0 ? (
            <div className="panel-row">
              <div className="row-sub">No added skills installed yet.</div>
            </div>
          ) : (
            installedSkills.map((skill) => {
              const enabled = isEnabled(skill.id);
              const toggleDisabled = busyId === skill.id || (!enabled && atAddedCap);
              return (
                <div
                  key={skill.id}
                  className="panel-row panel-row-col"
                  data-testid={`installed-skill-${skill.slug}`}
                  style={{ gap: 8 }}
                >
                  <div className="panel-row-top">
                    <div className="panel-row-main">
                      <div className="row-title">{skill.name}</div>
                      <div className="row-sub row-truncate">
                        {skill.sourceRepo} · {skill.sourceCommit.slice(0, 7)}
                      </div>
                    </div>
                    <PanelSwitch
                      checked={enabled}
                      ariaLabel={`Enable ${skill.name} for this bot`}
                      testId={`installed-skill-toggle-${skill.slug}`}
                      disabled={toggleDisabled}
                      onChange={(next) => void handleToggle(skill.id, next)}
                    />
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      data-testid={`installed-skill-update-${skill.slug}`}
                      disabled={offlineMode || checkingUpdateId === skill.id}
                      onClick={() => void handleCheckUpdate(skill.id)}
                    >
                      <RefreshCw size={13} strokeWidth={1.6} />
                      <span>
                        {checkingUpdateId === skill.id ? 'Checking...' : 'Check for updates'}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      data-testid={`installed-skill-remove-${skill.slug}`}
                      disabled={busyId === skill.id}
                      onClick={() => void handleUninstall(skill.id)}
                    >
                      <Trash2 size={13} strokeWidth={1.6} />
                      <span>Remove</span>
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {updateNotice && (
        <div className="panel-hint" data-testid="skills-update-notice">
          {updateNotice}
        </div>
      )}

      {error && (
        <div className="panel-error-inline" role="alert" data-testid="skills-error-inline">
          {error}
        </div>
      )}

      {/* Preview before install modal */}
      {preview && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="skill-preview-title"
          data-testid="skill-preview-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget && !installing) setPreview(null);
          }}
        >
          <div className="modal-card modal-card-scroll">
            <div className="modal-header">
              <h2 id="skill-preview-title" className="modal-title">
                Preview skill: {preview.name}
              </h2>
              <button
                type="button"
                className="icon-circle"
                aria-label="Close"
                onClick={() => setPreview(null)}
              >
                <X size={16} strokeWidth={1.6} />
              </button>
            </div>

            <div className="panel-stack" style={{ marginBottom: 16 }}>
              <div className="row-sub">
                <strong>Source:</strong> {preview.sourceRepo} ·{' '}
                <code data-testid="skill-preview-commit">{preview.sourceCommit.slice(0, 12)}</code>
              </div>
              <div className="row-sub" data-testid="skill-preview-license">
                <strong>License:</strong> {preview.licenseSpdx || 'Unknown'}
              </div>

              {!preview.osiApproved && (
                <div
                  className="panel-error-inline"
                  data-testid="skill-preview-osi-warning"
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 8,
                    color: 'var(--status-warn)',
                    borderColor: 'var(--status-warn)',
                  }}
                >
                  <AlertTriangle size={16} strokeWidth={1.7} style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>
                    {preview.licenseWarning ||
                      'This skill does not have a recognized OSI-approved license. Review carefully before installing.'}
                  </span>
                </div>
              )}

              <div>
                <div className="panel-section-label">SKILL.md</div>
                <pre
                  data-testid="skill-preview-md"
                  style={{
                    maxHeight: 180,
                    overflow: 'auto',
                    padding: 10,
                    borderRadius: 8,
                    border: '1px solid var(--border-subtle)',
                    background: 'var(--bg-subtle)',
                    fontSize: 12,
                    whiteSpace: 'pre-wrap',
                    margin: 0,
                  }}
                >
                  {preview.skillMd}
                </pre>
              </div>

              <div>
                <div className="panel-section-label">
                  Scripts ({preview.scripts.length})
                </div>
                {preview.scripts.length === 0 ? (
                  <div className="row-sub">No executable scripts included.</div>
                ) : (
                  <ul
                    data-testid="skill-preview-scripts"
                    style={{ margin: 0, paddingLeft: 18, fontSize: 12 }}
                  >
                    {preview.scripts.map((s) => (
                      <li key={s.path}>
                        <code>{s.path}</code>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={installing}
                onClick={() => setPreview(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                data-testid="skill-preview-install-btn"
                disabled={installing}
                onClick={() => void handleInstall()}
              >
                {installing ? 'Installing...' : 'Install'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Update diff modal */}
      {updateCheck && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="skill-update-title"
          data-testid="skill-update-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget && !applyingUpdate) setUpdateCheck(null);
          }}
        >
          <div className="modal-card modal-card-scroll">
            <div className="modal-header">
              <h2 id="skill-update-title" className="modal-title">
                Update available
              </h2>
              <button
                type="button"
                className="icon-circle"
                aria-label="Close"
                onClick={() => setUpdateCheck(null)}
              >
                <X size={16} strokeWidth={1.6} />
              </button>
            </div>

            <div className="row-sub" style={{ marginBottom: 10 }}>
              <code>{updateCheck.currentCommit.slice(0, 7)}</code> →{' '}
              <code>{updateCheck.latestCommit.slice(0, 7)}</code>
            </div>
            <pre
              data-testid="skill-update-diff"
              style={{
                maxHeight: 220,
                overflow: 'auto',
                padding: 10,
                borderRadius: 8,
                border: '1px solid var(--border-subtle)',
                background: 'var(--bg-subtle)',
                fontSize: 12,
                whiteSpace: 'pre-wrap',
                margin: '0 0 16px',
              }}
            >
              {updateCheck.diffText || 'No text diff available.'}
            </pre>

            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={applyingUpdate}
                onClick={() => setUpdateCheck(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                data-testid="skill-apply-update-btn"
                disabled={applyingUpdate}
                onClick={() => void handleApplyUpdate()}
              >
                {applyingUpdate ? 'Applying...' : 'Apply update'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
