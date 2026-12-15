import { useState } from 'react';
import { Check, Users, X } from 'lucide-react';
import type { Bot, RoomSummary } from '@sanctum/contracts';
import type { ThemeMode } from '../types.js';
import { BotAvatar } from './BotAvatar.js';

interface CreateRoomModalProps {
  readonly bots: ReadonlyArray<Bot>;
  readonly theme: ThemeMode;
  readonly existingRoom?: RoomSummary | null;
  readonly onClose: () => void;
  readonly onSaved: (room: RoomSummary) => void;
}

export function CreateRoomModal({
  bots,
  theme,
  existingRoom = null,
  onClose,
  onSaved,
}: CreateRoomModalProps) {
  const [title, setTitle] = useState(existingRoom?.title ?? '');
  const [selectedIds, setSelectedIds] = useState<string[]>(
    existingRoom?.participantBotIds ?? bots.slice(0, 2).map((b) => b.id),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggleBot = (botId: string) => {
    setSelectedIds((prev) =>
      prev.includes(botId) ? prev.filter((id) => id !== botId) : [...prev, botId],
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!window.sanctum) return;
    const trimmed = title.trim();
    if (!trimmed) {
      setError('Enter a room name.');
      return;
    }
    if (selectedIds.length < 2) {
      setError('Select at least 2 bots for a room.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = existingRoom
        ? await window.sanctum.updateRoom(existingRoom.id, {
            title: trimmed,
            participantBotIds: selectedIds,
          })
        : await window.sanctum.createRoom({
            title: trimmed,
            participantBotIds: selectedIds,
          });
      if (!res.ok || !res.data.room) {
        setError(res.data.message ?? 'Could not save room.');
        return;
      }
      onSaved(res.data.room);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save room.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-room-title"
      data-testid="create-room-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-card">
        <div className="modal-header">
          <div id="create-room-title" className="modal-title">
            <Users size={16} strokeWidth={1.7} style={{ marginRight: 6, verticalAlign: -2 }} />
            {existingRoom ? 'Edit room' : 'New multi-bot room'}
          </div>
          <button
            type="button"
            className="icon-circle"
            aria-label="Close room modal"
            onClick={onClose}
          >
            <X size={16} strokeWidth={1.6} />
          </button>
        </div>

        <form className="modal-form" onSubmit={(e) => void handleSubmit(e)}>
          <label className="field-label">
            <span>Room name</span>
            <input
              type="text"
              className="field-input"
              placeholder="e.g. Product Launch, Morning Standup"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              data-testid="room-title-input"
              autoFocus
            />
          </label>

          <div className="field-label">
            <span>Bots in this room ({selectedIds.length} selected, min 2)</span>
            <div className="room-bot-picker">
              {bots.map((bot) => {
                const checked = selectedIds.includes(bot.id);
                return (
                  <button
                    key={bot.id}
                    type="button"
                    className={`room-bot-option ${checked ? 'selected' : ''}`}
                    data-testid={`room-bot-option-${bot.id}`}
                    onClick={() => toggleBot(bot.id)}
                  >
                    <BotAvatar bot={bot} theme={theme} size={26} />
                    <div className="room-bot-option-meta">
                      <span className="room-bot-option-name">{bot.name}</span>
                      <span className="room-bot-option-job">{bot.job || 'Assistant'}</span>
                    </div>
                    <span className={`radio-check ${checked ? 'on' : ''}`} aria-hidden="true">
                      {checked && <Check size={12} strokeWidth={2.5} />}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {error && (
            <div className="panel-error-inline" role="alert">
              {error}
            </div>
          )}

          <div className="modal-footer">
            <button type="button" className="btn btn-neutral" onClick={onClose} disabled={busy}>
              Cancel
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              data-testid="room-save-btn"
              disabled={busy || selectedIds.length < 2}
            >
              {busy ? 'Saving...' : existingRoom ? 'Save room' : 'Create room'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
