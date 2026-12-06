import { useState } from 'react';
import { Check, Copy, ExternalLink, Globe } from 'lucide-react';
import type { SourceCitation } from '@sanctum/contracts';

interface SourceLinksStripProps {
  readonly citations: ReadonlyArray<SourceCitation>;
}

/**
 * Strictly validates that a citation URL is an http:// or https:// URL.
 * Rejects javascript:, data:, file:, vbscript:, and malformed URLs.
 */
export function sanitizeCitationUrl(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function parseCitationsJson(raw: string | null | undefined): SourceCitation[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { citations?: unknown }).citations)
        ? ((parsed as { citations: unknown[] }).citations)
        : [];
    const results: SourceCitation[] = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const safeUrl = sanitizeCitationUrl(typeof rec.url === 'string' ? rec.url : '');
      if (!safeUrl) continue;
      results.push({
        url: safeUrl,
        title: typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : undefined,
        snippet:
          typeof rec.snippet === 'string' && rec.snippet.trim() ? rec.snippet.trim() : undefined,
      });
    }
    return results;
  } catch {
    return [];
  }
}

export function deduplicateCitations(
  lists: ReadonlyArray<ReadonlyArray<SourceCitation>>,
): SourceCitation[] {
  const seen = new Set<string>();
  const out: SourceCitation[] = [];
  for (const list of lists) {
    for (const item of list) {
      const safeUrl = sanitizeCitationUrl(item.url);
      if (!safeUrl || seen.has(safeUrl)) continue;
      seen.add(safeUrl);
      out.push({
        url: safeUrl,
        title: item.title,
        snippet: item.snippet,
      });
    }
  }
  return out;
}

function displayLabelForCitation(citation: SourceCitation): string {
  if (citation.title && citation.title.trim()) {
    return citation.title.trim().slice(0, 48);
  }
  try {
    const parsed = new URL(citation.url);
    return parsed.hostname.replace(/^www\./, '');
  } catch {
    return citation.url.slice(0, 40);
  }
}

export function SourceLinksStrip({ citations }: SourceLinksStripProps) {
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);

  const safeCitations = deduplicateCitations([citations]);
  if (safeCitations.length === 0) return null;

  const handleOpen = async (url: string) => {
    const safeUrl = sanitizeCitationUrl(url);
    if (!safeUrl) return;
    if (window.sanctum?.openExternalSafe) {
      await window.sanctum.openExternalSafe(safeUrl);
    }
  };

  const handleCopy = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedUrl(url);
      window.setTimeout(() => {
        setCopiedUrl((prev) => (prev === url ? null : prev));
      }, 1500);
    } catch {
      // ignore clipboard errors in headless environments
    }
  };

  return (
    <div className="source-links-strip" data-testid="source-links-strip" aria-label="Cited sources">
      <span className="source-links-label">Sources</span>
      <div className="source-links-list">
        {safeCitations.map((citation) => {
          const isCopied = copiedUrl === citation.url;
          return (
            <div
              key={citation.url}
              className="source-chip"
              data-testid="source-link-chip"
              data-source-url={citation.url}
            >
              <button
                type="button"
                className="source-chip-open"
                title={citation.url}
                onClick={() => void handleOpen(citation.url)}
              >
                <Globe size={12} strokeWidth={1.6} aria-hidden="true" />
                <span className="source-chip-title">{displayLabelForCitation(citation)}</span>
                <ExternalLink size={11} strokeWidth={1.6} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="source-chip-copy"
                data-testid="source-link-copy-btn"
                aria-label={`Copy link for ${displayLabelForCitation(citation)}`}
                title={isCopied ? 'Copied' : 'Copy link'}
                onClick={() => void handleCopy(citation.url)}
              >
                {isCopied ? (
                  <Check size={11} strokeWidth={1.8} aria-hidden="true" />
                ) : (
                  <Copy size={11} strokeWidth={1.6} aria-hidden="true" />
                )}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
