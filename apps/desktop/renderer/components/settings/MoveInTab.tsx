import { useEffect, useState } from 'react';
import { Check, Copy, Download, ShieldCheck, Trash2 } from 'lucide-react';
import type { Bot, ProviderId } from '@sanctum/contracts';
import type { MoveInPreviewPayload, MoveInSource } from '../../types.js';

interface MoveInTabProps {
  readonly defaultProviderId: ProviderId;
  readonly defaultModelId: string;
  readonly onBotImported: (bot: Bot) => void;
}

const FALLBACK_EXPORT_PROMPT = `Please summarize everything you know about how I like to work so I can move my assistant setup locally.
Use these exact headings:
## Bot Name
## Job
## Instructions
## Preferences
## People
## Facts`;

export function MoveInTab({
  defaultProviderId,
  defaultModelId,
  onBotImported,
}: MoveInTabProps) {
  const [source, setSource] = useState<MoveInSource>('chatgpt');
  const [exportPrompt, setExportPrompt] = useState(FALLBACK_EXPORT_PROMPT);
  const [copied, setCopied] = useState(false);
  const [rawText, setRawText] = useState('');
  const [preview, setPreview] = useState<MoveInPreviewPayload | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Fetch canonical export prompt from daemon
  useEffect(() => {
    let cancelled = false;
    const loadPrompt = async () => {
      if (!window.sanctum) return;
      try {
        const res = await window.sanctum.previewImport('', source);
        if (!cancelled && res.ok && res.data.exportPrompt) {
          setExportPrompt(res.data.exportPrompt);
        }
      } catch {
        // fallback prompt remains usable
      }
    };
    void loadPrompt();
    return () => {
      cancelled = true;
    };
  }, [source]);

  const handleCopyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(exportPrompt);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    }
  };

  const handlePreview = async () => {
    if (!window.sanctum || !rawText.trim()) {
      setError('Paste the reply from ChatGPT or Claude first.');
      return;
    }
    setPreviewing(true);
    setError(null);
    setSuccessMsg(null);
    try {
      const res = await window.sanctum.previewImport(rawText, source);
      if (!res.ok || !res.data.preview) {
        setError(res.data.message || 'Could not parse the pasted export.');
        return;
      }
      setPreview(res.data.preview);
    } catch {
      setError('Could not preview import.');
    } finally {
      setPreviewing(false);
    }
  };

  const handleCommit = async () => {
    if (!window.sanctum || !preview) return;
    setCommitting(true);
    setError(null);
    setSuccessMsg(null);
    try {
      const res = await window.sanctum.commitImport({
        preview,
        providerId: defaultProviderId,
        modelId: defaultModelId,
        avatar: 'violet',
      });
      if (!res.ok || !res.data.bot) {
        setError(res.data.message || 'Could not create bot from import.');
        return;
      }
      const importedCount = res.data.memories?.length ?? 0;
      setSuccessMsg(
        `Created "${res.data.bot.name}" with ${importedCount} imported memory note(s). Starts in Ask before acting.`,
      );
      setPreview(null);
      setRawText('');
      onBotImported(res.data.bot);
    } catch {
      setError('Could not commit import.');
    } finally {
      setCommitting(false);
    }
  };

  const handleRemoveMemory = (idx: number) => {
    if (!preview) return;
    setPreview({
      ...preview,
      memories: preview.memories.filter((_, i) => i !== idx),
    });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }} data-testid="tab-move-in">
      {error && (
        <div className="settings-notice danger" role="alert">
          {error}
        </div>
      )}
      {successMsg && (
        <div className="settings-notice success" data-testid="move-in-success">
          {successMsg}
        </div>
      )}

      <div className="settings-section">
        <div className="settings-section-label">1. Choose where you&apos;re moving from</div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            className={`btn ${source === 'chatgpt' ? 'btn-primary' : 'btn-neutral'}`}
            data-testid="move-in-source-chatgpt"
            onClick={() => setSource('chatgpt')}
          >
            ChatGPT
          </button>
          <button
            type="button"
            className={`btn ${source === 'claude' ? 'btn-primary' : 'btn-neutral'}`}
            data-testid="move-in-source-claude"
            onClick={() => setSource('claude')}
          >
            Claude
          </button>
        </div>
      </div>

      <div className="settings-section">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <span className="settings-section-label">
            2. Copy this prompt into {source === 'chatgpt' ? 'ChatGPT' : 'Claude'}
          </span>
          <button
            type="button"
            className="btn btn-neutral"
            data-testid="copy-export-prompt-btn"
            onClick={() => void handleCopyPrompt()}
          >
            {copied ? <Check size={14} strokeWidth={2} /> : <Copy size={14} strokeWidth={1.6} />}
            <span>{copied ? 'Copied' : 'Copy prompt'}</span>
          </button>
        </div>
        <pre className="settings-prompt-box" data-testid="move-in-export-prompt">
          {exportPrompt}
        </pre>
      </div>

      <div className="settings-section">
        <label htmlFor="move-in-paste" className="settings-section-label">
          3. Paste the reply here
        </label>
        <textarea
          id="move-in-paste"
          data-testid="move-in-textarea"
          className="form-textarea"
          style={{ minHeight: 120 }}
          placeholder="Paste the structured reply from ChatGPT or Claude..."
          value={rawText}
          onChange={(e) => setRawText(e.target.value)}
        />
        <div>
          <button
            type="button"
            className="btn btn-primary"
            data-testid="move-in-preview-btn"
            disabled={previewing || !rawText.trim()}
            onClick={() => void handlePreview()}
          >
            <Download size={14} strokeWidth={1.8} />
            <span>{previewing ? 'Parsing...' : 'Preview import'}</span>
          </button>
        </div>
      </div>

      {preview && (
        <div className="settings-form-box" data-testid="move-in-preview-card">
          <div className="settings-row-title">Review before creating</div>
          <div className="settings-notice" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <ShieldCheck size={16} strokeWidth={1.7} style={{ flexShrink: 0 }} />
            <span>
              Imported with zero permissions — starts in <strong>Ask before acting</strong> and
              never sends messages on your behalf.
            </span>
          </div>

          <div className="settings-inline-row">
            <div className="form-field">
              <label htmlFor="preview-bot-name" className="form-label">
                Bot name
              </label>
              <input
                id="preview-bot-name"
                data-testid="move-in-preview-name"
                className="form-input"
                value={preview.name}
                onChange={(e) => setPreview({ ...preview, name: e.target.value })}
              />
            </div>
            <div className="form-field">
              <label htmlFor="preview-bot-job" className="form-label">
                What it does
              </label>
              <input
                id="preview-bot-job"
                data-testid="move-in-preview-job"
                className="form-input"
                value={preview.job}
                onChange={(e) => setPreview({ ...preview, job: e.target.value })}
              />
            </div>
          </div>

          <div className="form-field">
            <label htmlFor="preview-bot-instructions" className="form-label">
              Instructions
            </label>
            <textarea
              id="preview-bot-instructions"
              data-testid="move-in-preview-instructions"
              className="form-textarea"
              value={preview.instructions}
              onChange={(e) => setPreview({ ...preview, instructions: e.target.value })}
            />
          </div>

          <div className="settings-section">
            <div className="settings-section-label">
              Extracted memories ({preview.memories.length})
            </div>
            {preview.memories.length === 0 ? (
              <div className="settings-row-sub">No memories detected in pasted text.</div>
            ) : (
              <div className="settings-group" data-testid="move-in-preview-memories">
                {preview.memories.map((mem, idx) => (
                  <div key={`${mem.category}-${idx}`} className="settings-row">
                    <div className="settings-row-info">
                      <span className="status-pill neutral" style={{ alignSelf: 'flex-start' }}>
                        {mem.category}
                      </span>
                      <span className="settings-row-sub" style={{ color: 'var(--text-primary)' }}>
                        {mem.content}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="icon-circle"
                      aria-label="Remove memory"
                      onClick={() => handleRemoveMemory(idx)}
                    >
                      <Trash2 size={14} strokeWidth={1.6} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="modal-footer">
            <button type="button" className="btn btn-ghost" onClick={() => setPreview(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              data-testid="move-in-commit-btn"
              disabled={committing || !preview.name.trim()}
              onClick={() => void handleCommit()}
            >
              {committing ? 'Creating bot...' : 'Create bot'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
