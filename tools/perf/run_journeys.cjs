const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawn, execFileSync } = require("child_process");
const { chromium } = require("@playwright/test");
const { startLoopbackOllama } = require("./loopback_ollama.cjs");

function canonicalJson(val) {
  if (val === null || typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return "[" + val.map(canonicalJson).join(",") + "]";
  const keys = Object.keys(val).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(val[k])).join(",") + "}";
}

function writeHarnessSessionJsonl(dataDir, sessionId, title, modelId, messages, workspaceId = "", workspaceRoot = "") {
  const sessionsDir = path.join(dataDir, "sessions");
  fs.mkdirSync(sessionsDir, { recursive: true });
  const genesis = "0".repeat(64);
  let prevHash = genesis;
  let seq = 0;
  const lines = [];
  const appendEvt = (type, payload, tsIso) => {
    seq++;
    const body = {
      v: 1,
      seq,
      ts: tsIso,
      sessionId,
      type,
      payload,
    };
    const canon = canonicalJson(body);
    const sha = crypto.createHash("sha256").update(prevHash + "\n" + canon, "utf8").digest("hex");
    body.sha256 = sha;
    prevHash = sha;
    lines.push(canonicalJson(body));
  };
  const baseMs = Date.now() - Math.max(60000, messages.length * 1000);
  appendEvt(
    "session_started",
    {
      autonomy: "auto_reads",
      mode: "build",
      model: modelId,
      title,
      unattended: false,
      workspace: workspaceRoot || "",
      workspaceId: workspaceId || "",
    },
    new Date(baseMs).toISOString()
  );
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const tsIso = new Date(baseMs + (i + 1) * 500).toISOString();
    appendEvt(m.role === "user" ? "user_message" : "assistant_message", { content: m.content }, tsIso);
  }
  fs.writeFileSync(path.join(sessionsDir, `${sessionId}.jsonl`), lines.join("\n") + "\n", "utf8");
}

const HARNESS_VERSION = "v2";
const ROOT = path.resolve(__dirname, "..", "..");
const DEFAULT_EXE = path.join(ROOT, "deploy", "installer", "build_payload", "Sanctum-Desktop.exe");
const WIN32_HELPER = path.join(__dirname, "win32_helper.ps1");
const CDP_PORT = Number(process.env.PERF_CDP_PORT || 19225);
const MODEL_ID = process.env.PERF_MODEL || "qwen3:1.7b";
const LOOPBACK_PORT = 19434;

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = {
    tag: "verify",
    runs: 10,
    journeys: ["J1", "J2", "J3", "J4", "J5"],
    exePath: DEFAULT_EXE,
    oldExe: null,
    newExe: null,
    alternating: false,
    traceMode: "none", // none | run1 | all
    useLoopbackForAll: false,
    realModelOnly: false,
  };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--tag" && args[i + 1]) opts.tag = args[++i];
    else if (args[i] === "--runs" && args[i + 1]) opts.runs = Number(args[++i]);
    else if (args[i] === "--journeys" && args[i + 1]) opts.journeys = args[++i].split(",").map((s) => s.trim().toUpperCase());
    else if (args[i] === "--exe" && args[i + 1]) opts.exePath = path.resolve(args[++i]);
    else if (args[i] === "--old-exe" && args[i + 1]) opts.oldExe = path.resolve(args[++i]);
    else if (args[i] === "--new-exe" && args[i + 1]) opts.newExe = path.resolve(args[++i]);
    else if (args[i] === "--alternating") opts.alternating = true;
    else if (args[i] === "--trace-mode" && args[i + 1]) opts.traceMode = args[++i];
    else if (args[i] === "--loopback-all") opts.useLoopbackForAll = true;
    else if (args[i] === "--real-model") opts.realModelOnly = true;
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
  if (!arr || arr.length === 0) return { n: 0, min: 0, median: 0, p95: 0, worst: 0 };
  return {
    n: arr.length,
    min: Number(Math.min(...arr).toFixed(2)),
    median: percentile(arr, 50),
    p95: percentile(arr, 95),
    worst: Number(Math.max(...arr).toFixed(2)),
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
      } catch {
        reject(new Error(`win32 ${action} JSON parse failed: ${stdout}`));
      }
    });
  });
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
    await sleep(250);
  }
  throw new Error(`CDP on port ${port} did not become ready within ${timeoutMs}ms`);
}

function seedIsolatedDataDir(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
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

async function launchSanctum(exePath, dataDir, enginePort = null, seedFn = null) {
  try {
    execFileSync("taskkill", ["/IM", "Sanctum-Desktop.exe", "/T", "/F"], { stdio: "ignore" });
  } catch {}
  await sleep(350);
  seedIsolatedDataDir(dataDir);
  if (seedFn) seedFn(dataDir);
  const env = {
    ...process.env,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT}`,
  };
  const cliArgs = ["--data-dir", dataDir, "--devtools"];
  if (enginePort) {
    cliArgs.push("--engine-port", String(enginePort));
  }
  const proc = spawn(exePath, cliArgs, {
    cwd: path.dirname(exePath),
    env,
    stdio: "ignore",
  });
  await waitForCdp(CDP_PORT);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
  const page = browser.contexts()[0].pages()[0];
  await page.waitForLoadState("domcontentloaded");
  await page.waitForFunction(
    () =>
      Boolean(document.querySelector("textarea")) ||
      document.body.innerText.includes("Welcome to Sanctum") ||
      document.body.innerText.includes("Set up Sanctum"),
    undefined,
    { timeout: 25000 }
  );
  const skipBtn = page.getByRole("button", { name: "Skip", exact: true });
  if (await skipBtn.count()) {
    await skipBtn.click({ timeout: 5000 });
    await sleep(300);
  }
  const setupBtn = page.getByRole("button", { name: "Set up Sanctum", exact: true });
  if (await setupBtn.count()) {
    await setupBtn.click({ timeout: 5000 });
    const startBtn = page.getByRole("button", { name: "Start chatting", exact: true });
    await startBtn.waitFor({ state: "visible", timeout: 30000 });
    await startBtn.click({ timeout: 5000 });
  }
  await page.locator("textarea").first().waitFor({ state: "visible", timeout: 20000 });
  return { proc, browser, page };
}

async function killSanctum(proc, browser) {
  try {
    await browser.close();
  } catch {}
  try {
    execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
  } catch {}
  try {
    execFileSync("taskkill", ["/IM", "Sanctum-Desktop.exe", "/T", "/F"], { stdio: "ignore" });
  } catch {}
  await sleep(500);
}

async function dismissUpdateToast(page) {
  const remindLater = page.getByRole("button", { name: "Remind Me Later" });
  if (await remindLater.count()) {
    await remindLater.click({ timeout: 3000 }).catch(() => {});
    await sleep(100);
  }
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
            startTime: Number(e.startTime.toFixed(1)),
            duration: Number(e.duration.toFixed(1)),
            blockingDuration: Number((e.blockingDuration || Math.max(0, e.duration - 50)).toFixed(1)),
            scripts: (e.scripts || []).slice(0, 3).map((s) => ({
              invoker: s.invoker,
              sourceURL: s.sourceURL,
              sourceFunctionName: s.sourceFunctionName,
              duration: Number((s.duration || 0).toFixed(1)),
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
              startTime: Number(e.startTime.toFixed(1)),
              duration: Number(e.duration.toFixed(1)),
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
        // DOM blank-frame probe: main container missing, collapsed (<50px), or opacity 0
        const root = document.querySelector("main") || document.body.firstElementChild;
        if (!root || root.getBoundingClientRect().height < 50 || getComputedStyle(root).opacity === "0") {
          window.__perf.blankFrames++;
        }
        // Clipped-control probe: primary composer textarea & send/stop button within viewport
        const ta = document.querySelector("textarea");
        if (ta) {
          const r = ta.getBoundingClientRect();
          if (r.width > 0 && (r.left < -2 || r.top < -2 || r.right > window.innerWidth + 2 || r.bottom > window.innerHeight + 2)) {
            window.__perf.clippedControls++;
          }
        }
        const actionBtn = document.querySelector('button[aria-label="Send message"], button[aria-label="Stop generation"]');
        if (actionBtn) {
          const r = actionBtn.getBoundingClientRect();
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
      .slice(0, 5),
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
  const pill = page.locator('button[title="Switch active model"]').first();
  await pill.waitFor({ state: "visible", timeout: 10000 });
  const txt = (await pill.innerText()).trim();
  if (!txt.includes(modelId)) {
    await pill.click({ timeout: 5000 });
    const opt = page.locator("button", { hasText: modelId }).first();
    await opt.waitFor({ state: "visible", timeout: 5000 });
    await opt.click({ timeout: 5000 });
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
  const stopBtn = page.locator('button[aria-label="Stop generation"]').first();
  if (await stopBtn.count()) {
    await stopBtn.click({ timeout: 5000 });
    await page.waitForFunction(
      () => !document.querySelector('button[aria-label="Stop generation"]'),
      undefined,
      { timeout: 10000 }
    );
  }
}

async function getHarnessWorkspaceId(page) {
  const probe = await page.evaluate(async () => {
    const r = await fetch("/v1/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "_probe", model: "qwen3:1.7b" }),
    });
    return r.json();
  });
  return { workspaceId: probe.workspaceId || "", probeSessionId: probe.sessionId || "" };
}

async function runJ1(page, cdp, dataDir, outDir, runLabel, doTrace) {
  await dismissUpdateToast(page);
  const { workspaceId, probeSessionId } = await getHarnessWorkspaceId(page);
  if (probeSessionId) {
    try { fs.unlinkSync(path.join(dataDir, "sessions", `${probeSessionId}.jsonl`)); } catch {}
  }
  const msgs = [];
  for (let i = 0; i < 1000; i++) {
    msgs.push({
      role: i % 2 === 0 ? "user" : "assistant",
      content:
        i % 2 === 0
          ? `Question ${i}: Explain scheduling quantum ${i} and lock-free queues.`
          : `Answer ${i}: Structured breakdown for item ${i}:\n\n- Point A: thread priority inversion\n- Point B: cache line bouncing\n\n\`\`\`ts\nexport function step_${i}(x: number) { return x * 2 + ${i}; }\n\`\`\``,
    });
  }
  writeHarnessSessionJsonl(dataDir, "s_perf1000", "Perf 1000 Messages", MODEL_ID, msgs, workspaceId, "");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("textarea").first().waitFor({ state: "visible", timeout: 25000 });
  await dismissUpdateToast(page);
  // Wait for host harness syncThreadsFromHost to render the 1,000-message session
  const earlierBtn = page.getByRole("button", { name: /Show earlier messages \(920 hidden\)/i });
  await earlierBtn.waitFor({ state: "visible", timeout: 15000 });
  await sleep(300);
  await installPerfObservers(page);

  await selectModel(page, MODEL_ID);
  const ta = page.locator("textarea").first();
  await ta.fill("Write a comprehensive 400-word explanation of OS thread schedulers, context switching, and work-stealing queues with a short C++ example.");
  await page.getByRole("button", { name: "Send message", exact: true }).first().click({ timeout: 5000 });
  await waitForStreamingStart(page);
  await sleep(250);

  // Scroll up 350px away from bottom to detect forced scroll-jumps during streaming while typing
  await page.evaluate(() => {
    window.__perfReset();
    window.__perfStartRaf();
    const scroller = Array.from(document.querySelectorAll("div")).find(
      (d) => getComputedStyle(d).overflowY === "auto" && d.scrollHeight > d.clientHeight + 200
    );
    if (scroller) {
      scroller.scrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight - 350);
      const targetTop = scroller.scrollTop;
      window.__perfScrollTarget = targetTop;
      scroller.addEventListener("scroll", () => {
        if (Math.abs(scroller.scrollTop - targetTop) > 80) {
          window.__perf.scrollJumps.push({ from: targetTop, to: scroller.scrollTop, t: performance.now() });
        }
      });
    }
    const el = document.querySelector("textarea");
    if (el) {
      el.focus();
      el.addEventListener("blur", () => {
        window.__perf.focusLosses++;
      });
    }
  });

  if (doTrace) await startCdpTrace(cdp);

  const keyLatencies = [];
  const phrase = "The quick brown fox jumps over the lazy dog 12345";
  for (const ch of phrase) {
    const t0 = await page.evaluate(() => performance.now());
    await page.keyboard.type(ch, { delay: 0 });
    const dt = await page.evaluate(
      (start) => new Promise((res) => requestAnimationFrame(() => res(performance.now() - start))),
      t0
    );
    keyLatencies.push(dt);
    await sleep(40);
  }

  const typedVal = await ta.inputValue();
  if (typedVal !== phrase) {
    throw new Error(`J1 typed value mismatch: expected "${phrase}", got "${typedVal}"`);
  }

  const metrics = await collectPerfMetrics(page, 59);
  if (doTrace) {
    metrics.traceEvents = await stopCdpTrace(cdp, path.join(outDir, `${runLabel}_trace.json`));
  }
  await stopGenerationIfActive(page);
  metrics.keyToNextPaintP95Ms = percentile(keyLatencies, 95);
  metrics.keyToNextPaintMaxMs = Number(Math.max(...keyLatencies).toFixed(2));
  metrics.keyToNextPaintDist = summarizeDist(keyLatencies);
  return metrics;
}

async function runJ2(page, cdp, proc, dataDir, outDir, runLabel, doTrace) {
  await dismissUpdateToast(page);
  const { workspaceId, probeSessionId } = await getHarnessWorkspaceId(page);
  if (probeSessionId) {
    try { fs.unlinkSync(path.join(dataDir, "sessions", `${probeSessionId}.jsonl`)); } catch {}
  }
  const mkMsgs = (title) =>
    Array.from({ length: 40 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `Split session ${title} message ${i} with markdown **bold** and \`inline_code_${i}\`.`,
    }));
  writeHarnessSessionJsonl(dataDir, "s_splita", "Split A", MODEL_ID, mkMsgs("Split A"), workspaceId, "");
  writeHarnessSessionJsonl(dataDir, "s_splitb", "Split B", MODEL_ID, mkMsgs("Split B"), workspaceId, "");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("textarea").first().waitFor({ state: "visible", timeout: 25000 });
  await dismissUpdateToast(page);
  // Wait for both seeded sessions in LeftSidebar, then open Split B in Split View via real UI menu
  const splitBItem = page.locator("aside").getByText("Split B", { exact: true }).first();
  await splitBItem.waitFor({ state: "visible", timeout: 15000 });
  const rowContainer = splitBItem.locator("xpath=ancestor::div[contains(@class,'group')][1]");
  await rowContainer.hover();
  const menuBtn = rowContainer.getByRole("button", { name: "More chat actions", exact: true });
  await menuBtn.click({ timeout: 5000 });
  await page.getByRole("button", { name: "Open in Split View", exact: true }).click({ timeout: 5000 });
  await sleep(400);
  // Verify split view actually rendered (2 textareas)
  const taCount = await page.locator("textarea").count();
  if (taCount < 2) throw new Error(`J2 split view did not mount (textarea count=${taCount})`);
  await installPerfObservers(page);

  await selectModel(page, MODEL_ID);
  await page.locator("textarea").first().fill("Explain virtual memory paging, TLB shootdowns, and huge pages in 350 words.");
  await page.getByRole("button", { name: "Send message", exact: true }).first().click({ timeout: 5000 });
  await waitForStreamingStart(page);
  await sleep(200);

  await page.evaluate(() => {
    window.__perfReset();
    window.__perfStartRaf();
    const ta = document.querySelector("textarea");
    if (ta) ta.focus();
  });
  if (doTrace) await startCdpTrace(cdp);

  const winRes = await spawnWin32Async("drag_resize_snap", proc.pid, ["-DurationMs", "1600"]);
  const metrics = await collectPerfMetrics(page, 59);
  if (doTrace) {
    metrics.traceEvents = await stopCdpTrace(cdp, path.join(outDir, `${runLabel}_trace.json`));
  }
  await stopGenerationIfActive(page);
  metrics.resizeSteps = winRes.samples ? winRes.samples.length : 0;
  if (metrics.resizeSteps < 20) throw new Error(`J2 resize steps too low: ${metrics.resizeSteps}`);
  return metrics;
}

async function ensureFeedPaneOpen(page) {
  const feedSlot = page.locator('[data-testid="feed-slot"]');
  if (await feedSlot.count()) return;
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("sanctum:toggle-feed-pane", { detail: { open: true } }));
  });
  await feedSlot.waitFor({ state: "visible", timeout: 10000 });
  await sleep(1200);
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

async function runJ3(page, cdp, proc, outDir, runLabel, doTrace) {
  await dismissUpdateToast(page);
  await installPerfObservers(page);
  await spawnWin32Async("move_monitor", proc.pid, ["-TargetDpi", "96", "-DurationMs", "300"]);
  await ensureFeedPaneOpen(page);
  await sleep(400);

  await page.evaluate(() => {
    window.__perfReset();
    window.__perfStartRaf();
    const ta = document.querySelector("textarea");
    if (ta) ta.focus();
  });
  if (doTrace) await startCdpTrace(cdp);

  const moveTo125 = await spawnWin32Async("move_monitor", proc.pid, ["-TargetDpi", "120", "-DurationMs", "600", "-PollMs", "16"]);
  const snapAfter125 = runWin32("inspect", proc.pid);
  if (!snapAfter125.feed) throw new Error("J3 native feed child HWND missing on 125% monitor");
  const exp125 = await getExpectedFeedRect(page, snapAfter125);
  const err125 = calcRectErrorPx(exp125, snapAfter125.feed);

  let settle125Ms = 600;
  for (const s of moveTo125.samples || []) {
    const err = calcRectErrorPx(exp125, s.feed);
    if (err !== null && err <= 1) {
      settle125Ms = Math.max(0, s.tsMs - moveTo125.moveStartMs);
      break;
    }
  }

  const moveTo100 = await spawnWin32Async("move_monitor", proc.pid, ["-TargetDpi", "96", "-DurationMs", "600", "-PollMs", "16"]);
  const snapAfter100 = runWin32("inspect", proc.pid);
  if (!snapAfter100.feed) throw new Error("J3 native feed child HWND missing on 100% monitor");
  const exp100 = await getExpectedFeedRect(page, snapAfter100);
  const err100 = calcRectErrorPx(exp100, snapAfter100.feed);

  let settle100Ms = 600;
  for (const s of moveTo100.samples || []) {
    const err = calcRectErrorPx(exp100, s.feed);
    if (err !== null && err <= 1) {
      settle100Ms = Math.max(0, s.tsMs - moveTo100.moveStartMs);
      break;
    }
  }

  if (snapAfter125.dpi === snapAfter100.dpi) {
    throw new Error(`J3 did not switch DPI (dpi125=${snapAfter125.dpi}, dpi100=${snapAfter100.dpi})`);
  }

  const metrics = await collectPerfMetrics(page, 60);
  if (doTrace) {
    metrics.traceEvents = await stopCdpTrace(cdp, path.join(outDir, `${runLabel}_trace.json`));
  }
  metrics.feedError125Px = err125;
  metrics.feedError100Px = err100;
  metrics.feedMaxErrorPx = Math.max(err125, err100);
  metrics.feedSettle125Ms = settle125Ms;
  metrics.feedSettle100Ms = settle100Ms;
  metrics.feedMaxSettleMs = Math.max(settle125Ms, settle100Ms);
  metrics.dpi125 = snapAfter125.dpi;
  metrics.dpi100 = snapAfter100.dpi;
  return metrics;
}

async function runJ4(page, cdp, proc, outDir, runLabel, doTrace) {
  await dismissUpdateToast(page);
  await installPerfObservers(page);
  await ensureFeedPaneOpen(page);
  await sleep(350);

  await page.evaluate(() => {
    window.__perfReset();
    window.__perfStartRaf();
    const ta = document.querySelector("textarea");
    if (ta) ta.focus();
  });
  if (doTrace) await startCdpTrace(cdp);

  const resizePromise = spawnWin32Async("continuous_resize", proc.pid, ["-DurationMs", "2800"]);

  let airspaceLeaks = 0;
  let restoreFailures = 0;
  const toggleLatencies = [];

  for (let i = 0; i < 8; i++) {
    const t0 = await page.evaluate(() => performance.now());
    await page.keyboard.press("Control+k");
    await page.locator('[role="dialog"]').first().waitFor({ state: "visible", timeout: 5000 });
    const dt = await page.evaluate((s) => new Promise((res) => requestAnimationFrame(() => res(performance.now() - s))), t0);
    toggleLatencies.push(dt);
    await sleep(45);
    if (i % 2 === 0) {
      const openSnap = runWin32("inspect", proc.pid);
      if (openSnap.feed && openSnap.feed.Visible) airspaceLeaks++;
    }

    await page.keyboard.press("Escape");
    await page.locator('[role="dialog"]').first().waitFor({ state: "hidden", timeout: 5000 });
    await page.evaluate(() => {
      if (document.activeElement === document.body || !document.activeElement) {
        window.__perf.focusLosses++;
      }
    });
    await sleep(45);

    const pill = page.locator('button[title="Switch active model"]').first();
    await pill.click({ timeout: 5000 });
    await sleep(45);
    if (i % 2 === 1) {
      const popSnap = runWin32("inspect", proc.pid);
      if (popSnap.feed && popSnap.feed.Visible) airspaceLeaks++;
    }
    await pill.click({ timeout: 5000 });
    await sleep(45);
  }

  await resizePromise;
  await sleep(250);
  const finalSnap = runWin32("inspect", proc.pid);
  if (!finalSnap.feed) throw new Error("J4 native feed child HWND missing at end");
  if (!finalSnap.feed.Visible) restoreFailures++;
  const expFinal = await getExpectedFeedRect(page, finalSnap);
  const finalErrPx = calcRectErrorPx(expFinal, finalSnap.feed);

  const metrics = await collectPerfMetrics(page, 59);
  if (doTrace) {
    metrics.traceEvents = await stopCdpTrace(cdp, path.join(outDir, `${runLabel}_trace.json`));
  }
  metrics.airspaceLeaks = airspaceLeaks;
  metrics.restoreFailures = restoreFailures;
  metrics.finalFeedErrorPx = finalErrPx;
  metrics.toggleLatencyP95Ms = percentile(toggleLatencies, 95);
  return metrics;
}

async function runJ5(page, cdp, dataDir, outDir, runLabel, doTrace, isLoopback) {
  await dismissUpdateToast(page);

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
    for (let l = 0; l < 250; l++) lines.push(`export const item_${f}_${l} = "baseline_value_${l}";`);
    fs.writeFileSync(path.join(wsRoot, rel), lines.join("\n"));
  }
  const cpId = await page.evaluate(async (files) => {
    const r = await fetch("/api/checkpoints", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "create", label: "perf-j5-diff", affectedFiles: files }),
    });
    const d = await r.json();
    return d.id || d.checkpoint?.id;
  }, affectedFiles);
  if (!cpId) throw new Error("J5 failed to create host checkpoint");

  for (let f = 0; f < 6; f++) {
    const rel = `_perf_diff_fixture/module_${f}.ts`;
    const lines = [];
    for (let l = 0; l < 250; l++) {
      lines.push(
        l % 3 === 0
          ? `export const item_${f}_${l} = "updated_value_${l}_rev2";`
          : `export const item_${f}_${l} = "baseline_value_${l}";`
      );
    }
    fs.writeFileSync(path.join(wsRoot, rel), lines.join("\n"));
  }

  await installPerfObservers(page);
  await selectModel(page, MODEL_ID);
  const toolsOffBtn = page.getByRole("button", { name: "Tools off", exact: true });
  if (await toolsOffBtn.count()) {
    await toolsOffBtn.click({ timeout: 5000 });
  }

  await page.evaluate(() => {
    window.__perfReset();
    window.__perfStartRaf();
    const ta = document.querySelector("textarea");
    if (ta) ta.focus();
  });
  if (doTrace) await startCdpTrace(cdp);

  // 1. Deterministic tool approval step (triggers real edit_file -> ToolApprovalModal -> Approve once -> creates Review card)
  let approvalMs = null;
  let approvalCompleted = false;
  if (isLoopback) {
    const apprStart = await page.evaluate(() => performance.now());
    await page.locator("textarea").first().fill(`[APPROVE_TOOL:${runLabel}] Edit _perf_diff_fixture/module_0.ts`);
    await page.getByRole("button", { name: "Send message", exact: true }).first().click({ timeout: 5000 });
    const approveOnceBtn = page.getByRole("button", { name: "Approve once", exact: true });
    await approveOnceBtn.waitFor({ state: "visible", timeout: 15000 });
    await approveOnceBtn.click({ timeout: 5000 });
    await approveOnceBtn.waitFor({ state: "hidden", timeout: 10000 });
    await page.waitForFunction(
      () => !document.querySelector('button[aria-label="Stop generation"]'),
      undefined,
      { timeout: 15000 }
    );
    approvalMs = await page.evaluate((s) => performance.now() - s, apprStart);
    approvalCompleted = true;
  }

  // 2. Open DiffReviewModal via real Review button, strictly scoped to dialog, switch 3 files, close cleanly
  let diffReviewMs = null;
  if (isLoopback) {
    const diffStart = await page.evaluate(() => performance.now());
    const reviewBtn = page.getByRole("button", { name: /^Review$/i }).first();
    await reviewBtn.waitFor({ state: "visible", timeout: 10000 });
    await reviewBtn.click({ timeout: 5000 });
    const diffDialog = page.getByRole("dialog", { name: "Review file changes and hunks" });
    await diffDialog.waitFor({ state: "visible", timeout: 8000 });

    for (let fi = 1; fi <= 3; fi++) {
      const fileBtn = diffDialog.locator("aside button", { hasText: `module_${fi}.ts` }).first();
      await fileBtn.waitFor({ state: "visible", timeout: 5000 });
      await fileBtn.click({ timeout: 5000 });
      await sleep(30);
    }
    const closeBtn = diffDialog.getByRole("button", { name: "Close diff review" });
    await closeBtn.click({ timeout: 5000 });
    await diffDialog.waitFor({ state: "hidden", timeout: 5000 });
    diffReviewMs = await page.evaluate((s) => performance.now() - s, diffStart);
  }

  // 3. Start streaming run in a fresh chat, trigger 275KB RAG document indexing, and cancel immediately (no artificial sleep)
  await page.getByRole("button", { name: /New Chat/i }).first().click({ timeout: 5000 });
  await sleep(200);
  const toolsOnBtn = page.getByRole("button", { name: "Tools on", exact: true });
  if (await toolsOnBtn.count()) {
    await toolsOnBtn.click({ timeout: 5000 });
  }
  const bigDocPath = path.join(perfDir, "large_rag_corpus.txt");
  const chunkLine = "Sanctum local vector store indexing benchmark paragraph with distinct tokens alpha beta gamma delta epsilon.\n";
  fs.writeFileSync(bigDocPath, chunkLine.repeat(2600));

  await page.locator("textarea").first().fill("Write a 350-word technical explanation of lock-free ring buffers and memory ordering.");
  await page.getByRole("button", { name: "Send message", exact: true }).first().click({ timeout: 5000 });
  await waitForStreamingStart(page);

  const indexStart = await page.evaluate(() => performance.now());
  const fileInput = page.locator('input[type="file"]').first();
  if (!(await fileInput.count())) throw new Error("J5 hidden file input not found");
  await fileInput.setInputFiles(bigDocPath);
  const indexSetFilesMs = await page.evaluate((s) => performance.now() - s, indexStart);

  const cancelStart = await page.evaluate(() => performance.now());
  const strayDialog = await page.evaluate(() => {
    const d = document.querySelector('[role="dialog"]');
    return d ? d.innerText.slice(0, 200) : null;
  });
  if (strayDialog) throw new Error(`J5 unexpected dialog blocking Stop generation: ${JSON.stringify(strayDialog)}`);
  const stopBtn = page.locator('button[aria-label="Stop generation"]').first();
  await stopBtn.waitFor({ state: "visible", timeout: 5000 });
  await stopBtn.click({ timeout: 5000 });
  await page.waitForFunction(
    () => !document.querySelector('button[aria-label="Stop generation"]'),
    undefined,
    { timeout: 10000 }
  );
  const cancelLatencyMs = await page.evaluate((s) => performance.now() - s, cancelStart);

  const metrics = await collectPerfMetrics(page, 59);
  if (doTrace) {
    metrics.traceEvents = await stopCdpTrace(cdp, path.join(outDir, `${runLabel}_trace.json`));
  }
  metrics.diffReviewMs = diffReviewMs !== null ? Number(diffReviewMs.toFixed(2)) : null;
  metrics.approvalCompleted = approvalCompleted;
  metrics.approvalMs = approvalMs !== null ? Number(approvalMs.toFixed(2)) : null;
  metrics.indexSetFilesMs = Number(indexSetFilesMs.toFixed(2));
  metrics.cancelLatencyMs = Number(cancelLatencyMs.toFixed(2));
  return metrics;
}

async function runOne(exePath, buildLabel, journey, runIdx, outDir, doTrace, enginePort, isLoopback) {
  const dataDir = path.join(os.tmpdir(), `sanctum_perf_${buildLabel}_${journey}_r${runIdx}_${Date.now()}`);
  const runLabel = `${buildLabel}_${journey}_r${runIdx}`;
  let proc = null;
  let browser = null;
  try {
    const launched = await launchSanctum(exePath, dataDir, enginePort);
    proc = launched.proc;
    browser = launched.browser;
    const page = launched.page;
    const cdp = await page.context().newCDPSession(page);
    let m;
    if (journey === "J1") m = await runJ1(page, cdp, dataDir, outDir, runLabel, doTrace);
    else if (journey === "J2") m = await runJ2(page, cdp, proc, dataDir, outDir, runLabel, doTrace);
    else if (journey === "J3") m = await runJ3(page, cdp, proc, outDir, runLabel, doTrace);
    else if (journey === "J4") m = await runJ4(page, cdp, proc, outDir, runLabel, doTrace);
    else if (journey === "J5") m = await runJ5(page, cdp, dataDir, outDir, runLabel, doTrace, isLoopback);
    m.run = runIdx;
    m.build = buildLabel;
    m.valid = true;
    m.traced = doTrace;
    return m;
  } catch (err) {
    return { run: runIdx, build: buildLabel, valid: false, traced: doTrace, error: err.message };
  } finally {
    if (proc || browser) await killSanctum(proc, browser);
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {}
  }
}

async function main() {
  const opts = parseArgs();
  const outDir = path.join(ROOT, "evals", "results", "perf", opts.tag);
  fs.mkdirSync(outDir, { recursive: true });

  const needsLoopback = !opts.realModelOnly && (opts.useLoopbackForAll || opts.journeys.includes("J5"));
  let loopbackServer = null;
  if (needsLoopback) {
    loopbackServer = await startLoopbackOllama(LOOPBACK_PORT, MODEL_ID);
    console.log(`Loopback Ollama started on 127.0.0.1:${LOOPBACK_PORT}`);
  }

  try {
    const builds = opts.alternating
      ? [
          { label: "old", exe: opts.oldExe },
          { label: "new", exe: opts.newExe },
        ]
      : [{ label: opts.tag, exe: opts.exePath }];

    const results = {
      harnessVersion: HARNESS_VERSION,
      tag: opts.tag,
      timestamp: new Date().toISOString(),
      model: MODEL_ID,
      realModelOnly: opts.realModelOnly,
      traceMode: opts.traceMode,
      alternating: opts.alternating,
      builds: builds.map((b) => ({ label: b.label, exe: b.exe })),
      targetValidRuns: opts.runs,
      journeys: {},
    };

    for (const j of opts.journeys) {
      results.journeys[j] = {};
      for (const b of builds) results.journeys[j][b.label] = [];

      const useLoopbackHere = !opts.realModelOnly && (opts.useLoopbackForAll || j === "J5");
      const enginePort = useLoopbackHere ? LOOPBACK_PORT : null;

      for (let r = 1; r <= opts.runs; r++) {
        // Alternate order on even/odd iterations if desired, or strictly old then new per pair
        for (const b of builds) {
          const doTrace = opts.traceMode === "all" || (opts.traceMode === "run1" && r === 1);
          let attempt = 0;
          let m = null;
          // Retry up to 2 times only if an infra/launch error occurred; still record every invalid run!
          while (attempt < 2) {
            attempt++;
            console.log(`[${opts.tag}] ${j} ${b.label} r${r}${attempt > 1 ? ` (retry ${attempt})` : ""}${doTrace ? " [TRACE]" : ""}...`);
            m = await runOne(b.exe, b.label, j, r, outDir, doTrace, enginePort, useLoopbackHere);
            results.journeys[j][b.label].push(m);
            if (m.valid) {
              console.log(
                `  -> OK ${j} ${b.label} r${r}:`,
                JSON.stringify({
                  inpP95: m.inpP95Ms,
                  keyP95: m.keyToNextPaintP95Ms,
                  maxBlock: m.maxBlockMs,
                  missedPct: m.missedFramePct,
                  feedErr: m.feedMaxErrorPx ?? m.finalFeedErrorPx,
                  settleMs: m.feedMaxSettleMs,
                  scrollJumps: m.scrollJumps,
                  diffMs: m.diffReviewMs,
                  apprMs: m.approvalMs,
                  cancelMs: m.cancelLatencyMs,
                })
              );
              break;
            } else {
              console.log(`  !! INVALID ${j} ${b.label} r${r}: ${m.error}`);
            }
          }
        }
      }
    }

    const outJson = path.join(outDir, "summary.json");
    fs.writeFileSync(outJson, JSON.stringify(results, null, 2));
    console.log(`\nSaved verification results to ${outJson}`);
  } finally {
    if (loopbackServer) await loopbackServer.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
