/* global document, HTMLElement */
import { spawn } from 'node:child_process';
import http from 'node:http';
import { chromium } from 'playwright-core';

const BRIDGE_PORT = Number(process.env.BRIDGE_PORT || 9223);
const CHROMIUM_PATH = process.env.CHROMIUM_PATH || '/usr/bin/chromium';
const USER_DATA_DIR = `${process.env.HOME || '/home/bot'}/.chromium-profile`;
const PROXY_SERVER = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';
const MAX_EXEC_COMMAND_CHARS = 8192;
const DEFAULT_EXEC_TIMEOUT_MS = 15_000;
const MAX_EXEC_TIMEOUT_MS = 60_000;
const MAX_EXEC_OUTPUT_BYTES = 16 * 1024;

let contextPromise = null;
let activePage = null;

async function getPage() {
  if (activePage && !activePage.isClosed()) {
    return activePage;
  }

  if (!contextPromise) {
    const launchOptions = {
      executablePath: CHROMIUM_PATH,
      headless: false,
      args: [
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-background-networking',
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1280,800',
      ],
    };

    if (PROXY_SERVER) {
      launchOptions.proxy = {
        server: PROXY_SERVER,
        bypass: process.env.NO_PROXY || 'localhost,127.0.0.1',
      };
    }

    contextPromise = chromium.launchPersistentContext(USER_DATA_DIR, launchOptions);
  }

  const context = await contextPromise;
  const pages = context.pages();
  activePage = pages[0] || (await context.newPage());
  return activePage;
}

async function detectLoginGate(page) {
  return page.evaluate(() => {
    const captchaFrame = document.querySelector(
      'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], .g-recaptcha, .h-captcha',
    );
    if (captchaFrame) {
      return { detected: true, reason: 'CAPTCHA challenge detected on page.' };
    }
    const passwordInput = document.querySelector('input[type="password"]');
    if (passwordInput) {
      return { detected: true, reason: 'Sign-in password field detected on page.' };
    }
    return { detected: false, reason: undefined };
  });
}

async function executeAction(action) {
  const page = await getPage();

  switch (action.type) {
    case 'navigate': {
      await page.goto(action.url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      const [title, domSnapshot, gate] = await Promise.all([
        page.title(),
        page.content(),
        detectLoginGate(page),
      ]);
      return {
        ok: true,
        url: page.url(),
        title,
        domSnapshot,
        loginGateDetected: gate.detected,
        loginGateReason: gate.reason,
      };
    }

    case 'click': {
      await page.click(action.selector, { timeout: 10_000 });
      const [title, domSnapshot] = await Promise.all([page.title(), page.content()]);
      return { ok: true, url: page.url(), title, domSnapshot };
    }

    case 'type': {
      await page.fill(action.selector, action.text, { timeout: 10_000 });
      const [title, domSnapshot] = await Promise.all([page.title(), page.content()]);
      return { ok: true, url: page.url(), title, domSnapshot };
    }

    case 'fill_secret': {
      const value = typeof action.resolvedValue === 'string' ? action.resolvedValue : '';
      await page.fill(action.selector, value, { timeout: 10_000 });
      await page.evaluate((sel) => {
        for (const el of document.querySelectorAll(sel)) {
          if (el instanceof HTMLElement) {
            el.dataset.sanctumSecretFilled = 'true';
          }
        }
      }, action.selector);
      const title = await page.title();
      return { ok: true, url: page.url(), title };
    }

    case 'snapshot_dom': {
      const [title, domSnapshot, gate] = await Promise.all([
        page.title(),
        page.content(),
        detectLoginGate(page),
      ]);
      return {
        ok: true,
        url: page.url(),
        title,
        domSnapshot,
        loginGateDetected: gate.detected,
        loginGateReason: gate.reason,
      };
    }

    case 'screenshot': {
      const selectors = [
        'input[type="password"]',
        '[data-sanctum-secret-filled="true"]',
        ...(Array.isArray(action.maskSelectors) ? action.maskSelectors : []),
      ];
      await page.evaluate((maskList) => {
        for (const sel of maskList) {
          for (const el of document.querySelectorAll(sel)) {
            if (el instanceof HTMLElement) {
              el.dataset.sanctumPrevFilter = el.style.filter;
              el.dataset.sanctumPrevBg = el.style.backgroundColor;
              el.dataset.sanctumPrevColor = el.style.color;
              el.style.backgroundColor = '#000000';
              el.style.color = '#000000';
              el.style.filter = 'brightness(0)';
            }
          }
        }
      }, selectors);

      let buf;
      try {
        buf = await page.screenshot({ type: 'png' });
      } finally {
        await page.evaluate((maskList) => {
          for (const sel of maskList) {
            for (const el of document.querySelectorAll(sel)) {
              if (el instanceof HTMLElement) {
                el.style.filter = el.dataset.sanctumPrevFilter ?? '';
                el.style.backgroundColor = el.dataset.sanctumPrevBg ?? '';
                el.style.color = el.dataset.sanctumPrevColor ?? '';
                delete el.dataset.sanctumPrevFilter;
                delete el.dataset.sanctumPrevBg;
                delete el.dataset.sanctumPrevColor;
              }
            }
          }
        }, selectors);
      }

      return {
        ok: true,
        url: page.url(),
        title: await page.title(),
        screenshotBase64: buf.toString('base64'),
      };
    }

    case 'scroll': {
      await page.mouse.wheel(0, Number(action.deltaY || 0));
      return { ok: true, url: page.url(), title: await page.title() };
    }

    case 'press_key': {
      await page.keyboard.press(action.key);
      return { ok: true, url: page.url(), title: await page.title() };
    }

    default:
      return {
        ok: false,
        url: page.url(),
        error: `Unsupported action type: ${String(action?.type)}`,
      };
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function buildSanitizedExecEnv() {
  const env = {
    HOME: process.env.HOME || '/home/bot',
    USER: 'bot',
    LOGNAME: 'bot',
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    LANG: process.env.LANG || 'C.UTF-8',
    TERM: 'xterm-256color',
  };
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy']) {
    if (typeof process.env[key] === 'string' && process.env[key].length > 0) {
      env[key] = process.env[key];
    }
  }
  return env;
}

function appendBoundedChunk(state, chunk) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  if (state.totalBytes >= MAX_EXEC_OUTPUT_BYTES) {
    return;
  }
  const remaining = MAX_EXEC_OUTPUT_BYTES - state.totalBytes;
  const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
  state.chunks.push(slice);
  state.totalBytes += slice.length;
}

function executeShellCommand(command, requestedTimeoutMs) {
  const rawTimeout =
    typeof requestedTimeoutMs === 'number' && Number.isFinite(requestedTimeoutMs)
      ? requestedTimeoutMs
      : DEFAULT_EXEC_TIMEOUT_MS;
  const timeoutMs = Math.min(MAX_EXEC_TIMEOUT_MS, Math.max(100, Math.floor(rawTimeout)));

  return new Promise((resolve) => {
    const stdoutState = { chunks: [], totalBytes: 0 };
    const stderrState = { chunks: [], totalBytes: 0 };
    let timedOut = false;
    let settled = false;

    const child = spawn('/bin/sh', ['-lc', command], {
      cwd: '/home/bot',
      env: buildSanitizedExecEnv(),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const killProcessGroup = () => {
      try {
        if (child.pid) {
          process.kill(-child.pid, 'SIGKILL');
          return;
        }
      } catch {
        // Fallback to direct kill
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already exited
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup();
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => appendBoundedChunk(stdoutState, chunk));
    child.stderr?.on('data', (chunk) => appendBoundedChunk(stderrState, chunk));

    const finish = (exitCode, errMsg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: !timedOut && !errMsg && exitCode === 0,
        exitCode: typeof exitCode === 'number' ? exitCode : null,
        stdout: Buffer.concat(stdoutState.chunks).toString('utf8'),
        stderr: Buffer.concat(stderrState.chunks).toString('utf8'),
        timedOut,
        ...(errMsg ? { error: errMsg } : {}),
      });
    };

    child.on('error', (err) => {
      finish(null, err instanceof Error ? err.message : String(err));
    });

    child.on('close', (code) => {
      finish(code);
    });
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, status: 'ready' }));
    return;
  }

  if (req.method === 'POST' && req.url === '/exec') {
    try {
      const body = await readJsonBody(req);
      const command = body?.command;
      if (typeof command !== 'string' || command.trim().length === 0) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: false,
            exitCode: null,
            stdout: '',
            stderr: '',
            timedOut: false,
            error: 'Field "command" must be a non-empty string.',
          }),
        );
        return;
      }
      if (command.length > MAX_EXEC_COMMAND_CHARS) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: false,
            exitCode: null,
            stdout: '',
            stderr: '',
            timedOut: false,
            error: `Command exceeds ${MAX_EXEC_COMMAND_CHARS} character limit.`,
          }),
        );
        return;
      }
      const result = await executeShellCommand(command, body?.timeoutMs);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: false,
          exitCode: null,
          stdout: '',
          stderr: '',
          timedOut: false,
          error: message,
        }),
      );
    }
    return;
  }

  if (req.method === 'POST' && req.url === '/action') {
    try {
      const action = await readJsonBody(req);
      const result = await executeAction(action);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: false,
          url: activePage && !activePage.isClosed() ? activePage.url() : 'about:blank',
          error: message,
        }),
      );
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'Not found' }));
});

server.listen(BRIDGE_PORT, '0.0.0.0', () => {
  console.log(`[sanctum-bridge] listening on 0.0.0.0:${BRIDGE_PORT}`);
});

async function shutdown() {
  server.close();
  if (contextPromise) {
    try {
      const ctx = await contextPromise;
      await ctx.close();
    } catch {
      // Ignore cleanup errors on exit
    }
  }
  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
