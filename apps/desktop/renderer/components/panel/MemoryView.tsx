import { useState } from 'react';
import { Pencil, Pin, Plus, Trash2 } from 'lucide-react';
import {
  MAX_MEMORIES_PER_BOT,
  MAX_MEMORY_CHARS,
  type BotMemory,
  type MemoryCategory,
} from '@sanctum/contracts';
import type { CreateMemoryInput, UpdateMemoryInput } from '../../types.js';
import { PanelSwitch } from './PanelSwitch.js';

interface MemoryViewProps {
  readonly memories: ReadonlyArray<BotMemory>;
  readonly memoryEnabled: boolean;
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
  memories,
  memoryEnabled,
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
            <select
              id="mem-cat"
              data-testid="memory-category-select"
              className="form-input"
              value={newCategory}
              onChange={(e) => setNewCategory(e.target.value as MemoryCategory)}
            >
              {CATEGORIES.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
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
                    <select
                      aria-label="Edit memory category"
                      className="form-input"
                      value={editCategory}
                      onChange={(e) => setEditCategory(e.target.value as MemoryCategory)}
                    >
                      {CATEGORIES.map((c) => (
                        <option key={c.value} value={c.value}>
                          {c.label}
                        </option>
                      ))}
                    </select>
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
    </div>
  );
}
