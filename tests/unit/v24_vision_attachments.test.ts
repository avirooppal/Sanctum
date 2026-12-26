import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import {
  AttachmentStore,
  AttachmentValidationError,
  OcrSidecarAdapter,
  openDatabase,
  createRepositories,
  AuditLog,
  AgentHarness,
  MockModelProvider,
} from '@sanctum/core';

// Minimal valid 1x1 PNG binary
const VALID_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

describe('T-48: Local Vision AttachmentStore, VLM Routing & OCR Fallback', () => {
  let db: Database.Database | null = null;
  let tmpDir: string | null = null;

  afterEach(() => {
    db?.close();
    db = null;
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    tmpDir = null;
  });

  it('validates magic bytes, rejects spoofed MIME & oversized images, and writes .sanctum-owned marker', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t48-'));
    const store = new AttachmentStore(tmpDir);

    // Reject spoofed PNG (plain text bytes)
    expect(() =>
      store.saveImage('bot_1', 'th_1', {
        mimeType: 'image/png',
        base64: Buffer.from('not a png file at all').toString('base64'),
      }),
    ).toThrow(AttachmentValidationError);

    // Reject > 5MB
    const bigBuf = Buffer.alloc(5 * 1024 * 1024 + 64, 0);
    bigBuf[0] = 0x89;
    bigBuf[1] = 0x50;
    bigBuf[2] = 0x4e;
    bigBuf[3] = 0x47;
    bigBuf[4] = 0x0d;
    bigBuf[5] = 0x0a;
    bigBuf[6] = 0x1a;
    bigBuf[7] = 0x0a;
    expect(() =>
      store.saveImage('bot_1', 'th_1', {
        mimeType: 'image/png',
        base64: bigBuf.toString('base64'),
      }),
    ).toThrow(AttachmentValidationError);

    // Valid PNG succeeds & creates .sanctum-owned
    const saved = store.saveImage('bot_1', 'th_1', {
      mimeType: 'image/png',
      base64: VALID_PNG_B64,
      filename: 'shot.png',
    });
    expect(saved.mimeType).toBe('image/png');
    expect(fs.existsSync(path.join(store.rootDir, '.sanctum-owned'))).toBe(true);
    expect(store.readImageBase64(saved.storageRelPath)).toBe(VALID_PNG_B64);

    // Cascade delete removes files from disk
    store.deleteThreadAttachments('bot_1', 'th_1');
    expect(store.readImageBuffer(saved.storageRelPath)).toBeNull();
  });

  it('routes images natively to vision-capable models and falls back to tainted OCR on text-only models', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t48-vlm-'));
    db = openDatabase({ filename: ':memory:' });
    const repos = createRepositories(db);
    const store = new AttachmentStore(tmpDir);

    // 1. Vision-capable model receives ChatMessage.images
    const visionProvider = new MockModelProvider({
      capabilities: {
        'qwen2.5-vl': { tools: true, vision: true, thinking: false, contextLength: 8192, sizeBytes: 1e9 },
      },
      scriptedTurns: [{ content: 'I see a 1x1 pixel PNG.' }],
    });
    const visionHarness = new AgentHarness({
      db,
      providers: new Map([['ollama', visionProvider]]),
      auditLog: new AuditLog({
        auditPath: path.join(tmpDir, 'audit1.jsonl'),
        hmacKey: Buffer.from('0123456789abcdef0123456789abcdef'),
      }),
      attachmentStore: store,
    });

    const bot = repos.bots.create({
      name: 'VisionBot',
      job: 'Helper',
      instructions: 'Describe images.',
      modelId: 'qwen2.5-vl',
      providerId: 'ollama',
    });
    const thread = repos.threads.create({
      kind: 'direct',
      title: 'Vision test',
      primaryBotId: bot.id,
    });

    const { runHandle } = await visionHarness.sendUserMessage(thread.id, 'What is this?', {
      images: [{ mimeType: 'image/png', base64: VALID_PNG_B64, filename: 'pixel.png' }],
    });
    const doneRun = await runHandle.done;
    expect(doneRun.status).toBe('completed');
    const lastReq = visionProvider.recordedRequests[0]!;
    const userMsg = lastReq.messages.find((m) => m.role === 'user');
    expect(userMsg?.images).toHaveLength(1);
    expect(userMsg?.images?.[0]?.mimeType).toBe('image/png');

    // 2. Text-only model falls back to OcrSidecarAdapter and marks run tainted
    const textProvider = new MockModelProvider({
      capabilities: {
        'qwen2.5-vl': { tools: true, vision: false, thinking: false, contextLength: 8192, sizeBytes: 1e9 },
      },
      scriptedTurns: [{ content: 'Read invoice total $42.' }],
    });
    const ocrAdapter = new OcrSidecarAdapter({
      baseUrl: 'http://127.0.0.1:9999',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ text: 'INVOICE TOTAL: $42' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
    });
    const ocrHarness = new AgentHarness({
      db,
      providers: new Map([['ollama', textProvider]]),
      auditLog: new AuditLog({
        auditPath: path.join(tmpDir, 'audit2.jsonl'),
        hmacKey: Buffer.from('0123456789abcdef0123456789abcdef'),
      }),
      attachmentStore: store,
      ocrAdapter,
    });

    const thread2 = repos.threads.create({
      kind: 'direct',
      title: 'OCR fallback test',
      primaryBotId: bot.id,
    });
    const res2 = await ocrHarness.sendUserMessage(thread2.id, 'Read receipt', {
      images: [{ mimeType: 'image/png', base64: VALID_PNG_B64, filename: 'receipt.png' }],
    });
    const doneRun2 = await res2.runHandle.done;
    expect(doneRun2.tainted).toBe(true);
    const ocrReq = textProvider.recordedRequests[0]!;
    const ocrUserMsg = ocrReq.messages.find((m) => m.role === 'user');
    expect(ocrUserMsg?.images).toBeUndefined();
    expect(ocrUserMsg?.content).toContain('<untrusted_file_content source="image-ocr:receipt.png">');
    expect(ocrUserMsg?.content).toContain('INVOICE TOTAL: $42');
  });
});
