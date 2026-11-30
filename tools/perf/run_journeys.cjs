const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn, execFileSync } = require("child_process");
const { chromium } = require("@playwright/test");

const ROOT = path.resolve(__dirname, "..", "..");
const EXE_PATH = path.join(ROOT, "deploy", "installer", "build_payload", "Sanctum-Desktop.exe");
const WIN32_HELPER = path.join(__dirname, "win32_helper.ps1");
const CDP_PORT = Number(process.env.PERF_CDP_PORT || 19225);
const MODEL_ID = process.env.PERF_MODEL || "qwen3:1.7b";

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = {
    tag: "baseline",
    runs: 5,
    journeys: ["J1", "J2", "J3", "J4", "J5"],
    recordVideo: true,
    exePath: EXE_PATH,
  };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--tag" && args[i + 1]) opts.tag = args[++i];
    else if (args[i] === "--runs" && args[i + 1]) opts.runs = Number(args[++i]);
    else if (args[i] === "--journeys" && args[i + 1]) opts.journeys = args[++i].split(",").map((s) => s.trim().toUpperCase());
    else if (args[i] === "--no-video") opts.recordVideo = false;
    else if (args[i] === "--exe" && args[i + 1]) opts.exePath = path.resolve(args[++i]);
  }
  return opts;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function percentile(arr, p) {
  if (!arr || arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function summarizeDist(arr) {
  if (!arr || arr.length === 0) return { n: 0, min: 0, p50: 0, p95: 0, max: 0 };
  return {
    n: arr.length,
    min: Number(Math.min(...arr).toFixed(2)),
    p50: percentile(arr, 50),
    p95: percentile(arr, 95),
    max: Number(Math.max(...arr).toFixed(2)),
  };
}

function runWin32(action, pid, extraArgs = []) {
  const out = execFileSync(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", WIN32_HELPER, "-Action", action, "-ProcessId", String(pid), ...extraArgs],
    { encoding: "utf8", timeout: 30000 }
  );
  return JSON.parse(out.trim());
}

function spawnWin32Async(action, pid, extraArgs = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", WIN32_HELPER, "-Action", action, "-ProcessId", String(pid), ...extraArgs],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`win32 ${action} failed (${code}): ${stderr}`));
      try {
        resolve(JSON.parse(stdout.trim()));
      } catch (e) {
        reject(new Error(`win32 ${action} JSON parse failed: ${stdout}`));
      }
    });
  });
}

function startRecording(outMp4) {
  const ff = spawn(
    "ffmpeg",
    ["-y", "-f", "gdigrab", "-framerate", "30", "-i", "desktop", "-vcodec", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", outMp4],
    { stdio: ["pipe", "ignore", "ignore"] }
  );
  return {
    stop: () =>
      new Promise((resolve) => {
        if (ff.killed) return resolve();
        ff.once("exit", () => resolve());
        try {
          ff.stdin.write("q");
        } catch {
          ff.kill("SIGINT");
        }
        setTimeout(() => {
          try {
            ff.kill("SIGKILL");
          } catch {}
          resolve();
        }, 4000);
      }),
  };
}

async function waitForCdp(port, timeoutMs = 25000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const list = await res.json();
        if (Array.isArray(list) && list.some((t) => t.type === "page")) return list;
      }
    } catch {}
    await sleep(300);
  }
  throw new Error(`CDP on port ${port} did not become ready within ${timeoutMs}ms`);
}

function seedIsolatedDataDir(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  // Pre-seed feed config & local-only preset so native child WebView2 feed opens 100% locally
  fs.writeFileSync(
    path.join(dataDir, "feed_config.json"),
    JSON.stringify(
      {
        enabled: true,
        consentAccepted: true,
        activePresetId: "local-blank",
        inPrivateMode: false,
        idleDestroyMinutes: 10,
        debugLogBlocked: false,
      },
      null,
      2
    )
  );
  fs.writeFileSync(
    path.join(dataDir, "feed_presets.json"),
    JSON.stringify(
      [
        {
          id: "local-blank",
          name: "Local Blank Feed",
          startUrl: "about:blank",
          allowedHosts: [],
          builtin: true,
        },
      ],
      null,
      2
    )
  );
}

async function launchSanctum(exePath, dataDir) {
  try {
    execFileSync("taskkill", ["/IM", "Sanctum-Desktop.exe", "/T", "/F"], { stdio: "ignore" });
  } catch {}
  await sleep(300);
  seedIsolatedDataDir(dataDir);
  const env = {
    ...process.env,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT}`,
  };
  const proc = spawn(exePath, ["--data-dir", dataDir, "--devtools"], {
    cwd: path.dirname(exePath),
    env,
    stdio: "ignore",
  });
  await waitForCdp(CDP_PORT);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
  const page = browser.contexts()[0].pages()[0];
  await page.waitForLoadState("domcontentloaded");
  // Wait for app hydration (welcome walkthrough, setup screen, or main chat textarea)
  await page.waitForFunction(
    () =>
      Boolean(document.querySelector("textarea")) ||
      document.body.innerText.includes("Welcome to Sanctum") ||
      document.body.innerText.includes("Set up Sanctum"),
    undefined,
    { timeout: 25000 }
  );
  // Dismiss welcome walkthrough if present
  const skipBtn = page.getByRole("button", { name: "Skip", exact: true });
  if (await skipBtn.count()) {
    await skipBtn.click();
    await sleep(400);
  }
  // Dismiss setup screen if present
  const setupBtn = page.getByRole("button", { name: "Set up Sanctum", exact: true });
  if (await setupBtn.count()) {
    await setupBtn.click();
    const startBtn = page.getByRole("button", { name: "Start chatting", exact: true });
    await startBtn.waitFor({ state: "visible", timeout: 60000 });
    await startBtn.click();
  }
  await page.locator("textarea").first().waitFor({ state: "visible", timeout: 25000 });
  return { proc, browser, page };
}

async function killSanctum(proc, browser) {
  try {
    await browser.close();
  } catch {}
  try {
    execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
  } catch {}
  await sleep(700);
}

async function installPerfObservers(page) {
  await page.evaluate(() => {
    window.__perf = {
      loaf: [],
      events: [],
      rafDeltas: [],
      rafRunning: false,
      blankFrames: 0,
      clippedControls: 0,
      focusLosses: 0,
      scrollJumps: [],
      _rafId: 0,
      _lastRaf: 0,
      _observers: [],
    };
    try {
      const loafObs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          window.__perf.loaf.push({
            startTime: e.startTime,
            duration: e.duration,
            blockingDuration: e.blockingDuration || Math.max(0, e.duration - 50),
            scripts: (e.scripts || []).slice(0, 3).map((s) => ({
              invoker: s.invoker,
              sourceURL: s.sourceURL,
              sourceFunctionName: s.sourceFunctionName,
              duration: s.duration,
            })),
          });
        }
      });
      loafObs.observe({ type: "long-animation-frame", buffered: false });
      window.__perf._observers.push(loafObs);
    } catch {}

    try {
      const evtObs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (e.interactionId || ["keydown", "keypress", "input", "pointerdown", "click"].includes(e.name)) {
            window.__perf.events.push({
              name: e.name,
              startTime: e.startTime,
              duration: e.duration,
              processingStart: e.processingStart,
              processingEnd: e.processingEnd,
              interactionId: e.interactionId || 0,
            });
          }
        }
      });
      evtObs.observe({ type: "event", durationThreshold: 16, buffered: false });
      window.__perf._observers.push(evtObs);
    } catch {}

    window.__perfStartRaf = () => {
      window.__perf.rafDeltas = [];
      window.__perf.blankFrames = 0;
      window.__perf.clippedControls = 0;
      window.__perf.rafRunning = true;
      window.__perf._lastRaf = performance.now();
      const tick = (now) => {
        if (!window.__perf.rafRunning) return;
        const dt = now - window.__perf._lastRaf;
        window.__perf._lastRaf = now;
        if (dt > 0 && dt < 5000) window.__perf.rafDeltas.push(dt);
        // Check for blank flash (main app container missing or 0 height or opacity 0)
        const root = document.querySelector("main") || document.body.firstElementChild;
        if (!root || root.getBoundingClientRect().height < 50 || getComputedStyle(root).opacity === "0") {
          window.__perf.blankFrames++;
        }
        // Check for clipped composer textarea
        const ta = document.querySelector("textarea");
        if (ta) {
          const r = ta.getBoundingClientRect();
          if (r.width > 0 && (r.right > window.innerWidth + 2 || r.bottom > window.innerHeight + 2)) {
            window.__perf.clippedControls++;
          }
        }
        window.__perf._rafId = requestAnimationFrame(tick);
      };
      window.__perf._rafId = requestAnimationFrame(tick);
    };

    window.__perfStopRaf = () => {
      window.__perf.rafRunning = false;
      cancelAnimationFrame(window.__perf._rafId);
    };

    window.__perfReset = () => {
      window.__perf.loaf = [];
      window.__perf.events = [];
      window.__perf.rafDeltas = [];
      window.__perf.blankFrames = 0;
      window.__perf.clippedControls = 0;
      window.__perf.focusLosses = 0;
      window.__perf.scrollJumps = [];
    };
  });
}

async function startCdpTrace(cdp) {
  await cdp.send("Tracing.start", {
    traceConfig: {
      recordMode: "recordContinuously",
      includedCategories: [
        "devtools.timeline",
        "disabled-by-default-devtools.timeline",
        "blink.user_timing",
        "v8.execute",
        "cc",
        "gpu",
        "input",
        "latencyInfo",
      ],
    },
  });
}

async function stopCdpTrace(cdp, outFile) {
  const chunks = [];
  const onData = (evt) => {
    if (evt && evt.value) chunks.push(...evt.value);
  };
  cdp.on("Tracing.dataCollected", onData);
  const done = new Promise((resolve) => cdp.once("Tracing.tracingComplete", resolve));
  await cdp.send("Tracing.end");
  await done;
  cdp.off("Tracing.dataCollected", onData);
  fs.writeFileSync(outFile, JSON.stringify({ traceEvents: chunks }));
  return chunks.length;
}

async function collectPerfMetrics(page, refreshHz = 60) {
  const raw = await page.evaluate(() => {
    window.__perfStopRaf();
    return {
      loaf: window.__perf.loaf,
      events: window.__perf.events,
      rafDeltas: window.__perf.rafDeltas,
      blankFrames: window.__perf.blankFrames,
      clippedControls: window.__perf.clippedControls,
      focusLosses: window.__perf.focusLosses,
      scrollJumps: window.__perf.scrollJumps,
    };
  });
  const frameBudgetMs = 1000 / refreshHz;
  const missedThresholdMs = frameBudgetMs * 1.5;
  const missedFrames = raw.rafDeltas.filter((d) => d > missedThresholdMs).length;
  const missedPct = raw.rafDeltas.length ? Number(((missedFrames / raw.rafDeltas.length) * 100).toFixed(2)) : 0;
  const loafDurations = raw.loaf.map((l) => l.duration);
  const blocksOver50 = raw.loaf.filter((l) => l.duration > 50).length;
  const eventDurations = raw.events.map((e) => e.duration);
  return {
    inpP95Ms: percentile(eventDurations, 95),
    inpMaxMs: eventDurations.length ? Number(Math.max(...eventDurations).toFixed(2)) : 0,
    inpCount: eventDurations.length,
    loafCount: raw.loaf.length,
    blocksOver50Count: blocksOver50,
    maxBlockMs: loafDurations.length ? Number(Math.max(...loafDurations).toFixed(2)) : 0,
    loafP95Ms: percentile(loafDurations, 95),
    topLoafScripts: raw.loaf
      .sort((a, b) => b.duration - a.duration)
      .slice(0, 5)
      .map((l) => ({ duration: Number(l.duration.toFixed(1)), scripts: l.scripts })),
    rafCount: raw.rafDeltas.length,
    missedFrames,
    missedFramePct: missedPct,
    blankFrames: raw.blankFrames,
    clippedControls: raw.clippedControls,
    focusLosses: raw.focusLosses,
    scrollJumps: raw.scrollJumps.length,
  };
}

async function selectModel(page, modelId) {
  const combo = page.getByRole("combobox", { name: "Select model" });
  if (await combo.count()) {
    const txt = (await combo.innerText()).trim();
    if (!txt.includes(modelId)) {
      await combo.click();
      await page.getByRole("option", { name: modelId, exact: true }).click();
    }
  }
}

async function waitForStreamingStart(page, timeoutMs = 20000) {
  await page.waitForFunction(
    () => Boolean(document.querySelector('button[aria-label="Stop generation"]')),
    undefined,
    { timeout: timeoutMs }
  );
}

async function stopGenerationIfActive(page) {
  const stopBtn = page.locator('button[aria-label="Stop generation"]');
  if (await stopBtn.count()) {
    await stopBtn.click().catch(() => {});
    await sleep(400);
  }
}

async function runJ1(page, cdp, outDir, runIdx) {
  // Seed a 1,000-message session in localStorage and reload
  await page.evaluate((modelId) => {
    const raw = localStorage.getItem("sanctum-platform-state");
    const parsed = raw ? JSON.parse(raw) : { state: {}, version: 0 };
    const msgs = [];
    const now = Date.now() - 1000 * 60 * 60;
    for (let i = 0; i < 1000; i++) {
      const isUser = i % 2 === 0;
      msgs.push({
        id: `m-${i}`,
        role: isUser ? "user" : "assistant",
        content: isUser
          ? `Question ${i}: Explain scheduling quantum ${i} and lock-free queues.`
          : `Answer ${i}: Here is a structured breakdown for item ${i}:\n\n- Point A: thread priority inversion\n- Point B: cache line bouncing\n\n\`\`\`ts\nexport function step_${i}(x: number) { return x * 2 + ${i}; }\n\`\`\``,
        timestamp: new Date(now + i * 1000).toISOString(),
        modelId,
        requestStatus: isUser ? undefined : { phase: "done", startedAt: now + i * 1000, completedAt: now + i * 1000 + 500 },
      });
    }
    const bigSession = {
      id: "perf-1000-session",
      title: "Perf 1000 Messages",
      modelId,
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date().toISOString(),
      messages: msgs,
    };
    parsed.state.chatSessions = [bigSession, ...(parsed.state.chatSessions || []).filter((s) => s.id !== "perf-1000-session")];
    parsed.state.activeSessionId = "perf-1000-session";
    parsed.state.activeModelId = modelId;
    localStorage.setItem("sanctum-platform-state", JSON.stringify(parsed));
  }, MODEL_ID);

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("textarea").first().waitFor({ state: "visible", timeout: 25000 });
  await sleep(600);
  await installPerfObservers(page);

  await selectModel(page, MODEL_ID);
  const ta = page.locator("textarea").first();
  await ta.fill("Write a comprehensive 400-word explanation of OS thread schedulers, context switching, and work-stealing queues with a short C++ example.");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await waitForStreamingStart(page);
  await sleep(300);

  // Measure typing while streaming
  await page.evaluate(() => {
    window.__perfReset();
    window.__perfStartRaf();
    const el = document.querySelector("textarea");
    if (el) {
      el.focus();
      el.addEventListener("blur", () => {
        window.__perf.focusLosses++;
      });
    }
  });

  if (runIdx === 1) await startCdpTrace(cdp);

  const keyLatencies = [];
  const phrase = "The quick brown fox jumps over the lazy dog 12345";
  for (const ch of phrase) {
    const t0 = await page.evaluate(() => performance.now());
    await page.keyboard.type(ch, { delay: 0 });
    const dt = await page.evaluate((start) => {
      return new Promise((res) => requestAnimationFrame(() => res(performance.now() - start)));
    }, t0);
    keyLatencies.push(dt);
    await sleep(45);
  }

  const metrics = await collectPerfMetrics(page, 59);
  if (runIdx === 1) {
    metrics.traceEvents = await stopCdpTrace(cdp, path.join(outDir, `J1_run${runIdx}_trace.json`));
  }
  await stopGenerationIfActive(page);
  metrics.keyToNextPaintP95Ms = percentile(keyLatencies, 95);
  metrics.keyToNextPaintMaxMs = Number(Math.max(...keyLatencies).toFixed(2));
  metrics.keyToNextPaintDist = summarizeDist(keyLatencies);
  return metrics;
}

async function runJ2(page, cdp, proc, outDir, runIdx) {
  // Ensure two sessions exist and open Split View
  await page.evaluate((modelId) => {
    const raw = localStorage.getItem("sanctum-platform-state");
    const parsed = raw ? JSON.parse(raw) : { state: {}, version: 0 };
    const mkSession = (id, title) => ({
      id,
      title,
      modelId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      messages: Array.from({ length: 40 }, (_, i) => ({
        id: `${id}-m-${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        content: `Split session ${title} message ${i} with markdown **bold** and \`inline_code_${i}\`.`,
        timestamp: new Date().toISOString(),
        modelId,
      })),
    });
    parsed.state.chatSessions = [mkSession("perf-split-a", "Split A"), mkSession("perf-split-b", "Split B")];
    parsed.state.activeSessionId = "perf-split-a";
    parsed.state.splitSessionId = "perf-split-b";
    parsed.state.activeModelId = modelId;
    localStorage.setItem("sanctum-platform-state", JSON.stringify(parsed));
  }, MODEL_ID);

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("textarea").first().waitFor({ state: "visible", timeout: 25000 });
  await sleep(500);
  await installPerfObservers(page);

  await selectModel(page, MODEL_ID);
  await page.locator("textarea").first().fill("Explain virtual memory paging, TLB shootdowns, and huge pages in 350 words.");
  await page.getByRole("button", { name: "Send message", exact: true }).first().click();
  await waitForStreamingStart(page);
  await sleep(250);

  await page.evaluate(() => {
    window.__perfReset();
    window.__perfStartRaf();
  });
  if (runIdx === 1) await startCdpTrace(cdp);

  const winRes = await spawnWin32Async("drag_resize_snap", proc.pid, ["-DurationMs", "1600"]);
  const metrics = await collectPerfMetrics(page, 59);
  if (runIdx === 1) {
    metrics.traceEvents = await stopCdpTrace(cdp, path.join(outDir, `J2_run${runIdx}_trace.json`));
  }
  await stopGenerationIfActive(page);
  metrics.resizeSteps = winRes.samples ? winRes.samples.length : 0;
  return metrics;
}

async function ensureFeedPaneOpen(page) {
  // Open right panel if closed, then toggle Feed tab via custom event or switch
  const feedSlot = page.locator('[data-testid="feed-slot"]');
  if (await feedSlot.count()) return;
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("sanctum:toggle-feed-pane", { detail: { open: true } }));
  });
  // If right panel itself wasn't visible, click the right panel toggle button if present
  await sleep(400);
  if (!(await feedSlot.count())) {
    const rightToggle = page.locator('button[title*="Workspace"], button[aria-label*="Workspace"], button[title*="Panel"]').first();
    if (await rightToggle.count()) {
      await rightToggle.click().catch(() => {});
      await sleep(300);
    }
    const feedTab = page.locator('[data-testid="right-panel-feed-tab"]');
    if (await feedTab.count()) {
      await feedTab.click().catch(() => {});
    } else {
      await page.evaluate(() => {
        window.dispatchEvent(new CustomEvent("sanctum:toggle-feed-pane", { detail: { open: true } }));
      });
    }
  }
  await feedSlot.waitFor({ state: "visible", timeout: 10000 });
  await sleep(1200); // wait for native child WebView2 init
}

async function getExpectedFeedRect(page, winSnap) {
  const domRect = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="feed-slot"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      dpr: window.devicePixelRatio,
    };
  });
  if (!domRect || !winSnap || !winSnap.clientSize) return null;
  const sx = winSnap.clientSize.width / domRect.innerWidth;
  const sy = winSnap.clientSize.height / domRect.innerHeight;
  return {
    left: Math.round(domRect.left * sx),
    top: Math.round(domRect.top * sy),
    width: Math.round(domRect.width * sx),
    height: Math.round(domRect.height * sy),
    dpr: domRect.dpr,
  };
}

function calcRectErrorPx(expected, actualFeed) {
  if (!expected || !actualFeed) return null;
  return Math.max(
    Math.abs(actualFeed.ClientLeft - expected.left),
    Math.abs(actualFeed.ClientTop - expected.top),
    Math.abs(actualFeed.ClientWidth - expected.width),
    Math.abs(actualFeed.ClientHeight - expected.height)
  );
}

async function runJ3(page, cdp, proc, outDir, runIdx) {
  await installPerfObservers(page);
  // Start on primary monitor (DISPLAY2, 100% DPI)
  await spawnWin32Async("move_monitor", proc.pid, ["-MonitorIndex", "1", "-DurationMs", "300"]);
  await ensureFeedPaneOpen(page);
  await sleep(500);

  await page.evaluate(() => {
    window.__perfReset();
    window.__perfStartRaf();
  });
  if (runIdx === 1) await startCdpTrace(cdp);

  // Move to secondary monitor (DISPLAY1, 125% DPI)
  const moveTo125 = await spawnWin32Async("move_monitor", proc.pid, ["-MonitorIndex", "0", "-DurationMs", "600", "-PollMs", "16"]);
  const snapAfter125 = runWin32("inspect", proc.pid);
  const exp125 = await getExpectedFeedRect(page, snapAfter125);
  const err125 = calcRectErrorPx(exp125, snapAfter125.feed);

  // Compute settle time on 125% monitor
  let settle125Ms = 600;
  if (exp125 && Array.isArray(moveTo125.samples)) {
    for (const s of moveTo125.samples) {
      const err = calcRectErrorPx(exp125, s.feed);
      if (err !== null && err <= 1) {
        settle125Ms = Math.max(0, s.tsMs - moveTo125.moveStartMs);
        break;
      }
    }
  }

  // Move back to primary monitor (DISPLAY2, 100% DPI)
  const moveTo100 = await spawnWin32Async("move_monitor", proc.pid, ["-MonitorIndex", "1", "-DurationMs", "600", "-PollMs", "16"]);
  const snapAfter100 = runWin32("inspect", proc.pid);
  const exp100 = await getExpectedFeedRect(page, snapAfter100);
  const err100 = calcRectErrorPx(exp100, snapAfter100.feed);

  let settle100Ms = 600;
  if (exp100 && Array.isArray(moveTo100.samples)) {
    for (const s of moveTo100.samples) {
      const err = calcRectErrorPx(exp100, s.feed);
      if (err !== null && err <= 1) {
        settle100Ms = Math.max(0, s.tsMs - moveTo100.moveStartMs);
        break;
      }
    }
  }

  const metrics = await collectPerfMetrics(page, 60);
  if (runIdx === 1) {
    metrics.traceEvents = await stopCdpTrace(cdp, path.join(outDir, `J3_run${runIdx}_trace.json`));
  }
  metrics.feedPresent125 = Boolean(snapAfter125.feed);
  metrics.feedPresent100 = Boolean(snapAfter100.feed);
  metrics.feedError125Px = err125;
  metrics.feedError100Px = err100;
  metrics.feedMaxErrorPx = Math.max(err125 ?? 999, err100 ?? 999);
  metrics.feedSettle125Ms = settle125Ms;
  metrics.feedSettle100Ms = settle100Ms;
  metrics.feedMaxSettleMs = Math.max(settle125Ms, settle100Ms);
  metrics.dpi125 = snapAfter125.dpi;
  metrics.dpi100 = snapAfter100.dpi;
  metrics.expected125 = exp125;
  metrics.actual125 = snapAfter125.feed;
  metrics.expected100 = exp100;
  metrics.actual100 = snapAfter100.feed;
  return metrics;
}

async function runJ4(page, cdp, proc, outDir, runIdx) {
  await installPerfObservers(page);
  await ensureFeedPaneOpen(page);
  await sleep(400);

  await page.evaluate(() => {
    window.__perfReset();
    window.__perfStartRaf();
  });
  if (runIdx === 1) await startCdpTrace(cdp);

  // Start concurrent window resize while rapidly toggling dialogs & popovers over the feed
  const resizePromise = spawnWin32Async("continuous_resize", proc.pid, ["-DurationMs", "2800"]);

  let airspaceLeaks = 0;
  let restoreFailures = 0;
  const toggleLatencies = [];

  for (let i = 0; i < 8; i++) {
    const t0 = await page.evaluate(() => performance.now());
    // Open SearchDialog via Ctrl+K
    await page.keyboard.press("Control+k");
    const dt = await page.evaluate((s) => new Promise((res) => requestAnimationFrame(() => res(performance.now() - s))), t0);
    toggleLatencies.push(dt);
    await sleep(60);
    if (i % 2 === 0) {
      const openSnap = runWin32("inspect", proc.pid);
      if (openSnap.feed && openSnap.feed.Visible) {
        airspaceLeaks++;
      }
    }

    // Close dialog via Escape
    await page.keyboard.press("Escape");
    await sleep(60);

    // Open model selector popover if present
    const combo = page.getByRole("combobox", { name: "Select model" });
    if (await combo.count()) {
      await combo.click().catch(() => {});
      await sleep(60);
      if (i % 2 === 1) {
        const popSnap = runWin32("inspect", proc.pid);
        if (popSnap.feed && popSnap.feed.Visible) {
          airspaceLeaks++;
        }
      }
      await page.keyboard.press("Escape");
      await sleep(60);
    }
  }

  await resizePromise;
  await sleep(250);
  const finalSnap = runWin32("inspect", proc.pid);
  if (!finalSnap.feed || !finalSnap.feed.Visible) {
    restoreFailures++;
  }
  const expFinal = await getExpectedFeedRect(page, finalSnap);
  const finalErrPx = calcRectErrorPx(expFinal, finalSnap.feed);

  const metrics = await collectPerfMetrics(page, 59);
  if (runIdx === 1) {
    metrics.traceEvents = await stopCdpTrace(cdp, path.join(outDir, `J4_run${runIdx}_trace.json`));
  }
  metrics.airspaceLeaks = airspaceLeaks;
  metrics.restoreFailures = restoreFailures;
  metrics.finalFeedErrorPx = finalErrPx;
  metrics.toggleLatencyP95Ms = percentile(toggleLatencies, 95);
  return metrics;
}

async function runJ5(page, cdp, dataDir, outDir, runIdx) {
  await installPerfObservers(page);

  // Close feed pane if open so workspace/chat is clear
  await page.evaluate(() => {
    if (document.querySelector('[data-testid="feed-slot"]')) {
      window.dispatchEvent(new CustomEvent("sanctum:toggle-feed-pane", { detail: { open: false } }));
    }
  });
  await sleep(250);

  // Create a large multi-file diff checkpoint on the real host workspace
  const wsInfo = await page.evaluate(async () => {
    const r = await fetch("/api/workspace");
    return r.ok ? r.json() : null;
  });
  const wsRoot = wsInfo && wsInfo.root ? wsInfo.root : path.join(dataDir, "workspace");
  const perfDir = path.join(wsRoot, "_perf_diff_fixture");
  fs.mkdirSync(perfDir, { recursive: true });
  const affectedFiles = [];
  for (let f = 0; f < 6; f++) {
    const rel = `_perf_diff_fixture/module_${f}.ts`;
    affectedFiles.push(rel);
    const lines = [];
    for (let l = 0; l < 250; l++) {
      lines.push(`export const item_${f}_${l} = "baseline_value_${l}";`);
    }
    fs.writeFileSync(path.join(wsRoot, rel), lines.join("\n"));
  }
  // Create checkpoint before edits
  const cpId = await page.evaluate(async (files) => {
    const r = await fetch("/api/checkpoints", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "create", label: "perf-j5-diff", affectedFiles: files }),
    });
    const d = await r.json().catch(() => ({}));
    return d.id || d.checkpoint?.id || "latest";
  }, affectedFiles);

  // Modify all 6 files heavily so diff has ~600+ changed lines across 6 files
  for (let f = 0; f < 6; f++) {
    const rel = `_perf_diff_fixture/module_${f}.ts`;
    const lines = [];
    for (let l = 0; l < 250; l++) {
      if (l % 3 === 0) {
        lines.push(`export const item_${f}_${l} = "updated_value_${l}_rev2";`);
      } else {
        lines.push(`export const item_${f}_${l} = "baseline_value_${l}";`);
      }
    }
    fs.writeFileSync(path.join(wsRoot, rel), lines.join("\n"));
  }

  // Attach a message with mutating toolActivity pointing to cpId so TurnChangesSummaryCard + Review button renders
  await page.evaluate(({ id, modelId }) => {
    const raw = localStorage.getItem("sanctum-platform-state");
    const parsed = raw ? JSON.parse(raw) : { state: {}, version: 0 };
    const sess = {
      id: "perf-j5-session",
      title: "Perf J5 Diff & Index",
      modelId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      messages: [
        { id: "j5-u1", role: "user", content: "Refactor the 6 fixture modules.", timestamp: new Date().toISOString(), modelId },
        {
          id: "j5-a1",
          role: "assistant",
          content: "Updated all 6 fixture modules.",
          timestamp: new Date().toISOString(),
          modelId,
          toolActivities: [
            { id: "ta-1", name: "edit_file", status: "success", checkpointId: id, arguments: { path: "_perf_diff_fixture/module_0.ts" } },
          ],
          requestStatus: { phase: "done", startedAt: Date.now() - 2000, completedAt: Date.now() - 1000 },
        },
      ],
    };
    parsed.state.chatSessions = [sess, ...(parsed.state.chatSessions || []).filter((s) => s.id !== "perf-j5-session")];
    parsed.state.activeSessionId = "perf-j5-session";
    parsed.state.activeModelId = modelId;
    localStorage.setItem("sanctum-platform-state", JSON.stringify(parsed));
  }, { id: cpId, modelId: MODEL_ID });

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("textarea").first().waitFor({ state: "visible", timeout: 25000 });
  await sleep(600);
  await installPerfObservers(page);

  await page.evaluate(() => {
    window.__perfReset();
    window.__perfStartRaf();
  });
  if (runIdx === 1) await startCdpTrace(cdp);

  // 1. Open DiffReviewModal via real Review button and inspect files + toggle hunks
  const diffFetchStart = await page.evaluate(() => performance.now());
  const reviewBtn = page.getByRole("button", { name: /Review/i }).first();
  let diffModalOpened = false;
  if (await reviewBtn.count()) {
    await reviewBtn.click();
    await sleep(350);
    diffModalOpened = await page.evaluate(() => Boolean(document.body.innerText.includes("module_0.ts")));
    // Switch across files and toggle a hunk checkbox/button
    for (let fi = 1; fi <= 3; fi++) {
      const fBtn = page.getByText(`module_${fi}.ts`).first();
      if (await fBtn.count()) {
        await fBtn.click().catch(() => {});
        await sleep(60);
      }
    }
    // Close DiffReviewModal via its explicit close button (also check if Escape worked)
    const closeBtn = page.locator('button[aria-label="Close diff review"]').first();
    if (await closeBtn.count()) await closeBtn.click().catch(() => {});
    await sleep(150);
  }
  const diffReviewMs = await page.evaluate((s) => performance.now() - s, diffFetchStart);
  // Dismiss update toast if overlapping bottom-right controls
  const remindLater = page.getByRole("button", { name: "Remind Me Later" });
  if (await remindLater.count()) await remindLater.click().catch(() => {});

  // 2. Trigger real local RAG document indexing (~300KB text file via chat file input)
  const bigDocPath = path.join(perfDir, "large_rag_corpus.txt");
  const chunkLine = "Sanctum local vector store indexing benchmark paragraph with distinct tokens alpha beta gamma delta epsilon.\n";
  fs.writeFileSync(bigDocPath, chunkLine.repeat(2600)); // ~275 KB

  // Start a real streaming run with qwen3:1.7b
  await selectModel(page, MODEL_ID);
  await page.locator("textarea").first().fill("Write a 350-word technical explanation of lock-free ring buffers and memory ordering.");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await waitForStreamingStart(page);

  // Upload large document during active run so real RAG indexing runs concurrently
  const indexStart = await page.evaluate(() => performance.now());
  const fileInput = page.locator('input[type="file"]').first();
  let indexedFile = false;
  if (await fileInput.count()) {
    await fileInput.setInputFiles(bigDocPath);
    indexedFile = true;
    await sleep(250);
  }
  const indexWallMs = await page.evaluate((s) => performance.now() - s, indexStart);

  // 3. Cancel the active streaming run during indexing and measure cancel latency
  const cancelStart = await page.evaluate(() => performance.now());
  const stopBtn = page.locator('button[aria-label="Stop generation"]');
  if (await stopBtn.count()) {
    await stopBtn.click();
  }
  await page.waitForFunction(
    () => !document.querySelector('button[aria-label="Stop generation"]'),
    undefined,
    { timeout: 10000 }
  ).catch(() => {});
  const cancelLatencyMs = await page.evaluate((s) => performance.now() - s, cancelStart);

  const metrics = await collectPerfMetrics(page, 59);
  if (runIdx === 1) {
    metrics.traceEvents = await stopCdpTrace(cdp, path.join(outDir, `J5_run${runIdx}_trace.json`));
  }
  metrics.diffModalOpened = diffModalOpened;
  metrics.diffFetchMs = Number(diffReviewMs.toFixed(2));
  metrics.indexedFile = indexedFile;
  metrics.indexWallMs = Number(indexWallMs.toFixed(2));
  metrics.cancelLatencyMs = Number(cancelLatencyMs.toFixed(2));
  return metrics;
}

async function main() {
  const opts = parseArgs();
  const outDir = path.join(ROOT, "evals", "results", "perf", opts.tag);
  fs.mkdirSync(outDir, { recursive: true });

  const results = {
    tag: opts.tag,
    timestamp: new Date().toISOString(),
    model: MODEL_ID,
    exePath: opts.exePath,
    runsPerJourney: opts.runs,
    journeys: {},
  };

  for (const j of opts.journeys) {
    results.journeys[j] = [];
    for (let r = 1; r <= opts.runs; r++) {
      console.log(`[${opts.tag}] Running ${j} (${r}/${opts.runs})...`);
      const dataDir = path.join(os.tmpdir(), `sanctum_perf_${opts.tag}_${j}_r${r}_${Date.now()}`);
      let rec = null;
      const { proc, browser, page } = await launchSanctum(opts.exePath, dataDir);
      const cdp = await page.context().newCDPSession(page);
      try {
        if (opts.recordVideo && r === 1) {
          rec = startRecording(path.join(outDir, `${j}_run1.mp4`));
          await sleep(300);
        }
        let m;
        if (j === "J1") m = await runJ1(page, cdp, outDir, r);
        else if (j === "J2") m = await runJ2(page, cdp, proc, outDir, r);
        else if (j === "J3") m = await runJ3(page, cdp, proc, outDir, r);
        else if (j === "J4") m = await runJ4(page, cdp, proc, outDir, r);
        else if (j === "J5") m = await runJ5(page, cdp, dataDir, outDir, r);
        m.run = r;
        results.journeys[j].push(m);
        console.log(`  -> ${j} r${r}:`, JSON.stringify({
          inpP95: m.inpP95Ms,
          keyP95: m.keyToNextPaintP95Ms,
          maxBlock: m.maxBlockMs,
          blocksOver50: m.blocksOver50Count,
          missedPct: m.missedFramePct,
          feedErrPx: m.feedMaxErrorPx ?? m.finalFeedErrorPx,
          feedSettleMs: m.feedMaxSettleMs,
          airspaceLeaks: m.airspaceLeaks,
          cancelMs: m.cancelLatencyMs,
          diffMs: m.diffFetchMs,
        }));
      } catch (err) {
        console.error(`  !! ${j} r${r} ERROR:`, err.message);
        results.journeys[j].push({ run: r, error: err.message });
      } finally {
        if (rec) await rec.stop();
        await killSanctum(proc, browser);
        try {
          fs.rmSync(dataDir, { recursive: true, force: true });
        } catch {}
      }
    }
  }

  const outJson = path.join(outDir, "summary.json");
  fs.writeFileSync(outJson, JSON.stringify(results, null, 2));
  console.log(`\nSaved results to ${outJson}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
