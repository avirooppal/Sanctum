import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalizeJson } from './security-gate.js';

export const GENESIS_HMAC = '0'.repeat(64);

export interface AuditEntry {
  readonly seq: number;
  readonly ts: string;
  readonly event: string;
  readonly botId?: string;
  readonly runId?: string;
  readonly data: Record<string, unknown>;
  readonly prevHmac: string;
  readonly hmac: string;
}

export interface AuditHead {
  readonly seq: number;
  readonly hmac: string;
  readonly updatedAt: string;
}

export interface AuditLogOptions {
  readonly auditPath: string;
  readonly headPath?: string;
  readonly hmacKey: Buffer;
  readonly redactor?: (text: string) => string;
}

export interface VerifyAuditChainResult {
  readonly ok: boolean;
  readonly entries: number;
  readonly headSeq: number;
  readonly error?: string;
}

function computeEntryHmac(
  key: Buffer,
  payload: Omit<AuditEntry, 'hmac'>,
): string {
  const canonical = canonicalizeJson(payload);
  return crypto.createHmac('sha256', key).update(canonical, 'utf8').digest('hex');
}

function redactValue(value: unknown, redactor: (text: string) => string): unknown {
  if (typeof value === 'string') {
    return redactor(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, redactor));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactValue(v, redactor);
    }
    return out;
  }
  return value;
}

/**
 * Tamper-evident append-only `audit.jsonl` with HMAC-SHA256 hash chain and
 * `audit_head.json` head checkpoint (05-security-privacy.md §6).
 */
export class AuditLog {
  public readonly auditPath: string;
  public readonly headPath: string;
  private readonly hmacKey: Buffer;
  private redactor?: (text: string) => string;
  private seq = 0;
  private prevHmac = GENESIS_HMAC;

  constructor(options: AuditLogOptions) {
    this.auditPath = options.auditPath;
    this.headPath =
      options.headPath ?? path.join(path.dirname(options.auditPath), 'audit_head.json');
    this.hmacKey = Buffer.from(options.hmacKey);
    this.redactor = options.redactor;

    fs.mkdirSync(path.dirname(this.auditPath), { recursive: true });
    this.hydrateState();
  }

  public setRedactor(redactor: (text: string) => string): void {
    this.redactor = redactor;
  }

  private hydrateState(): void {
    if (fs.existsSync(this.headPath)) {
      try {
        const head = JSON.parse(fs.readFileSync(this.headPath, 'utf8')) as AuditHead;
        if (typeof head.seq === 'number' && typeof head.hmac === 'string') {
          this.seq = head.seq;
          this.prevHmac = head.hmac;
          return;
        }
      } catch {
        // Fall through to scan audit.jsonl
      }
    }

    if (fs.existsSync(this.auditPath)) {
      const lines = fs
        .readFileSync(this.auditPath, 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0);
      if (lines.length > 0) {
        const last = JSON.parse(lines[lines.length - 1]!) as AuditEntry;
        this.seq = last.seq;
        this.prevHmac = last.hmac;
      }
    }
  }

  public append(
    event: string,
    data: Record<string, unknown> = {},
    meta?: { botId?: string; runId?: string },
  ): AuditEntry {
    const sanitizedData = this.redactor
      ? (redactValue(data, this.redactor) as Record<string, unknown>)
      : data;

    const nextSeq = this.seq + 1;
    const ts = new Date().toISOString();
    const unsigned: Omit<AuditEntry, 'hmac'> = {
      seq: nextSeq,
      ts,
      event,
      ...(meta?.botId ? { botId: meta.botId } : {}),
      ...(meta?.runId ? { runId: meta.runId } : {}),
      data: sanitizedData,
      prevHmac: this.prevHmac,
    };

    const hmac = computeEntryHmac(this.hmacKey, unsigned);
    const entry: AuditEntry = { ...unsigned, hmac };

    fs.appendFileSync(this.auditPath, `${JSON.stringify(entry)}\n`, 'utf8');

    const head: AuditHead = { seq: nextSeq, hmac, updatedAt: ts };
    fs.writeFileSync(this.headPath, JSON.stringify(head, null, 2), 'utf8');

    this.seq = nextSeq;
    this.prevHmac = hmac;
    return entry;
  }

  public verify(): VerifyAuditChainResult {
    return verifyAuditChain(this.auditPath, this.headPath, this.hmacKey);
  }
}

export function verifyAuditChain(
  auditPath: string,
  headPath: string,
  hmacKey: Buffer,
): VerifyAuditChainResult {
  if (!fs.existsSync(auditPath)) {
    if (fs.existsSync(headPath)) {
      return {
        ok: false,
        entries: 0,
        headSeq: 0,
        error: 'audit.jsonl missing while audit_head.json exists (possible deletion).',
      };
    }
    return { ok: true, entries: 0, headSeq: 0 };
  }

  const raw = fs.readFileSync(auditPath, 'utf8');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);

  let expectedPrev = GENESIS_HMAC;
  let expectedSeq = 1;
  let lastHmac = GENESIS_HMAC;

  for (let i = 0; i < lines.length; i++) {
    let entry: AuditEntry;
    try {
      entry = JSON.parse(lines[i]!) as AuditEntry;
    } catch {
      return {
        ok: false,
        entries: i,
        headSeq: expectedSeq - 1,
        error: `Malformed JSON at line ${i + 1}.`,
      };
    }

    if (entry.seq !== expectedSeq) {
      return {
        ok: false,
        entries: i,
        headSeq: expectedSeq - 1,
        error: `Sequence mismatch at line ${i + 1}: expected ${expectedSeq}, got ${entry.seq}.`,
      };
    }

    if (entry.prevHmac !== expectedPrev) {
      return {
        ok: false,
        entries: i,
        headSeq: expectedSeq - 1,
        error: `prevHmac chain broken at seq ${entry.seq}.`,
      };
    }

    const { hmac, ...unsigned } = entry;
    const expectedHmac = computeEntryHmac(hmacKey, unsigned);
    const bufA = Buffer.from(hmac ?? '', 'utf8');
    const bufB = Buffer.from(expectedHmac, 'utf8');
    if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
      return {
        ok: false,
        entries: i,
        headSeq: expectedSeq - 1,
        error: `HMAC verification failed at seq ${entry.seq}.`,
      };
    }

    expectedPrev = hmac;
    lastHmac = hmac;
    expectedSeq += 1;
  }

  const totalEntries = lines.length;
  if (fs.existsSync(headPath)) {
    let head: AuditHead;
    try {
      head = JSON.parse(fs.readFileSync(headPath, 'utf8')) as AuditHead;
    } catch {
      return {
        ok: false,
        entries: totalEntries,
        headSeq: totalEntries,
        error: 'Malformed audit_head.json.',
      };
    }

    if (head.seq !== totalEntries || head.hmac !== lastHmac) {
      return {
        ok: false,
        entries: totalEntries,
        headSeq: head.seq,
        error: `audit_head.json mismatch (head seq=${head.seq}, actual=${totalEntries}).`,
      };
    }
  }

  return { ok: true, entries: totalEntries, headSeq: totalEntries };
}
