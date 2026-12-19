import path from 'node:path';
import type { RoleId } from '@sanctum/contracts';

export interface TaskContract {
  readonly goal: string;
  readonly constraints: readonly string[];
  readonly doneWhen: string;
}

export interface ExecutedToolEvidence {
  readonly toolName: string;
  readonly ok: boolean;
  readonly args: Record<string, unknown>;
  readonly result: string;
}

export interface DoneCheckEvidence {
  readonly roleId: RoleId;
  readonly queryText: string;
  readonly replyText: string;
  readonly toolInvocations: readonly ExecutedToolEvidence[];
  readonly step: number;
}

export type DoneCheckResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly expected: string;
      readonly seen: string;
      readonly where: string;
      readonly retryable?: boolean;
    };

export type DoneCheckFn = (evidence: DoneCheckEvidence) => DoneCheckResult | Promise<DoneCheckResult>;

export function formatStructuredError(err: {
  readonly expected: string;
  readonly seen: string;
  readonly where: string;
}): string {
  return `EXPECTED: ${err.expected}\nSEEN: ${err.seen}\nWHERE: ${err.where}`;
}

export function buildTaskContract(roleId: RoleId, queryText: string): TaskContract {
  const goal = queryText.trim().slice(0, 300) || 'Complete the user request.';
  switch (roleId) {
    case 'assistant':
      return {
        goal,
        constraints: [
          'Use relevant memory when answering.',
          'Never save memory without explicit user confirmation.',
          'Never fabricate tool actions.',
        ],
        doneWhen: 'A clear, direct reply answers the user without unconfirmed memory writes.',
      };
    case 'coding_buddy':
      return {
        goal,
        constraints: [
          'Stay strictly inside the chosen working folder.',
          'Show unified diff and get user approval before saving changes.',
          'Never edit tests or verification checks that judge your work.',
        ],
        doneWhen: 'Approved edits are saved inside the working folder and tests/build pass.',
      };
    case 'inbox_helper':
      return {
        goal,
        constraints: [
          'Process one email at a time: classify first, then draft.',
          'Draft-only: never send, forward, archive, or delete mail.',
          'Never repeat OTPs/passwords or invent dates/commitments.',
        ],
        doneWhen: 'Every unread email is classified and replies are drafted with nothing sent.',
      };
    case 'researcher':
      return {
        goal,
        constraints: [
          'Search, read, and take notes with source links and verbatim quotes.',
          'Every factual claim must match a verbatim quote on the page.',
          'Report gaps or conflicting sources plainly.',
        ],
        doneWhen: 'Report is written with verified verbatim quotes and valid source links.',
      };
    case 'custom':
    default:
      return {
        goal,
        constraints: [
          'Use only tools allowed for this bot.',
          'Risky actions require user approval.',
          'Never claim an action succeeded unless a tool call returned success.',
        ],
        doneWhen: 'Requested actions are confirmed by tool results and answered clearly.',
      };
  }
}

export function formatTaskContractBlock(contract: TaskContract): string {
  return [
    'Task Contract (enforced by code):',
    `GOAL: ${contract.goal}`,
    `CONSTRAINTS:\n${contract.constraints.map((c) => `- ${c}`).join('\n')}`,
    `DONE_WHEN: ${contract.doneWhen}`,
  ].join('\n');
}

/**
 * Default code-level evidence check for the shared loop.
 * Rejects empty/placeholder replies and catches unsupported claims of tool execution.
 */
export function defaultDoneCheck(evidence: DoneCheckEvidence): DoneCheckResult {
  const reply = evidence.replyText.trim();
  if (!reply || (reply === 'Done.' && evidence.toolInvocations.length === 0)) {
    return {
      ok: false,
      expected: 'Non-empty reply answering the user goal',
      seen: reply ? `Placeholder reply "${reply}" with 0 tool executions` : 'Empty reply',
      where: `chat:step_${evidence.step + 1}`,
      retryable: true,
    };
  }

  // If the model explicitly claims it edited/created/deleted a file in prose without any successful write/delete tool call, reject.
  const claimsFileMutation =
    /\b(?:i have|i've|successfully)\s+(?:created|edited|updated|modified|deleted|removed)\s+(?:the\s+file\s+)?[`"']?[A-Za-z0-9_./-]+\.[A-Za-z0-9]+[`"']?/i.test(
      reply,
    );
  if (claimsFileMutation) {
    const hadMutationTool = evidence.toolInvocations.some(
      (t) =>
        t.ok &&
        (t.toolName === 'create_file' ||
          t.toolName === 'edit_file' ||
          t.toolName === 'delete_file'),
    );
    if (!hadMutationTool) {
      return {
        ok: false,
        expected: 'Successful create_file / edit_file / delete_file tool execution backing the claim',
        seen: `Reply claimed file mutation without any successful file tool call (total calls: ${evidence.toolInvocations.length})`,
        where: `chat:step_${evidence.step + 1}`,
        retryable: true,
      };
    }
  }

  return { ok: true };
}

/**
 * Guard preventing bots from editing tests or verification checks that judge their work.
 * Matches explicit files referenced by `testCommand` as well as standard test/spec paths.
 */
export function isProtectedTestOrCheckPath(
  filePath: string,
  testCommand?: string | null,
): boolean {
  const norm = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  const base = path.posix.basename(norm);

  if (testCommand) {
    const tokens = testCommand.trim().split(/\s+/);
    for (const tok of tokens.slice(1)) {
      const cleanTok = tok.replace(/^['"]|['"]$/g, '').replace(/\\/g, '/').replace(/^\.\//, '');
      if (!cleanTok || cleanTok.startsWith('-')) continue;
      if (cleanTok === norm || cleanTok === base || norm.endsWith(`/${cleanTok}`)) {
        return true;
      }
    }
  }

  if (/(?:^|\/)(?:tests?|__tests__|specs?|evals?)\//i.test(norm)) {
    return true;
  }
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(base)) {
    return true;
  }
  if (/^(?:test|spec)\.[cm]?[jt]sx?$/i.test(base)) {
    return true;
  }
  if (/^test_[^/]+\.py$/i.test(base) || /_test\.(?:go|py|rs)$/i.test(base)) {
    return true;
  }
  return false;
}
