import { useEffect, useState } from 'react';
import type { Bot } from '@sanctum/contracts';

interface InstructionsViewProps {
  readonly bot: Bot;
  readonly onSave: (instructions: string) => Promise<void>;
}

export function InstructionsView({ bot, onSave }: InstructionsViewProps) {
  const [text, setText] = useState(bot.instructions);
  const [saving, setSaving] = useState(false);
  const [savedNote, setSavedNote] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setText(bot.instructions);
    setSavedNote(false);
    setError(null);
  }, [bot.id, bot.instructions]);

  const dirty = text !== bot.instructions;

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    setSavedNote(false);
    try {
      await onSave(text);
      setSavedNote(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save instructions.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="panel-stack" data-testid="panel-instructions">
      <div className="form-field">
        <label className="form-label" htmlFor="bot-instructions-textarea">
          How {bot.name} should behave
        </label>
        <textarea
          id="bot-instructions-textarea"
          data-testid="instructions-textarea"
          className="form-textarea form-textarea-tall"
          value={text}
          placeholder="Describe tone, priorities, and guardrails for this bot."
          onChange={(e) => {
            setText(e.target.value);
            setSavedNote(false);
          }}
        />
      </div>

      {error && (
        <div className="panel-error-inline" role="alert">
          {error}
        </div>
      )}

      {savedNote && (
        <div className="panel-success-inline" data-testid="instructions-saved">
          Instructions saved.
        </div>
      )}

      <div className="panel-actions-end">
        <button
          type="button"
          className="btn btn-primary"
          data-testid="instructions-save-btn"
          disabled={saving || !dirty}
          onClick={() => void handleSave()}
        >
          {saving ? 'Saving...' : 'Save instructions'}
        </button>
      </div>
    </div>
  );
}
