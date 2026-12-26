import type {
  ChatMessage,
  CortexDecodeRequest,
  GroundingConstraint,
  ICortexProvider,
  IModelProvider,
  NliEntailmentResult,
} from '@sanctum/contracts';
import {
  compileGroundingResponseFormat,
  verifyGroundingOutput,
} from '../providers/cortex-provider.js';
import { isVerbatimQuote } from './research-pipeline.js';
import { formatStructuredError } from './task-loop.js';

/**
 * Sanctum Cortex Orchestrator & Deterministic Role Verifiers (Phase 2).
 *
 * Bridges Sanctum's role pipelines with Cortex primitives while degrading
 * gracefully on external runtimes (Ollama / LM Studio):
 *  - `runGroundedStep`: KV-checkpointed decode + grounding constraints + KV-rewind
 *    on failure (zero failed-attempt context bloat) + honest backup-model escalation.
 *  - `verifyDraftGrounding`: Dawn check catching ungrounded dates/times/amounts/emails.
 *  - `detectTestHardcoding`: Forge check flagging diffs that special-case failing tests.
 *  - `verifyResearchClaimsBatch`: Scout 0ms verbatim + batched NLI entailment gate.
 */

export function isCortexProvider(provider: IModelProvider): provider is ICortexProvider {
  return (provider as Partial<ICortexProvider>).supportsCortexPrimitives === true;
}

export interface GroundedStepValidation {
  readonly ok: boolean;
  readonly expected?: string;
  readonly seen?: string;
  readonly where?: string;
}

export interface GroundedStepOptions {
  readonly provider: IModelProvider;
  readonly model: string;
  readonly baseMessages: readonly ChatMessage[];
  readonly constraints: readonly GroundingConstraint[];
  readonly radixPrefixKey?: string;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly maxRetries?: number;
  readonly backupModelId?: string | null;
  readonly signal: AbortSignal;
  readonly validate?: (content: string) => GroundedStepValidation;
}

export type GroundedStepResult =
  | {
      readonly ok: true;
      readonly content: string;
      readonly attempts: number;
      readonly rewoundCount: number;
    }
  | {
      readonly ok: false;
      readonly attempts: number;
      readonly rewoundCount: number;
      readonly expected: string;
      readonly seen: string;
      readonly where: string;
      readonly canEscalateToBackupModel: boolean;
      readonly suggestedBackupModelId: string | null;
    };

/**
 * Execute one narrow grounded SLM step with automatic KV-checkpoint rewind on
 * validation failure (max 2 retries by default) and honest escalation metadata.
 */
export async function runGroundedStep(
  options: GroundedStepOptions,
): Promise<GroundedStepResult> {
  const maxRetries = options.maxRetries ?? 2;
  const maxAttempts = maxRetries + 1;
  const cortex = isCortexProvider(options.provider) ? options.provider : null;
  const checkpointId =
    cortex && options.radixPrefixKey
      ? await cortex.createKvCheckpoint(options.radixPrefixKey)
      : undefined;

  const compiledFormat = compileGroundingResponseFormat(options.constraints);
  let lastError = {
    expected: 'Valid grounded output',
    seen: 'No response',
    where: 'cortex:step',
  };
  let rewoundCount = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    // On retry, rewind KV checkpoint and append ONLY a tiny negative constraint
    // (never accumulate full broken attempts in small-model context!).
    const messages: ChatMessage[] =
      attempt === 1
        ? [...options.baseMessages]
        : [
            ...options.baseMessages,
            {
              role: 'user',
              content:
                `Previous attempt failed verification. Fix ONLY this issue and reply with valid JSON:\n` +
                formatStructuredError(lastError),
            },
          ];

    const req: CortexDecodeRequest = {
      model: options.model,
      messages,
      temperature: options.temperature ?? 0,
      maxTokens: options.maxTokens ?? 512,
      think: false, // Never mix thinking with schema-constrained output
      ...(compiledFormat ? { responseFormat: compiledFormat } : {}),
      ...(options.radixPrefixKey ? { radixPrefixKey: options.radixPrefixKey } : {}),
      ...(checkpointId ? { kvCheckpointId: checkpointId } : {}),
      groundingConstraints: options.constraints,
      promptLookup: true,
    };

    const turn = cortex
      ? await cortex.decodeCortex(req, () => {}, options.signal)
      : await options.provider.streamChat(req, () => {}, options.signal);

    const grounding = verifyGroundingOutput(turn.content, options.constraints);
    if (!grounding.ok) {
      const first = grounding.violations[0]!;
      lastError = {
        expected: first.expected,
        seen: first.seen,
        where: first.field ? `grounding:${first.kind}:${first.field}` : `grounding:${first.kind}`,
      };
      if (attempt < maxAttempts && cortex && checkpointId) {
        await cortex.rewindKvCheckpoint(checkpointId);
        rewoundCount += 1;
      }
      continue;
    }

    if (options.validate) {
      const custom = options.validate(turn.content);
      if (!custom.ok) {
        lastError = {
          expected: custom.expected ?? 'Output passing deterministic verifier',
          seen: custom.seen ?? turn.content.slice(0, 120),
          where: custom.where ?? `verifier:attempt_${attempt}`,
        };
        if (attempt < maxAttempts && cortex && checkpointId) {
          await cortex.rewindKvCheckpoint(checkpointId);
          rewoundCount += 1;
        }
        continue;
      }
    }

    return {
      ok: true,
      content: turn.content,
      attempts: attempt,
      rewoundCount,
    };
  }

  return {
    ok: false,
    attempts: maxAttempts,
    rewoundCount,
    expected: lastError.expected,
    seen: lastError.seen,
    where: lastError.where,
    canEscalateToBackupModel: true,
    suggestedBackupModelId: options.backupModelId ?? null,
  };
}

// ---------------------------------------------------------------------------
// Dawn (Inbox): Deterministic ungrounded date / amount / contact detector
// ---------------------------------------------------------------------------

export interface DraftGroundingWarning {
  readonly kind: 'date_or_time' | 'amount' | 'email_or_url';
  readonly value: string;
}

export interface DraftGroundingReport {
  readonly ok: boolean;
  readonly warnings: readonly DraftGroundingWarning[];
  readonly annotatedDraft: string;
}

const DATE_TIME_PATTERNS: readonly RegExp[] = [
  /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/gi,
  /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?\b/gi,
  /\b\d{1,2}:\d{2}\s*(?:am|pm)?\b|\b\d{1,2}\s*(?:am|pm)\b/gi,
  /\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/gi,
];

const AMOUNT_PATTERN =
  /(?:[$€£¥]\s*\d[\d,]*(?:\.\d+)?|\b\d[\d,]*(?:\.\d+)?\s*(?:USD|EUR|GBP|INR|dollars?|euros?)\b)/gi;

const CONTACT_URL_PATTERN =
  /\b(?:https?:\/\/\S+|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\b/gi;

/**
 * Check a generated email reply draft for dates, times, currency amounts, or
 * links/emails that never appeared in the source email thread or user instructions.
 */
export function verifyDraftGrounding(
  draftBody: string,
  sourceThreadText: string,
  userInstructions = '',
): DraftGroundingReport {
  const groundedCorpus = `${sourceThreadText}\n${userInstructions}`.toLowerCase();
  const warnings: DraftGroundingWarning[] = [];
  const seen = new Set<string>();
  let annotatedDraft = draftBody;

  const inspect = (regex: RegExp, kind: DraftGroundingWarning['kind']) => {
    const matches = draftBody.match(regex) ?? [];
    for (const raw of matches) {
      const value = raw.trim();
      const key = `${kind}:${value.toLowerCase()}`;
      if (!value || seen.has(key)) continue;
      // Ignore already-placeholdered values like [confirm: ...]
      if (draftBody.includes(`[confirm: ${value}]`)) continue;
      if (!groundedCorpus.includes(value.toLowerCase())) {
        seen.add(key);
        warnings.push({ kind, value });
        annotatedDraft = annotatedDraft.replace(value, `[confirm: ${value}]`);
      }
    }
  };

  for (const pat of DATE_TIME_PATTERNS) {
    inspect(pat, 'date_or_time');
  }
  inspect(AMOUNT_PATTERN, 'amount');
  inspect(CONTACT_URL_PATTERN, 'email_or_url');

  return {
    ok: warnings.length === 0,
    warnings,
    annotatedDraft,
  };
}

// ---------------------------------------------------------------------------
// Forge (Code): Anti-test-hardcoding / special-casing detector
// ---------------------------------------------------------------------------

export interface HardcodingSuspicion {
  readonly suspicious: boolean;
  readonly reasons: readonly string[];
}

/**
 * Detect diffs that appear to special-case failing test inputs (e.g. adding
 * `if (arg === 42) return 99` where `42`/`99` came straight from test failure text).
 */
export function detectTestHardcoding(
  diffText: string,
  failingTestOutput: string,
): HardcodingSuspicion {
  const addedLines = diffText
    .split(/\r?\n/)
    .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
    .map((l) => l.slice(1));

  if (addedLines.length === 0) return { suspicious: false, reasons: [] };

  const reasons: string[] = [];
  const expectedLiterals = new Set<string>();
  const expectedMatches =
    failingTestOutput.match(/(?:expected|toBe|toEqual|==)\s*[:(]?\s*["'`]?([A-Za-z0-9_.-]{2,40})["'`]?/gi) ??
    [];
  for (const m of expectedMatches) {
    const lit = m.replace(/^(?:expected|toBe|toEqual|==)\s*[:(]?\s*["'`]?/i, '').replace(/["'`]$/, '');
    if (lit && !/^(true|false|null|undefined|0|1|2)$/i.test(lit)) {
      expectedLiterals.add(lit);
    }
  }

  for (const line of addedLines) {
    if (/\bif\s*\([^)]*(?:===|==)\s*["'`]?[^"'`)]+["'`]?\)\s*return\b/.test(line)) {
      for (const lit of expectedLiterals) {
        if (line.includes(lit)) {
          reasons.push(
            `Added special-case branch returning/comparing test literal "${lit}": ${line.trim().slice(0, 90)}`,
          );
          break;
        }
      }
    }
  }

  return {
    suspicious: reasons.length > 0,
    reasons,
  };
}

// ---------------------------------------------------------------------------
// Scout (Research): 0ms Verbatim + 1-Call Batched NLI Entailment Gate
// ---------------------------------------------------------------------------

export interface ResearchClaimCandidate {
  readonly claim: string;
  readonly quote: string;
  readonly sourceText: string;
}

export interface VerifiedResearchClaim extends ResearchClaimCandidate {
  readonly verbatimOk: boolean;
  readonly entailment: NliEntailmentResult | null;
  readonly accepted: boolean;
}

/**
 * Filter research claims in two fast stages:
 *  1. 0 ms deterministic verbatim quote check (`isVerbatimQuote`).
 *  2. 1 single batched `verifyEntailment` call via Cortex NLI sidecar (or deterministic fallback).
 */
export async function verifyResearchClaimsBatch(
  provider: IModelProvider,
  candidates: readonly ResearchClaimCandidate[],
  signal?: AbortSignal,
): Promise<VerifiedResearchClaim[]> {
  const verbatimFlags = candidates.map((c) => isVerbatimQuote(c.quote, c.sourceText));
  const survivingIndices: number[] = [];
  const pairs: Array<{ claim: string; quote: string }> = [];

  for (let i = 0; i < candidates.length; i += 1) {
    if (verbatimFlags[i]) {
      survivingIndices.push(i);
      pairs.push({ claim: candidates[i]!.claim, quote: candidates[i]!.quote });
    }
  }

  let nliResults: NliEntailmentResult[] = [];
  if (pairs.length > 0) {
    if (isCortexProvider(provider) && provider.verifyEntailment) {
      nliResults = await provider.verifyEntailment(pairs, signal);
    } else {
      // Deterministic numeric/lexical entailment fallback for non-Cortex providers
      nliResults = pairs.map(({ claim, quote }) => {
        const nums = claim.match(/\b\d+(?:\.\d+)?%?\b/g) ?? [];
        const qLower = quote.toLowerCase();
        if (nums.some((n) => !qLower.includes(n.toLowerCase()))) {
          return { claim, quote, label: 'contradiction', confidence: 0.8 };
        }
        const words = claim.toLowerCase().match(/[a-z0-9]{4,}/g) ?? [];
        const hits = words.filter((w) => qLower.includes(w)).length;
        const ratio = words.length > 0 ? hits / words.length : 0;
        return {
          claim,
          quote,
          label: ratio >= 0.45 ? 'entailment' : 'neutral',
          confidence: Number(Math.min(0.95, Math.max(0.2, ratio)).toFixed(2)),
        };
      });
    }
  }

  const nliByIdx = new Map<number, NliEntailmentResult>();
  survivingIndices.forEach((origIdx, pos) => {
    const res = nliResults[pos];
    if (res) nliByIdx.set(origIdx, res);
  });

  return candidates.map((c, idx) => {
    const verbatimOk = verbatimFlags[idx] ?? false;
    const entailment = nliByIdx.get(idx) ?? null;
    const accepted = Boolean(verbatimOk && entailment && entailment.label === 'entailment');
    return {
      ...c,
      verbatimOk,
      entailment,
      accepted,
    };
  });
}
