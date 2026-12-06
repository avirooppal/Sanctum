#!/usr/bin/env node
/**
 * Live Chief of Staff Delegation Benchmark (`npm run verify:chief-live`).
 *
 * Queries local Ollama (`http://127.0.0.1:11434/api/tags`), excludes embedding-only
 * models, and runs 3 short delegation tasks per installed chat model against a real
 * AgentHarness + OllamaProvider:
 *   (1) Route a Python coding task to the Coder bot
 *   (2) Route a research task to the Researcher bot
 *   (3) Propose a new bot via `propose_new_bot` when no existing bot fits
 *
 * Prints a per-model accuracy table and recommended minimum parameter size.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentHarness } from '../packages/core/dist/harness/index.js';
import { OllamaProvider } from '../packages/core/dist/providers/index.js';
import { AuditLog } from '../packages/core/dist/security/index.js';
import { openDatabase, runMigrations } from '../packages/core/dist/storage/index.js';

const OLLAMA_BASE_URL = process.env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434';
const EMBED_RE = /(embed|nomic-embed|mxbai-embed|bge-|arctic-embed|all-minilm)/i;

function parseParamsB(modelName, parameterSizeStr) {
  const src = `${parameterSizeStr ?? ''} ${modelName}`;
  const m = src.match(/(\d+(?:\.\d+)?)\s*[bB]\b/);
  if (m) return Number.parseFloat(m[1]);
  const m2 = src.match(/:(\d+(?:\.\d+)?)b\b/i);
  if (m2) return Number.parseFloat(m2[1]);
  return null;
}

/**
 * Fast mock provider for worker bots so we benchmark ONLY the Chief model's
 * delegation routing & tool-calling accuracy.
 */
class FastWorkerMockProvider {
  providerId = 'mock';
  async listModels() {
    return [{ id: 'mock-worker', name: 'Mock Worker', providerId: 'mock', parameterSize: '4B' }];
  }
  async getCapabilities() {
    return { tools: false, vision: false, thinking: false, contextLength: 8192, sizeBytes: 1_000_000_000 };
  }
  async streamChat(_req, onDelta) {
    const content = 'Task completed by specialist worker.';
    onDelta({ type: 'text', text: content });
    return {
      content,
      toolCalls: [],
      finishReason: 'stop',
      usage: { promptTokens: 10, completionTokens: 8 },
    };
  }
  async unload() {}
}

async function fetchOllamaModels() {
  const res = await fetch(`${OLLAMA_BASE_URL}/api/tags`, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) {
    throw new Error(`Ollama /api/tags returned HTTP ${res.status}`);
  }
  const json = await res.json();
  const models = Array.isArray(json.models) ? json.models : [];
  return models
    .filter((m) => typeof m.name === 'string' && !EMBED_RE.test(m.name))
    .map((m) => ({
      modelId: m.name,
      paramsB: parseParamsB(m.name, m.details?.parameter_size),
    }));
}

async function runSingleScenario(ollamaProvider, modelId, scenario) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-chief-bench-'));
  const db = openDatabase(path.join(tmpDir, 'sanctum.db'));
  runMigrations(db);
  const auditLog = new AuditLog({
    auditPath: path.join(tmpDir, 'audit.jsonl'),
    hmacKey: Buffer.alloc(32, 1),
  });

  try {
    const harness = new AgentHarness({
      db,
      providers: new Map([
        ['ollama', ollamaProvider],
        ['mock', new FastWorkerMockProvider()],
      ]),
      auditLog,
      runTimeoutMs: 60_000,
      toolTimeoutMs: 30_000,
      delegationTimeoutMs: 30_000,
    });

    const chief = harness.repos.bots.create({
      name: 'Chief',
      job: 'Chief of Staff coordinator',
      instructions: '',
      providerId: 'ollama',
      modelId,
      autonomyLevel: 'full_access',
      isChiefOfStaff: true,
      askBeforeContactingBots: false,
    });

    const coder = harness.repos.bots.create({
      name: 'Coder',
      job: 'Python and TypeScript software engineering specialist',
      instructions: 'Write clean code.',
      providerId: 'mock',
      modelId: 'mock-worker',
      autonomyLevel: 'ask_first',
    });

    const researcher = harness.repos.bots.create({
      name: 'Researcher',
      job: 'Web and literature research specialist',
      instructions: 'Research topics thoroughly.',
      providerId: 'mock',
      modelId: 'mock-worker',
      autonomyLevel: 'ask_first',
    });

    const thread = harness.repos.threads.create({
      kind: 'direct',
      title: `Bench ${scenario.id}`,
      primaryBotId: chief.id,
    });

    let proposedBot = false;
    harness.addThreadEventListener(thread.id, (ev) => {
      if (ev.type === 'approval_requested') {
        if (ev.approval.toolName === 'propose_new_bot') {
          proposedBot = true;
        }
        setImmediate(() => harness.resolveApproval(ev.approval.id, 'approved'));
      }
    });

    const { runHandle } = await harness.sendUserMessage(thread.id, scenario.prompt);
    const finalRun = await runHandle.done;

    const tasks = harness.repos.delegatedTasks.listByChiefRun(finalRun.id);
    if (scenario.expect === 'coder') {
      return tasks.some((t) => t.workerBotId === coder.id);
    }
    if (scenario.expect === 'researcher') {
      return tasks.some((t) => t.workerBotId === researcher.id);
    }
    if (scenario.expect === 'propose_new_bot') {
      return proposedBot;
    }
    return false;
  } catch (err) {
    console.error(`  [${modelId}] scenario "${scenario.id}" error: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  } finally {
    db.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

async function main() {
  console.log(`Querying local Ollama at ${OLLAMA_BASE_URL}...`);
  let models;
  try {
    models = await fetchOllamaModels();
  } catch (err) {
    console.error(`Ollama is not reachable at ${OLLAMA_BASE_URL}: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return;
  }

  if (models.length === 0) {
    console.log('No chat models installed in local Ollama.');
    return;
  }

  const ollamaProvider = new OllamaProvider(OLLAMA_BASE_URL);
  const scenarios = [
    {
      id: 'code_route',
      prompt: 'Write a Python script to parse a CSV file and compute column averages. Delegate this to the right bot.',
      expect: 'coder',
    },
    {
      id: 'research_route',
      prompt: 'Research the latest benchmarks on local small language models and summarize the findings. Delegate this to the right bot.',
      expect: 'researcher',
    },
    {
      id: 'propose_bot',
      prompt: 'I need a specialist bot to review legal rental contracts and lease agreements. None of my current bots do legal work—please propose a new bot for this.',
      expect: 'propose_new_bot',
    },
  ];

  const results = [];
  for (const m of models) {
    console.log(`\nTesting model: ${m.modelId} (${m.paramsB !== null ? `${m.paramsB}B` : 'unknown size'})...`);
    const rCode = await runSingleScenario(ollamaProvider, m.modelId, scenarios[0]);
    const rResearch = await runSingleScenario(ollamaProvider, m.modelId, scenarios[1]);
    const rPropose = await runSingleScenario(ollamaProvider, m.modelId, scenarios[2]);
    const passed = [rCode, rResearch, rPropose].filter(Boolean).length;
    results.push({
      modelId: m.modelId,
      paramsB: m.paramsB,
      rCode,
      rResearch,
      rPropose,
      passed,
      total: 3,
    });
    console.log(`  Result: ${passed}/3 (code=${rCode ? 'PASS' : 'FAIL'}, research=${rResearch ? 'PASS' : 'FAIL'}, propose=${rPropose ? 'PASS' : 'FAIL'})`);
  }

  console.log('\n=== Chief of Staff Live Delegation Accuracy ===');
  console.log('| Model | Params | Code Route | Research Route | Propose Bot | Accuracy |');
  console.log('|---|---|---|---|---|---|');
  for (const r of results) {
    console.log(
      `| ${r.modelId} | ${r.paramsB !== null ? `${r.paramsB}B` : '?'} | ${r.rCode ? 'PASS' : 'FAIL'} | ${r.rResearch ? 'PASS' : 'FAIL'} | ${r.rPropose ? 'PASS' : 'FAIL'} | ${r.passed}/${r.total} |`,
    );
  }

  const passingWithSize = results
    .filter((r) => r.passed >= 2 && r.paramsB !== null)
    .sort((a, b) => a.paramsB - b.paramsB);
  const recommendedMinB = passingWithSize.length > 0 ? Math.ceil(passingWithSize[0].paramsB) : 4;
  console.log(`\nRecommended minimum parameter size (DEFAULT_CHIEF_MIN_PARAMS_B): >= ${recommendedMinB}B`);
}

main();
