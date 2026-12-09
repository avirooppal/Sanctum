import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SANCTUM_LABEL_COMPONENT,
  SANCTUM_LABEL_INSTALL_ID,
  SANCTUM_LABEL_MANAGED,
  SANCTUM_INSTALL_ID_ENV,
  type OwnershipEventDraft,
  type OwnershipRecorder,
} from '@sanctum/contracts';
import {
  CompanionManager,
  PodmanWslRuntime,
  type ExecFn,
} from '@sanctum/core/computer';
import { sanctumContainerLabelArgs } from '@sanctum/contracts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env[SANCTUM_INSTALL_ID_ENV];
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

class RecordingOwnership implements OwnershipRecorder {
  public readonly installId = 'install-label-test';
  public readonly events: OwnershipEventDraft[] = [];

  public recordOwnership(event: OwnershipEventDraft): void {
    this.events.push(event);
  }
}

describe('T-30 ownership labels on containers and images', () => {
  it('builds label pairs for both Docker and Podman', () => {
    const args = sanctumContainerLabelArgs('install-1', 'searxng');
    expect(args).toEqual([
      '--label',
      `${SANCTUM_LABEL_MANAGED}=true`,
      '--label',
      `${SANCTUM_LABEL_INSTALL_ID}=install-1`,
      '--label',
      `${SANCTUM_LABEL_COMPONENT}=searxng`,
    ]);
  });

  it('adds bot container labels and records container + volume ownership', async () => {
    const ownership = new RecordingOwnership();
    const calls: string[][] = [];
    const exec: ExecFn = async (_command, args) => {
      calls.push(args);
      return { stdout: 'container-abc\n', stderr: '', exitCode: 0 };
    };
    const runtime = new PodmanWslRuntime({
      exec,
      readinessTimeoutMs: 0,
      allocatePort: async () => 30000,
      ownership,
    });

    const args = runtime.buildRunArgs('Nova Bot', 30001, 30002);
    expect(args).toContain(`${SANCTUM_LABEL_MANAGED}=true`);
    expect(args).toContain(`${SANCTUM_LABEL_INSTALL_ID}=install-label-test`);
    expect(args).toContain(`${SANCTUM_LABEL_COMPONENT}=bot`);

    await runtime.ensureRunning('Nova Bot');
    expect(calls.some((call) => call.includes('run'))).toBe(true);

    const containerEvent = ownership.events.find((event) => event.kind === 'container');
    expect(containerEvent?.owner).toBe('sanctum');
    expect(containerEvent?.container?.name).toBe('sanctum-bot-nova-bot');
    expect(containerEvent?.container?.labels?.[SANCTUM_LABEL_MANAGED]).toBe('true');

    const volumeEvent = ownership.events.find((event) => event.kind === 'volume');
    expect(volumeEvent?.container?.name).toBe('sanctum-bot-nova-bot');
  });

  it('labels companion containers and records pulled images vs pre-existing ones', async () => {
    const dataDir = makeTempDir('sanctum-labels-');
    const ownership = new RecordingOwnership();
    const runCalls: string[][] = [];
    let searxStarted = false;
    let firecrawlStarted = false;

    const manager = new CompanionManager({
      dataDir,
      platform: 'win32',
      fileExists: () => true,
      spawnDetached: () => undefined,
      sleep: async () => undefined,
      ownership,
      exec: async (cmd, args) => {
        if (cmd === 'docker' && args[0] === 'info') {
          return { stdout: '27.5.1\n', stderr: '', exitCode: 0 };
        }
        if (cmd === 'docker' && args[0] === 'image' && args[1] === 'inspect') {
          // Neither image exists yet: Sanctum pulls SearXNG and builds Firecrawl.
          return { stdout: '', stderr: 'no such image', exitCode: 1 };
        }
        if (cmd === 'docker' && args[0] === 'build') {
          return { stdout: 'built\n', stderr: '', exitCode: 0 };
        }
        if (cmd === 'docker' && args[0] === 'rm') {
          return { stdout: '', stderr: '', exitCode: 0 };
        }
        if (cmd === 'docker' && args[0] === 'run') {
          runCalls.push(args);
          if (args.includes('sanctum-searxng')) searxStarted = true;
          if (args.includes('sanctum-firecrawl')) firecrawlStarted = true;
          return { stdout: 'ctr-1\n', stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: 'unexpected', exitCode: 1 };
      },
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('127.0.0.1:8080') && searxStarted) {
          return new Response('{}', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.includes('127.0.0.1:3002') && firecrawlStarted) {
          return new Response('ok', { status: 200 });
        }
        throw new Error('ECONNREFUSED');
      },
    });

    const searxng = await manager.ensureSearxng();
    expect(searxng.status).toBe('running');
    const firecrawl = await manager.ensureFirecrawl();
    expect(firecrawl.status).toBe('running');

    const searxRun = runCalls.find((args) => args.includes('sanctum-searxng'));
    expect(searxRun).toBeDefined();
    expect(searxRun).toContain(`${SANCTUM_LABEL_MANAGED}=true`);
    expect(searxRun).toContain(`${SANCTUM_LABEL_COMPONENT}=searxng`);

    const firecrawlRun = runCalls.find((args) => args.includes('sanctum-firecrawl'));
    expect(firecrawlRun).toContain(`${SANCTUM_LABEL_COMPONENT}=firecrawl`);

    const searxImage = ownership.events.find(
      (event) => event.kind === 'image' && event.container?.image === 'searxng/searxng:latest',
    );
    expect(searxImage?.owner).toBe('sanctum');
    expect(searxImage?.details?.pulled).toBe(true);

    const firecrawlImage = ownership.events.find(
      (event) => event.kind === 'image' && event.container?.image === 'sanctum-firecrawl:latest',
    );
    expect(firecrawlImage?.owner).toBe('sanctum');

    const containers = ownership.events.filter((event) => event.kind === 'container');
    expect(containers.map((event) => event.container?.name).sort()).toEqual([
      'sanctum-firecrawl',
      'sanctum-searxng',
    ]);
  });

  it('falls back to an unregistered install id when no ledger is active', () => {
    const runtime = new PodmanWslRuntime({
      exec: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
    });
    const args = runtime.buildRunArgs('Solo', 30001, 30002);
    expect(args).toContain(`${SANCTUM_LABEL_INSTALL_ID}=unregistered`);
  });
});
