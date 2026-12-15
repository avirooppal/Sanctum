import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  InstallManifestSchema,
  OwnershipEventSchema,
  SANCTUM_INSTALL_ID_ENV,
  type InstallManifest,
  type OwnershipConflict,
  type OwnershipEvent,
  type OwnershipEventDraft,
  type OwnershipRecorder,
} from '@sanctum/contracts';

export const INSTALL_LEDGER_FILENAME = 'install-ledger.jsonl';
export const INSTALL_ID_FILENAME = 'install-id';
export const OWNERSHIP_MARKER_FILENAME = '.sanctum-owned';
export const DEFAULT_MAX_LEDGER_LINES = 10_000;

const SECRET_LIKE_KEYS = new Set([
  'secret',
  'secretvalue',
  'value',
  'token',
  'bearertoken',
  'password',
  'passphrase',
  'ciphertext',
  'content',
  'chatcontent',
  'message',
  'body',
  'authorization',
  'cookie',
]);

export interface InstallLedgerOptions {
  readonly dataDir: string;
  readonly installId?: string;
  readonly ledgerPath?: string;
  readonly clock?: () => Date;
  readonly maxLines?: number;
  readonly fsync?: boolean;
}

export interface LedgerReadResult {
  readonly events: OwnershipEvent[];
  readonly conflicts: OwnershipConflict[];
  readonly warnings: string[];
  readonly lineCount: number;
}

export interface OwnershipMarker {
  readonly installId: string;
  readonly kind: string;
  readonly createdAt: string;
  readonly app?: string;
}

export function isSecretLikeKey(key: string): boolean {
  return SECRET_LIKE_KEYS.has(key.replace(/[^a-z0-9]/gi, '').toLowerCase());
}

function assertNoSecretLikeKeys(draft: OwnershipEventDraft): void {
  for (const key of Object.keys(draft)) {
    if (isSecretLikeKey(key)) {
      throw new Error(`Install ledger refuses secret-like field "${key}".`);
    }
  }
  const details = draft.details;
  if (details) {
    for (const key of Object.keys(details)) {
      if (isSecretLikeKey(key)) {
        throw new Error(`Install ledger refuses secret-like detail "${key}".`);
      }
    }
  }
}

function newEventId(now: Date): string {
  const stamp = now.getTime().toString(36);
  return `evt_${stamp}_${crypto.randomBytes(6).toString('hex')}`;
}

function normalizePathForIdentity(input: string): string {
  const withoutTrailing = input.trim().replace(/[\\/]+$/, '');
  return withoutTrailing.replace(/\//g, '\\').toLowerCase();
}

/** Stable identity used for compaction and ledger/scan merging. */
export function ownershipIdentity(event: Pick<
  OwnershipEvent,
  'kind' | 'path' | 'registry' | 'container' | 'id'
>): string {
  if (event.path) {
    return `${event.kind}|path:${normalizePathForIdentity(event.path)}`;
  }
  if (event.registry) {
    const reg = event.registry;
    return `${event.kind}|reg:${reg.hive.toLowerCase()}\\${reg.key.toLowerCase()}${reg.name ? `#${reg.name.toLowerCase()}` : ''}`;
  }
  if (event.container) {
    const container = event.container;
    const target =
      container.name ??
      container.id ??
      container.volume ??
      container.network ??
      container.image ??
      'unknown';
    return `${event.kind}|container:${container.engine}|${target.toLowerCase()}`;
  }
  return `${event.kind}|event:${event.id}`;
}

export function resolveInstallId(dataDir: string, explicit?: string): string {
  const trimmed = (explicit ?? '').trim();
  if (trimmed) return trimmed;
  const idPath = path.join(dataDir, INSTALL_ID_FILENAME);
  try {
    const existing = fs.readFileSync(idPath, 'utf8').trim();
    if (existing) return existing;
  } catch {
    // No install id yet.
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const generated = crypto.randomUUID();
  const tempPath = `${idPath}.tmp-${process.pid}`;
  fs.writeFileSync(tempPath, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tempPath, idPath);
  return generated;
}

export function ensureOwnershipMarker(
  directory: string,
  marker: Omit<OwnershipMarker, 'createdAt'> & { createdAt?: string },
): OwnershipMarker {
  fs.mkdirSync(directory, { recursive: true });
  const markerPath = path.join(directory, OWNERSHIP_MARKER_FILENAME);
  const existing = readOwnershipMarker(directory);
  if (existing && existing.installId === marker.installId) {
    return existing;
  }
  const payload: OwnershipMarker = {
    installId: marker.installId,
    kind: marker.kind,
    createdAt: marker.createdAt ?? new Date().toISOString(),
    ...(marker.app ? { app: marker.app } : {}),
  };
  const tempPath = `${markerPath}.tmp-${process.pid}`;
  fs.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(tempPath, markerPath);
  return payload;
}

export function readOwnershipMarker(directory: string): OwnershipMarker | null {
  try {
    const raw = fs.readFileSync(path.join(directory, OWNERSHIP_MARKER_FILENAME), 'utf8');
    const parsed = JSON.parse(raw) as Partial<OwnershipMarker>;
    if (typeof parsed.installId !== 'string' || !parsed.installId.trim()) return null;
    return {
      installId: parsed.installId,
      kind: typeof parsed.kind === 'string' ? parsed.kind : 'unknown',
      createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
      ...(typeof parsed.app === 'string' ? { app: parsed.app } : {}),
    };
  } catch {
    return null;
  }
}

export function readInstallManifest(installDir: string | undefined): InstallManifest | null {
  if (!installDir) return null;
  try {
    const raw = fs.readFileSync(path.join(installDir, 'install-manifest.json'), 'utf8');
    const parsed = InstallManifestSchema.safeParse(JSON.parse(raw) as unknown);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export class InstallLedger implements OwnershipRecorder {
  public readonly installId: string;
  public readonly ledgerPath: string;
  private readonly clock: () => Date;
  private readonly maxLines: number;
  private readonly shouldFsync: boolean;
  private lineCount = 0;

  constructor(options: InstallLedgerOptions) {
    const dataDir = path.resolve(options.dataDir);
    this.ledgerPath = options.ledgerPath
      ? path.resolve(options.ledgerPath)
      : path.join(dataDir, INSTALL_LEDGER_FILENAME);
    fs.mkdirSync(path.dirname(this.ledgerPath), { recursive: true });
    this.installId = resolveInstallId(dataDir, options.installId);
    this.clock = options.clock ?? (() => new Date());
    this.maxLines = options.maxLines ?? DEFAULT_MAX_LEDGER_LINES;
    this.shouldFsync = options.fsync ?? true;
    this.lineCount = this.countLines();
  }

  public recordOwnership(draft: OwnershipEventDraft): OwnershipEvent {
    assertNoSecretLikeKeys(draft);
    const now = draft.at ? new Date(draft.at) : this.clock();
    const event: OwnershipEvent = {
      v: 1,
      id: draft.id ?? newEventId(now),
      at: draft.at ?? now.toISOString(),
      installId: draft.installId,
      action: draft.action,
      kind: draft.kind,
      owner: draft.owner,
      verified: draft.verified,
      ...(draft.path !== undefined ? { path: draft.path } : {}),
      ...(draft.registry !== undefined ? { registry: draft.registry } : {}),
      ...(draft.container !== undefined ? { container: draft.container } : {}),
      ...(draft.bytes !== undefined ? { bytes: draft.bytes } : {}),
      ...(draft.sha256 !== undefined ? { sha256: draft.sha256 } : {}),
      ...(draft.details !== undefined ? { details: draft.details } : {}),
    };
    const validated = OwnershipEventSchema.safeParse(event);
    if (!validated.success) {
      throw new Error(
        `Invalid ledger event: ${validated.error.issues.map((issue) => issue.message).join('; ')}`,
      );
    }
    this.appendLine(JSON.stringify(validated.data));
    this.lineCount += 1;
    if (this.lineCount > this.maxLines) {
      this.compact();
    }
    return validated.data;
  }

  public recordCreate(
    draft: Omit<OwnershipEventDraft, 'action' | 'installId' | 'verified'> & { verified?: boolean },
  ): OwnershipEvent {
    return this.recordOwnership({
      ...draft,
      installId: this.installId,
      action: 'create',
      verified: draft.verified ?? true,
    });
  }

  public recordAdopt(
    draft: Omit<OwnershipEventDraft, 'action' | 'installId' | 'verified'> & { verified?: boolean },
  ): OwnershipEvent {
    return this.recordOwnership({
      ...draft,
      installId: this.installId,
      action: 'adopt',
      verified: draft.verified ?? true,
    });
  }

  public recordDelete(
    draft: Omit<OwnershipEventDraft, 'action' | 'installId' | 'verified'> & { verified?: boolean },
  ): OwnershipEvent {
    return this.recordOwnership({
      ...draft,
      installId: this.installId,
      action: 'delete',
      verified: draft.verified ?? true,
    });
  }

  public recordKeep(
    draft: Omit<OwnershipEventDraft, 'action' | 'installId' | 'verified'> & { verified?: boolean },
  ): OwnershipEvent {
    return this.recordOwnership({
      ...draft,
      installId: this.installId,
      action: 'keep',
      verified: draft.verified ?? true,
    });
  }

  public readAll(): LedgerReadResult {
    const events: OwnershipEvent[] = [];
    const conflicts: OwnershipConflict[] = [];
    const warnings: string[] = [];
    let raw = '';
    try {
      raw = fs.readFileSync(this.ledgerPath, 'utf8');
    } catch {
      return { events, conflicts, warnings, lineCount: 0 };
    }
    if (!raw) {
      return { events, conflicts, warnings, lineCount: 0 };
    }

    const lines = raw.split(/\r?\n/);
    // A trailing newline produces an empty final element; anything else after the
    // last newline is a "torn" write that must be tolerated.
    const endsWithNewline = /\r?\n$/.test(raw);
    const trailing = endsWithNewline ? '' : lines[lines.length - 1] ?? '';
    const completeLines = endsWithNewline ? lines.slice(0, -1) : lines.slice(0, -1);

    for (let index = 0; index < completeLines.length; index += 1) {
      const line = completeLines[index];
      if (!line || !line.trim()) continue;
      this.parseLine(line, index, false, events, conflicts, warnings);
    }

    if (!endsWithNewline && trailing.trim()) {
      this.parseLine(trailing, lines.length - 1, true, events, conflicts, warnings);
    }

    for (const event of events) {
      if (event.installId !== this.installId) {
        conflicts.push({
          artifactId: 'B1',
          identity: ownershipIdentity(event),
          message: `Ledger entry belongs to a different install id (${event.installId}).`,
          severity: 'warning',
        });
      }
    }

    return { events, conflicts, warnings, lineCount: events.length };
  }

  /** Events proven to belong to this install. */
  public readOwnedEvents(): OwnershipEvent[] {
    return this.readAll().events.filter((event) => event.installId === this.installId);
  }

  /**
   * Rewrites the ledger with the latest event per artifact identity, preserving
   * the first adoption time. Atomic: temp file + rename.
   */
  public compact(): void {
    const read = this.readAll();
    if (read.events.length === 0) {
      this.lineCount = 0;
      return;
    }
    const latest = new Map<string, OwnershipEvent>();
    const firstAdopt = new Map<string, OwnershipEvent>();
    for (const event of read.events) {
      const identity = ownershipIdentity(event);
      const previousAdopt = firstAdopt.get(identity);
      if (event.action === 'adopt' && (!previousAdopt || event.at < previousAdopt.at)) {
        firstAdopt.set(identity, event);
      }
      latest.set(identity, event);
    }

    const compacted: OwnershipEvent[] = [];
    for (const [identity, event] of latest) {
      const adopt = firstAdopt.get(identity);
      if (adopt && event.action !== 'adopt') {
        compacted.push({
          ...event,
          details: {
            ...(event.details ?? {}),
            firstAdoptedAt: adopt.at,
          },
        });
      } else {
        compacted.push(event);
      }
    }

    const tempPath = `${this.ledgerPath}.compact-${process.pid}`;
    const handle = fs.openSync(tempPath, 'w');
    try {
      const payload = compacted.map((event) => `${JSON.stringify(event)}\n`).join('');
      fs.writeFileSync(handle, payload, 'utf8');
      if (this.shouldFsync) fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
    fs.renameSync(tempPath, this.ledgerPath);
    this.lineCount = compacted.length;
  }

  private parseLine(
    line: string,
    index: number,
    isTornLastLine: boolean,
    events: OwnershipEvent[],
    conflicts: OwnershipConflict[],
    warnings: string[],
  ): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      if (isTornLastLine) {
        warnings.push(`Ignored torn final ledger line (${index + 1}).`);
      } else {
        conflicts.push({
          artifactId: 'B1',
          identity: `line:${index + 1}`,
          message: `Corrupt ledger line ${index + 1} ignored.`,
          severity: 'warning',
        });
      }
      return;
    }
    const validated = OwnershipEventSchema.safeParse(parsed);
    if (!validated.success) {
      conflicts.push({
        artifactId: 'B1',
        identity: `line:${index + 1}`,
        message: `Ledger line ${index + 1} failed validation: ${validated.error.issues
          .map((issue) => issue.message)
          .join('; ')}`,
        severity: 'warning',
      });
      return;
    }
    events.push(validated.data);
  }

  private appendLine(line: string): void {
    const handle = fs.openSync(this.ledgerPath, 'a');
    try {
      fs.writeFileSync(handle, `${line}\n`, 'utf8');
      if (this.shouldFsync) fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
  }

  private countLines(): number {
    try {
      const raw = fs.readFileSync(this.ledgerPath, 'utf8');
      if (!raw) return 0;
      return raw.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
    } catch {
      return 0;
    }
  }
}

let activeLedger: InstallLedger | null = null;

/**
 * Initializes the process-wide ledger and exposes the install id to child
 * processes via `SANCTUM_INSTALL_ID` so container labels stay consistent.
 */
export function initInstallLedger(options: InstallLedgerOptions): InstallLedger {
  const ledger = new InstallLedger(options);
  activeLedger = ledger;
  process.env[SANCTUM_INSTALL_ID_ENV] = ledger.installId;
  return ledger;
}

export function getInstallLedger(): InstallLedger | null {
  return activeLedger;
}

export function resetInstallLedgerForTests(): void {
  activeLedger = null;
}
