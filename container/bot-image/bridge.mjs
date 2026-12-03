/* global document, HTMLElement */
import http from 'node:http';
import { chromium } from 'playwright-core';

const BRIDGE_PORT = Number(process.env.BRIDGE_PORT || 9223);
const CHROMIUM_PATH = process.env.CHROMIUM_PATH || '/usr/bin/chromium';
const USER_DATA_DIR = `${process.env.HOME || '/home/bot'}/.chromium-profile`;
const PROXY_SERVER = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';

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

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, status: 'ready' }));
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
