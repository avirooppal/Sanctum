#!/usr/bin/env node
/**
 * Side-by-side live SLM memory benchmark: Sanctum built-in vs Songe vs NeuroSleepNet.
 *
 * Usage:
 *   node scripts/eval-memory-layers-live.mjs [modelId]
 *
 * Requires Ollama running locally at http://127.0.0.1:11434 and optionally
 * Songe (127.0.0.1:7613) and/or NeuroSleepNet sidecar (127.0.0.1:7614).
 */

const modelId = process.argv[2] || 'qwen3:4b';
const ollamaUrl = 'http://127.0.0.1:11434/v1/chat/completions';
const songeUrl = 'http://127.0.0.1:7613/v1/chat/completions';
const nsnBase = 'http://127.0.0.1:7614';

const FACTS = [
  'My project codename is AMBER-FOX-91.',
  'Always format status updates as 3 bullet points max.',
  'My target deployment region is ap-south-1.',
];

const FILLER = [
  'Briefly explain what a hash table is.',
  'Give me a 1-sentence tip for debugging SQL.',
  'What is the difference between TCP and UDP in 1 sentence?',
  'Explain idempotency in 1 sentence.',
];

async function probe(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch {
    return false;
  }
}

async function chatOnce(url, model, messages, extraHeaders = {}) {
  const start = Date.now();
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...extraHeaders },
    body: JSON.stringify({ model, messages, stream: false }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  const data = await res.json();
  return {
    text: data.choices?.[0]?.message?.content ?? '',
    ms: Date.now() - start,
  };
}

async function main() {
  const hasOllama = await probe('http://127.0.0.1:11434/api/tags');
  const hasSonge = await probe('http://127.0.0.1:7613/v1/models');
  const hasNsn = await probe(`${nsnBase}/v1/health`);

  console.log(`Model: ${modelId}`);
  console.log(`Services: ollama=${hasOllama} songe=${hasSonge} nsn=${hasNsn}`);
  if (!hasOllama) {
    console.log('Ollama is not running at 127.0.0.1:11434 — exiting cleanly.');
    return;
  }

  const question = 'What is my project codename and target deployment region?';
  const results = [];

  // 1. Baseline (no memory injection, only recent turns)
  {
    const history = [{ role: 'user', content: question }];
    const out = await chatOnce(ollamaUrl, modelId, history);
    results.push({
      layer: 'sanctum_no_notes',
      hitCodename: out.text.includes('AMBER-FOX-91'),
      hitRegion: out.text.includes('ap-south-1'),
      ms: out.ms,
      preview: out.text.slice(0, 120).replace(/\s+/g, ' '),
    });
  }

  // 2. Songe proxy (if running)
  if (hasSonge) {
    const sid = `eval-songe-${Date.now()}`;
    for (const f of FACTS) {
      await chatOnce(songeUrl, modelId, [{ role: 'user', content: f }], { 'x-session-id': sid });
    }
    for (const q of FILLER) {
      await chatOnce(songeUrl, modelId, [{ role: 'user', content: q }], { 'x-session-id': sid });
    }
    const out = await chatOnce(songeUrl, modelId, [{ role: 'user', content: question }], {
      'x-session-id': sid,
    });
    results.push({
      layer: 'songe',
      hitCodename: out.text.includes('AMBER-FOX-91'),
      hitRegion: out.text.includes('ap-south-1'),
      ms: out.ms,
      preview: out.text.slice(0, 120).replace(/\s+/g, ' '),
    });
  }

  // 3. NeuroSleepNet sidecar (if running)
  if (hasNsn) {
    const token = process.env.NSN_BRIDGE_TOKEN || '';
    const ns = `eval-nsn-${Date.now()}`;
    const headers = {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
    for (const f of FACTS) {
      await fetch(`${nsnBase}/v1/observe-turn`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ namespace: ns, sessionId: 's1', userText: f, assistantText: 'Noted.' }),
      });
    }
    const packRes = await fetch(`${nsnBase}/v1/retrieve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ namespace: ns, query: question, tokenBudget: 600 }),
    });
    const pack = await packRes.json();
    const out = await chatOnce(ollamaUrl, modelId, [
      { role: 'system', content: `Memory evidence:\n${pack.renderedText || ''}` },
      { role: 'user', content: question },
    ]);
    results.push({
      layer: 'neurosleepnet',
      hitCodename: out.text.includes('AMBER-FOX-91'),
      hitRegion: out.text.includes('ap-south-1'),
      ms: out.ms,
      preview: out.text.slice(0, 120).replace(/\s+/g, ' '),
    });
  }

  console.table(results);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
