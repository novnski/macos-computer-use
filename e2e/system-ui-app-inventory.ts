// Failure-first public inventory contract proof. The only created apps are uniquely named,
// unlaunched bundles inside the VM's own ~/Applications, removed with verified cleanup.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  realpath,
  rm,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import {
  inventoryExceptionEvidence,
  inventoryMalformedStateEvidence,
} from "./inventory-boundary-e2e.js";
import { duplicateInventoryEvidence } from "./inventory-duplicate-e2e.js";
import {
  engineInventoryProbe,
  inventorySessionOwnershipUncertain,
} from "./inventory-engine-wire.js";

type AppRow = {
  pid?: number;
  bundleId?: string;
  name?: string;
  path?: string;
  isRunning?: boolean;
  isFrontmost?: boolean;
  kind?: string;
  activationPolicy?: string;
};
type JsRow = { id?: string; isRunning?: boolean; kind?: string };
type Probe = {
  workspaceMatches: AppRow[];
  directPID: (AppRow & { activationPolicy?: string }) | null;
  bundleMatches: AppRow[];
  installedFixtureRunningCount: number;
  frontmostPID: number;
  frontmost: AppRow | null;
};
type Structured = { ok: boolean; data?: { apps?: AppRow[] }; error?: unknown };
type Check = { name: string; passed: boolean; detail?: unknown };

export async function applicationInventoryEvidence(options: {
  root: string;
  dir: string;
  fixturePid: number;
  fixtureId: string;
  fixtureApp: string;
  client: Client;
}): Promise<{ passed: boolean; checks: Check[]; artifact: string }> {
  if (
    process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
      encoding: "utf8",
    }).trim() !== "1"
  ) {
    throw new Error("Application inventory fixture requires the verified VM");
  }
  const tag = randomUUID();
  const applications = resolve(homedir(), "Applications");
  const regular = resolve(applications, `MCU-Inventory-Regular-${tag}.app`);
  const accessory = resolve(applications, `MCU-Inventory-Accessory-${tag}.app`);
  const noId = resolve(applications, `MCU-Inventory-NoID-${tag}.app`);
  const alias = resolve(applications, `MCU-Inventory-Alias-${tag}.app`);
  const hidden = resolve(applications, `MCU-Inventory-Hidden-${tag}.app`);
  const invalid = resolve(applications, `MCU-Inventory-Invalid-${tag}.app`);
  const regularId = `dev.novnski.mcu.fixture.inventory.regular.${tag}`;
  const accessoryId = `dev.novnski.mcu.fixture.inventory.accessory.${tag}`;
  const hiddenId = `dev.novnski.mcu.fixture.inventory.hidden.${tag}`;
  const artifact = resolve(options.dir, "app-inventory-evidence.json");
  const probeBinary = resolve(options.dir, "app-inventory-probe");
  const checks: Check[] = [];
  const created: string[] = [];
  let parentCreated = false;
  let failure: unknown;
  let initialProbe: Probe | undefined;
  let finalProbe: Probe | undefined;
  let summary: Record<string, unknown> = {};
  const check = (name: string, passed: boolean, detail?: unknown) =>
    checks.push({ name, passed, ...(detail === undefined ? {} : { detail }) });
  async function bundle(
    path: string,
    id: string,
    title: string,
    agent: boolean,
  ) {
    await mkdir(path); // No recursive deletion of an existing or unrelated directory.
    created.push(path);
    await mkdir(resolve(path, "Contents"));
    await mkdir(resolve(path, "Contents/MacOS"));
    await writeFile(
      resolve(path, "Contents/MacOS/not-executed"),
      "#!/bin/sh\nexit 0\n",
      { mode: 0o755 },
    );
    await writeFile(
      resolve(path, "Contents/Info.plist"),
      `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleName</key><string>${title}</string><key>CFBundleDisplayName</key><string>${title}</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleExecutable</key><string>not-executed</string>${agent ? "<key>LSUIElement</key><true/>" : ""}</dict></plist>`,
    );
  }
  async function publicList(includeBackground: boolean): Promise<AppRow[]> {
    const result = await options.client.callTool({
      name: "macos_list_apps",
      arguments: includeBackground ? { includeBackground: true } : {},
    });
    const output = result.structuredContent as Structured | undefined;
    if (!output?.ok || !Array.isArray(output.data?.apps))
      throw new Error(
        `macos_list_apps failed: ${JSON.stringify(output?.error ?? result.content)}`,
      );
    return output.data.apps;
  }
  const probe = (): Probe =>
    JSON.parse(
      execFileSync(
        probeBinary,
        [String(options.fixturePid), options.fixtureId, regularId],
        { encoding: "utf8", timeout: 5_000, maxBuffer: 64 * 1024 },
      ),
    );
  try {
    if (!existsSync(applications)) {
      await mkdir(applications);
      parentCreated = true;
    }
    await bundle(regular, regularId, "MCU Inventory Regular", false);
    await bundle(accessory, accessoryId, "MCU Inventory Accessory", true);
    await bundle(
      noId,
      `dev.novnski.mcu.fixture.inventory.noid.${tag}`,
      "MCU Inventory No ID",
      false,
    );
    await writeFile(
      resolve(noId, "Contents/Info.plist"),
      `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleName</key><string>MCU Inventory No ID</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleExecutable</key><string>not-executed</string></dict></plist>`,
    );
    const noIdPath = await realpath(noId);
    await bundle(hidden, hiddenId, "MCU Inventory Hidden", false);
    execFileSync("/usr/bin/chflags", ["hidden", hidden]);
    await symlink(regular, alias);
    created.push(alias);
    execFileSync(
      "xcrun",
      [
        "swiftc",
        "-swift-version",
        "5",
        "-framework",
        "AppKit",
        "e2e/AppInventoryProbe.swift",
        "-o",
        probeBinary,
      ],
      { cwd: options.root, stdio: "pipe" },
    );
    initialProbe = probe();
    summary.initialProbe = initialProbe;
    // Run the private same-process diagnostic independently, even if the public list fails.
    try {
      const engine = await engineInventoryProbe(
        options.fixturePid,
        options.fixtureId,
      );
      const payload = engine.data?.data;
      const sameSnapshotFixture = payload?.entries?.filter(
        (row) => row.pid === options.fixturePid,
      );
      summary.engineDiagnostic = {
        ok: engine.ok,
        error: engine.error,
        diagnostic: payload?.diagnostic,
        sameSnapshotFixture,
        sessionLifecycle: engine.sessionLifecycle,
        observedAt: new Date().toISOString(),
      };
      const mode = (payload?.diagnostic as { processMode?: string } | undefined)
        ?.processMode;
      check(
        "verified private engine returned its process mode and raw-snapshot diagnostic",
        engine.ok === true &&
          (mode === "engine_host" || mode === "non_engine_host"),
        summary.engineDiagnostic,
      );
    } catch (error) {
      check(
        "verified private engine returned its process mode and raw-snapshot diagnostic",
        false,
        String(error),
      );
      if (inventorySessionOwnershipUncertain(error)) throw error;
    }
    checks.push(
      ...(await inventoryExceptionEvidence(
        options.client,
        engineInventoryProbe,
        options.fixturePid,
        options.fixtureId,
      )),
    );
    checks.push(
      ...(await duplicateInventoryEvidence({
        root: options.root,
        dir: options.dir,
        probeBinary,
        client: options.client,
      })),
    );
    const defaults = await publicList(false);
    summary.fixtureInDefault = defaults.filter(
      (row) => row.pid === options.fixturePid,
    );
    const background = await publicList(true);
    summary.fixtureInBackground = background.filter(
      (row) => row.pid === options.fixturePid,
    );
    const jsCode = `{ const a = await cua.listApps({emit:false}); const b = await cua.listApps({includeBackground:true,emit:false}); const ids = ${JSON.stringify([options.fixtureId, regularId, accessoryId, hiddenId, noIdPath, "com.apple.dock"])}; nodeRepl.write("APP_INVENTORY_E2E:" + JSON.stringify({defaults:a.filter(x=>ids.includes(x.id)),background:b.filter(x=>ids.includes(x.id))})); }`;
    const js = await options.client.callTool({
      name: "js",
      arguments: { code: jsCode },
    });
    const jsText = js.content
      .map((item) => (item.type === "text" ? item.text : ""))
      .join("\n");
    const marker = jsText.match(/APP_INVENTORY_E2E:(\{[^\n]*\})/);
    if (js.isError || !marker)
      throw new Error(`cua.listApps readback failed: ${jsText.slice(0, 1000)}`);
    const jsRows = JSON.parse(marker[1]) as {
      defaults: JsRow[];
      background: JsRow[];
    };
    finalProbe = probe();
    const regPath = await realpath(regular);
    const accPath = await realpath(accessory);
    const fixturePath = await realpath(options.fixtureApp);
    const byID = (rows: AppRow[], id: string) =>
      rows.filter((row) => row.bundleId === id);
    const regularDefault = byID(defaults, regularId);
    const accessoryDefault = byID(defaults, accessoryId);
    const regularBackground = byID(background, regularId);
    const accessoryBackground = byID(background, accessoryId);
    const fixture = background.find((row) => row.pid === options.fixturePid);
    const dock = background.find((row) => row.bundleId === "com.apple.dock");
    const independentDock = (
      JSON.parse(
        execFileSync(probeBinary, ["0", "com.apple.dock", regularId], {
          encoding: "utf8",
          timeout: 5_000,
        }),
      ) as Probe
    ).bundleMatches.find((app) => app.isRunning);
    const frontmost = defaults.find(
      (row) => row.pid === initialProbe?.frontmostPID,
    );
    const direct = initialProbe.directPID;
    check(
      "independent AppKit PID and bundle lookups identify the live accessory fixture",
      direct?.pid === options.fixturePid &&
        direct.bundleId === options.fixtureId &&
        direct.isRunning === true &&
        direct.activationPolicy === "accessory" &&
        initialProbe.bundleMatches.some(
          (app) => app.pid === options.fixturePid,
        ),
      initialProbe,
    );
    check(
      "unlaunched installed fixture is not running",
      initialProbe.installedFixtureRunningCount === 0 &&
        finalProbe.installedFixtureRunningCount === 0,
    );
    check(
      "default rows omit opt-in fields",
      defaults.every((row) => !("kind" in row) && !("activationPolicy" in row)),
    );
    check(
      "default excludes live accessory fixture",
      !defaults.some((row) => row.pid === options.fixturePid),
    );
    check(
      "both public lists omit the hidden installed bundle",
      !defaults.some((row) => row.bundleId === hiddenId) &&
        !background.some((row) => row.bundleId === hiddenId),
    );
    check(
      "independent frontmost app remains stable during the reads",
      initialProbe.frontmostPID > 0 &&
        initialProbe.frontmostPID === finalProbe.frontmostPID,
    );
    check(
      "default reports a real regular frontmost app with its actual path",
      initialProbe.frontmost?.activationPolicy === "regular" &&
        frontmost?.pid === initialProbe.frontmostPID &&
        frontmost.isRunning === true &&
        frontmost.isFrontmost === true &&
        frontmost.path === initialProbe.frontmost.path,
      { frontmost, independent: initialProbe.frontmost },
    );
    check(
      "default includes one real installed regular bundle with canonical path",
      regularDefault.length === 1 &&
        regularDefault[0].path === regPath &&
        regularDefault[0].name === "MCU Inventory Regular" &&
        regularDefault[0].pid === 0 &&
        regularDefault[0].isRunning === false &&
        regularDefault[0].isFrontmost === false,
      regularDefault,
    );
    check(
      "default includes installed accessory without opt-in fields",
      accessoryDefault.length === 1 &&
        accessoryDefault[0].path === accPath &&
        accessoryDefault[0].isRunning === false &&
        !("kind" in accessoryDefault[0]),
      accessoryDefault,
    );
    const noIdRows = defaults.filter((row) => row.path === noIdPath);
    check(
      "valid plist without a bundle ID retains the canonical-path fallback",
      noIdRows.length === 1 &&
        noIdRows[0].bundleId === noIdPath &&
        noIdRows[0].pid === 0 &&
        noIdRows[0].isRunning === false &&
        jsRows.defaults.some(
          (row) => row.id === noIdPath && row.isRunning === false,
        ),
      noIdRows,
    );
    check(
      "background includes exact live fixture identity and running status",
      fixture?.bundleId === options.fixtureId &&
        fixture?.kind === "accessory" &&
        fixture.activationPolicy === "accessory" &&
        fixture.isRunning === true &&
        fixture.isFrontmost === false &&
        fixture.path === direct?.path &&
        typeof fixture.path === "string" &&
        (await realpath(fixture.path).catch(() => "")) === fixturePath,
      fixture,
    );
    check(
      "background marks the real Dock system_ui with its actual policy",
      dock?.kind === "system_ui" &&
        dock.isRunning === true &&
        dock.pid === independentDock?.pid &&
        dock.activationPolicy === independentDock?.activationPolicy,
      { dock, independentDock },
    );
    check(
      "background includes one canonical installed regular app",
      regularBackground.length === 1 &&
        regularBackground[0].path === regPath &&
        regularBackground[0].kind === "regular" &&
        regularBackground[0].isRunning === false,
      regularBackground,
    );
    check(
      "background marks installed accessory kind",
      accessoryBackground.length === 1 &&
        accessoryBackground[0].path === accPath &&
        accessoryBackground[0].kind === "accessory" &&
        accessoryBackground[0].isRunning === false,
      accessoryBackground,
    );
    check(
      "all background rows have a documented kind",
      background.every((row) =>
        ["regular", "accessory", "system_ui"].includes(String(row.kind)),
      ),
    );
    check(
      "both JS lists omit the hidden installed bundle",
      !jsRows.defaults.some((row) => row.id === hiddenId) &&
        !jsRows.background.some((row) => row.id === hiddenId),
    );
    check(
      "JS default includes installed regular and excludes the live accessory",
      jsRows.defaults.some(
        (row) =>
          row.id === regularId && row.isRunning === false && !("kind" in row),
      ) && !jsRows.defaults.some((row) => row.id === options.fixtureId),
      jsRows.defaults,
    );
    check(
      "JS background exposes the same fixture, Dock and installed kinds",
      jsRows.background.some(
        (row) =>
          row.id === options.fixtureId &&
          row.isRunning === true &&
          row.kind === "accessory",
      ) &&
        jsRows.background.some(
          (row) => row.id === "com.apple.dock" && row.kind === "system_ui",
        ) &&
        jsRows.background.some(
          (row) =>
            row.id === regularId &&
            row.isRunning === false &&
            row.kind === "regular",
        ) &&
        jsRows.background.some(
          (row) =>
            row.id === accessoryId &&
            row.isRunning === false &&
            row.kind === "accessory",
        ),
      jsRows.background,
    );
    summary = {
      ...summary,
      initialProbe,
      finalProbe,
      fixture,
      dock,
      independentDock,
      frontmost,
      regularDefault,
      accessoryDefault,
      regularBackground,
      accessoryBackground,
      jsRows,
    };
    // A malformed or unbounded plist cannot be turned into a guessed stopped row.
    await bundle(
      invalid,
      `dev.novnski.mcu.fixture.inventory.invalid.${tag}`,
      "Invalid",
      false,
    );
    const plist = resolve(invalid, "Contents/Info.plist");
    const forms: [string, string | undefined][] = [
      ["missing plist", undefined],
      [
        "wrong-typed bundle id",
        `<plist version="1.0"><dict><key>CFBundleIdentifier</key><integer>7</integer></dict></plist>`,
      ],
      [
        "wrong-typed activation policy",
        `<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.mcu.invalid.${tag}</string><key>LSUIElement</key><array/></dict></plist>`,
      ],
      [
        "oversized metadata field",
        `<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.mcu.invalid.${tag}</string><key>CFBundleDisplayName</key><string>${"x".repeat(5_000)}</string></dict></plist>`,
      ],
    ];
    for (const [label, body] of forms) {
      if (body === undefined) await unlink(plist);
      else await writeFile(plist, body);
      const reply = await options.client.callTool({
        name: "macos_list_apps",
        arguments: {},
      });
      const output = reply.structuredContent as Structured | undefined;
      check(
        `${label} reports incomplete inventory`,
        reply.isError === true || output?.ok === false,
        output?.error,
      );
      const stateProof = await inventoryMalformedStateEvidence(options.client);
      check(
        `${label} does not block running-surface getState`,
        stateProof.passed,
        stateProof.detail,
      );
    }
    await rm(invalid, { recursive: true, force: true });
    const afterInvalid = await publicList(false);
    check(
      "inventory recovers after owned malformed fixtures are removed",
      afterInvalid.some((row) => row.bundleId === regularId),
    );
  } catch (error) {
    failure = error;
    check(
      "inventory probe completed",
      false,
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    if (inventorySessionOwnershipUncertain(failure)) {
      check(
        "owned inventory fixtures retained while session cleanup is uncertain",
        false,
        [...created],
      );
    } else {
      for (const item of created.reverse()) {
        try {
          await rm(item, { recursive: true, force: true });
        } catch (error) {
          failure ??= error;
          check("remove owned fixture", false, { item, error: String(error) });
        }
      }
      if (parentCreated) {
        try {
          await rmdir(applications);
        } catch (error) {
          failure ??= error;
          check(
            "remove created empty Applications directory",
            false,
            String(error),
          );
        }
      }
      const leftovers = (
        await Promise.all(
          [regular, accessory, noId, alias, hidden, invalid].map(
            async (item) => {
              try {
                await lstat(item);
                return item;
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT")
                  return undefined;
                failure ??= error;
                return item;
              }
            },
          ),
        )
      ).filter((item): item is string => item !== undefined);
      check(
        "all uniquely owned fixture paths removed",
        leftovers.length === 0,
        leftovers,
      );
    }
    await writeFile(
      artifact,
      `${JSON.stringify({ outcome: !failure && checks.every((item) => item.passed) ? "passed" : "failed", checks, ...summary }, null, 2)}\n`,
    );
  }
  // The receipt is durable before aborting; do not continue UI work with an unknown session.
  if (inventorySessionOwnershipUncertain(failure)) throw failure;
  return {
    passed: !failure && checks.every((item) => item.passed),
    checks,
    artifact,
  };
}
