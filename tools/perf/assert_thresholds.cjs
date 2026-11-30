/**
 * Independent threshold gate for Sanctum 5-journey performance runs.
 * Usage: node tools/perf/assert_thresholds.cjs evals/results/perf/after/summary.json
 * Exits 0 if all fixed thresholds pass, 1 if any threshold fails.
 */
const fs = require("fs");

const summaryPath = process.argv[2];
if (!summaryPath || !fs.existsSync(summaryPath)) {
  console.error("Usage: node tools/perf/assert_thresholds.cjs <summary.json>");
  process.exit(2);
}

const data = JSON.parse(fs.readFileSync(summaryPath, "utf8"));

const THRESHOLDS = {
  inpP95MaxMs: 100,
  maxMainThreadBlockMs: 50,
  missedFrameMaxPct: 5,
  feedMaxErrorPx: 1,
  feedMaxSettleMs: 100,
  zeroAllowed: 0,
};

const failures = [];
const rows = [];

for (const [journey, runs] of Object.entries(data.journeys || {})) {
  const valid = runs.filter((r) => !r.error);
  if (valid.length === 0) {
    failures.push(`${journey}: 0 valid runs`);
    continue;
  }

  const maxInpP95 = Math.max(...valid.map((r) => Math.max(r.inpP95Ms || 0, r.keyToNextPaintP95Ms || 0)));
  const maxBlock = Math.max(...valid.map((r) => r.maxBlockMs || 0));
  const maxMissedPct = Math.max(...valid.map((r) => r.missedFramePct || 0));
  const totalBlanks = valid.reduce((a, r) => a + (r.blankFrames || 0), 0);
  const totalClipped = valid.reduce((a, r) => a + (r.clippedControls || 0), 0);
  const totalFocusLoss = valid.reduce((a, r) => a + (r.focusLosses || 0), 0);
  const totalScrollJumps = valid.reduce((a, r) => a + (r.scrollJumps || 0), 0);

  if (maxInpP95 >= THRESHOLDS.inpP95MaxMs) failures.push(`${journey}: INP p95 ${maxInpP95}ms >= 100ms`);
  if (maxBlock > THRESHOLDS.maxMainThreadBlockMs) failures.push(`${journey}: max main-thread block ${maxBlock}ms > 50ms`);
  if (maxMissedPct > THRESHOLDS.missedFrameMaxPct) failures.push(`${journey}: missed frames ${maxMissedPct}% > 5%`);
  if (totalBlanks > 0) failures.push(`${journey}: blank flashes = ${totalBlanks}`);
  if (totalClipped > 0) failures.push(`${journey}: clipped controls = ${totalClipped}`);
  if (totalFocusLoss > 0) failures.push(`${journey}: focus losses = ${totalFocusLoss}`);
  if (totalScrollJumps > 0) failures.push(`${journey}: scroll jumps = ${totalScrollJumps}`);

  let feedErr = null;
  let feedSettle = null;
  if (journey === "J3" || journey === "J4") {
    const errs = valid.map((r) => r.feedMaxErrorPx ?? r.finalFeedErrorPx).filter((v) => v != null);
    if (errs.length) {
      feedErr = Math.max(...errs);
      if (feedErr > THRESHOLDS.feedMaxErrorPx) failures.push(`${journey}: feed error ${feedErr}px > 1px`);
    }
    if (journey === "J3") {
      const settles = valid.map((r) => r.feedMaxSettleMs).filter((v) => v != null);
      if (settles.length) {
        feedSettle = Math.max(...settles);
        if (feedSettle > THRESHOLDS.feedMaxSettleMs) failures.push(`${journey}: feed settle ${feedSettle}ms > 100ms`);
      }
    }
    if (journey === "J4") {
      const leaks = valid.reduce((a, r) => a + (r.airspaceLeaks || 0), 0);
      if (leaks > 0) failures.push(`${journey}: airspace leaks = ${leaks}`);
    }
  }

  rows.push({
    journey,
    runs: `${valid.length}/${runs.length}`,
    maxInpP95,
    maxBlock,
    maxMissedPct,
    feedErr,
    feedSettle,
    blanks: totalBlanks,
    clipped: totalClipped,
    focusLoss: totalFocusLoss,
  });
}

console.table(rows);
if (failures.length) {
  console.error("\nFAILED THRESHOLDS:");
  for (const f of failures) console.error("  -", f);
  process.exit(1);
}
console.log("\nALL FIXED THRESHOLDS PASSED.");
process.exit(0);
