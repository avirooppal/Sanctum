#!/usr/bin/env node
/**
 * W1 Wiring Inventory Generator (offline, zero external network dependencies)
 * Produces wiring.json with 5 structured lists + orphan detection + W2 legacy audit:
 *   1. csRoutes       (C# routes in tools/native/**)
 *   2. uiCalls        (UI fetch / protocol calls in src/** & apps/ui/**)
 *   3. settingsKeys   (readers & writers across C# and TS)
 *   4. webMessages    (C# <-> TS WebView2 message types)
 *   5. tsModules      (reachability from app entry points + W2 core/ai & src/app/api classification)
 */
import fs from "node:fs";
import path from "node:path";

const SKIP_DIRS = new Set(["node_modules", ".next", "out", "bin", "obj", ".git", "__pycache__"]);

function walkFiles(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, exts, out);
    } else if (exts.some((e) => entry.name.endsWith(e))) {
      out.push(full);
    }
  }
  return out;
}

function normRel(rootDir, fullPath) {
  return path.relative(rootDir, fullPath).replace(/\\/g, "/");
}

function normalizeRoutePattern(raw) {
  if (!raw) return "";
  let r = raw.trim().split("?")[0].replace(/\/+$/, "");
  if (!r.startsWith("/")) return "";
  // Normalize template interpolations like ${id} or :id
  r = r.replace(/\$\{[^}]+\}/g, ":param").replace(/:[A-Za-z0-9_]+/g, ":param");
  return r;
}

function routeMatches(csRoute, uiCall) {
  if (csRoute === uiCall) return true;
  if (csRoute.endsWith("/")) {
    return uiCall.startsWith(csRoute);
  }
  const csParts = csRoute.split("/");
  const uiParts = uiCall.split("/");
  if (csParts.length !== uiParts.length) {
    // Prefix match for C# StartsWith("/v1/sessions/") style routes
    if (uiCall.startsWith(csRoute + "/")) return true;
    return false;
  }
  for (let i = 0; i < csParts.length; i++) {
    if (csParts[i] === ":param" || uiParts[i] === ":param") continue;
    if (csParts[i] !== uiParts[i]) return false;
  }
  return true;
}

function extractCsRoutes(rootDir) {
  const csFiles = walkFiles(path.join(rootDir, "tools", "native"), [".cs"]);
  const routesMap = new Map();

  const patterns = [
    /path\s*==\s*"(\/(?:v1|api)\/[^"]+)"/g,
    /path\.StartsWith\(\s*"(\/(?:v1|api)\/[^"]+)"/g,
    /\(\s*"(?:GET|POST|PUT|DELETE|PATCH)"\s*,\s*"(\/(?:v1|api)\/[^"]+)"/g,
  ];

  for (const file of csFiles) {
    const rel = normRel(rootDir, file);
    const lines = fs.readFileSync(file, "utf-8").split(/\r?\n/);
    lines.forEach((line, idx) => {
      for (const rx of patterns) {
        rx.lastIndex = 0;
        let m;
        while ((m = rx.exec(line)) !== null) {
          const norm = normalizeRoutePattern(m[1]);
          if (!norm) continue;
          if (!routesMap.has(norm)) routesMap.set(norm, []);
          routesMap.get(norm).push({ file: rel, line: idx + 1 });
        }
      }
    });
  }

  return Array.from(routesMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([route, locations]) => ({ route, locations }));
}

function extractUiCalls(rootDir) {
  const tsFiles = [
    ...walkFiles(path.join(rootDir, "src"), [".ts", ".tsx"]),
    ...walkFiles(path.join(rootDir, "apps", "ui"), [".ts", ".tsx"]),
  ].filter((f) => !normRel(rootDir, f).startsWith("src/app/api/"));

  const callsMap = new Map();
  const rx = /(?:fetch|apiFetch|request|harnessFetch)\s*\(\s*[`'"](?:https?:\/\/[^/]+)?(\/(?:v1|api)\/[^`'"]+)[`'"]/g;

  for (const file of tsFiles) {
    const rel = normRel(rootDir, file);
    const lines = fs.readFileSync(file, "utf-8").split(/\r?\n/);
    lines.forEach((line, idx) => {
      rx.lastIndex = 0;
      let m;
      while ((m = rx.exec(line)) !== null) {
        const norm = normalizeRoutePattern(m[1]);
        if (!norm) continue;
        if (!callsMap.has(norm)) callsMap.set(norm, []);
        callsMap.get(norm).push({ file: rel, line: idx + 1 });
      }
    });
  }

  return Array.from(callsMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([call, locations]) => ({ call, locations }));
}

function extractSettingsKeys(rootDir) {
  const allFiles = [
    ...walkFiles(path.join(rootDir, "tools", "native"), [".cs"]),
    ...walkFiles(path.join(rootDir, "src"), [".ts", ".tsx"]),
    ...walkFiles(path.join(rootDir, "apps", "ui"), [".ts", ".tsx"]),
  ];

  const keyRx = /["']((?:general|appearance|assistants|privacy|shortcuts|hardware|models|engine|feed|vault|memory|mcp|agent|network)\.[A-Za-z0-9_.-]+)["']/g;
  const settings = new Map();

  for (const file of allFiles) {
    const rel = normRel(rootDir, file);
    const lines = fs.readFileSync(file, "utf-8").split(/\r?\n/);
    lines.forEach((line, idx) => {
      keyRx.lastIndex = 0;
      let m;
      while ((m = keyRx.exec(line)) !== null) {
        const key = m[1];
        if (!settings.has(key)) settings.set(key, { readers: [], writers: [] });
        const entry = settings.get(key);
        const isWrite =
          /\b(?:setSetting|updateSetting|saveSetting|persistSetting)\b/i.test(line) ||
          new RegExp(`\\["${key.replace(/\./g, "\\.")}"\\]\\s*=`).test(line) ||
          /POST.*\/api\/settings/.test(line);
        const loc = { file: rel, line: idx + 1 };
        if (isWrite) entry.writers.push(loc);
        else entry.readers.push(loc);
      }
    });
  }

  return Array.from(settings.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, rw]) => ({
      key,
      readers: rw.readers,
      writers: rw.writers,
      orphanKind:
        rw.readers.length === 0 ? "write-only" : rw.writers.length === 0 ? "read-only" : null,
    }));
}

function extractWebMessages(rootDir) {
  const csFiles = walkFiles(path.join(rootDir, "tools", "native"), [".cs"]);
  const tsFiles = [
    ...walkFiles(path.join(rootDir, "src"), [".ts", ".tsx"]),
    ...walkFiles(path.join(rootDir, "apps", "ui"), [".ts", ".tsx"]),
  ];

  const csSend = new Set();
  const csRecv = new Set();
  const tsSend = new Set();
  const tsRecv = new Set();

  for (const file of csFiles) {
    const text = fs.readFileSync(file, "utf-8");
    for (const m of text.matchAll(/PostWebMessageAsJson\([^)]*type\s*=\s*"([A-Za-z0-9_.:-]+)"/g)) {
      csSend.add(m[1]);
    }
    for (const m of text.matchAll(/SpeechEvent\(\s*"([A-Za-z0-9_.:-]+)"/g)) {
      csSend.add(m[1]);
    }
    for (const m of text.matchAll(/(?:msgType|type)\s*==\s*"([A-Za-z0-9_.:-]+)"/g)) {
      csRecv.add(m[1]);
    }
  }

  for (const file of tsFiles) {
    const text = fs.readFileSync(file, "utf-8");
    for (const m of text.matchAll(/postMessage\(\s*(?:JSON\.stringify\()?\s*\{[^}]*type\s*:\s*["']([A-Za-z0-9_.:-]+)["']/g)) {
      tsSend.add(m[1]);
    }
    for (const m of text.matchAll(/(?:data|msg|payload)\??\.type\s*===\s*["']([A-Za-z0-9_.:-]+)["']/g)) {
      tsRecv.add(m[1]);
    }
  }

  const allNames = new Set([...csSend, ...csRecv, ...tsSend, ...tsRecv]);
  return Array.from(allNames)
    .sort()
    .map((name) => {
      const sentByCs = csSend.has(name);
      const handledByTs = tsRecv.has(name);
      const sentByTs = tsSend.has(name);
      const handledByCs = csRecv.has(name);
      const orphan =
        (sentByCs && !handledByTs) ||
        (sentByTs && !handledByCs) ||
        (!sentByCs && !sentByTs);
      return { name, sentByCs, handledByTs, sentByTs, handledByCs, orphan };
    });
}

function resolveTsImport(rootDir, fromFile, spec) {
  let base = null;
  if (spec.startsWith("@/")) {
    base = path.join(rootDir, "src", spec.slice(2));
  } else if (spec.startsWith("@core/")) {
    base = path.join(rootDir, "core", spec.slice(6));
  } else if (spec.startsWith(".")) {
    base = path.resolve(path.dirname(fromFile), spec);
  } else {
    return null;
  }

  const candidates = [
    base,
    base + ".ts",
    base + ".tsx",
    base + ".js",
    base + ".mjs",
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
    path.join(base, "index.js"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) {
      return normRel(rootDir, c);
    }
  }
  return null;
}

function extractImports(filePath) {
  const text = fs.readFileSync(filePath, "utf-8");
  const specs = [];
  const rx = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;
  let m;
  while ((m = rx.exec(text)) !== null) {
    const s = m[1] || m[2];
    if (s) specs.push(s);
  }
  return specs;
}

function analyzeTsReachability(rootDir) {
  const srcFiles = walkFiles(path.join(rootDir, "src"), [".ts", ".tsx"]);
  const coreFiles = walkFiles(path.join(rootDir, "core"), [".ts", ".tsx"]);
  const testFiles = walkFiles(path.join(rootDir, "tests"), [".ts", ".tsx", ".mjs"]);

  const allModules = new Set([
    ...srcFiles.map((f) => normRel(rootDir, f)),
    ...coreFiles.map((f) => normRel(rootDir, f)),
  ]);

  const edges = new Map();
  for (const full of [...srcFiles, ...coreFiles, ...testFiles]) {
    const rel = normRel(rootDir, full);
    const deps = new Set();
    for (const spec of extractImports(full)) {
      const target = resolveTsImport(rootDir, full, spec);
      if (target) deps.add(target);
    }
    edges.set(rel, deps);
  }

  // Entry points: Next.js app pages/layouts/loading/error/global-error
  const entryPoints = Array.from(allModules).filter((rel) =>
    /^src\/app\/(?:.*\/)?(?:page|layout|loading|error|not-found|global-error)\.tsx?$/.test(rel)
  );

  const bfs = (starts) => {
    const visited = new Set();
    const q = [...starts];
    while (q.length > 0) {
      const cur = q.shift();
      if (visited.has(cur)) continue;
      visited.add(cur);
      const deps = edges.get(cur);
      if (deps) {
        for (const d of deps) {
          if (!visited.has(d)) q.push(d);
        }
      }
    }
    return visited;
  };

  const reachableFromApp = bfs(entryPoints);
  const reachableFromTests = bfs(testFiles.map((f) => normRel(rootDir, f)));
  const apiRoutes = Array.from(allModules).filter((rel) => rel.startsWith("src/app/api/"));
  const reachableFromApi = bfs(apiRoutes);

  const modules = Array.from(allModules)
    .sort()
    .map((mod) => {
      let classification = "unreachable";
      if (reachableFromApp.has(mod)) classification = "reachable";
      else if (mod.startsWith("src/app/api/")) classification = "api-route";
      else if (reachableFromApi.has(mod) && reachableFromTests.has(mod)) classification = "api-and-test-only";
      else if (reachableFromApi.has(mod)) classification = "api-only";
      else if (reachableFromTests.has(mod)) classification = "test-only";
      return { module: mod, classification };
    });

  const w2LegacyAudit = {
    coreAi: modules.filter((m) => m.module.startsWith("core/ai/")),
    srcAppApi: modules.filter((m) => m.module.startsWith("src/app/api/")),
  };

  return { entryPoints, modules, w2LegacyAudit };
}

export function generateWiringInventory(rootDir) {
  const csRoutes = extractCsRoutes(rootDir);
  const uiCalls = extractUiCalls(rootDir);
  const settingsKeys = extractSettingsKeys(rootDir);
  const webMessages = extractWebMessages(rootDir);
  const { entryPoints, modules, w2LegacyAudit } = analyzeTsReachability(rootDir);

  const orphanCsRoutes = csRoutes
    .filter((r) => !uiCalls.some((u) => routeMatches(r.route, u.call)))
    .map((r) => r.route);

  const unmatchedUiCalls = uiCalls
    .filter((u) => !csRoutes.some((r) => routeMatches(r.route, u.call)))
    .map((u) => u.call);

  const orphanSettingsKeys = settingsKeys.filter((s) => s.orphanKind !== null).map((s) => ({
    key: s.key,
    orphanKind: s.orphanKind,
  }));

  const orphanWebMessages = webMessages.filter((w) => w.orphan).map((w) => w.name);

  const orphanTsModules = modules.filter((m) => m.classification === "unreachable").map((m) => m.module);

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    summary: {
      csRoutesCount: csRoutes.length,
      uiCallsCount: uiCalls.length,
      settingsKeysCount: settingsKeys.length,
      webMessagesCount: webMessages.length,
      tsModulesCount: modules.length,
      orphanCsRoutesCount: orphanCsRoutes.length,
      unmatchedUiCallsCount: unmatchedUiCalls.length,
      orphanSettingsKeysCount: orphanSettingsKeys.length,
      orphanWebMessagesCount: orphanWebMessages.length,
      orphanTsModulesCount: orphanTsModules.length,
      w2CoreAiTotal: w2LegacyAudit.coreAi.length,
      w2CoreAiReachableFromUi: w2LegacyAudit.coreAi.filter((m) => m.classification === "reachable").length,
      w2SrcAppApiTotal: w2LegacyAudit.srcAppApi.length,
    },
    orphans: {
      csRoutes: orphanCsRoutes,
      uiCalls: unmatchedUiCalls,
      settingsKeys: orphanSettingsKeys,
      webMessages: orphanWebMessages,
      tsModules: orphanTsModules,
    },
    csRoutes,
    uiCalls,
    settingsKeys,
    webMessages,
    tsEntryPoints: entryPoints,
    tsModules: modules,
    w2LegacyAudit,
  };
}

if (process.argv[1]?.endsWith("generate_wiring_inventory.mjs")) {
  const rootDir = process.argv[2] ? path.resolve(process.argv[2]) : process.cwd();
  const outPath = process.argv[3] ? path.resolve(process.argv[3]) : path.join(rootDir, "wiring.json");
  const inv = generateWiringInventory(rootDir);
  fs.writeFileSync(outPath, JSON.stringify(inv, null, 2) + "\n", "utf-8");
  console.log(JSON.stringify(inv.summary, null, 2));
}
