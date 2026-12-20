import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from '@playwright/test';
import { openDatabase, StorageRepositories } from '../../packages/core/dist/storage/index.js';
import { OllamaProvider } from '../../packages/core/dist/providers/index.js';
import { AuditLog, SecretScrubber } from '../../packages/core/dist/security/index.js';
import { AgentHarness } from '../../packages/core/dist/harness/index.js';
import {
  BuiltinLocalReader,
  CheckpointStore,
  createLocalSuperpowerTools,
  DEFAULT_FIRECRAWL_LOCAL_URL,
  DEFAULT_SEARXNG_URL,
  FirecrawlLocalClient,
  HostFolderSandbox,
  HybridWebReader,
  PlanModeManager,
  RagVault,
  SearxngClient,
  WindowsRecycleBinAdapter,
} from '../../packages/core/dist/capabilities/index.js';
import { DaemonServer } from '../../apps/daemon/dist/server.js';

const thisDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(thisDir, '../..');
const shotsDir = path.join(thisDir, 'shots');
const clipsDir = path.join(thisDir, 'clips');
const electronMainEntry = path.join(repoRoot, 'apps/desktop/dist/main/index.js');

const MODEL_ID = process.env.CAPTURE_MODEL || 'qwen3:1.7b';

const ALLOWED_TEST_CMDS = new Set([
  'node --test',
  'node --test formatTemp.test.mjs',
  'node formatTemp.test.mjs',
]);

function runAllowlistedNodeTest(command, workingFolder, signal) {
  return new Promise((resolve) => {
    const trimmed = command.trim();
    if (!ALLOWED_TEST_CMDS.has(trimmed)) {
      resolve({ exitCode: 1, stdout: '', stderr: `Command not in demo allowlist: ${trimmed}` });
      return;
    }
    const args = trimmed.split(/\s+/).slice(1);
    const child = execFile(
      process.execPath,
      args,
      { cwd: workingFolder, timeout: 15_000, maxBuffer: 1_000_000 },
      (err, stdout, stderr) => {
        const exitCode = err && typeof err.code === 'number' ? err.code : err ? 1 : 0;
        resolve({ exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
    signal?.addEventListener('abort', () => child.kill(), { once: true });
  });
}

class SceneRecorder {
  constructor(page, tmpRoot) {
    this.page = page;
    this.tmpRoot = tmpRoot;
    this.cdp = null;
    this.active = false;
    this.frames = [];
    this.frameDir = '';
    this.clipName = '';
    this.onFrame = this.onFrame.bind(this);
  }
  async init() {
    this.cdp = await this.page.context().newCDPSession(this.page);
    this.cdp.on('Page.screencastFrame', this.onFrame);
  }
  async onFrame(ev) {
    const now = Date.now();
    try {
      await this.cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId });
    } catch {
      return;
    }
    if (!this.active) return;
    const idx = this.frames.length;
    const file = path.join(this.frameDir, `f_${String(idx).padStart(5, '0')}.jpg`);
    fs.writeFileSync(file, Buffer.from(ev.data, 'base64'));
    this.frames.push({ file, ts: now });
  }
  async start(clipName) {
    this.clipName = clipName;
    this.frameDir = path.join(this.tmpRoot, `rec_${clipName}_${Date.now()}`);
    fs.mkdirSync(this.frameDir, { recursive: true });
    this.frames = [];
    this.active = true;
    await this.cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: 92,
      maxWidth: 1280,
      maxHeight: 720,
      everyNthFrame: 1,
    });
  }
  async stop() {
    this.active = false;
    try {
      await this.cdp.send('Page.stopScreencast');
    } catch {
      // ignore
    }
    if (this.frames.length === 0) return null;
    const outPath = path.join(clipsDir, `${this.clipName}.mp4`);
    const listPath = path.join(this.frameDir, 'frames.txt');
    const lines = [];
    for (let i = 0; i < this.frames.length; i += 1) {
      const f = this.frames[i];
      const next = this.frames[i + 1];
      const durSec = next ? Math.max(0.033, Math.min(2.0, (next.ts - f.ts) / 1000)) : 0.5;
      lines.push(`file '${f.file.replace(/\\/g, '/')}'`);
      lines.push(`duration ${durSec.toFixed(4)}`);
    }
    lines.push(`file '${this.frames[this.frames.length - 1].file.replace(/\\/g, '/')}'`);
    fs.writeFileSync(listPath, lines.join('\n'), 'utf8');
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-f', 'concat',
        '-safe', '0',
        '-i', listPath,
        '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:color=#1C1C1E',
        '-r', '30',
        '-c:v', 'libx264',
        '-pix_fmt', 'yuv420p',
        '-crf', '18',
        '-movflags', '+faststart',
        outPath,
      ],
      { stdio: 'ignore' },
    );
    const totalSec = Number(((this.frames[this.frames.length - 1].ts - this.frames[0].ts) / 1000 + 0.5).toFixed(2));
    return { path: outPath, frames: this.frames.length, durationSec: totalSec };
  }
}

async function getMainWindowPage(app) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    for (const p of app.windows()) {
      const u = p.url();
      if (u && !u.includes('view=overlay')) {
        await p.waitForLoadState('domcontentloaded');
        return p;
      }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  const first = await app.firstWindow();
  await first.waitForLoadState('domcontentloaded');
  return first;
}

async function waitForBotReply(page, prevCount, timeoutMs = 240_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const stopBtn = await page.getByTestId('composer-stop-btn').count();
    const botMsgCount = await page.getByTestId('bot-message').count();
    if (botMsgCount > prevCount && stopBtn === 0) {
      await page.waitForTimeout(800);
      return true;
    }
    await page.waitForTimeout(500);
  }
  return false;
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-recap-'));
  const demoProjectDir = path.join(tmpDir, 'demo-nimbus');
  fs.mkdirSync(demoProjectDir, { recursive: true });

  fs.writeFileSync(
    path.join(demoProjectDir, 'formatTemp.mjs'),
    [
      '/**',
      ' * Convert Celsius to Fahrenheit for Nimbus CLI output.',
      ' */',
      'export function celsiusToFahrenheit(c) {',
      '  return c * 2 + 32;',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(demoProjectDir, 'formatTemp.test.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { celsiusToFahrenheit } from './formatTemp.mjs';",
      '',
      "test('converts freezing, room, and boiling temperatures', () => {",
      '  assert.equal(celsiusToFahrenheit(0), 32);',
      '  assert.equal(celsiusToFahrenheit(20), 68);',
      '  assert.equal(celsiusToFahrenheit(100), 212);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  const db = openDatabase({ filename: path.join(tmpDir, 'sanctum.db') });
  const repos = new StorageRepositories(db);
  const auditLog = new AuditLog({
    auditPath: path.join(tmpDir, 'audit.jsonl'),
    headPath: path.join(tmpDir, 'audit_head.json'),
    hmacKey: crypto.randomBytes(32),
  });
  const secretScrubber = new SecretScrubber({ getSecrets: () => [] });
  const folderSandbox = new HostFolderSandbox(repos, { dataDir: tmpDir });
  const checkpointStore = new CheckpointStore(tmpDir);
  const planModeManager = new PlanModeManager(tmpDir);
  const ragVault = new RagVault({ dataDir: tmpDir });
  const recycleBin = new WindowsRecycleBinAdapter();

  const searxngClient = new SearxngClient({
    baseUrl: () => DEFAULT_SEARXNG_URL,
    isOfflineMode: () => false,
  });
  const firecrawlClient = new FirecrawlLocalClient({
    baseUrl: () => DEFAULT_FIRECRAWL_LOCAL_URL,
    isOfflineMode: () => false,
  });
  const builtinReader = new BuiltinLocalReader({ isOfflineMode: () => false });
  const hybridReader = new HybridWebReader({
    firecrawl: firecrawlClient,
    builtin: builtinReader,
  });

  const ollama = new OllamaProvider({ baseUrl: 'http://127.0.0.1:11434' });
  const providers = new Map([['ollama', ollama]]);
  const localTools = createLocalSuperpowerTools({
    repos,
    folderSandbox,
    checkpointStore,
    planModeManager,
    ragVault,
    recycleBin,
  });

  const harness = new AgentHarness({
    db,
    providers,
    auditLog,
    secretScrubber,
    tools: localTools,
    runTimeoutMs: 240_000,
    researchServices: {
      dataDir: tmpDir,
      search: (query, { limit, signal }) => searxngClient.search(query, { limit, signal }),
      read: (url, { signal }) => hybridReader.scrape(url, { signal }),
    },
    codingServices: {
      runCommand: runAllowlistedNodeTest,
    },
    checkpointStore,
    folderSandbox,
  });

  harness.createBot({
    name: 'Sage',
    roleId: 'assistant',
    job: 'Personal assistant and thinking partner',
    instructions: 'Be warm, concise, and helpful.',
    providerId: 'ollama',
    modelId: MODEL_ID,
    accent: 'emerald',
    avatar: 'cat-sleeping',
  });
  const forge = harness.createBot({
    name: 'Forge',
    roleId: 'coding_buddy',
    job: 'Pair programmer and code reviewer inside your working folder',
    instructions: 'Fix bugs cleanly with minimal diffs and verify with node --test.',
    providerId: 'ollama',
    modelId: MODEL_ID,
    accent: 'cobalt',
    avatar: 'golden-retriever',
    workingFolderPath: demoProjectDir,
    autonomyLevel: 'ask_first',
  });
  for (const cmd of ALLOWED_TEST_CMDS) {
    repos.commandAllowlist.add(forge.id, cmd);
  }
  harness.createBot({
    name: 'Dawn',
    roleId: 'inbox_helper',
    job: 'Reads overnight mail, drafts replies in your voice, puts the three that need you on top',
    instructions: 'Triage mail and draft concise replies.',
    providerId: 'ollama',
    modelId: MODEL_ID,
    accent: 'terracotta',
    avatar: 'cat-playing',
  });
  const scout = harness.createBot({
    name: 'Scout',
    roleId: 'researcher',
    job: 'Deep research with cited, verifiable reports',
    instructions: 'Produce clear, concise reports with numbered citations to read sources.',
    providerId: 'ollama',
    modelId: MODEL_ID,
    accent: 'violet',
    avatar: 'koala',
  });

  const daemon = new DaemonServer({ harness, dataDir: tmpDir });
  const addr = await daemon.start();
  const t0 = Date.now();
  const log = (m) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);

  let electronApp = null;
  try {
    electronApp = await electron.launch({
      args: [electronMainEntry],
      env: {
        ...process.env,
        SANCTUM_TEST_MODE: '1',
        SANCTUM_DAEMON_URL: addr.httpUrl,
        SANCTUM_DAEMON_PIPE: addr.pipePath,
        SANCTUM_DAEMON_TOKEN: addr.bearerToken,
        SANCTUM_USER_DATA_DIR: path.join(tmpDir, 'electron-userdata'),
      },
    });
    const page = await getMainWindowPage(electronApp);
    await electronApp.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('view=overlay'));
      if (win) {
        win.setContentSize(1280, 720);
        win.center();
      }
    });
    await page.waitForTimeout(800);
    const currentTheme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    if (currentTheme !== 'dark') {
      await page.getByTestId('theme-toggle').click();
      await page.waitForTimeout(400);
    }

    const recorder = new SceneRecorder(page, tmpDir);
    await recorder.init();

    // FORGE
    log('forge_start');
    await page.getByTestId(`contact-row-${forge.id}`).click();
    await page.waitForTimeout(500);
    await recorder.start('03-forge');
    await page.getByTestId('composer-input').click();
    await page.keyboard.type('Fix the Celsius to Fahrenheit formula bug in formatTemp.mjs and run node --test', { delay: 16 });
    await page.waitForTimeout(300);
    await page.getByTestId('composer-send-btn').click();

    await page.getByTestId('approval-approve-btn').waitFor({ state: 'visible', timeout: 150_000 });
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="chat-stream"]');
      if (el) el.scrollTop = el.scrollHeight;
    });
    await page.waitForTimeout(1400);
    await page.screenshot({ path: path.join(shotsDir, '04-forge-approval-diff.png') });
    log('forge_approval_captured');

    await page.getByTestId('approval-approve-btn').click();
    const forgeOk = await waitForBotReply(page, 0, 150_000);
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="chat-stream"]');
      if (el) el.scrollTop = el.scrollHeight;
    });
    await page.waitForTimeout(1400);
    await page.screenshot({ path: path.join(shotsDir, '05-forge-approved-test-pass.png') });
    const cForge = await recorder.stop();
    log(`forge_done ok=${forgeOk} clip=${cForge?.durationSec}s`);

    // SCOUT
    log('scout_start');
    await page.getByTestId(`contact-row-${scout.id}`).click();
    await page.waitForTimeout(500);
    await recorder.start('05-scout');
    const quickBtn = page.getByTestId('research-depth-quick');
    if (await quickBtn.isVisible().catch(() => false)) {
      await quickBtn.click();
      await page.waitForTimeout(250);
    }
    await page.getByTestId('composer-input').click();
    await page.keyboard.type('Compare SQLite WAL mode vs rollback journal for desktop apps.', { delay: 16 });
    await page.waitForTimeout(300);
    await page.getByTestId('composer-send-btn').click();
    const scoutOk = await waitForBotReply(page, 0, 300_000);
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="chat-stream"]');
      if (el) el.scrollTop = el.scrollHeight;
    });
    await page.waitForTimeout(1400);
    await page.screenshot({ path: path.join(shotsDir, '07-scout-cited-report.png') });
    const cScout = await recorder.stop();
    log(`scout_done ok=${scoutOk} clip=${cScout?.durationSec}s`);
  } finally {
    if (electronApp) await electronApp.close();
    await daemon.stop();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
