import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { BotSchema, ErrorCodeSchema, ProtocolEventSchema } from '@sanctum/contracts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const checkerScript = path.join(repoRoot, 'scripts/check-boundaries.mjs');

const tempDirs: string[] = [];

function createFixtureRepo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-boundary-test-'));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
  }
  return dir;
}

function runBoundaryChecker(targetRoot: string) {
  return spawnSync(process.execPath, [checkerScript, '--root', targetRoot], {
    encoding: 'utf8',
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Architectural layer boundary enforcement', () => {
  it('exits 0 for the real repository', () => {
    const result = runBoundaryChecker(repoRoot);
    expect(result.status, result.stderr || result.stdout).toBe(0);
  });

  it('fails when renderer imports electron, node:fs, or packages/core', () => {
    const dir = createFixtureRepo({
      'apps/desktop/renderer/bad.ts': `
        import { app } from 'electron';
        import fs from 'node:fs';
        import { openDatabase } from '@sanctum/core/storage';
        export const x = [app, fs, openDatabase];
      `,
    });
    const result = runBoundaryChecker(dir);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('apps/desktop/renderer/bad.ts');
  });

  it('fails when packages/core or apps/daemon imports React or CSS', () => {
    const dir = createFixtureRepo({
      'packages/core/harness/bad.ts': `import React from 'react'; export const r = React;`,
      'apps/daemon/bad.ts': `import './theme.css'; export const y = 1;`,
    });
    const result = runBoundaryChecker(dir);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('packages/core/harness/bad.ts');
    expect(result.stderr).toContain('apps/daemon/bad.ts');
  });

  it('fails when an adapter (storage/providers/computer) imports a service (harness/security)', () => {
    const dir = createFixtureRepo({
      'packages/core/storage/bad.ts': `import { x } from '../harness/index.js'; export const a = x;`,
      'packages/core/providers/bad.ts': `import { y } from '@sanctum/core/security'; export const b = y;`,
    });
    const result = runBoundaryChecker(dir);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('packages/core/storage/bad.ts');
    expect(result.stderr).toContain('packages/core/providers/bad.ts');
  });

  it('fails when packages/contracts imports packages/core or apps/*', () => {
    const dir = createFixtureRepo({
      'packages/contracts/bad.ts': `import { openDatabase } from '@sanctum/core/storage'; export const db = openDatabase;`,
    });
    const result = runBoundaryChecker(dir);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('packages/contracts/bad.ts');
  });

  it('allows valid unidirectional imports across all layers', () => {
    const dir = createFixtureRepo({
      'packages/contracts/index.ts': `export const V = 'v1';`,
      'packages/core/storage/index.ts': `import { V } from '@sanctum/contracts'; export const S = V;`,
      'packages/core/harness/index.ts': `import { S } from '../storage/index.js'; export const H = S;`,
      'apps/daemon/index.ts': `import { H } from '@sanctum/core/harness'; export const D = H;`,
      'apps/desktop/renderer/index.ts': `import { V } from '@sanctum/contracts'; export const R = V;`,
    });
    const result = runBoundaryChecker(dir);
    expect(result.status, result.stderr || result.stdout).toBe(0);
  });
});

describe('Contracts Zod schemas', () => {
  it('validates Bot, ProtocolEvent, and trusted_channel_required error code', () => {
    const bot = BotSchema.parse({
      id: 'bot_1',
      name: 'Nova',
      job: 'Tracks competitor prices',
      instructions: 'Be helpful',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
      autonomyLevel: 'auto_read_only',
      allowSendAsUser: false,
      status: 'idle',
      computerEnabled: true,
      createdAt: '2026-12-03T00:00:00.000Z',
      updatedAt: '2026-12-03T00:00:00.000Z',
    });
    expect(bot.name).toBe('Nova');

    expect(ErrorCodeSchema.parse('trusted_channel_required')).toBe('trusted_channel_required');

    const evt = ProtocolEventSchema.parse({
      type: 'global_stop',
      seq: 42,
      timestamp: '2026-12-03T00:00:00.000Z',
      reason: 'user_global_stop',
      stoppedRunIds: ['run_1'],
    });
    expect(evt.type).toBe('global_stop');
  });
});
