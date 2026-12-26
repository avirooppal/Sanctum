import { useMemo, useState } from 'react';
import { Brain, ChevronDown, ChevronUp, Trash2 } from 'lucide-react';
import type { RecalledMemoryRef } from '@sanctum/contracts';

interface MemoryRecallPillProps {
  readonly recalledContextJson?: string | null;
  readonly botId?: string | null;
}

function parseRecalled(json?: string | null): RecalledMemoryRef[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? (parsed as RecalledMemoryRef[]) : [];
  } catch {
    return [];
  }
}

function scopeLabel(kind: RecalledMemoryRef['kind']): string {
  switch (kind) {
    case 'user_profile':
      return 'You';
    case 'bot_memory':
      return 'Bot';
    case 'entity':
      return 'Entity';
  }
}

export function MemoryRecallPill({ recalledContextJson, botId }: MemoryRecallPillProps) {
  const initialItems = useMemo(() => parseRecalled(recalledContextJson), [recalledContextJson]);
  const [forgottenIds, setForgottenIds] = useState<Set<string>>(() => new Set());
  const [open, setOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const visibleItems = initialItems.filter((item) => !forgottenIds.has(item.id));
  if (visibleItems.length === 0) return null;

  const handleForget = async (item: RecalledMemoryRef) => {
    setBusyId(item.id);
    try {
      let ok = false;
      if (item.kind === 'entity' && window.sanctum?.deleteEntity) {
        const res = await window.sanctum.deleteEntity(item.id);
        ok = res.ok;
      } else if (item.kind === 'bot_memory' && botId && window.sanctum?.deleteMemory) {
        const res = await window.sanctum.deleteMemory(botId, item.id);
        ok = res.ok;
      }
      if (ok) {
        setForgottenIds((prev) => new Set(prev).add(item.id));
      }
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="v24-recall-wrap" data-testid="memory-recall-pill">
      <button
        type="button"
        className="v24-recall-trigger"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <Brain size={13} aria-hidden="true" />
        <span>
          Used {visibleItems.length} {visibleItems.length === 1 ? 'memory' : 'memories'}
        </span>
        {open ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
      </button>

      {open && (
        <div className="v24-recall-list" role="region" aria-label="Recalled memories">
          {visibleItems.map((item) => (
            <div key={`${item.kind}-${item.id}`} className="v24-recall-row">
              <div className="v24-recall-main">
                <span className="v24-recall-badge">{scopeLabel(item.kind)}</span>
                <span className="v24-recall-label">{item.label}</span>
                <span className="v24-recall-snippet">{item.snippet}</span>
              </div>
              {(item.kind === 'bot_memory' || item.kind === 'entity') && (
                <button
                  type="button"
                  className="v24-recall-forget"
                  disabled={busyId === item.id}
                  onClick={() => void handleForget(item)}
                  aria-label={`Forget ${item.label}`}
                  title="Forget this memory"
                >
                  <Trash2 size={12} aria-hidden="true" />
                  <span>Forget</span>
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
