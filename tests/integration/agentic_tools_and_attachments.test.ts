import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { IModelProvider, ProviderId } from '@sanctum/contracts';
import { openDatabase } from '@sanctum/core/storage';
import { MockModelProvider } from '@sanctum/core/providers';
import { AuditLog, SecretsVault } from '@sanctum/core/security';
import {
  CheckpointStore,
  createLocalSuperpowerTools,
  HostFolderSandbox,
  type RecycleBinAdapter,
} from '@sanctum/core/capabilities';
import { AgentHarness } from '@sanctum/core/harness';
import { DaemonServer } from '@sanctum/daemon';

function buildMinimalPdf(text: string): Buffer {
  const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
  const pdf = [
    '%PDF-1.4',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj',
    `4 0 obj << /Length ${stream.length} >> stream\n${stream}\nendstream endobj`,
    '%%EOF',
  ].join('\n');
  return Buffer.from(pdf, 'latin1');
}

function pipePost(
  pipePath: string,
  urlPath: string,
  body: Record<string, unknown>,
): Promise<{ status: number; data: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        socketPath: pipePath,
        path: urlPath,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => {
          raw += String(c);
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            data: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
          });
        });
      },
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

describe('Agentic CRUD tools & chat PDF/file attachment staging', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stages outside PDF into bot workspace, extracts text, and runs create/list/read/search/edit/delete tools cleanly', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-tools-attach-'));
    tempDirs.push(tmpDir);
    const dataDir = path.join(tmpDir, 'data');
    const outsideDir = path.join(tmpDir, 'desktop-outside');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const externalPdf = path.join(outsideDir, 'Aviroop Pal - Resume.pdf');
    fs.writeFileSync(externalPdf, buildMinimalPdf('Aviroop Pal - Software Engineer building Sanctum'));

    const db = openDatabase({ filename: path.join(dataDir, 'sanctum.db') });
    const auditLog = new AuditLog({
      auditPath: path.join(dataDir, 'audit.jsonl'),
      headPath: path.join(dataDir, 'audit_head.json'),
      hmacKey: crypto.randomBytes(32),
    });
    const secretsVault = new SecretsVault({ db });
    const mockProvider = new MockModelProvider({
      models: [{ id: 'mock-4b', name: 'Mock 4B', providerId: 'mock', sizeBytes: 1_000_000 }],
    });
    const providers = new Map<ProviderId, IModelProvider>([['mock', mockProvider]]);

    const mockRecycleBin: RecycleBinAdapter = {
      moveToRecycleBin: async (targetPath: string) => {
        fs.unlinkSync(targetPath);
      },
    };

    const checkpointStore = new CheckpointStore(dataDir);
    const dummyHarnessForRepos = new AgentHarness({ db, providers, auditLog });
    const folderSandbox = new HostFolderSandbox(dummyHarnessForRepos.repos, { dataDir });
    const tools = createLocalSuperpowerTools({
      repos: dummyHarnessForRepos.repos,
      folderSandbox,
      checkpointStore,
      recycleBin: mockRecycleBin,
    });
    const harness = new AgentHarness({
      db,
      providers,
      auditLog,
      tools,
      folderSandbox,
      checkpointStore,
    });

    const bot = harness.createBot({
      name: 'Avi',
      job: 'Assistant',
      instructions: 'Be helpful.',
      providerId: 'mock',
      modelId: 'mock-4b',
      autonomyLevel: 'auto_safe',
    });

    const daemon = new DaemonServer({
      harness,
      secretsVault,
      dataDir,
    });
    const started = await daemon.start();

    try {
      // 1. Prepare PDF from outside Desktop folder -> must extract text AND stage into bot workspace
      const prep = await pipePost(started.pipePath, '/v1/attachments/prepare', {
        botIds: [bot.id],
        filePaths: [externalPdf],
      });
      expect(prep.status).toBe(200);
      const files = prep.data.files as Array<{
        name: string;
        workspaceRelPath: string | null;
        isText: boolean;
        textExcerpt: string | null;
      }>;
      expect(files).toHaveLength(1);
      expect(files[0]!.isText).toBe(true);
      expect(files[0]!.textExcerpt).toContain('Aviroop Pal');
      expect(files[0]!.workspaceRelPath).toBe('attachments/Aviroop Pal - Resume.pdf');

      const toolByName = new Map(tools.map((t) => [t.name, t]));
      const ctx = {
        bot,
        threadId: 'thr_test',
        runId: 'run_test',
        callId: 'call_test',
        signal: new AbortController().signal,
      };

      // 2. read_file on staged PDF succeeds without sandbox error
      const readPdfOut = await toolByName.get('read_file')!.execute(
        { path: files[0]!.workspaceRelPath! },
        ctx,
      );
      expect(readPdfOut).toContain('Aviroop Pal');

      // 3. create_file -> list_dir -> search_files -> edit_file -> read_file -> delete_file
      const createOut = await toolByName.get('create_file')!.execute(
        { path: 'notes.md', content: 'Hello Sanctum v1' },
        ctx,
      );
      expect(createOut).toContain('notes.md');

      const listOut = await toolByName.get('list_dir')!.execute({}, ctx);
      expect(listOut).toContain('notes.md');
      expect(listOut).toContain('attachments');

      const searchOut = await toolByName.get('search_files')!.execute(
        { query: 'Sanctum v1' },
        ctx,
      );
      expect(searchOut).toContain('notes.md');

      const editOut = await toolByName.get('edit_file')!.execute(
        { path: 'notes.md', target: 'Sanctum v1', replacement: 'Sanctum v2' },
        ctx,
      );
      expect(editOut).toContain('Sanctum v2');

      const readEdited = await toolByName.get('read_file')!.execute({ path: 'notes.md' }, ctx);
      expect(readEdited).toContain('Sanctum v2');

      const delOut = await toolByName.get('delete_file')!.execute({ path: 'notes.md' }, ctx);
      expect(delOut).toContain('"movedToRecycleBin":true');
    } finally {
      await daemon.stop();
      db.close();
    }
  });
});
