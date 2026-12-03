/**
 * Optional live Ollama smoke test (`npm run test:live-ollama`).
 * Runs a 2-step tool call against local `qwen3:4b` on `http://127.0.0.1:11434`.
 * Cleanly skips with exit code 0 when Ollama or `qwen3:4b` is absent.
 */

const BASE_URL = 'http://127.0.0.1:11434';
const TARGET_MODEL = process.env.OLLAMA_TEST_MODEL ?? 'qwen3:4b';

async function main() {
  let tagsRes;
  try {
    tagsRes = await fetch(`${BASE_URL}/api/tags`, { signal: AbortSignal.timeout(2000) });
  } catch {
    console.log(`[test:live-ollama] Ollama not reachable at ${BASE_URL}; skipping cleanly.`);
    process.exit(0);
  }

  if (!tagsRes.ok) {
    console.log(`[test:live-ollama] Ollama returned HTTP ${tagsRes.status}; skipping cleanly.`);
    process.exit(0);
  }

  const tags = await tagsRes.json();
  const models = (tags.models ?? []).map((m) => m.name ?? m.model);
  if (!models.includes(TARGET_MODEL)) {
    console.log(
      `[test:live-ollama] Model "${TARGET_MODEL}" not installed locally (found: ${models.join(', ') || 'none'}); skipping cleanly.`,
    );
    process.exit(0);
  }

  console.log(`[test:live-ollama] Running 2-step tool call smoke test with ${TARGET_MODEL}...`);
  const tools = [
    {
      type: 'function',
      function: {
        name: 'get_price',
        description: 'Look up the current price of an item by SKU.',
        parameters: {
          type: 'object',
          properties: { sku: { type: 'string' } },
          required: ['sku'],
        },
      },
    },
  ];

  const messages = [
    { role: 'user', content: 'Call get_price with sku "SKU-42" and report the price.' },
  ];

  // Step 1: expect tool call
  const step1Res = await fetch(`${BASE_URL}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: TARGET_MODEL, messages, tools, stream: false }),
  });
  if (!step1Res.ok) {
    throw new Error(`Step 1 failed with HTTP ${step1Res.status}`);
  }
  const step1 = await step1Res.json();
  const calls = step1.message?.tool_calls ?? [];
  if (calls.length === 0) {
    throw new Error(`Expected tool call in step 1, got: ${JSON.stringify(step1.message)}`);
  }

  messages.push(step1.message);
  messages.push({ role: 'tool', content: JSON.stringify({ sku: 'SKU-42', priceUsd: 19.99 }) });

  // Step 2: expect final answer mentioning 19.99
  const step2Res = await fetch(`${BASE_URL}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: TARGET_MODEL, messages, tools, stream: false }),
  });
  if (!step2Res.ok) {
    throw new Error(`Step 2 failed with HTTP ${step2Res.status}`);
  }
  const step2 = await step2Res.json();
  const finalText = step2.message?.content ?? '';
  if (!finalText.includes('19.99')) {
    throw new Error(`Expected final answer to mention 19.99, got: ${finalText}`);
  }

  console.log(`[test:live-ollama] PASS: ${finalText.trim().slice(0, 120)}`);
}

main().catch((err) => {
  console.error('[test:live-ollama] FAILED:', err);
  process.exit(1);
});
