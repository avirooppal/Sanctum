import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BuiltinLocalReader,
  FirecrawlLocalClient,
  HostFolderSandbox,
  HybridWebReader,
  SearxngClient,
} from '../packages/core/dist/capabilities/index.js';
import { CompanionManager, DockerWslRuntime } from '../packages/core/dist/computer/index.js';
import { openDatabase, StorageRepositories } from '../packages/core/dist/storage/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

async function main() {
  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-live-verify-'));
  let runtime = null;
  let startedTempSearxng = false;
  const botId = 'verify-live-bot';

  try {
    console.log('=== Sanctum T-20 Live Tools Verification ===');
    const companions = new CompanionManager({ dataDir: tempDataDir, repoRoot });

    // 1. Ensure Docker Engine is up
    console.log('\n[1/5] Ensuring Docker Engine is running...');
    const dockerRes = await companions.ensureDockerEngine();
    if (!dockerRes.ok) {
      throw new Error(`Docker Engine unavailable: ${dockerRes.detail}`);
    }
    console.log(`  OK: ${dockerRes.detail}`);

    // 2. Start SearXNG on 127.0.0.1:8080 and run a real web_search
    console.log('\n[2/5] Starting sanctum-searxng on 127.0.0.1:8080 and running web_search...');
    const preStatuses = await companions.getStatuses();
    const wasSearxRunning = preStatuses.find((c) => c.name === 'searxng')?.status === 'running';
    const searxStatus = await companions.startCompanion('searxng');
    if (searxStatus.status !== 'running') {
      throw new Error(`SearXNG failed to start: ${searxStatus.detail}`);
    }
    if (!wasSearxRunning) {
      startedTempSearxng = true;
    }
    const searxClient = new SearxngClient({
      baseUrl: companions.getSearxngUrl(),
      isOfflineMode: () => false,
    });
    const searchResults = await searxClient.search('example domain', { limit: 3 });
    if (searchResults.length === 0) {
      throw new Error('SearXNG returned 0 search results for "example domain".');
    }
    console.log(
      `  OK: SearXNG returned ${searchResults.length} results (top: "${searchResults[0].title}" -> ${searchResults[0].url})`,
    );

    // 3. Run web_read on https://example.com (prefers Firecrawl Local if healthy, else BuiltinLocalReader)
    console.log('\n[3/5] Running web_read on https://example.com...');
    const firecrawlClient = new FirecrawlLocalClient({
      baseUrl: companions.getFirecrawlUrl(),
      isOfflineMode: () => false,
      bearerToken: () => companions.getFirecrawlToken(),
    });
    const builtinReader = new BuiltinLocalReader({
      isOfflineMode: () => false,
    });
    const hybridReader = new HybridWebReader({
      firecrawl: firecrawlClient,
      builtin: builtinReader,
    });
    const page = await hybridReader.scrape('https://example.com');
    if (!page.markdown.includes('Example Domain') && page.title !== 'Example Domain') {
      throw new Error(`web_read did not return "Example Domain": ${JSON.stringify(page).slice(0, 300)}`);
    }
    console.log(
      `  OK: web_read succeeded via backend="${page.backend}" (title="${page.title ?? ''}", bytes=${Buffer.byteLength(page.markdown, 'utf8')})`,
    );

    // 4. Build/start sanctum-bot:latest, run python3 -c "print('hello world')", and verify noVNC HTTP 200
    console.log('\n[4/5] Building/starting sanctum-bot:latest, running sandbox_run, and checking noVNC...');
    const imgStatus = await companions.startCompanion('bot_image');
    if (imgStatus.status !== 'running') {
      throw new Error(`Bot image build failed: ${imgStatus.detail}`);
    }
    console.log(`  OK: ${imgStatus.detail}`);

    runtime = new DockerWslRuntime({
      image: 'sanctum-bot:latest',
      readinessTimeoutMs: 30_000,
    });
    const session = await runtime.ensureRunning(botId);
    if (!session.novncUrl || !session.novncUrl.startsWith('http://127.0.0.1:')) {
      throw new Error(`Expected loopback novncUrl in ComputerSession, got: ${session.novncUrl}`);
    }

    const execRes = await runtime.execCommand(botId, `python3 -c "print('hello world')"`, 15_000);
    if (!execRes.ok || execRes.stdout.trim() !== 'hello world') {
      throw new Error(`sandbox_run failed: ${JSON.stringify(execRes)}`);
    }
    console.log(`  OK: sandbox_run stdout="${execRes.stdout.trim()}" (exitCode=${execRes.exitCode})`);

    const novncRes = await fetch(session.novncUrl);
    if (novncRes.status !== 200) {
      throw new Error(`noVNC URL ${session.novncUrl} returned HTTP ${novncRes.status}`);
    }
    console.log(`  OK: noVNC HTTP ${novncRes.status} at ${session.novncUrl}`);

    // 5. Verify path de-doubling under temp Desktop grant and clean up
    console.log('\n[5/5] Verifying path de-doubling (desktop/dogs/dogs.py)...');
    const tempDesktop = path.join(tempDataDir, 'Desktop');
    fs.mkdirSync(tempDesktop, { recursive: true });
    const db = openDatabase({ filename: ':memory:' });
    try {
      const repos = new StorageRepositories(db);
      const bot = repos.bots.create({
        name: 'VerifyBot',
        job: 'Verify',
        instructions: 'Test',
        providerId: 'mock',
        modelId: 'mock-local',
      });
      repos.folders.add(bot.id, tempDesktop);
      const sandbox = new HostFolderSandbox(repos);
      const resolved = sandbox.resolveWritableFilePath(bot.id, 'desktop/dogs/dogs.py');
      const expected = path.join(fs.realpathSync(tempDesktop), 'dogs', 'dogs.py');
      if (resolved !== expected) {
        throw new Error(`Path de-doubling mismatch: got "${resolved}", expected "${expected}"`);
      }
      console.log(`  OK: "desktop/dogs/dogs.py" -> "${resolved}"`);
    } finally {
      db.close();
    }

    console.log('\n=== ALL LIVE TOOL CHECKS PASSED ===');
  } finally {
    if (runtime) {
      await runtime.stop(botId).catch(() => undefined);
      runtime.dispose();
    }
    if (startedTempSearxng) {
      try {
        execFileSync('docker', ['rm', '-f', 'sanctum-searxng'], { stdio: 'ignore' });
      } catch {
        // ignore cleanup error
      }
    }
    try {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

main().catch((err) => {
  console.error('\nLIVE TOOL VERIFICATION FAILED:', err);
  process.exit(1);
});
