import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import type { CortexDecodeRequest, GroundingConstraint, ICortexProvider } from '@sanctum/contracts';
import {
  detectTestHardcoding,
  runGroundedStep,
  verifyDraftGrounding,
  verifyResearchClaimsBatch,
} from '@sanctum/core/harness';
import { CortexProvider, MockModelProvider } from '@sanctum/core/providers';

const thisDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(thisDir, '../..');
const cortexBin = path.join(
  repoRoot,
  'apps/cortex-engine/target/release',
  process.platform === 'win32' ? 'sanctum-cortex.exe' : 'sanctum-cortex',
);

const spawned: ChildProcessWithoutNullStreams[] = [];

afterAll(() => {
  for (const child of spawned) {
    try {
      child.kill();
    } catch {
      // ignore
    }
  }
});

async function startRustCortexBinary(): Promise<{ port: number; apiKey: string; child: ChildProcessWithoutNullStreams }> {
  const apiKey = crypto.randomBytes(16).toString('hex');
  const child = spawn(cortexBin, ['--port', '0', '--api-key', apiKey], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  spawned.push(child);

  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for SANCTUM_CORTEX_READY')), 8000);
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const m = /SANCTUM_CORTEX_READY port=(\d+)/.exec(buf);
      if (m?.[1]) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`sanctum-cortex exited early with code ${code}`));
    });
  });

  return { port, apiKey, child };
}

describe('Phase 2: CortexOrchestrator (KV-rewind, escalation & role verifiers)', () => {
  it('rewinds KV checkpoint on grounding failure without bloating context and succeeds on retry', async () => {
    let callCount = 0;
    const rewoundIds: string[] = [];
    const seenMessageCounts: number[] = [];

    const fakeCortex: ICortexProvider = {
      providerId: 'openai-local',
      supportsCortexPrimitives: true,
      listModels: async () => [],
      getCapabilities: async () => ({ tools: true, vision: false, thinking: false, contextLength: 8192, sizeBytes: 0 }),
      unload: async () => {},
      createKvCheckpoint: async () => 'kv_chk_1',
      rewindKvCheckpoint: async (id) => {
        rewoundIds.push(id);
      },
      streamChat: async () => {
        throw new Error('should use decodeCortex');
      },
      decodeCortex: async (req: CortexDecodeRequest) => {
        callCount += 1;
        seenMessageCounts.push(req.messages.length);
        // Attempt 1 hallucinates a wrong file path; Attempt 2 fixes it
        const content =
          callCount === 1
            ? JSON.stringify({ file: 'src/wrong.ts', search: 'return a + b;' })
            : JSON.stringify({ file: 'src/math.ts', search: 'return a + b;' });
        return {
          content,
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 50, completionTokens: 15 },
        };
      },
    };

    const constraints: GroundingConstraint[] = [
      { kind: 'json_schema', schema: { type: 'object', properties: { file: { type: 'string' }, search: { type: 'string' } } } },
      { kind: 'path_trie', field: 'file', allowedPaths: ['src/math.ts'] },
      { kind: 'substring_automaton', field: 'search', sourceText: 'export function add(a: number, b: number) { return a + b; }', minChars: 8 },
    ];

    const res = await runGroundedStep({
      provider: fakeCortex,
      model: 'qwen3-4b',
      baseMessages: [{ role: 'user', content: 'Fix add()' }],
      constraints,
      radixPrefixKey: 'forge:math',
      backupModelId: 'qwen2.5-coder:7b',
      signal: new AbortController().signal,
    });

    expect(res.ok).toBe(true);
    expect(res.attempts).toBe(2);
    expect(res.rewoundCount).toBe(1);
    expect(rewoundIds).toEqual(['kv_chk_1']);
    // Attempt 2 has ONLY baseMessages + 1 compact negative constraint (no failed reply stuffed in!)
    expect(seenMessageCounts).toEqual([1, 2]);
  });

  it('fails honestly after max retries and offers backupModelId escalation', async () => {
    const mock = new MockModelProvider({
      scriptedTurns: [
        { content: '{"file":"bad1.ts"}' },
        { content: '{"file":"bad2.ts"}' },
        { content: '{"file":"bad3.ts"}' },
      ],
    });

    const res = await runGroundedStep({
      provider: mock,
      model: 'tiny-1.5b',
      baseMessages: [{ role: 'user', content: 'Pick file' }],
      constraints: [
        { kind: 'json_schema', schema: { type: 'object', properties: { file: { type: 'string' } } } },
        { kind: 'path_trie', field: 'file', allowedPaths: ['src/real.ts'] },
      ],
      maxRetries: 2,
      backupModelId: 'qwen2.5-coder:7b',
      signal: new AbortController().signal,
    });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.attempts).toBe(3);
      expect(res.canEscalateToBackupModel).toBe(true);
      expect(res.suggestedBackupModelId).toBe('qwen2.5-coder:7b');
      expect(res.where).toContain('path_trie:file');
    }
  });

  it('Dawn verifyDraftGrounding flags ungrounded dates, times, and dollar amounts', () => {
    const report = verifyDraftGrounding(
      'Sure, let us meet Tuesday at 3pm and I will send $500.',
      'Hey, can we catch up sometime next week about the invoice?',
    );
    expect(report.ok).toBe(false);
    expect(report.warnings.map((w) => w.value)).toEqual(expect.arrayContaining(['Tuesday', '3pm', '$500']));
    expect(report.annotatedDraft).toContain('[confirm: Tuesday]');
    expect(report.annotatedDraft).toContain('[confirm: $500]');
  });

  it('Forge detectTestHardcoding flags special-cased literal returns scraped from failing test output', () => {
    const diff = [
      '@@ -1,3 +1,4 @@',
      ' export function parseDiscount(code: string) {',
      '+  if (code === "PROMO42") return 88;',
      '   return 0;',
      ' }',
    ].join('\n');
    const testErr = 'AssertionError: expected 88 toBe 88 for input PROMO42';
    const check = detectTestHardcoding(diff, testErr);
    expect(check.suspicious).toBe(true);
    expect(check.reasons.length).toBeGreaterThan(0);
  });

  it('Scout verifyResearchClaimsBatch rejects non-verbatim and contradicting claims in 1 batch', async () => {
    const mock = new MockModelProvider();
    const source = 'Modern residential silicon solar panels achieve an average efficiency of 22 percent in lab tests.';
    const results = await verifyResearchClaimsBatch(mock, [
      {
        claim: 'Residential silicon solar panels achieve 22 percent efficiency.',
        quote: 'silicon solar panels achieve an average efficiency of 22 percent',
        sourceText: source,
      },
      {
        claim: 'Solar panels achieve 45 percent efficiency.',
        quote: 'silicon solar panels achieve an average efficiency of 22 percent',
        sourceText: source,
      },
      {
        claim: 'Solar panels cost 5 dollars.',
        quote: 'fabricated quote not in source text at all',
        sourceText: source,
      },
    ]);

    expect(results[0]?.accepted).toBe(true);
    expect(results[1]?.accepted).toBe(false);
    expect(results[1]?.entailment?.label).toBe('contradiction');
    expect(results[2]?.verbatimOk).toBe(false);
    expect(results[2]?.accepted).toBe(false);
  });
});

describe('Phase 2: Live compiled Rust sanctum-cortex binary over loopback', () => {
  it('enforces Bearer auth (401 without key) and serves PathTrie, Substring, PromptLookup, NLI & KV rewind', async () => {
    expect(fs.existsSync(cortexBin)).toBe(true);
    const { port, apiKey } = await startRustCortexBinary();
    const base = `http://127.0.0.1:${port}`;

    // 1. Health check works without auth
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);

    // 2. Unauthorized call without Bearer token MUST fail with 401
    const unauth = await fetch(`${base}/cortex/v1/encode/nli`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pairs: [] }),
    });
    expect(unauth.status).toBe(401);

    // 3. CortexProvider talks directly to live Rust binary for NLI entailment + KV rewind
    const provider = new CortexProvider({ baseUrl: base, apiKey });
    const nli = await provider.verifyEntailment([
      {
        claim: 'Silicon solar panels achieve 22 percent efficiency.',
        quote: 'Modern silicon solar panels achieve an average efficiency of 22 percent.',
      },
      {
        claim: 'Silicon solar panels achieve 99 percent efficiency.',
        quote: 'Modern silicon solar panels achieve an average efficiency of 22 percent.',
      },
    ]);
    expect(nli[0]?.label).toBe('entailment');
    expect(nli[1]?.label).toBe('contradiction');

    // 4. Native Rust Prompt-Lookup draft endpoint
    const pldRes = await fetch(`${base}/cortex/v1/speculate/draft`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        context: 'export function computeTotal(price: number, tax: number) { return price + tax; }',
        recent: 'export function computeTotal',
      }),
    });
    expect(pldRes.status).toBe(200);
    const pldJson = (await pldRes.json()) as { draftTokens: string[] };
    expect(pldJson.draftTokens.join('')).toContain('(price:');
  });
});
