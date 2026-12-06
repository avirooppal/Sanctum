import { useState } from 'react';
import {
  BookOpen,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  FilePenLine,
  FileText,
  Globe,
  Monitor,
  Plug,
  RotateCcw,
  Search,
  Send,
  Terminal,
  Trash2,
  UserPlus,
  Users,
  Wrench,
} from 'lucide-react';
import type { ToolInvocation } from '@sanctum/contracts';

interface ToolActionLineProps {
  readonly invocation: ToolInvocation;
  readonly botId: string;
  readonly undonePath?: string | null;
  readonly onRewind?: (
    botId: string,
    checkpointId: string,
  ) => Promise<{ ok: boolean; restoredPath?: string; message?: string }>;
}

interface ParsedToolDetail {
  readonly args?: Record<string, unknown>;
  readonly outputPreview?: string;
  readonly ok?: boolean;
  readonly recycleBin?: boolean;
  readonly deletedPath?: string;
}

function parseToolDetail(detailJson?: string | null): ParsedToolDetail {
  if (!detailJson) return {};
  try {
    const parsed = JSON.parse(detailJson) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      return {
        args:
          rec.args && typeof rec.args === 'object' && !Array.isArray(rec.args)
            ? (rec.args as Record<string, unknown>)
            : undefined,
        outputPreview: typeof rec.outputPreview === 'string' ? rec.outputPreview : undefined,
        ok: typeof rec.ok === 'boolean' ? rec.ok : undefined,
        recycleBin: rec.recycleBin === true,
        deletedPath: typeof rec.deletedPath === 'string' ? rec.deletedPath : undefined,
      };
    }
  } catch {
    // ignore malformed detail JSON
  }
  return {};
}

function formatToolOutputText(raw: string, isError: boolean): string {
  // Strip internal untrusted-content XML delimiter tags (both raw and entity-escaped) so users see clean plain text
  let cleaned = raw
    .replace(/(?:<|&lt;)\/?untrusted_[a-z0-9_-]*content(?:\s[^>&]*)?(?:>|&gt;)/gi, '')
    .replace(/\r\n/g, '\n');

  if (isError) {
    // Replace raw Windows named pipe paths with plain-English service labels
    cleaned = cleaned
      .replace(/npipe:\/\/\/\/\.\/pipe\/docker[^\s"'`),:]*/gi, 'Docker Desktop')
      .replace(/\/\/\.\/pipe\/docker[^\s"'`),:]*/gi, 'Docker Desktop')
      .replace(/npipe:\/\/\/\/\.\/pipe\/[^\s"'`),:]*/gi, 'local service');
  }

  return cleaned.replace(/\n{3,}/g, '\n\n').trim();
}

function basenameFromPath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = normalized.split('/');
  return parts[parts.length - 1] || rawPath;
}

function formatToolSummary(invocation: ToolInvocation, detail: ParsedToolDetail): string {
  const existing = invocation.summary?.trim();
  const args = detail.args ?? {};
  const pathArg =
    typeof args.path === 'string'
      ? args.path
      : typeof args.filePath === 'string'
        ? args.filePath
        : typeof args.targetPath === 'string'
          ? args.targetPath
          : null;
  const baseName = pathArg ? basenameFromPath(pathArg) : null;

  // If the backend already provided a clean human summary (not just "Run/Called tool_name"), prefer it
  if (
    existing &&
    !/^(run|called?)\s+[a-z0-9_]+$/i.test(existing) &&
    existing.toLowerCase() !== invocation.toolName.toLowerCase()
  ) {
    return existing;
  }

  const name = invocation.toolName.toLowerCase();
  if (name === 'read_file' || name === 'read_files') {
    return baseName ? `Read ${baseName}` : 'Read file';
  }
  if (name === 'list_dir') {
    return baseName ? `Listed folder ${baseName}` : 'Listed folder';
  }
  if (name === 'search_files') {
    const q = typeof args.query === 'string' ? args.query : typeof args.pattern === 'string' ? args.pattern : '';
    return q ? `Searched files for "${q.slice(0, 40)}"` : 'Searched files';
  }
  if (name === 'edit_file') {
    return baseName ? `Edited ${baseName}` : 'Edited file';
  }
  if (name === 'create_file' || name === 'write_file') {
    return baseName ? `Created ${baseName}` : 'Created file';
  }
  if (name === 'delete_file' || name === 'delete_files' || invocation.powerId === 'delete_files') {
    return baseName ? `Moved ${baseName} to Recycle Bin` : 'Moved file to Recycle Bin';
  }
  if (name === 'web_search' || invocation.powerId === 'web_search') {
    const q = typeof args.query === 'string' ? args.query : '';
    return q ? `Searched web for "${q.slice(0, 48)}"` : 'Searched the web';
  }
  if (name === 'web_read' || name === 'web_crawl' || invocation.powerId === 'web_read') {
    const url = typeof args.url === 'string' ? args.url : '';
    return url ? `Read web page ${url.slice(0, 48)}` : 'Read web page';
  }
  if (name === 'sandbox_run' || invocation.powerId === 'run_commands') {
    return 'Ran sandbox command';
  }
  if (name.startsWith('browser_') || invocation.powerId === 'browser_control') {
    const action = name.replace(/^browser_/, '').replace(/_/g, ' ');
    return action ? `Browser: ${action}` : 'Used browser';
  }
  if (name === 'rag_search' || invocation.powerId === 'documents') {
    return 'Searched documents';
  }
  if (name.startsWith('memory_') || invocation.powerId === 'memory') {
    return 'Updated memory';
  }
  if (name.includes('routine') || invocation.powerId === 'routines') {
    return 'Managed routine';
  }
  if (name === 'delegate_task') {
    const worker =
      typeof args.botName === 'string'
        ? args.botName
        : typeof args.workerName === 'string'
          ? args.workerName
          : typeof args.targetBotName === 'string'
            ? args.targetBotName
            : typeof args.bot === 'string'
              ? args.bot
              : null;
    const task =
      typeof args.task === 'string'
        ? args.task
        : typeof args.instruction === 'string'
          ? args.instruction
          : typeof args.prompt === 'string'
            ? args.prompt
            : typeof args.message === 'string'
              ? args.message
              : null;
    const cleanTask = task ? task.trim().replace(/\s+/g, ' ').slice(0, 64) : null;
    if (worker && cleanTask) {
      return `Asked ${worker} to ${cleanTask}`;
    }
    if (worker) {
      return `Asked ${worker} to help`;
    }
    return cleanTask ? `Delegated: ${cleanTask}` : 'Delegated task';
  }
  if (name === 'list_bots') {
    return 'Checked team bots';
  }
  if (name === 'check_task_status') {
    return 'Checked delegated task status';
  }
  if (name === 'read_task_result') {
    return 'Read delegated task result';
  }
  if (name === 'propose_new_bot') {
    const proposedName = typeof args.name === 'string' ? args.name.trim() : '';
    return proposedName ? `Proposed new bot: ${proposedName}` : 'Proposed new bot';
  }

  const humanized = invocation.toolName.replace(/_/g, ' ').trim();
  return humanized ? `${humanized[0]!.toUpperCase()}${humanized.slice(1)}` : 'Ran tool';
}

function renderPowerIcon(powerId: string, toolName: string) {
  const p = powerId.toLowerCase();
  const n = toolName.toLowerCase();
  const props = { size: 14, strokeWidth: 1.6, 'aria-hidden': true as const };

  if (p === 'read_files' || n === 'read_file' || n === 'list_dir' || n === 'search_files') {
    return <FileText {...props} />;
  }
  if (p === 'write_files' || n === 'create_file' || n === 'edit_file' || n === 'write_file') {
    return <FilePenLine {...props} />;
  }
  if (p === 'delete_files' || n.includes('delete_file')) {
    return <Trash2 {...props} />;
  }
  if (p === 'run_commands' || n === 'sandbox_run') {
    return <Terminal {...props} />;
  }
  if (p === 'web_search' || n === 'web_search') {
    return <Search {...props} />;
  }
  if (p === 'web_read' || n === 'web_read' || n === 'web_crawl') {
    return <Globe {...props} />;
  }
  if (p === 'browser_control' || n.startsWith('browser_')) {
    return <Monitor {...props} />;
  }
  if (p === 'documents' || n === 'rag_search') {
    return <BookOpen {...props} />;
  }
  if (p === 'memory' || n.startsWith('memory_')) {
    return <Brain {...props} />;
  }
  if (p === 'routines' || n.includes('routine')) {
    return <Clock {...props} />;
  }
  if (p === 'apps_mcp') {
    return <Plug {...props} />;
  }
  if (n === 'delegate_task') {
    return <Send {...props} />;
  }
  if (n === 'list_bots' || n === 'check_task_status' || n === 'read_task_result') {
    return <Users {...props} />;
  }
  if (n === 'propose_new_bot') {
    return <UserPlus {...props} />;
  }
  return <Wrench {...props} />;
}

function statusBadgeInfo(status: ToolInvocation['status']): { label: string; tone: string } {
  switch (status) {
    case 'running':
      return { label: 'Working...', tone: 'working' };
    case 'completed':
      return { label: 'Done', tone: 'success' };
    case 'denied':
      return { label: 'Denied', tone: 'amber' };
    case 'stopped':
      return { label: 'Stopped', tone: 'neutral' };
    case 'failed':
      return { label: 'Error', tone: 'danger' };
  }
}

export function ToolActionLine({
  invocation,
  botId,
  undonePath = null,
  onRewind,
}: ToolActionLineProps) {
  const [expanded, setExpanded] = useState(false);
  const [rewinding, setRewinding] = useState(false);
  const [localUndonePath, setLocalUndonePath] = useState<string | null>(undonePath);
  const [rewindError, setRewindError] = useState<string | null>(null);

  const detail = parseToolDetail(invocation.detailJson);
  const summary = formatToolSummary(invocation, detail);
  const badge = statusBadgeInfo(invocation.status);
  const effectiveUndone = undonePath ?? localUndonePath;
  const isErrorOutput =
    invocation.status === 'failed' ||
    (invocation.status as string) === 'error' ||
    detail.ok === false;
  const formattedOutput = detail.outputPreview
    ? formatToolOutputText(detail.outputPreview, isErrorOutput)
    : null;

  const isRecycleDelete =
    (invocation.powerId === 'delete_files' || invocation.toolName.toLowerCase().includes('delete')) &&
    invocation.status === 'completed';

  const diffLines = invocation.diffText
    ? invocation.diffText.replace(/\r\n/g, '\n').split('\n')
    : null;

  const canUndo =
    Boolean(invocation.checkpointId) &&
    invocation.status === 'completed' &&
    !isRecycleDelete &&
    Boolean(onRewind);

  const handleUndo = async () => {
    if (!invocation.checkpointId || !onRewind || rewinding || effectiveUndone) return;
    setRewinding(true);
    setRewindError(null);
    try {
      const res = await onRewind(botId, invocation.checkpointId);
      if (res.ok) {
        setLocalUndonePath(res.restoredPath || 'restored');
      } else {
        setRewindError(res.message || 'Could not undo this edit.');
      }
    } catch {
      setRewindError('Could not reach the local daemon to undo.');
    } finally {
      setRewinding(false);
    }
  };

  const argsEntries = detail.args ? Object.entries(detail.args) : [];

  return (
    <div
      className="tool-action-wrap"
      data-testid={`tool-action-line-${invocation.callId}`}
      data-tool-status={invocation.status}
      data-tool-name={invocation.toolName}
    >
      <button
        type="button"
        className="tool-action-row"
        aria-expanded={expanded}
        data-testid={`tool-action-toggle-${invocation.callId}`}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className="tool-action-icon">{renderPowerIcon(invocation.powerId, invocation.toolName)}</span>
        <span className="tool-action-summary">{summary}</span>
        <span className={`tool-action-badge tone-${badge.tone}`} data-testid="tool-action-status">
          {invocation.status === 'running' && (
            <span className="status-dot working" aria-hidden="true" />
          )}
          <span>{badge.label}</span>
        </span>
        <span className="tool-action-chevron" aria-hidden="true">
          {expanded ? (
            <ChevronDown size={14} strokeWidth={1.6} />
          ) : (
            <ChevronRight size={14} strokeWidth={1.6} />
          )}
        </span>
      </button>

      {expanded && (
        <div
          className="tool-action-drawer"
          data-testid={`tool-action-drawer-${invocation.callId}`}
        >
          {isRecycleDelete && (
            <div className="tool-action-receipt" data-testid="tool-recycle-receipt">
              <Trash2 size={13} strokeWidth={1.7} aria-hidden="true" />
              <span>
                Moved to Windows Recycle Bin
                {detail.deletedPath ? ` (${basenameFromPath(detail.deletedPath)})` : ''}. Restore from
                Recycle Bin if needed.
              </span>
            </div>
          )}

          {diffLines && diffLines.length > 0 && (
            <div className="tool-action-diff" data-testid="tool-action-diff">
              <div className="tool-action-diff-header">
                <span>Changes</span>
                {canUndo && (
                  effectiveUndone ? (
                    <span className="tool-undone-badge" data-testid="tool-undone-receipt">
                      <Check size={12} strokeWidth={2} aria-hidden="true" />
                      <span>Undone</span>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-neutral btn-xs"
                      data-testid="tool-undo-btn"
                      disabled={rewinding}
                      onClick={() => void handleUndo()}
                    >
                      <RotateCcw size={12} strokeWidth={1.7} aria-hidden="true" />
                      <span>{rewinding ? 'Undoing...' : 'Undo edit'}</span>
                    </button>
                  )
                )}
              </div>
              <pre className="code-pre tool-action-diff-pre">
                <code>
                  {diffLines.map((line, idx) => {
                    const cls =
                      line.startsWith('+') && !line.startsWith('+++')
                        ? 'diff-line-add'
                        : line.startsWith('-') && !line.startsWith('---')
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
              {rewindError && (
                <div className="tool-action-error" role="alert">
                  {rewindError}
                </div>
              )}
            </div>
          )}

          {!diffLines && canUndo && (
            <div className="tool-action-undo-row">
              {effectiveUndone ? (
                <span className="tool-undone-badge" data-testid="tool-undone-receipt">
                  <Check size={12} strokeWidth={2} aria-hidden="true" />
                  <span>Undone</span>
                </span>
              ) : (
                <button
                  type="button"
                  className="btn btn-neutral btn-xs"
                  data-testid="tool-undo-btn"
                  disabled={rewinding}
                  onClick={() => void handleUndo()}
                >
                  <RotateCcw size={12} strokeWidth={1.7} aria-hidden="true" />
                  <span>{rewinding ? 'Undoing...' : 'Undo edit'}</span>
                </button>
              )}
              {rewindError && (
                <div className="tool-action-error" role="alert">
                  {rewindError}
                </div>
              )}
            </div>
          )}

          {argsEntries.length > 0 && (
            <div className="tool-action-section">
              <div className="tool-action-section-label">Parameters</div>
              <pre className="tool-action-pre" data-testid="tool-action-args">
                {argsEntries
                  .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
                  .join('\n')}
              </pre>
            </div>
          )}

          {formattedOutput && (
            <div className="tool-action-section">
              <div className="tool-action-section-label">
                {isErrorOutput ? 'Error' : 'Output'}
              </div>
              <pre
                className={`tool-action-pre ${isErrorOutput ? 'tool-action-pre-error' : ''}`.trim()}
                data-testid="tool-action-output"
              >
                {formattedOutput}
              </pre>
            </div>
          )}

          {argsEntries.length === 0 && !formattedOutput && !diffLines && !isRecycleDelete && (
            <div className="tool-action-empty">No additional details recorded.</div>
          )}
        </div>
      )}
    </div>
  );
}
