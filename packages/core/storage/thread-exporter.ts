import type {
  Bot,
  Message,
  Thread,
  ThreadExportRequest,
  ThreadExportResult,
  ToolInvocation,
} from '@sanctum/contracts';

export interface ExportThreadInput {
  readonly thread: Thread;
  readonly bot: Bot | null;
  readonly messages: readonly Message[];
  readonly toolInvocations?: readonly ToolInvocation[];
  readonly options: ThreadExportRequest;
  readonly scrubText?: (text: string) => string;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeFilename(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'sanctum-chat';
}

function extractCitations(invocations: readonly ToolInvocation[]): Array<{ title: string; url: string }> {
  const out: Array<{ title: string; url: string }> = [];
  const seen = new Set<string>();
  for (const inv of invocations) {
    if (!inv.citationsJson) continue;
    try {
      const parsed = JSON.parse(inv.citationsJson) as Array<{ title?: string; url?: string }>;
      if (!Array.isArray(parsed)) continue;
      for (const c of parsed) {
        if (typeof c?.url !== 'string' || !/^https?:\/\//i.test(c.url)) continue;
        if (seen.has(c.url)) continue;
        seen.add(c.url);
        out.push({ title: typeof c.title === 'string' && c.title.trim() ? c.title.trim() : c.url, url: c.url });
      }
    } catch {
      // Ignore malformed citations JSON
    }
  }
  return out;
}

/**
 * Scrubbed single-thread exporter producing Markdown or 100% self-contained
 * offline HTML (zero external links/scripts/fonts, REQ-062).
 */
export function exportThreadContent(input: ExportThreadInput): ThreadExportResult {
  const scrub = input.scrubText ?? ((s: string) => s);
  const botName = scrub(input.bot?.name ?? 'Assistant');
  const title = scrub(input.thread.title);
  const exportedAt = new Date().toISOString();
  const baseName = `${sanitizeFilename(title)}-${exportedAt.slice(0, 10)}`;

  const toolsByRun = new Map<string, ToolInvocation[]>();
  for (const inv of input.toolInvocations ?? []) {
    const list = toolsByRun.get(inv.runId) ?? [];
    list.push(inv);
    toolsByRun.set(inv.runId, list);
  }

  if (input.options.format === 'markdown') {
    const lines: string[] = [
      `# ${title}`,
      '',
      `- **Assistant:** ${botName}`,
      `- **Exported:** ${exportedAt}`,
      '',
      '---',
      '',
    ];

    for (const msg of input.messages) {
      const who = msg.senderType === 'user' ? 'You' : msg.senderType === 'bot' ? botName : 'System';
      lines.push(`## ${who} (${msg.createdAt})`);
      lines.push('');
      lines.push(scrub(msg.contentMd));
      lines.push('');

      if (msg.runId && msg.senderType === 'bot') {
        const invs = toolsByRun.get(msg.runId) ?? [];
        if (input.options.includeTools && invs.length > 0) {
          lines.push('<details><summary>Tool activity</summary>');
          lines.push('');
          for (const inv of invs) {
            lines.push(`- **${scrub(inv.toolName)}** (${inv.status}): ${scrub(inv.summary)}`);
          }
          lines.push('');
          lines.push('</details>');
          lines.push('');
        }
        if (input.options.includeCitations && invs.length > 0) {
          const cites = extractCitations(invs);
          if (cites.length > 0) {
            lines.push('**Sources:**');
            for (const c of cites) {
              lines.push(`- [${scrub(c.title)}](${c.url})`);
            }
            lines.push('');
          }
        }
      }
    }

    return {
      filename: `${baseName}.md`,
      mimeType: 'text/markdown; charset=utf-8',
      content: lines.join('\n'),
    };
  }

  // Self-contained offline HTML (zero CDN links, zero scripts, strict HTML escaping)
  const msgHtml = input.messages
    .map((msg) => {
      const isUser = msg.senderType === 'user';
      const who = isUser ? 'You' : msg.senderType === 'bot' ? botName : 'System';
      const safeBody = escapeHtml(scrub(msg.contentMd)).replace(/\n/g, '<br>');

      let extrasHtml = '';
      if (msg.runId && msg.senderType === 'bot') {
        const invs = toolsByRun.get(msg.runId) ?? [];
        if (input.options.includeTools && invs.length > 0) {
          const items = invs
            .map(
              (inv) =>
                `<li><code>${escapeHtml(scrub(inv.toolName))}</code> (${escapeHtml(inv.status)}): ${escapeHtml(scrub(inv.summary))}</li>`,
            )
            .join('');
          extrasHtml += `<details class="tools"><summary>Tool activity (${invs.length})</summary><ul>${items}</ul></details>`;
        }
        if (input.options.includeCitations && invs.length > 0) {
          const cites = extractCitations(invs);
          if (cites.length > 0) {
            const links = cites
              .map(
                (c) =>
                  `<a class="source" href="${escapeHtml(c.url)}" rel="noreferrer noopener">${escapeHtml(scrub(c.title))}</a>`,
              )
              .join(' ');
            extrasHtml += `<div class="sources">Sources: ${links}</div>`;
          }
        }
      }

      return `<article class="msg ${isUser ? 'user' : 'bot'}"><header><span class="who">${escapeHtml(who)}</span><time>${escapeHtml(msg.createdAt)}</time></header><div class="body">${safeBody}</div>${extrasHtml}</article>`;
    })
    .join('\n');

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — Sanctum Export</title>
<style>
  :root { --bg:#fafafa; --surface:#ffffff; --border:#e5e7eb; --text:#18181b; --muted:#52525b; --user-bg:#f4f4f5; --accent:#2563eb; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#0f1115; --surface:#161920; --border:#272b36; --text:#f4f4f5; --muted:#a1a1aa; --user-bg:#1e222d; --accent:#60a5fa; }
  }
  * { box-sizing: border-box; }
  body { margin:0; padding:32px 16px; background:var(--bg); color:var(--text); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif; line-height:1.55; }
  main { max-width:780px; margin:0 auto; }
  .doc-header { border-bottom:1px solid var(--border); padding-bottom:16px; margin-bottom:24px; }
  .doc-header h1 { margin:0 0 6px; font-size:22px; }
  .doc-meta { font-size:13px; color:var(--muted); }
  .msg { background:var(--surface); border:1px solid var(--border); border-radius:12px; padding:14px 16px; margin-bottom:14px; }
  .msg.user { background:var(--user-bg); }
  .msg header { display:flex; justify-content:space-between; font-size:12px; color:var(--muted); margin-bottom:8px; }
  .msg .who { font-weight:600; color:var(--text); }
  .msg .body { font-size:14px; white-space:pre-wrap; word-break:break-word; }
  code, pre { font-family: "JetBrains Mono", Consolas, monospace; font-size:13px; }
  .tools { margin-top:10px; font-size:12px; color:var(--muted); }
  .sources { margin-top:8px; font-size:12px; color:var(--muted); }
  .source { color:var(--accent); text-decoration:none; margin-right:8px; }
</style>
</head>
<body>
<main>
  <header class="doc-header">
    <h1>${escapeHtml(title)}</h1>
    <div class="doc-meta">Assistant: ${escapeHtml(botName)} · Exported ${escapeHtml(exportedAt)} · Local Sanctum Transcript</div>
  </header>
  ${msgHtml}
</main>
</body>
</html>`;

  return {
    filename: `${baseName}.html`,
    mimeType: 'text/html; charset=utf-8',
    content: html,
  };
}
