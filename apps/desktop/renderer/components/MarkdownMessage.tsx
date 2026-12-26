import { useEffect, useState, type ReactNode } from 'react';
import { Check, Copy, FileCode2, FileText } from 'lucide-react';

interface MarkdownMessageProps {
  readonly content: string;
  readonly attachmentsJson?: string | null;
}

interface ParsedFileAttachment {
  readonly name: string;
  readonly format: string;
  readonly detail?: string;
}

interface ParsedImageAttachment {
  readonly id: string;
  readonly filename: string;
  readonly mimeType: string;
}

function SentImageAttachments({ images }: { readonly images: ReadonlyArray<ParsedImageAttachment> }) {
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [expandedId, setExpandedId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    for (const img of images) {
      if (urls[img.id] || !window.sanctum?.getAttachmentDataUrl) continue;
      void window.sanctum.getAttachmentDataUrl(img.id).then((res) => {
        if (!cancelled && res.ok && res.dataUrl) {
          setUrls((prev) => ({ ...prev, [img.id]: res.dataUrl! }));
        }
      });
    }
    return () => {
      cancelled = true;
    };
  }, [images]);

  if (images.length === 0) return null;
  return (
    <div className="v24-sent-images" data-testid="sent-image-attachments">
      {images.map((img) => {
        const src = urls[img.id];
        const expanded = expandedId === img.id;
        return (
          <button
            key={img.id}
            type="button"
            className={`v24-sent-image-btn${expanded ? ' expanded' : ''}`}
            onClick={() => setExpandedId((cur) => (cur === img.id ? null : img.id))}
            title={expanded ? 'Collapse image' : `View ${img.filename}`}
          >
            {src ? (
              <img src={src} alt={img.filename} className="v24-sent-image-el" />
            ) : (
              <span className="v24-sent-image-placeholder">{img.filename}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function SentImageAttachmentsFromJson({
  attachmentsJson,
}: {
  readonly attachmentsJson?: string | null;
}) {
  if (!attachmentsJson) return null;
  const images: ParsedImageAttachment[] = [];
  try {
    const parsed = JSON.parse(attachmentsJson) as unknown;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          if (rec.kind === 'image' && typeof rec.id === 'string') {
            images.push({
              id: rec.id,
              filename: typeof rec.filename === 'string' ? rec.filename : 'image',
              mimeType: typeof rec.mimeType === 'string' ? rec.mimeType : 'image/png',
            });
          }
        }
      }
    }
  } catch {
    return null;
  }
  return images.length > 0 ? <SentImageAttachments images={images} /> : null;
}

type Block =
  | { kind: 'heading'; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'blockquote'; text: string }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'diff'; title: string; lines: string[] }
  | { kind: 'file'; file: ParsedFileAttachment }
  | { kind: 'table'; headers: string[]; rows: string[][] };

function parseTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) return false;
  return /^\|?(\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?$/.test(trimmed);
}

function parseFileBlock(raw: string): ParsedFileAttachment {
  const trimmed = raw.trim();
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const name = typeof parsed.name === 'string' ? parsed.name : 'attachment';
    const format =
      typeof parsed.format === 'string'
        ? parsed.format
        : name.includes('.')
          ? name.split('.').pop()!.toUpperCase()
          : 'FILE';
    const detail = typeof parsed.size === 'string' ? parsed.size : undefined;
    return { name, format, detail };
  } catch {
    const firstLine = trimmed.split('\n')[0]?.trim() || 'file';
    const parts = firstLine.split('|').map((p) => p.trim());
    const name = parts[0] || 'file';
    const format =
      parts[1] || (name.includes('.') ? name.split('.').pop()!.toUpperCase() : 'FILE');
    return { name, format, detail: parts[2] };
  }
}

function parseMarkdownBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code / diff / file blocks
    const fenceMatch = trimmed.match(/^```([a-zA-Z0-9_-]*)(?:\s+(.*))?$/);
    if (fenceMatch) {
      const lang = (fenceMatch[1] ?? '').toLowerCase();
      const meta = (fenceMatch[2] ?? '').trim();
      i += 1;
      const codeLines: string[] = [];
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith('```')) {
        codeLines.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) i += 1; // skip closing fence

      if (lang === 'diff') {
        blocks.push({ kind: 'diff', title: meta || 'Diff', lines: codeLines });
      } else if (lang === 'file') {
        blocks.push({ kind: 'file', file: parseFileBlock(codeLines.join('\n')) });
      } else {
        blocks.push({ kind: 'code', lang: lang || 'text', code: codeLines.join('\n') });
      }
      continue;
    }

    // Inline file card syntax: [file:mug-prices.csv] or [file:mug-prices.csv|CSV]
    const inlineFileMatch = trimmed.match(/^\[file:([^\]]+)\]$/i);
    if (inlineFileMatch?.[1]) {
      blocks.push({ kind: 'file', file: parseFileBlock(inlineFileMatch[1]) });
      i += 1;
      continue;
    }

    // Markdown table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? '')) {
      const headers = parseTableRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length) {
        const rowLine = (lines[i] ?? '').trim();
        if (!rowLine || !rowLine.includes('|')) break;
        rows.push(parseTableRow(rowLine));
        i += 1;
      }
      blocks.push({ kind: 'table', headers, rows });
      continue;
    }

    // Heading
    const headingMatch = trimmed.match(/^#{1,4}\s+(.+)$/);
    if (headingMatch?.[1]) {
      blocks.push({ kind: 'heading', text: headingMatch[1] });
      i += 1;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? '').trim().startsWith('>')) {
        quoteLines.push((lines[i] ?? '').trim().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push({ kind: 'blockquote', text: quoteLines.join(' ') });
      continue;
    }

    // Bullet or numbered list
    if (/^[-*]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed)) {
      const ordered = /^\d+\.\s+/.test(trimmed);
      const items: string[] = [];
      while (i < lines.length) {
        const cur = (lines[i] ?? '').trim();
        const match = ordered ? cur.match(/^\d+\.\s+(.+)$/) : cur.match(/^[-*]\s+(.+)$/);
        if (!match?.[1]) break;
        items.push(match[1]);
        i += 1;
      }
      blocks.push({ kind: 'list', ordered, items });
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i] ?? '';
      const curTrim = cur.trim();
      if (
        !curTrim ||
        curTrim.startsWith('```') ||
        /^#{1,4}\s+/.test(curTrim) ||
        curTrim.startsWith('>') ||
        /^[-*]\s+/.test(curTrim) ||
        /^\d+\.\s+/.test(curTrim) ||
        /^\[file:[^\]]+\]$/i.test(curTrim) ||
        (curTrim.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? ''))
      ) {
        break;
      }
      paraLines.push(cur);
      i += 1;
    }
    blocks.push({ kind: 'paragraph', text: paraLines.join('\n') });
  }

  return blocks;
}

function renderInline(text: string): ReactNode[] {
  const tokens = text.split(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g);
  return tokens.map((tok, idx) => {
    if (tok.startsWith('`') && tok.endsWith('`') && tok.length >= 2) {
      return (
        <code key={idx} className="md-inline-code">
          {tok.slice(1, -1)}
        </code>
      );
    }
    if (tok.startsWith('**') && tok.endsWith('**') && tok.length >= 4) {
      return <strong key={idx}>{tok.slice(2, -2)}</strong>;
    }
    if (tok.startsWith('*') && tok.endsWith('*') && tok.length >= 2) {
      return <em key={idx}>{tok.slice(1, -1)}</em>;
    }
    return <span key={idx}>{tok}</span>;
  });
}

function CodeBlockCard({ lang, code }: { readonly lang: string; readonly code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard denial in headless tests
    }
  };

  return (
    <div className="code-block-wrap" data-testid="code-block">
      <div className="code-block-header">
        <span>{lang}</span>
        <button type="button" className="code-copy-btn" onClick={() => void handleCopy()}>
          {copied ? <Check size={13} strokeWidth={1.8} /> : <Copy size={13} strokeWidth={1.6} />}
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      <pre className="code-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function DiffCard({ title, lines }: { readonly title: string; readonly lines: string[] }) {
  return (
    <div className="code-block-wrap" data-testid="diff-card">
      <div className="code-block-header">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <FileCode2 size={13} strokeWidth={1.6} />
          {title}
        </span>
        <span>Diff</span>
      </div>
      <pre className="code-pre">
        <code>
          {lines.map((line, idx) => {
            const cls = line.startsWith('+')
              ? 'diff-line-add'
              : line.startsWith('-')
                ? 'diff-line-del'
                : 'diff-line-ctx';
            return (
              <span key={idx} className={cls}>
                {line || ' '}
              </span>
            );
          })}
        </code>
      </pre>
    </div>
  );
}

function FileCard({ file }: { readonly file: ParsedFileAttachment }) {
  return (
    <div className="file-card" data-testid="file-card">
      <div className="file-tile" aria-hidden="true">
        <FileText size={16} strokeWidth={1.6} />
      </div>
      <div className="file-info">
        <div className="file-name">{file.name}</div>
        <div className="file-sub">
          {file.format}
          {file.detail ? ` · ${file.detail}` : ''}
        </div>
      </div>
    </div>
  );
}

export function MarkdownMessage({ content, attachmentsJson }: MarkdownMessageProps) {
  const blocks = parseMarkdownBlocks(content);
  const extraFiles: ParsedFileAttachment[] = [];
  const extraImages: ParsedImageAttachment[] = [];

  if (attachmentsJson) {
    try {
      const parsed = JSON.parse(attachmentsJson) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item === 'object') {
            const rec = item as Record<string, unknown>;
            if (rec.kind === 'image' && typeof rec.id === 'string') {
              extraImages.push({
                id: rec.id,
                filename: typeof rec.filename === 'string' ? rec.filename : 'image',
                mimeType: typeof rec.mimeType === 'string' ? rec.mimeType : 'image/png',
              });
            } else if ('name' in rec) {
              const name = String(rec.name);
              extraFiles.push({
                name,
                format:
                  typeof rec.format === 'string'
                    ? rec.format
                    : name.includes('.')
                      ? name.split('.').pop()!.toUpperCase()
                      : 'FILE',
                detail: typeof rec.size === 'string' ? rec.size : undefined,
              });
            }
          }
        }
      }
    } catch {
      // ignore malformed attachment metadata
    }
  }

  const hasRichTopLevel =
    blocks.some(
      (b) => b.kind === 'table' || b.kind === 'file' || b.kind === 'diff' || b.kind === 'code',
    ) ||
    extraFiles.length > 0 ||
    extraImages.length > 0;

  if (!hasRichTopLevel) {
    return (
      <div className="msg-bot">
        {blocks.map((block, idx) => {
          if (block.kind === 'heading') {
            return (
              <h4 key={idx} className="md-h">
                {renderInline(block.text)}
              </h4>
            );
          }
          if (block.kind === 'blockquote') {
            return (
              <div key={idx} className="md-blockquote">
                {renderInline(block.text)}
              </div>
            );
          }
          if (block.kind === 'list') {
            const Tag = block.ordered ? 'ol' : 'ul';
            return (
              <Tag key={idx} className="md-list">
                {block.items.map((item, j) => (
                  <li key={j}>{renderInline(item)}</li>
                ))}
              </Tag>
            );
          }
          if (block.kind === 'paragraph') {
            return (
              <p key={idx} className="md-p">
                {renderInline(block.text)}
              </p>
            );
          }
          return null;
        })}
      </div>
    );
  }

  return (
    <div className="msg-bot-rich">
      {blocks.map((block, idx) => {
        if (block.kind === 'table') {
          return (
            <div key={idx} className="chat-table-wrap" data-testid="markdown-table">
              <table className="chat-table">
                <thead>
                  <tr>
                    {block.headers.map((h, hi) => (
                      <th key={hi}>{renderInline(h)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, ri) => (
                    <tr key={ri}>
                      {row.map((cell, ci) => (
                        <td key={ci}>{renderInline(cell)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        if (block.kind === 'code') {
          return <CodeBlockCard key={idx} lang={block.lang} code={block.code} />;
        }
        if (block.kind === 'diff') {
          return <DiffCard key={idx} title={block.title} lines={block.lines} />;
        }
        if (block.kind === 'file') {
          return <FileCard key={idx} file={block.file} />;
        }
        return (
          <div key={idx} className="msg-bot" style={{ maxWidth: '100%' }}>
            {block.kind === 'heading' && <h4 className="md-h">{renderInline(block.text)}</h4>}
            {block.kind === 'blockquote' && (
              <div className="md-blockquote">{renderInline(block.text)}</div>
            )}
            {block.kind === 'list' &&
              (block.ordered ? (
                <ol className="md-list">
                  {block.items.map((item, j) => (
                    <li key={j}>{renderInline(item)}</li>
                  ))}
                </ol>
              ) : (
                <ul className="md-list">
                  {block.items.map((item, j) => (
                    <li key={j}>{renderInline(item)}</li>
                  ))}
                </ul>
              ))}
            {block.kind === 'paragraph' && <p className="md-p">{renderInline(block.text)}</p>}
          </div>
        );
      })}
      {extraImages.length > 0 && <SentImageAttachments images={extraImages} />}
      {extraFiles.map((file, idx) => (
        <FileCard key={`att-${idx}`} file={file} />
      ))}
    </div>
  );
}
