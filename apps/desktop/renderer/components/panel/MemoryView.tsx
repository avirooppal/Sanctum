import { useEffect, useState } from 'react';
import { ChevronRight, FileText, Pencil, Pin, Plus, Trash2, X } from 'lucide-react';
import {
  MAX_MEMORIES_PER_BOT,
  MAX_MEMORY_CHARS,
  parseMemoryLayerConfig,
  type Bot,
  type BotMemory,
  type MemoryCategory,
  type MemoryEntity,
  type MemoryLayerConfig,
  type MemoryLayerId,
  type MemoryLayerServiceStatus,
} from '@sanctum/contracts';
import type { CreateMemoryInput, UpdateMemoryInput } from '../../types.js';
import { UiSelect } from '../UiSelect.js';
import { PanelSwitch } from './PanelSwitch.js';

interface MemoryViewProps {
  readonly bot?: Bot;
  readonly memories: ReadonlyArray<BotMemory>;
  readonly memoryEnabled: boolean;
  readonly onBotUpdated?: (bot: Bot) => void;
  readonly onToggleMemoryEnabled: (enabled: boolean) => Promise<void>;
  readonly onCreate: (input: CreateMemoryInput) => Promise<void>;
  readonly onUpdate: (memId: string, patch: UpdateMemoryInput) => Promise<void>;
  readonly onDelete: (memId: string) => Promise<void>;
}

const CATEGORIES: ReadonlyArray<{ readonly value: MemoryCategory; readonly label: string }> = [
  { value: 'preference', label: 'Preference' },
  { value: 'person', label: 'Person' },
  { value: 'fact', label: 'Fact' },
];

function provenanceLabel(provenance: BotMemory['provenance']): string {
  switch (provenance) {
    case 'user':
      return 'You';
    case 'bot_approved':
      return 'Learned';
    case 'imported':
      return 'Imported';
    case 'sanctum_migrated':
      return 'Migrated';
  }
}

export function MemoryView({
  bot,
  memories,
  memoryEnabled,
  onBotUpdated,
  onToggleMemoryEnabled,
  onCreate,
  onUpdate,
  onDelete,
}: MemoryViewProps) {
  const [filter, setFilter] = useState<'all' | MemoryCategory>('all');
  const [adding, setAdding] = useState(false);
  const [newCategory, setNewCategory] = useState<MemoryCategory>('preference');
  const [newContent, setNewContent] = useState('');
  const [newPinned, setNewPinned] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editCategory, setEditCategory] = useState<MemoryCategory>('fact');
  const [editContent, setEditContent] = useState('');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [layerStatuses, setLayerStatuses] = useState<MemoryLayerServiceStatus[]>([]);
  const [entities, setEntities] = useState<MemoryEntity[]>([]);
  const [layerBusy, setLayerBusy] = useState(false);
  const [layerNotice, setLayerNotice] = useState<string | null>(null);
  const [snapshotOpen, setSnapshotOpen] = useState(false);
  const [snapshotData, setSnapshotData] = useState<{
    filePath: string | null;
    markdown: string;
    itemCount: number;
  } | null>(null);
  const [layerConfig, setLayerConfig] = useState<MemoryLayerConfig>(() =>
    parseMemoryLayerConfig(bot?.memoryLayerConfigJson),
  );
  const activeLayer: MemoryLayerId = bot?.memoryLayer ?? 'sanctum';

  useEffect(() => {
    setLayerConfig(parseMemoryLayerConfig(bot?.memoryLayerConfigJson));
  }, [bot?.id, bot?.memoryLayerConfigJson]);

  const refreshLayerStatuses = async () => {
    if (!window.sanctum?.getMemoryLayersStatus) return;
    try {
      const res = await window.sanctum.getMemoryLayersStatus(bot?.id);
      if (res.ok && Array.isArray(res.data.layers)) {
        setLayerStatuses(res.data.layers);
      }
    } catch {
      // Ignore offline status probe errors
    }
  };

  useEffect(() => {
    void refreshLayerStatuses();
    if (!bot?.id || !window.sanctum?.listEntities) {
      setEntities([]);
      return;
    }
    let cancelled = false;
    void window.sanctum
      .listEntities(bot.id, true)
      .then((res) => {
        if (!cancelled && res.ok && Array.isArray(res.data.entities)) {
          setEntities(res.data.entities);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [bot?.id]);

  const handleSelectLayer = async (next: MemoryLayerId) => {
    if (!bot || !window.sanctum?.setBotMemoryLayer) return;
    setLayerBusy(true);
    setError(null);
    setLayerNotice(null);
    try {
      const res = await window.sanctum.setBotMemoryLayer(bot.id, next, layerConfig);
      if (!res.ok) {
        setError(res.data.message ?? 'Could not switch memory stack.');
        return;
      }
      if (res.data.bot && onBotUpdated) onBotUpdated(res.data.bot);
      setLayerNotice(
        `Switched memory stack to ${
          next === 'sanctum' ? 'Standard notes' : layerConfig.customLabel || 'Custom memory'
        }.`,
      );
      void refreshLayerStatuses();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not switch memory stack.');
    } finally {
      setLayerBusy(false);
    }
  };

  const handleSaveCustomConfig = async () => {
    if (!bot || !window.sanctum?.setBotMemoryLayer) return;
    setLayerBusy(true);
    setError(null);
    setLayerNotice(null);
    try {
      const res = await window.sanctum.setBotMemoryLayer(bot.id, 'custom', layerConfig);
      if (!res.ok) {
        setError(res.data.message ?? 'Could not save custom memory stack config.');
        return;
      }
      if (res.data.bot && onBotUpdated) onBotUpdated(res.data.bot);
      setLayerNotice(`Saved ${layerConfig.customLabel || 'Custom memory'} settings.`);
      await refreshLayerStatuses();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save custom memory stack config.');
    } finally {
      setLayerBusy(false);
    }
  };

  const handleTestCustomConfig = async () => {
    if (!window.sanctum?.testMemoryLayer) return;
    setLayerBusy(true);
    setError(null);
    setLayerNotice(null);
    try {
      const res = await window.sanctum.testMemoryLayer(layerConfig);
      if (res.ok && res.data.ok) {
        setLayerNotice(
          layerConfig.customMode === 'openai_proxy'
            ? `Connected (${res.data.models?.length ?? 0} model(s)).`
            : `Connected to ${layerConfig.customLabel || 'custom memory'}.`,
        );
      } else {
        setError(res.data.detail ?? res.data.message ?? 'Connection failed.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Connection failed.');
    } finally {
      setLayerBusy(false);
    }
  };

  const handleToggleIncludeNotes = async (checked: boolean) => {
    if (!bot || !window.sanctum?.setBotMemoryLayer) return;
    const nextCfg = { ...layerConfig, includeSanctumNotes: checked };
    setLayerConfig(nextCfg);
    setLayerBusy(true);
    setError(null);
    try {
      const res = await window.sanctum.setBotMemoryLayer(bot.id, activeLayer, nextCfg);
      if (res.ok && res.data.bot && onBotUpdated) onBotUpdated(res.data.bot);
    } finally {
      setLayerBusy(false);
    }
  };

  const handleConsolidate = async () => {
    if (!bot || !window.sanctum?.consolidateMemoryLayer) return;
    setLayerBusy(true);
    setError(null);
    setLayerNotice(null);
    try {
      const res = await window.sanctum.consolidateMemoryLayer(bot.id, activeLayer);
      if (res.ok) {
        setLayerNotice(res.data.summary);
      } else {
        setError(res.data.summary ?? res.data.message ?? 'Consolidation failed.');
      }
      await refreshLayerStatuses();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Consolidation failed.');
    } finally {
      setLayerBusy(false);
    }
  };

  const handleViewSnapshot = async () => {
    if (!bot || !window.sanctum?.exportMemoryLayer) return;
    setLayerBusy(true);
    setError(null);
    try {
      const res = await window.sanctum.exportMemoryLayer(bot.id, activeLayer);
      if (!res.ok) {
        setError(res.data.message ?? 'Could not load saved memory file.');
        return;
      }
      setSnapshotData({
        filePath: res.data.filePath ?? null,
        markdown: res.data.markdown ?? '',
        itemCount: res.data.itemCount ?? 0,
      });
      setSnapshotOpen(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load saved memory file.');
    } finally {
      setLayerBusy(false);
    }
  };

  const activeStatus = layerStatuses.find((s) => s.id === activeLayer);

  const filtered =
    filter === 'all' ? memories : memories.filter((m) => m.category === filter);

  const handleAdd = async () => {
    const trimmed = newContent.trim();
    if (!trimmed) {
      setError('Enter a note to save.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onCreate({
        category: newCategory,
        content: trimmed,
        pinned: newPinned,
        provenance: 'user',
      });
      setNewContent('');
      setNewPinned(false);
      setAdding(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save note.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveEdit = async (memId: string) => {
    const trimmed = editContent.trim();
    if (!trimmed) {
      setError('Note cannot be empty.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onUpdate(memId, { category: editCategory, content: trimmed });
      setEditingId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update note.');
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (memId: string) => {
    setBusy(true);
    setError(null);
    try {
      await onDelete(memId);
      if (editingId === memId) setEditingId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete note.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel-stack" data-testid="panel-memory">
      {bot && (
        <div className="panel-card" data-testid="memory-engine-card">
          <div className="panel-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 10 }}>
            <div className="row-title">Memory stack</div>
            <div
              role="radiogroup"
              aria-label="Memory stack"
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(2, 1fr)',
                gap: 4,
                padding: 3,
                borderRadius: 10,
                background: 'var(--bg-surface-subtle)',
              }}
            >
              {(
                [
                  { id: 'sanctum', label: 'Standard' },
                  { id: 'custom', label: 'Custom' },
                ] as const
              ).map((opt) => {
                const selected = activeLayer === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={layerBusy}
                    data-testid={`memory-engine-${opt.id}`}
                    style={{
                      height: 30,
                      borderRadius: 8,
                      border: 'none',
                      cursor: layerBusy ? 'default' : 'pointer',
                      fontSize: 12.5,
                      fontWeight: selected ? 600 : 500,
                      background: selected ? 'var(--bot-accent)' : 'transparent',
                      color: selected ? '#FFFFFF' : 'var(--text-secondary)',
                      transition: 'background 120ms ease, color 120ms ease',
                    }}
                    onClick={() => void handleSelectLayer(opt.id)}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          {activeLayer === 'custom' && (
            <>
              <div className="panel-row" data-testid="memory-engine-status">
                <div className="panel-row-main" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span
                    aria-hidden="true"
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: '50%',
                      flexShrink: 0,
                      background: activeStatus?.running
                        ? 'var(--status-success)'
                        : 'var(--status-offline)',
                    }}
                  />
                  <div>
                    <div className="row-title">
                      {layerConfig.customLabel || 'Custom memory'}
                    </div>
                    <div className="row-sub">
                      {activeStatus?.running
                        ? 'Connected'
                        : (activeStatus?.detail ?? 'Configure loopback URL below')}
                    </div>
                  </div>
                </div>
                {layerConfig.customMode === 'http_api' && layerConfig.consolidateEndpoint.trim() && (
                  <button
                    type="button"
                    className="btn btn-neutral btn-sm"
                    disabled={layerBusy}
                    data-testid="memory-engine-consolidate-btn"
                    onClick={() => void handleConsolidate()}
                  >
                    Consolidate
                  </button>
                )}
              </div>

              <div className="panel-row panel-row-col" style={{ gap: 8 }}>
                <div className="form-field">
                  <label className="form-label" htmlFor="bot-custom-mem-label">
                    Stack name
                  </label>
                  <input
                    id="bot-custom-mem-label"
                    className="form-input"
                    value={layerConfig.customLabel}
                    placeholder="e.g. Mem0, Zep, Letta"
                    onChange={(e) =>
                      setLayerConfig((prev) => ({ ...prev, customLabel: e.target.value }))
                    }
                  />
                </div>
                <div className="form-field">
                  <span className="form-label">Mode</span>
                  <div className="filter-pills">
                    {(
                      [
                        { id: 'http_api', label: 'HTTP API' },
                        { id: 'openai_proxy', label: 'OpenAI Proxy' },
                      ] as const
                    ).map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        className={`filter-pill ${layerConfig.customMode === m.id ? 'active' : ''}`}
                        onClick={() => setLayerConfig((prev) => ({ ...prev, customMode: m.id }))}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="form-field">
                  <label className="form-label" htmlFor="bot-custom-mem-url">
                    Loopback URL
                  </label>
                  <input
                    id="bot-custom-mem-url"
                    className="form-input"
                    value={layerConfig.baseUrl}
                    placeholder="http://127.0.0.1:8088"
                    onChange={(e) =>
                      setLayerConfig((prev) => ({ ...prev, baseUrl: e.target.value }))
                    }
                  />
                </div>
                <div className="panel-actions-end" style={{ width: '100%' }}>
                  <button
                    type="button"
                    className="btn btn-neutral btn-sm"
                    disabled={layerBusy || !layerConfig.baseUrl.trim()}
                    onClick={() => void handleTestCustomConfig()}
                  >
                    Test
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={layerBusy}
                    onClick={() => void handleSaveCustomConfig()}
                  >
                    Save
                  </button>
                </div>
              </div>

              <div className="panel-row">
                <div className="panel-row-main">
                  <div className="row-title">Include pinned notes</div>
                  <div className="row-sub">
                    Combine built-in notes with {layerConfig.customLabel || 'Custom memory'}
                  </div>
                </div>
                <PanelSwitch
                  checked={layerConfig.includeSanctumNotes}
                  ariaLabel="Also include pinned Sanctum notes"
                  testId="memory-include-notes-toggle"
                  onChange={(next) => void handleToggleIncludeNotes(next)}
                />
              </div>
            </>
          )}

          <button
            type="button"
            className="panel-row clickable"
            disabled={layerBusy}
            data-testid="view-saved-memory-btn"
            onClick={() => void handleViewSnapshot()}
          >
            <div className="panel-row-main" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <FileText size={15} strokeWidth={1.7} />
              <div className="row-title">View saved memory</div>
            </div>
            <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
          </button>
        </div>
      )}

      {layerNotice && (
        <div className="panel-success-inline" data-testid="memory-engine-notice">
          {layerNotice}
        </div>
      )}

      {snapshotOpen && snapshotData && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Saved memory file"
          data-testid="memory-snapshot-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget) setSnapshotOpen(false);
          }}
        >
          <div className="modal-card" style={{ maxWidth: 640, width: '92vw', maxHeight: '80vh', display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="modal-header">
              <div>
                <h2 className="modal-title">Saved memory</h2>
                {snapshotData.filePath && (
                  <div className="modal-subtitle" style={{ wordBreak: 'break-all' }}>
                    {snapshotData.filePath}
                  </div>
                )}
              </div>
              <button
                type="button"
                className="icon-circle"
                aria-label="Close"
                onClick={() => setSnapshotOpen(false)}
              >
                <X size={16} strokeWidth={1.6} />
              </button>
            </div>
            <pre
              style={{
                flex: 1,
                overflow: 'auto',
                margin: 0,
                padding: 12,
                borderRadius: 10,
                background: 'var(--bg-surface-subtle)',
                color: 'var(--text-primary)',
                fontFamily: 'var(--font-mono)',
                fontSize: 12,
                lineHeight: 1.5,
                whiteSpace: 'pre-wrap',
              }}
            >
              {snapshotData.markdown}
            </pre>
            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-neutral btn-sm"
                onClick={() => void navigator.clipboard?.writeText(snapshotData.markdown)}
              >
                Copy
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setSnapshotOpen(false)}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {(activeLayer === 'sanctum' || layerConfig.includeSanctumNotes) && (
        <>
          <div className="panel-card">
            <div className="panel-row">
              <div>
                <div className="row-title">Let this bot use memory</div>
                <div className="row-sub">Saves what matters</div>
              </div>
              <PanelSwitch
                checked={memoryEnabled}
                ariaLabel="Let this bot use memory"
                testId="memory-enabled-toggle"
                onChange={(next) => void onToggleMemoryEnabled(next)}
              />
            </div>
          </div>

      <div className="memory-toolbar">
        <div className="filter-pills" role="group" aria-label="Filter notes">
          {(['all', 'preference', 'person', 'fact'] as const).map((cat) => (
            <button
              key={cat}
              type="button"
              className={`filter-pill ${filter === cat ? 'active' : ''}`}
              onClick={() => setFilter(cat)}
            >
              {cat === 'all'
                ? 'All'
                : cat === 'preference'
                  ? 'Preference'
                  : cat === 'person'
                    ? 'Person'
                    : 'Fact'}
            </button>
          ))}
        </div>
        <span className="memory-counter tabular-nums" data-testid="memory-counter">
          {memories.length} / {MAX_MEMORIES_PER_BOT}
        </span>
      </div>

      {!adding ? (
        <button
          type="button"
          className="btn btn-neutral btn-full"
          data-testid="add-memory-btn"
          disabled={memories.length >= MAX_MEMORIES_PER_BOT}
          onClick={() => {
            setError(null);
            setAdding(true);
          }}
        >
          <Plus size={15} strokeWidth={1.8} />
          <span>Add a note</span>
        </button>
      ) : (
        <div className="panel-form-block" data-testid="add-memory-form">
          <div className="form-field">
            <label className="form-label" htmlFor="mem-cat">
              Category
            </label>
            <UiSelect
              id="mem-cat"
              testId="memory-category-select"
              ariaLabel="Category"
              value={newCategory}
              onChange={(next) => setNewCategory(next as MemoryCategory)}
              options={CATEGORIES.map((c) => ({ value: c.value, label: c.label }))}
            />
          </div>
          <div className="form-field">
            <div className="form-label-row">
              <label className="form-label" htmlFor="mem-content">
                Note
              </label>
              <span className="char-counter tabular-nums">
                {newContent.length} / {MAX_MEMORY_CHARS}
              </span>
            </div>
            <textarea
              id="mem-content"
              data-testid="memory-content-input"
              className="form-textarea"
              maxLength={MAX_MEMORY_CHARS}
              value={newContent}
              placeholder="Prefers concise bullet summaries."
              onChange={(e) => setNewContent(e.target.value)}
            />
          </div>
          <div className="panel-actions-row">
            <button
              type="button"
              className={`btn btn-ghost btn-sm ${newPinned ? 'active-accent' : ''}`}
              onClick={() => setNewPinned((p) => !p)}
            >
              <Pin size={13} strokeWidth={1.7} />
              <span>{newPinned ? 'Pinned' : 'Pin'}</span>
            </button>
            <div className="panel-actions-end">
              <button
                type="button"
                className="btn btn-neutral btn-sm"
                disabled={busy}
                onClick={() => {
                  setAdding(false);
                  setError(null);
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                data-testid="memory-save-btn"
                disabled={busy || !newContent.trim()}
                onClick={() => void handleAdd()}
              >
                Save note
              </button>
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className="panel-error-inline" role="alert">
          {error}
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="panel-empty">
          <div className="row-title">No saved notes</div>
          <div className="row-sub">
            Add preferences, people, or facts you want this bot to remember.
          </div>
        </div>
      ) : (
        <div className="panel-card" data-testid="memory-list">
          {filtered.map((mem) => {
            const isEditing = editingId === mem.id;
            return (
              <div
                key={mem.id}
                className="panel-row panel-row-col"
                data-testid={`memory-item-${mem.id}`}
              >
                {isEditing ? (
                  <div className="memory-edit-stack">
                    <UiSelect
                      ariaLabel="Edit memory category"
                      value={editCategory}
                      onChange={(next) => setEditCategory(next as MemoryCategory)}
                      options={CATEGORIES.map((c) => ({ value: c.value, label: c.label }))}
                    />
                    <textarea
                      aria-label="Edit memory note"
                      data-testid="memory-edit-input"
                      className="form-textarea"
                      maxLength={MAX_MEMORY_CHARS}
                      value={editContent}
                      onChange={(e) => setEditContent(e.target.value)}
                    />
                    <div className="panel-actions-row">
                      <span className="char-counter tabular-nums">
                        {editContent.length} / {MAX_MEMORY_CHARS}
                      </span>
                      <div className="panel-actions-end">
                        <button
                          type="button"
                          className="btn btn-neutral btn-sm"
                          disabled={busy}
                          onClick={() => setEditingId(null)}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          data-testid="memory-edit-save-btn"
                          disabled={busy || !editContent.trim()}
                          onClick={() => void handleSaveEdit(mem.id)}
                        >
                          Save
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="memory-item-head">
                      <div className="memory-badges">
                        <span className="micro-tag">{mem.category}</span>
                        <span className="memory-prov">{provenanceLabel(mem.provenance)}</span>
                      </div>
                      <div className="memory-item-actions">
                        <button
                          type="button"
                          className={`icon-mini ${mem.pinned ? 'active-accent' : ''}`}
                          aria-label={mem.pinned ? 'Unpin note' : 'Pin note'}
                          title={mem.pinned ? 'Unpin' : 'Pin'}
                          disabled={busy}
                          onClick={() => void onUpdate(mem.id, { pinned: !mem.pinned })}
                        >
                          <Pin size={13} strokeWidth={1.7} />
                        </button>
                        <button
                          type="button"
                          className="icon-mini"
                          aria-label="Edit note"
                          title="Edit"
                          data-testid={`memory-edit-btn-${mem.id}`}
                          disabled={busy}
                          onClick={() => {
                            setEditingId(mem.id);
                            setEditCategory(mem.category);
                            setEditContent(mem.content);
                            setError(null);
                          }}
                        >
                          <Pencil size={13} strokeWidth={1.7} />
                        </button>
                        <button
                          type="button"
                          className="icon-mini icon-mini-danger"
                          aria-label="Delete note"
                          title="Delete"
                          data-testid={`memory-delete-btn-${mem.id}`}
                          disabled={busy}
                          onClick={() => void handleDelete(mem.id)}
                        >
                          <Trash2 size={13} strokeWidth={1.7} />
                        </button>
                      </div>
                    </div>
                    <div className="memory-content">{mem.content}</div>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}

      {entities.length > 0 && (
        <div data-testid="memory-entities-section">
          <div className="panel-section-label">Known entities ({entities.length})</div>
          <div className="panel-card">
            {entities.map((ent) => (
              <div key={ent.id} className="panel-row">
                <div className="memory-entity-info">
                  <div className="row-title">
                    {ent.name}{' '}
                    <span className="row-sub">
                      ({ent.entityType}
                      {ent.tainted ? ' · untrusted' : ''})
                    </span>
                  </div>
                  <div className="row-sub">{ent.summary}</div>
                </div>
                <button
                  type="button"
                  className="icon-mini icon-mini-danger"
                  aria-label={`Delete entity ${ent.name}`}
                  title="Forget entity"
                  onClick={() => {
                    void window.sanctum?.deleteEntity(ent.id).then((r) => {
                      if (r.ok) {
                        setEntities((prev) => prev.filter((e) => e.id !== ent.id));
                      }
                    });
                  }}
                >
                  <Trash2 size={13} strokeWidth={1.7} />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
        </>
      )}
    </div>
  );
}
