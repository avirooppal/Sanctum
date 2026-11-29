#!/usr/bin/env node
/**
 * E0 Zero-Egress Event Analyzer
 * Evaluates WFP Connection events (5156 allowed, 5157 blocked) and
 * Microsoft-Windows-DNS-Client events against a tracked process tree.
 *
 * Fails on ANY non-loopback connection attempt (even if blocked) or
 * non-loopback DNS query attributable to the tracked process tree.
 */
import fs from "node:fs";
import path from "node:path";

export function isLoopbackAddress(addr, allowedAddrs = ["127.0.0.1", "::1", "0.0.0.0", "::"]) {
  if (!addr) return false;
  const clean = String(addr).trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (allowedAddrs.includes(clean)) return true;
  if (clean.startsWith("127.")) return true;
  if (clean === "::ffff:127.0.0.1") return true;
  return false;
}

export function isLoopbackHostname(host, allowedHosts = ["localhost", "127.0.0.1", "::1"]) {
  if (!host) return true;
  const clean = String(host).trim().toLowerCase().replace(/\.$/, "");
  return allowedHosts.includes(clean);
}

export function buildTrackedPidSet(rootPids, processEvents) {
  const tracked = new Set(rootPids.map((p) => Number(p)).filter((p) => Number.isFinite(p) && p > 0));
  let changed = true;
  while (changed) {
    changed = false;
    for (const ev of processEvents || []) {
      const pid = Number(ev.pid);
      const ppid = Number(ev.ppid);
      if (tracked.has(ppid) && pid > 0 && !tracked.has(pid)) {
        tracked.add(pid);
        changed = true;
      }
    }
  }
  return tracked;
}

export function matchesException(violation, exceptions = []) {
  for (const ex of exceptions) {
    if (ex.kind && ex.kind !== violation.kind) continue;
    if (ex.processName && !String(violation.processName || "").toLowerCase().endsWith(String(ex.processName).toLowerCase())) continue;
    if (ex.destAddress && ex.destAddress !== violation.destAddress) continue;
    if (ex.queryName && ex.queryName.toLowerCase() !== String(violation.queryName || "").toLowerCase()) continue;
    if (!ex.reason) continue;
    return ex;
  }
  return null;
}

export function evaluateCapture(capture, config = {}) {
  const allowedAddrs = config.allowedLoopbackAddresses || ["127.0.0.1", "::1", "0.0.0.0", "::"];
  const allowedHosts = config.allowedLoopbackHostnames || ["localhost", "127.0.0.1", "::1"];
  const exceptions = config.exceptions || [];

  const trackedPids = buildTrackedPidSet(capture.rootPids || [], capture.processEvents || []);
  const pidNames = new Map();
  for (const ev of capture.processEvents || []) {
    if (ev.pid && ev.name) pidNames.set(Number(ev.pid), String(ev.name));
  }

  const violations = [];
  const excepted = [];
  const positiveControlHits = [];
  const positiveControlTarget = capture.positiveControlTarget || null;

  for (const ev of capture.wfpEvents || []) {
    const pid = Number(ev.pid);
    if (!trackedPids.has(pid)) continue;
    const dest = String(ev.destAddress || "").trim();
    if (isLoopbackAddress(dest, allowedAddrs)) continue;

    const record = {
      kind: "wfp",
      eventId: Number(ev.eventId), // 5156 allowed, 5157 blocked
      pid,
      processName: ev.processName || pidNames.get(pid) || "unknown",
      destAddress: dest,
      destPort: Number(ev.destPort || 0),
      protocol: ev.protocol || "",
      timestamp: ev.timestamp || ""
    };

    if (positiveControlTarget && positiveControlTarget.destAddress && dest === positiveControlTarget.destAddress) {
      positiveControlHits.push(record);
      continue;
    }

    const ex = matchesException(record, exceptions);
    if (ex) {
      excepted.push({ ...record, exceptionReason: ex.reason });
    } else {
      violations.push(record);
    }
  }

  for (const ev of capture.dnsEvents || []) {
    const pid = Number(ev.pid);
    if (!trackedPids.has(pid)) continue;
    const query = String(ev.queryName || "").trim();
    if (isLoopbackHostname(query, allowedHosts)) continue;

    const record = {
      kind: "dns",
      eventId: Number(ev.eventId || 3006),
      pid,
      processName: ev.processName || pidNames.get(pid) || "unknown",
      queryName: query,
      timestamp: ev.timestamp || ""
    };

    if (
      positiveControlTarget &&
      positiveControlTarget.queryName &&
      query.toLowerCase() === positiveControlTarget.queryName.toLowerCase()
    ) {
      positiveControlHits.push(record);
      continue;
    }

    const ex = matchesException(record, exceptions);
    if (ex) {
      excepted.push({ ...record, exceptionReason: ex.reason });
    } else {
      violations.push(record);
    }
  }

  const positiveControlRequired = Boolean(positiveControlTarget);
  const positiveControlPassed = !positiveControlRequired || positiveControlHits.length > 0;
  const pass = violations.length === 0 && positiveControlPassed;

  return {
    pass,
    trackedPidCount: trackedPids.size,
    violationCount: violations.length,
    exceptedCount: excepted.length,
    positiveControlRequired,
    positiveControlPassed,
    positiveControlHits,
    violations,
    excepted
  };
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("parse_events.mjs")) {
  const capturePath = process.argv[2];
  const exceptionsPath = process.argv[3] || path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "exceptions.json");
  if (!capturePath) {
    console.error("Usage: node parse_events.mjs <capture.json> [exceptions.json]");
    process.exit(2);
  }
  const capture = JSON.parse(fs.readFileSync(capturePath, "utf-8"));
  const config = fs.existsSync(exceptionsPath) ? JSON.parse(fs.readFileSync(exceptionsPath, "utf-8")) : {};
  const result = evaluateCapture(capture, config);
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.pass ? 0 : 1);
}
