import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { IModelProvider, ProviderId } from '@sanctum/contracts';
import { openDatabase, StorageRepositories } from '@sanctum/core/storage';
import { MockModelProvider } from '@sanctum/core/providers';
import { AuditLog } from '@sanctum/core/security';
import { AgentHarness } from '@sanctum/core/harness';
import {
  SkillInstaller,
  SkillInstallerError,
  estimateSkillPromptTokens,
  parseGitHubSkillSource,
} from '@sanctum/core/capabilities';
import { DaemonServer } from '../../apps/daemon/server.js';

const COMMIT_V1 = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const COMMIT_V2 = 'f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5';

const SKILL_MD_V1 = `---
name: CSV Analyzer
description: Analyze CSV tables and compute summary statistics.
---

# CSV Analyzer

Detailed instructions for inspecting CSV files step by step.
${'Always validate headers, types, missing values, and outlier bounds before summarizing. '.repeat(25)}
`;

const SKILL_MD_V2 = `---
name: CSV Analyzer
description: Analyze CSV tables and compute summary statistics (v2).
---

# CSV Analyzer v2

Updated instructions with median and percentile calculations.
${'Always validate headers, types, missing values, and outlier bounds before summarizing. '.repeat(25)}
`;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function textResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain' },
  });
}

function createMockGitHubFetch(options?: {
  commitSha?: string;
  skillMd?: string;
  licenseSpdx?: string | null;
  licenseText?: string | null;
}): { fetchImpl: typeof fetch; requestedUrls: string[] } {
  const requestedUrls: string[] = [];
  const commitSha = options?.commitSha ?? COMMIT_V1;
  const skillMd = options?.skillMd ?? SKILL_MD_V1;
  const licenseSpdx = options?.licenseSpdx === undefined ? 'MIT' : options.licenseSpdx;
  const licenseText =
    options?.licenseText === undefined
      ? 'MIT License\nPermission is hereby granted, free of charge...'
      : options.licenseText;

  const fetchImpl: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    requestedUrls.push(url);

    if (url.startsWith('https://skills.sh/api/search')) {
      return jsonResponse({
        skills: [
          {
            slug: 'acme/csv-skill',
            name: 'CSV Analyzer',
            description: 'Analyze CSV tables',
            sourceRepo: 'acme/csv-skill',
            installs: 120,
          },
        ],
      });
    }

    if (url === 'https://api.github.com/repos/acme/csv-skill') {
      return jsonResponse({
        default_branch: 'main',
        license: licenseSpdx ? { spdx_id: licenseSpdx } : null,
      });
    }

    if (url === 'https://api.github.com/repos/acme/csv-skill/commits/main') {
      return jsonResponse({ sha: commitSha });
    }

    if (url === `https://raw.githubusercontent.com/acme/csv-skill/${commitSha}/SKILL.md`) {
      return textResponse(skillMd);
    }

    if (url === `https://api.github.com/repos/acme/csv-skill/contents?ref=${commitSha}`) {
      const entries = [
        { name: 'SKILL.md', path: 'SKILL.md', type: 'file' },
        { name: 'analyze.py', path: 'analyze.py', type: 'file' },
      ];
      if (licenseText !== null) {
        entries.push({ name: 'LICENSE', path: 'LICENSE', type: 'file' });
      }
      return jsonResponse(entries);
    }

    if (url === `https://raw.githubusercontent.com/acme/csv-skill/${commitSha}/analyze.py`) {
      return textResponse('print("hello from csv analyzer")\n');
    }

    if (url === `https://raw.githubusercontent.com/acme/csv-skill/${commitSha}/LICENSE` && licenseText !== null) {
      return textResponse(licenseText);
    }

    return textResponse('Not Found', 404);
  };

  return { fetchImpl, requestedUrls };
}

function requestOverPipe(
  pipePath: string,
  method: string,
  reqPath: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        socketPath: pipePath,
        method,
        path: reqPath,
        headers: payload
          ? {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(payload),
            }
          : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
          });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('T-24: Direct GitHub skills.sh Installer, Lazy Loading & Token Cost', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t24-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('validates GitHub source inputs and rejects non-GitHub hosts, credentials, and traversal', () => {
    expect(parseGitHubSkillSource('acme/csv-skill')).toMatchObject({
      owner: 'acme',
      repo: 'csv-skill',
      subpath: '',
      normalizedRepo: 'acme/csv-skill',
    });
    expect(parseGitHubSkillSource('https://github.com/acme/repo/tree/main/skills/csv')).toMatchObject({
      owner: 'acme',
      repo: 'repo',
      subpath: 'skills/csv',
      normalizedRepo: 'acme/repo/skills/csv',
    });
    expect(() => parseGitHubSkillSource('https://evil.example.com/acme/repo')).toThrow(
      SkillInstallerError,
    );
    expect(() => parseGitHubSkillSource('https://user:pass@github.com/acme/repo')).toThrow(
      SkillInstallerError,
    );
    expect(() => parseGitHubSkillSource('acme/repo/../etc/passwd')).toThrow(SkillInstallerError);
  });

  it('blocks search, preview, and checkUpdate when Offline Mode is enabled', async () => {
    const dir = makeTempDir();
    const db = openDatabase({ filename: path.join(dir, 'sanctum.db') });
    const repos = new StorageRepositories(db);
    let offline = true;
    const { fetchImpl, requestedUrls } = createMockGitHubFetch();

    const installer = new SkillInstaller({
      repos,
      isOfflineMode: () => offline,
      fetchImpl,
    });

    await expect(installer.searchDirectory('csv')).rejects.toMatchObject({
      code: 'offline_mode_enabled',
    });
    await expect(installer.previewFromSource('acme/csv-skill')).rejects.toMatchObject({
      code: 'offline_mode_enabled',
    });

    // Install while online, then toggle offline and verify checkUpdate is blocked
    offline = false;
    const preview = await installer.previewFromSource('acme/csv-skill');
    const installed = installer.installFromPreview(preview);
    offline = true;

    await expect(installer.checkUpdate(installed.id)).rejects.toMatchObject({
      code: 'offline_mode_enabled',
    });
    // Zero network requests were made while offline for the first two calls
    expect(requestedUrls.every((u) => !u.includes('skills.sh'))).toBe(true);
    db.close();
  });

  it('fetches commit-pinned SKILL.md + scripts + SPDX license and flags non-OSI licenses', async () => {
    const dir = makeTempDir();
    const db = openDatabase({ filename: path.join(dir, 'sanctum.db') });
    const repos = new StorageRepositories(db);

    // 1. OSI-approved MIT repo
    const { fetchImpl: mitFetch, requestedUrls } = createMockGitHubFetch({
      commitSha: COMMIT_V1,
      licenseSpdx: 'MIT',
    });
    const mitInstaller = new SkillInstaller({
      repos,
      isOfflineMode: () => false,
      fetchImpl: mitFetch,
    });

    const mitPreview = await mitInstaller.previewFromSource('acme/csv-skill');
    expect(mitPreview.sourceCommit).toBe(COMMIT_V1);
    expect(mitPreview.name).toBe('CSV Analyzer');
    expect(mitPreview.description).toBe('Analyze CSV tables and compute summary statistics.');
    expect(mitPreview.licenseSpdx).toBe('MIT');
    expect(mitPreview.osiApproved).toBe(true);
    expect(mitPreview.licenseWarning).toBeNull();
    expect(mitPreview.scripts).toHaveLength(1);
    expect(mitPreview.scripts[0]?.path).toBe('analyze.py');
    // Verify raw fetches were pinned to COMMIT_V1, never "main"
    const rawUrls = requestedUrls.filter((u) => u.startsWith('https://raw.githubusercontent.com/'));
    expect(rawUrls.length).toBeGreaterThanOrEqual(2);
    expect(rawUrls.every((u) => u.includes(`/${COMMIT_V1}/`))).toBe(true);
    expect(rawUrls.some((u) => u.includes('/main/'))).toBe(false);

    // 2. Non-OSI / missing license repo
    const { fetchImpl: customFetch } = createMockGitHubFetch({
      commitSha: COMMIT_V1,
      licenseSpdx: 'NOASSERTION',
      licenseText: 'Proprietary All Rights Reserved',
    });
    const customInstaller = new SkillInstaller({
      repos,
      isOfflineMode: () => false,
      fetchImpl: customFetch,
    });
    const nonOsiPreview = await customInstaller.previewFromSource('acme/csv-skill');
    expect(nonOsiPreview.osiApproved).toBe(false);
    expect(nonOsiPreview.licenseWarning).toContain('No OSI-approved SPDX license detected');
    db.close();
  });

  it('checkUpdate returns unified diff without auto-updating; applyUpdate updates explicitly', async () => {
    const dir = makeTempDir();
    const db = openDatabase({ filename: path.join(dir, 'sanctum.db') });
    const repos = new StorageRepositories(db);

    const { fetchImpl: v1Fetch } = createMockGitHubFetch({
      commitSha: COMMIT_V1,
      skillMd: SKILL_MD_V1,
    });
    const installerV1 = new SkillInstaller({
      repos,
      isOfflineMode: () => false,
      fetchImpl: v1Fetch,
    });

    const installed = installerV1.installFromPreview(
      await installerV1.previewFromSource('acme/csv-skill'),
    );

    // Upstream advances to COMMIT_V2
    const { fetchImpl: v2Fetch } = createMockGitHubFetch({
      commitSha: COMMIT_V2,
      skillMd: SKILL_MD_V2,
    });
    const installerV2 = new SkillInstaller({
      repos,
      isOfflineMode: () => false,
      fetchImpl: v2Fetch,
    });

    const check = await installerV2.checkUpdate(installed.id);
    expect(check.hasUpdate).toBe(true);
    expect(check.currentCommit).toBe(COMMIT_V1);
    expect(check.latestCommit).toBe(COMMIT_V2);
    expect(check.diffText).toContain('CSV Analyzer v2');

    // DB MUST NOT be auto-updated by checkUpdate
    const stillV1 = repos.installedSkills.getById(installed.id)!;
    expect(stillV1.sourceCommit).toBe(COMMIT_V1);

    // Explicit applyUpdate updates DB
    const updated = installerV2.applyUpdate(installed.id, check.preview);
    expect(updated.sourceCommit).toBe(COMMIT_V2);
    expect(updated.skillMd).toContain('CSV Analyzer v2');
    db.close();
  });

  it('enforces max-5 enabled skills cap, lazy prompt loading, read_skill tainting, and measures token savings', async () => {
    const dir = makeTempDir();
    const db = openDatabase({ filename: path.join(dir, 'sanctum.db') });
    const repos = new StorageRepositories(db);
    const bot = repos.bots.create({
      name: 'Analyst Bot',
      job: 'Data analyst',
      instructions: 'You analyze data.',
      providerId: 'ollama',
      modelId: 'mock-model',
    });

    // Install 6 skills
    const skills: Array<ReturnType<typeof repos.installedSkills.upsert>> = [];
    for (let i = 1; i <= 6; i++) {
      const s = repos.installedSkills.upsert({
        slug: `acme/skill-${i}`,
        name: `Skill ${i}`,
        description: `Short summary for skill ${i}.`,
        sourceRepo: `acme/skill-${i}`,
        sourceCommit: COMMIT_V1,
        licenseSpdx: 'MIT',
        osiApproved: true,
        skillMd: `# Skill ${i} Full Body\n\nUNIQUE_BODY_MARKER_${i}\n${'Detailed procedural instruction line. '.repeat(40)}`,
        scriptsJson: null,
      });
      skills.push(s);
    }

    // Enable 5 skills -> succeeds
    for (let i = 0; i < 5; i++) {
      repos.botSkills.setInstalledSkillEnabled(bot.id, skills[i]!.id, true);
    }
    // 6th enabled skill -> rejected with skill_cap_exceeded
    expect(() =>
      repos.botSkills.setInstalledSkillEnabled(bot.id, skills[5]!.id, true),
    ).toThrow(/at most 5 enabled added skills/i);

    // Measure token overhead for 5 enabled skills (summaries vs full bodies)
    const enabled5 = repos.botSkills.listEnabledInstalledForBot(bot.id);
    const tokenStats = estimateSkillPromptTokens(enabled5);
    expect(tokenStats.skillCount).toBe(5);
    expect(tokenStats.summaryTokens).toBeLessThan(tokenStats.fullBodyTokens);
    expect(tokenStats.savingsPercent).toBeGreaterThan(70);

    // Run AgentHarness and verify:
    // 1. System prompt contains ONLY summaries (NOT UNIQUE_BODY_MARKER_1)
    // 2. read_skill loads full SKILL.md wrapped in <untrusted_skill_content source="skill:acme/skill-1">
    // 3. Run is marked tainted = true
    const mockProvider = new MockModelProvider({
      scriptedTurns: [
        {
          content: '',
          toolCalls: [
            {
              id: 'call_read_skill_1',
              name: 'read_skill',
              arguments: { slug: 'acme/skill-1' },
            },
          ],
          usage: { promptTokens: 120, completionTokens: 20 },
        },
        {
          content: 'Loaded Skill 1 instructions and ready to proceed.',
          toolCalls: [],
          usage: { promptTokens: 250, completionTokens: 15 },
        },
      ],
    });

    const auditLog = new AuditLog({
      auditPath: path.join(dir, 'audit.jsonl'),
      headPath: path.join(dir, 'audit_head.json'),
      hmacKey: crypto.randomBytes(32),
    });
    const providers = new Map<ProviderId, IModelProvider>([['ollama', mockProvider]]);
    const harness = new AgentHarness({ db, providers, auditLog });

    try {
      const thread = harness.createThread({
        kind: 'direct',
        title: 'Skill Lazy Load Test',
        primaryBotId: bot.id,
      });
      const { runHandle } = await harness.sendUserMessage(thread.id, 'Use skill 1');
      const finalRun = await runHandle.done;

      expect(finalRun.status).toBe('completed');
      expect(finalRun.tainted).toBe(true);
      expect(mockProvider.recordedRequests).toHaveLength(2);

      // First turn system prompt has summary only, NOT full SKILL.md body
      const turn1System =
        mockProvider.recordedRequests[0]!.messages.find((m) => m.role === 'system')?.content ?? '';
      expect(turn1System).toContain('Skill 1 (slug: acme/skill-1)');
      expect(turn1System).not.toContain('UNIQUE_BODY_MARKER_1');
      expect((mockProvider.recordedRequests[0]!.tools ?? []).map((t) => t.name)).toContain(
        'read_skill',
      );

      // Second turn tool message contains <untrusted_skill_content source="skill:acme/skill-1">
      const toolMsg = mockProvider.recordedRequests[1]!.messages.find((m) => m.role === 'tool');
      expect(toolMsg?.content).toContain('<untrusted_skill_content source="skill:acme/skill-1">');
      expect(toolMsg?.content).toContain('UNIQUE_BODY_MARKER_1');
      expect(toolMsg?.content).toContain('</untrusted_skill_content>');
    } finally {
      db.close();
    }
  });

  it('live DaemonServer proof: enforces trusted pipe, preview/install/update/toggle/uninstall, and Offline Mode block', async () => {
    const dir = makeTempDir();
    const db = openDatabase({ filename: path.join(dir, 'sanctum.db') });
    const auditLog = new AuditLog({
      auditPath: path.join(dir, 'audit.jsonl'),
      headPath: path.join(dir, 'audit_head.json'),
      hmacKey: crypto.randomBytes(32),
    });
    const providers = new Map<ProviderId, IModelProvider>([['ollama', new MockModelProvider()]]);
    const harness = new AgentHarness({ db, providers, auditLog });
    const bot = harness.createBot({
      name: 'Daemon Skill Bot',
      job: 'Helper',
      instructions: 'Help.',
      providerId: 'ollama',
      modelId: 'mock-model',
    });

    const { fetchImpl } = createMockGitHubFetch({ commitSha: COMMIT_V1, skillMd: SKILL_MD_V1 });
    const skillInstaller = new SkillInstaller({
      repos: harness.repos,
      isOfflineMode: () => harness.isOfflineMode(),
      fetchImpl,
    });

    const server = new DaemonServer({ harness, skillInstaller, dataDir: dir });
    const addr = await server.start();

    try {
      // 1. Preview over HTTP works when online
      const previewRes = await fetch(`${addr.httpUrl}/v1/skills/preview`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${addr.bearerToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ source: 'acme/csv-skill' }),
      });
      expect(previewRes.status).toBe(200);
      const previewBody = (await previewRes.json()) as { preview: { slug: string; sourceCommit: string } };
      expect(previewBody.preview.sourceCommit).toBe(COMMIT_V1);

      // 2. Install over HTTP is rejected with 403 trusted_channel_required
      const httpInstallRes = await fetch(`${addr.httpUrl}/v1/skills/install`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${addr.bearerToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ preview: previewBody.preview }),
      });
      expect(httpInstallRes.status).toBe(403);
      const httpInstallJson = (await httpInstallRes.json()) as { code: string };
      expect(httpInstallJson.code).toBe('trusted_channel_required');

      // 3. Install over Named Pipe succeeds
      const pipeInstall = await requestOverPipe(addr.pipePath, 'POST', '/v1/skills/install', {
        preview: previewBody.preview,
      });
      expect(pipeInstall.status).toBe(201);
      const installedSkill = pipeInstall.json.skill as { id: string; slug: string };
      expect(installedSkill.slug).toBe('acme/csv-skill');

      // 4. Enable on bot over Named Pipe succeeds
      const pipeToggle = await requestOverPipe(
        addr.pipePath,
        'PUT',
        `/v1/bots/${encodeURIComponent(bot.id)}/skills/${encodeURIComponent(installedSkill.id)}`,
        { enabled: true },
      );
      expect(pipeToggle.status).toBe(200);

      // 5. Check update over Named Pipe succeeds
      const pipeCheck = await requestOverPipe(
        addr.pipePath,
        'POST',
        `/v1/skills/${encodeURIComponent(installedSkill.id)}/check-update`,
      );
      expect(pipeCheck.status).toBe(200);
      expect(pipeCheck.json.hasUpdate).toBe(false);

      // 6. Enable Offline Mode -> preview & search fail closed with 403 offline_mode_enabled
      const offlineRes = await requestOverPipe(addr.pipePath, 'PUT', '/v1/settings/offline', {
        enabled: true,
      });
      expect(offlineRes.status).toBe(200);

      const offlinePreview = await fetch(`${addr.httpUrl}/v1/skills/preview`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${addr.bearerToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ source: 'acme/csv-skill' }),
      });
      expect(offlinePreview.status).toBe(403);
      expect(((await offlinePreview.json()) as { code: string }).code).toBe('offline_mode_enabled');

      // 7. Uninstall over Named Pipe succeeds
      const pipeDelete = await requestOverPipe(
        addr.pipePath,
        'DELETE',
        `/v1/skills/${encodeURIComponent(installedSkill.id)}`,
      );
      expect(pipeDelete.status).toBe(200);
      expect(harness.repos.installedSkills.list()).toHaveLength(0);
    } finally {
      await server.stop();
      db.close();
    }
  });
});
