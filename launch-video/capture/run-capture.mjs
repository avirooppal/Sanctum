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
  DEFAULT_SEARXNG_URL,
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

fs.mkdirSync(shotsDir, { recursive: true });
fs.mkdirSync(clipsDir, { recursive: true });

const MODEL_ID = process.env.CAPTURE_MODEL || 'qwen3:1.7b';

const DEMO_EMAILS = [
  {
    id: 'demo-msg-1',
    threadId: 'demo-thr-1',
    from: 'Maya Chen <maya.chen@northstar-design.example>',
    to: 'jordan@nimbus-cli.example',
    subject: 'Thursday design review — confirm 2pm?',
    date: new Date(Date.now() - 2 * 3600_000).toISOString(),
    snippet: 'Hey Jordan, can you confirm 2pm Thursday for the Nimbus CLI color tokens review?',
    body: 'Hey Jordan,\n\nQuick check — does Thursday at 2:00 PM still work to walk through the Nimbus CLI dark-mode tokens? If not, Friday morning works on my end.\n\nBest,\nMaya',
  },
  {
    id: 'demo-msg-2',
    threadId: 'demo-thr-2',
    from: 'Alex Rivera <alex.rivera@oakwood-labs.example>',
    to: 'jordan@nimbus-cli.example',
    subject: 'Rate limit question before beta',
    date: new Date(Date.now() - 5 * 3600_000).toISOString(),
    snippet: 'Before we open beta invites, what per-minute rate limit should we set on the weather endpoint?',
    body: 'Hi Jordan,\n\nBefore we send out the beta invites next week, what per-minute rate limit should we configure on /v1/forecast? Thinking 60 req/min per key.\n\nThanks,\nAlex',
  },
  {
    id: 'demo-msg-3',
    threadId: 'demo-thr-3',
    from: 'CloudHost Billing <billing@cloudhost.example>',
    to: 'jordan@nimbus-cli.example',
    subject: 'Invoice #4092 — $18.00 paid',
    date: new Date(Date.now() - 9 * 3600_000).toISOString(),
    snippet: 'Your monthly hosting invoice for $18.00 has been paid automatically.',
    body: 'Hello Jordan,\n\nThis is a receipt for Invoice #4092 ($18.00). No action is required.\n\nCloudHost Billing',
  },
  {
    id: 'demo-msg-4',
    threadId: 'demo-thr-4',
    from: 'Terminal Weekly <digest@terminalweekly.example>',
    to: 'jordan@nimbus-cli.example',
    subject: 'Issue #114: Fast CLI animations and ANSI color palettes',
    date: new Date(Date.now() - 12 * 3600_000).toISOString(),
    snippet: 'This week: tips for readable terminal tables, progress bars, and zero-dependency parsers.',
    body: 'Welcome to Terminal Weekly #114! Top links this week: readable tables, ANSI palettes, and tiny CLI binaries. Unsubscribe anytime.',
  },
];

function createDemoMailSource() {
  let draftCounter = 0;
  return {
    userEmail: 'jordan@nimbus-cli.example',
    async listUnread({ limit }) {
      return DEMO_EMAILS.slice(0, limit);
    },
    async readMessage(messageId) {
      const found = DEMO_EMAILS.find((m) => m.id === messageId);
      if (!found) throw new Error(`Demo email not found: ${messageId}`);
      return found;
    },
    async createDraft({ to, subject }) {
      draftCounter += 1;
      return { draftId: `demo-draft-${draftCounter}-${to.slice(0, 8)}-${subject.slice(0, 8)}` };
    },
  };
}

function runAllowlistedNodeTest(command, workingFolder, signal) {
  return new Promise((resolve) => {
    const trimmed = command.trim();
    if (trimmed !== 'node --test' && trimmed !== 'node --test formatTemp.test.mjs') {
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
    // Repeat last frame per ffmpeg concat demuxer requirement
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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-launch-demo-'));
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
  const builtinReader = new BuiltinLocalReader({ isOfflineMode: () => false });
  const hybridReader = new HybridWebReader({
    firecrawl: {
      probeHealth: async () => ({ available: false, reason: 'demo uses builtin local reader' }),
      scrape: async () => {
        throw new Error('firecrawl not running');
      },
      crawl: async () => {
        throw new Error('firecrawl not running');
      },
    },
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
    resolveMailSource: () => createDemoMailSource(),
    codingServices: {
      runCommand: runAllowlistedNodeTest,
    },
    checkpointStore,
    folderSandbox,
  });

  const sage = harness.createBot({
    name: 'Sage',
    roleId: 'assistant',
    job: 'Personal assistant and thinking partner',
    instructions: 'Be warm, concise, and helpful. When the user asks you to remember something, call save_memory immediately and confirm what you saved.',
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
  repos.commandAllowlist.add(forge.id, 'node --test');
  repos.commandAllowlist.add(forge.id, 'node --test formatTemp.test.mjs');

  const dawn = harness.createBot({
    name: 'Dawn',
    roleId: 'inbox_helper',
    job: 'Reads overnight mail, drafts replies in your voice, puts the three that need you on top',
    instructions: 'Triage mail and draft concise, warm replies. Never send without approval.',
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

  const report = {
    model: MODEL_ID,
    startedAt: new Date().toISOString(),
    timeline: [],
    shots: [],
    clips: [],
    notes: [],
    errors: [],
  };
  const startMs = Date.now();
  const mark = (name, detail = '') => {
    const tSec = Number(((Date.now() - startMs) / 1000).toFixed(2));
    report.timeline.push({ tSec, name, detail });
    console.log(`[+${tSec}s] ${name}${detail ? ` — ${detail}` : ''}`);
  };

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
    await page.waitForTimeout(1000);

    // Switch to Dark mode
    const currentTheme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    if (currentTheme !== 'dark') {
      await page.getByTestId('theme-toggle').click();
      await page.waitForTimeout(500);
    }

    const recorder = new SceneRecorder(page, tmpDir);
    await recorder.init();

    // ------------------------------------------------------------------
    // SCENE 1: Bot Picker
    // ------------------------------------------------------------------
    mark('scene1_bot_picker_start');
    await recorder.start('01-bot-picker');
    await page.waitForTimeout(500);
    await page.getByTestId('new-bot-btn').click();
    await page.getByTestId('role-picker').waitFor({ state: 'visible', timeout: 10_000 });
    await page.waitForTimeout(1800);
    const shot1 = path.join(shotsDir, '01-bot-picker.png');
    await page.screenshot({ path: shot1 });
    report.shots.push({ id: '01-bot-picker', path: shot1, ok: true });
    const clip1 = await recorder.stop();
    if (clip1) report.clips.push({ id: '01-bot-picker', ...clip1 });
    mark('scene1_bot_picker_end');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(600);

    // ------------------------------------------------------------------
    // SCENE 2: Sage chatting & remembering
    // ------------------------------------------------------------------
    mark('scene2_sage_start');
    await page.getByTestId(`contact-row-${sage.id}`).click();
    await page.waitForTimeout(600);
    await recorder.start('02-sage');

    const sagePrompt1 = "Hi Sage! Remember that I'm building a weather CLI called Nimbus and I prefer 9am standups.";
    await page.getByTestId('composer-input').click();
    await page.keyboard.type(sagePrompt1, { delay: 18 });
    await page.waitForTimeout(300);
    await page.getByTestId('composer-send-btn').click();
    const sageOk1 = await waitForBotReply(page, 0, 120_000);
    mark('scene2_sage_turn1_done', `ok=${sageOk1}`);

    const sagePrompt2 = "What's my project called and when do I prefer standups?";
    const countBefore2 = await page.getByTestId('bot-message').count();
    await page.getByTestId('composer-input').click();
    await page.keyboard.type(sagePrompt2, { delay: 18 });
    await page.waitForTimeout(300);
    await page.getByTestId('composer-send-btn').click();
    const sageOk2 = await waitForBotReply(page, countBefore2, 120_000);
    await page.waitForTimeout(1000);
    const shot2 = path.join(shotsDir, '02-sage-chat-memory.png');
    await page.screenshot({ path: shot2 });
    report.shots.push({ id: '02-sage-chat-memory', path: shot2, ok: sageOk1 && sageOk2 });

    const memories = repos.memories.listByBot(sage.id);
    report.notes.push(`Sage saved memories count: ${memories.length}`);
    await page.getByTestId('chat-header-pill').click();
    await page.waitForTimeout(600);
    const memBtn = page.getByRole('button', { name: /Memory/i }).first();
    if (await memBtn.isVisible().catch(() => false)) {
      await memBtn.click();
      await page.waitForTimeout(1000);
      const shot3 = path.join(shotsDir, '03-sage-memory-panel.png');
      await page.screenshot({ path: shot3 });
      report.shots.push({ id: '03-sage-memory-panel', path: shot3, ok: true });
    }
    const clip2 = await recorder.stop();
    if (clip2) report.clips.push({ id: '02-sage', ...clip2 });
    mark('scene2_sage_end', `ok=${sageOk2}`);
    await page.getByTestId('chat-header-pill').click();
    await page.waitForTimeout(500);

    // ------------------------------------------------------------------
    // SCENE 3: Forge showing diff, approval, and passing test
    // ------------------------------------------------------------------
    mark('scene3_forge_start');
    await page.getByTestId(`contact-row-${forge.id}`).click();
    await page.waitForTimeout(600);
    await recorder.start('03-forge');

    const forgePrompt = 'Fix the Celsius to Fahrenheit formula bug in formatTemp.mjs and run node --test';
    await page.getByTestId('composer-input').click();
    await page.keyboard.type(forgePrompt, { delay: 18 });
    await page.waitForTimeout(300);
    await page.getByTestId('composer-send-btn').click();

    let approvalAppeared = false;
    try {
      await page.getByTestId('approval-approve-btn').waitFor({ state: 'visible', timeout: 150_000 });
      approvalAppeared = true;
    } catch {
      report.errors.push('Forge approval card did not appear within 150s');
    }

    if (approvalAppeared) {
      await page.evaluate(() => {
        const el = document.querySelector('[data-testid="chat-stream"]');
        if (el) el.scrollTop = el.scrollHeight;
      });
      await page.waitForTimeout(1500);
      const shot4 = path.join(shotsDir, '04-forge-approval-diff.png');
      await page.screenshot({ path: shot4 });
      report.shots.push({ id: '04-forge-approval-diff', path: shot4, ok: true });
      mark('scene3_forge_approval_visible');

      await page.getByTestId('approval-approve-btn').click();
      mark('scene3_forge_clicked_approve');

      const forgeDone = await waitForBotReply(page, 0, 150_000);
      await page.evaluate(() => {
        const el = document.querySelector('[data-testid="chat-stream"]');
        if (el) el.scrollTop = el.scrollHeight;
      });
      await page.waitForTimeout(1500);
      const shot5 = path.join(shotsDir, '05-forge-approved-test-pass.png');
      await page.screenshot({ path: shot5 });
      report.shots.push({ id: '05-forge-approved-test-pass', path: shot5, ok: forgeDone });
      mark('scene3_forge_end', `ok=${forgeDone}`);
    } else {
      const shotFail = path.join(shotsDir, '04-forge-state.png');
      await page.screenshot({ path: shotFail });
      report.shots.push({ id: '04-forge-state', path: shotFail, ok: false });
    }
    const clip3 = await recorder.stop();
    if (clip3) report.clips.push({ id: '03-forge', ...clip3 });

    // ------------------------------------------------------------------
    // SCENE 4: Dawn drafting a reply
    // ------------------------------------------------------------------
    mark('scene4_dawn_start');
    await page.getByTestId(`contact-row-${dawn.id}`).click();
    await page.waitForTimeout(600);
    await recorder.start('04-dawn');

    const dawnPrompt = 'Check my morning inbox and draft replies for anything that needs me.';
    await page.getByTestId('composer-input').click();
    await page.keyboard.type(dawnPrompt, { delay: 18 });
    await page.waitForTimeout(300);
    await page.getByTestId('composer-send-btn').click();
    const dawnDone = await waitForBotReply(page, 0, 240_000);
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="chat-stream"]');
      if (el) el.scrollTop = el.scrollHeight;
    });
    await page.waitForTimeout(1500);
    const shot6 = path.join(shotsDir, '06-dawn-inbox-draft.png');
    await page.screenshot({ path: shot6 });
    report.shots.push({ id: '06-dawn-inbox-draft', path: shot6, ok: dawnDone });
    const clip4 = await recorder.stop();
    if (clip4) report.clips.push({ id: '04-dawn', ...clip4 });
    mark('scene4_dawn_end', `ok=${dawnDone}`);

    // ------------------------------------------------------------------
    // SCENE 5: Scout giving a cited report
    // ------------------------------------------------------------------
    mark('scene5_scout_start');
    await page.getByTestId(`contact-row-${scout.id}`).click();
    await page.waitForTimeout(600);
    await recorder.start('05-scout');

    const quickBtn = page.getByTestId('research-depth-quick');
    if (await quickBtn.isVisible().catch(() => false)) {
      await quickBtn.click();
      await page.waitForTimeout(300);
    }

    const scoutPrompt = 'Compare SQLite WAL mode vs rollback journal for desktop apps.';
    await page.getByTestId('composer-input').click();
    await page.keyboard.type(scoutPrompt, { delay: 18 });
    await page.waitForTimeout(300);
    await page.getByTestId('composer-send-btn').click();
    const scoutDone = await waitForBotReply(page, 0, 300_000);
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="chat-stream"]');
      if (el) el.scrollTop = el.scrollHeight;
    });
    await page.waitForTimeout(1500);
    const shot7 = path.join(shotsDir, '07-scout-cited-report.png');
    await page.screenshot({ path: shot7 });
    report.shots.push({ id: '07-scout-cited-report', path: shot7, ok: scoutDone });
    const clip5 = await recorder.stop();
    if (clip5) report.clips.push({ id: '05-scout', ...clip5 });
    mark('scene5_scout_end', `ok=${scoutDone}`);
  } catch (err) {
    report.errors.push(err instanceof Error ? `${err.message}\n${err.stack}` : String(err));
    console.error('CAPTURE ERROR:', err);
  } finally {
    if (electronApp) {
      await electronApp.close();
    }
    await daemon.stop();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(thisDir, 'capture-report.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log('CAPTURE COMPLETE:', JSON.stringify({ shots: report.shots.length, clips: report.clips.length, errors: report.errors }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
