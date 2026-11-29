import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { generateWiringInventory } from "../tools/generate_wiring_inventory.mjs";

const ROOT = process.cwd();

describe("W1: Wiring inventory generator & 5-orphan seeded detection", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sanctum-w1-"));

  after(() => {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  });

  test("seeded fixture: detects all 5 orphan kinds while keeping wired items clean", () => {
    const fx = path.join(tmpRoot, "fixture");
    fs.mkdirSync(path.join(fx, "tools", "native"), { recursive: true });
    fs.mkdirSync(path.join(fx, "src", "app"), { recursive: true });
    fs.mkdirSync(path.join(fx, "src", "lib"), { recursive: true });

    // C# side: 1 wired route + 1 orphan route, 1 wired setting + 1 orphan setting, 1 wired msg + 1 orphan msg
    fs.writeFileSync(
      path.join(fx, "tools", "native", "MockHost.cs"),
      `
      if (path == "/v1/wired/ping") {
        var x = settings["general.wiredSetting"];
        _wvCore.PostWebMessageAsJson(new { type = "wiredMsg" });
        _wvCore.PostWebMessageAsJson(new { type = "orphanCsWebMsg" });
      }
      if (path == "/v1/orphan/never-called") {
        var y = settings["general.orphanReadOnlySetting"];
      }
      `,
      "utf-8"
    );

    // Reachable UI entry point
    fs.writeFileSync(
      path.join(fx, "src", "app", "page.tsx"),
      `
      import { helper } from "@/lib/wired_helper";
      export default function Page() {
        fetch("/v1/wired/ping");
        fetch("/v1/ghost/unmatched-ui-call");
        setSetting("general.wiredSetting", true);
        if (msg.type === "wiredMsg") helper();
        return null;
      }
      `,
      "utf-8"
    );

    // Wired helper module
    fs.writeFileSync(
      path.join(fx, "src", "lib", "wired_helper.ts"),
      `export function helper() { return 1; }\n`,
      "utf-8"
    );

    // Unreachable orphan TS module
    fs.writeFileSync(
      path.join(fx, "src", "lib", "orphan_dead_module.ts"),
      `export function neverImported() { return 42; }\n`,
      "utf-8"
    );

    const inv = generateWiringInventory(fx);

    // 1. Orphan C# route detected; wired route not orphaned
    assert.ok(inv.orphans.csRoutes.includes("/v1/orphan/never-called"), "Must find orphan C# route");
    assert.equal(inv.orphans.csRoutes.includes("/v1/wired/ping"), false);

    // 2. Unmatched UI call detected
    assert.ok(inv.orphans.uiCalls.includes("/v1/ghost/unmatched-ui-call"), "Must find unmatched UI call");
    assert.equal(inv.orphans.uiCalls.includes("/v1/wired/ping"), false);

    // 3. Orphan settings key detected; wired setting has both reader & writer
    assert.ok(
      inv.orphans.settingsKeys.some((s: any) => s.key === "general.orphanReadOnlySetting"),
      "Must find orphan setting key"
    );
    assert.equal(
      inv.orphans.settingsKeys.some((s: any) => s.key === "general.wiredSetting"),
      false
    );

    // 4. Orphan web message detected; wired web message not orphaned
    assert.ok(inv.orphans.webMessages.includes("orphanCsWebMsg"), "Must find orphan web message");
    assert.equal(inv.orphans.webMessages.includes("wiredMsg"), false);

    // 5. Unreachable TS module detected; wired helper reachable
    assert.ok(inv.orphans.tsModules.includes("src/lib/orphan_dead_module.ts"), "Must find unreachable TS module");
    assert.equal(inv.orphans.tsModules.includes("src/lib/wired_helper.ts"), false);
  });

  test("Sanctum repo wiring inventory generates cleanly with 0 unmatched UI calls", () => {
    const inv = generateWiringInventory(ROOT);
    assert.ok(inv.summary.csRoutesCount >= 100);
    assert.ok(inv.summary.uiCallsCount >= 50);
    assert.equal(inv.summary.unmatchedUiCallsCount, 0, `Unmatched UI calls: ${inv.orphans.uiCalls.join(", ")}`);
    assert.ok(inv.w2LegacyAudit.coreAi.length > 0);
    assert.ok(inv.w2LegacyAudit.srcAppApi.length > 0);
  });
});
