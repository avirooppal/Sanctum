import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Search, X } from 'lucide-react';
import type { Bot, SearchResult } from '@sanctum/contracts';
import type { ThemeMode } from '../types.js';
import { BotAvatar } from './BotAvatar.js';

interface UniversalSearchModalProps {
  readonly bots: readonly Bot[];
  readonly theme: ThemeMode;
  readonly onClose: () => void;
  readonly onSelectResult: (result: SearchResult) => Promise<void>;
}

/**
 * Safely renders FTS5 `<mark>...</mark>` snippets as React elements without dangerouslySetInnerHTML.
 */
function renderHighlightedSnippet(snippet: string): ReactNode[] {
  const parts = snippet.split(/(<mark>.*?<\/mark>)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('<mark>') && part.endsWith('</mark>')) {
      const inner = part.slice(6, -7);
      return (
        <mark key={idx} className="search-highlight">
          {inner}
        </mark>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

function formatSearchDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function UniversalSearchModal({
  bots,
  theme,
  onClose,
  onSelectResult,
}: UniversalSearchModalProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState('');
  const [myPromptsOnly, setMyPromptsOnly] = useState(false);
  const [results, setResults] = useState<SearchResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed || !window.sanctum) {
      setResults([]);
      setLoading(false);
      setError(null);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);
    const timer = window.setTimeout(() => {
      void window.sanctum
        .searchMessages({
          query: trimmed,
          sender: myPromptsOnly ? 'user' : 'all',
          limit: 50,
        })
        .then((res) => {
          if (cancelled) return;
          if (!res.ok) {
            setError(res.data.message || 'Search failed.');
            setResults([]);
          } else {
            const list = Array.isArray(res.data.results) ? res.data.results : [];
            setResults(list);
            setSelectedIndex(0);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setError('Could not search local messages.');
            setResults([]);
          }
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 90);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, myPromptsOnly]);

  const handleSelect = (result: SearchResult) => {
    void onSelectResult(result);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((prev) => (results.length === 0 ? 0 : (prev + 1) % results.length));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((prev) =>
        results.length === 0 ? 0 : (prev - 1 + results.length) % results.length,
      );
    } else if (e.key === 'Enter' && results[selectedIndex]) {
      e.preventDefault();
      handleSelect(results[selectedIndex]!);
    }
  };

  return (
    <div
      className="modal-backdrop search-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Universal chat search"
      data-testid="universal-search-modal"
      onKeyDown={handleKeyDown}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="universal-search-sheet">
        <div className="universal-search-bar">
          <Search size={17} strokeWidth={1.7} className="search-bar-icon" aria-hidden="true" />
          <input
            ref={inputRef}
            type="search"
            className="universal-search-input"
            data-testid="universal-search-input"
            placeholder="Search prompts and replies across all bots..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Search all messages"
          />
          <button
            type="button"
            className="icon-circle"
            aria-label="Close search"
            data-testid="universal-search-close"
            onClick={onClose}
          >
            <X size={16} strokeWidth={1.6} />
          </button>
        </div>

        <div className="universal-search-toolbar">
          <label className="search-filter-toggle">
            <input
              type="checkbox"
              checked={myPromptsOnly}
              data-testid="search-my-prompts-toggle"
              onChange={(e) => setMyPromptsOnly(e.target.checked)}
            />
            <span>My prompts only</span>
          </label>
          <span className="panel-hint">
            {query.trim()
              ? loading
                ? 'Searching...'
                : `${results.length} match${results.length === 1 ? '' : 'es'}`
              : 'Local FTS5 search · Esc to close'}
          </span>
        </div>

        <div className="universal-search-results" role="listbox" aria-label="Search results">
          {error && (
            <div className="panel-error-inline" role="alert">
              {error}
            </div>
          )}

          {!query.trim() && (
            <div className="search-empty-state">
              Type a keyword to jump straight to any bot, tab, or message.
            </div>
          )}

          {query.trim() && !loading && results.length === 0 && !error && (
            <div className="search-empty-state" data-testid="search-no-results">
              No matching messages found.
            </div>
          )}

          {results.map((r, idx) => {
            const botObj = bots.find((b) => b.id === r.botId) ?? {
              id: r.botId,
              name: r.botName,
              avatar: r.botAvatar ?? null,
            };
            const isSelected = idx === selectedIndex;
            return (
              <button
                key={r.messageId}
                type="button"
                role="option"
                aria-selected={isSelected}
                data-testid={`search-result-${r.messageId}`}
                data-sender-type={r.senderType}
                className={`search-result-row ${isSelected ? 'selected' : ''}`}
                onMouseEnter={() => setSelectedIndex(idx)}
                onClick={() => handleSelect(r)}
              >
                <div className="search-result-head">
                  <div className="search-result-bot">
                    <BotAvatar bot={botObj} theme={theme} size={22} />
                    <span className="search-result-bot-name">{r.botName}</span>
                    <span className="search-result-sep" aria-hidden="true">
                      /
                    </span>
                    <span className="search-result-tab">{r.threadTitle}</span>
                    <span className="micro-tag">
                      {r.senderType === 'user' ? 'You' : r.botName}
                    </span>
                  </div>
                  <span className="search-result-date">{formatSearchDate(r.createdAt)}</span>
                </div>
                <div className="search-result-snippet">
                  {renderHighlightedSnippet(r.snippet)}
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
