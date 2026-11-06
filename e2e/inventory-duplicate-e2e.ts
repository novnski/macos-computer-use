// Real duplicate bundles and an AX-read concurrency check, only in the verified VM.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { type BackgroundApp, launchInBackground } from "./focus-guard.js";
import {
  inventorySessionOwnershipUncertain,
  withInventorySessions,
} from "./inventory-engine-wire.js";
import { signForTests } from "./sign.js";

type Check = { name: string; passed: boolean; detail?: unknown };
type AppRow = {
  pid?: number;
  bundleId?: string;
  path?: string;
  isRunning?: boolean;
};
type Probe = { directPID?: AppRow | null; bundleMatches?: AppRow[] };

export async function duplicateInventoryEvidence(options: {
  root: string;
  dir: string;
  probeBinary: string;
  client: Client;
}): Promise<Check[]> {
  const tag = randomUUID();
  const id = `dev.novnski.mcu.fixture.inventory.duplicate.${tag}`;
  const appA = resolve(homedir(), "Applications", `MCU-Duplicate-A-${tag}.app`);
  const appB = resolve(homedir(), "Applications", `MCU-Duplicate-B-${tag}.app`);
  const alias = resolve(
    homedir(),
    "Applications",
    `MCU-Duplicate-Alias-${tag}.app`,
  );
  const state = resolve(options.dir, `duplicate-${tag}.json`);
  const binary = resolve(options.dir, `duplicate-binary-${tag}`);
  const created: string[] = [];
  const checks: Check[] = [];
  const check = (name: string, passed: boolean, detail?: unknown) =>
    checks.push({ name, passed, ...(detail === undefined ? {} : { detail }) });
  let first: BackgroundApp | undefined;
  let firstPid: number | undefined;
  let launchedPid: number | undefined;
  let sessionFailure: unknown;
  let attemptedFirst = false,
    attemptedSecond = false,
    firstSignalSent = false,
    cleanupProved = false;
  const probe = (pid: number): Probe =>
    JSON.parse(
      execFileSync(options.probeBinary, [String(pid), id, id], {
        encoding: "utf8",
        timeout: 5_000,
        maxBuffer: 64 * 1024,
      }),
    );
  const readJs = async (code: string) =>
    options.client.callTool(
      { name: "js", arguments: { code } },
      { timeout: 30_000 },
    );
  const text = (result: Awaited<ReturnType<typeof readJs>>) =>
    result.content
      .map((item) => (item.type === "text" ? item.text : ""))
      .join("\n");
  try {
    execFileSync(
      "xcrun",
      [
        "swiftc",
        "-swift-version",
        "5",
        "-framework",
        "AppKit",
        "e2e/InventoryDuplicateFixture.swift",
        "-o",
        binary,
      ],
      { cwd: options.root, stdio: "pipe", timeout: 30_000 },
    );
    for (const app of [appA, appB]) {
      await mkdir(app);
      created.push(app);
      await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
      await copyFile(
        binary,
        resolve(app, "Contents/MacOS/inventory-duplicate"),
      );
      await chmod(resolve(app, "Contents/MacOS/inventory-duplicate"), 0o755);
      await writeFile(
        resolve(app, "Contents/Info.plist"),
        `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleName</key><string>MCU Inventory Duplicate</string><key>CFBundleExecutable</key><string>inventory-duplicate</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
      );
      signForTests(app);
    }
    await symlink(appA, alias);
    created.push(alias);
    attemptedFirst = true;
    first = await launchInBackground(appA, [state], async () => {
      try {
        return (JSON.parse(await readFile(state, "utf8")) as { pid?: number })
          .pid;
      } catch {
        return undefined;
      }
    });
    firstPid = first.pid;
    const pathA = await realpath(appA),
      pathB = await realpath(appB);
    const initial = probe(first.pid);
    const listing = await readJs(
      `{ const a=await cua.listApps({includeBackground:true,emit:false}); nodeRepl.write("DUP_LIST:"+JSON.stringify(a.filter(x=>x.id===${JSON.stringify(String(first.pid))}||x.id===${JSON.stringify(pathB)}))); }`,
    );
    const match = text(listing).match(/DUP_LIST:(\[[^\n]*\])/);
    const rows = match
      ? (JSON.parse(match[1]) as { id?: string; isRunning?: boolean }[])
      : [];
    check(
      "two real bundle paths and alias produce distinct usable running/stopped selectors",
      !listing.isError &&
        rows.length === 2 &&
        rows.some(
          (row) => row.id === String(first?.pid) && row.isRunning === true,
        ) &&
        rows.some((row) => row.id === pathB && row.isRunning === false),
      { rows, initial, pathA, pathB },
    );
    const observed = await readJs(
      `{ const a=await cua.getApp(${JSON.stringify(String(first.pid))}); const s=await a.getAXState({emit:false,disableDiffing:true}); nodeRepl.write("DUP_OBS:"+JSON.stringify({sawWindow:s.includes("MCU Inventory Duplicate Fixture")})); }`,
    );
    check(
      "getApp with the returned PID observes the owned running copy",
      !observed.isError &&
        text(observed).includes('"sawWindow":true') &&
        initial.directPID?.pid === first.pid &&
        (await realpath(initial.directPID?.path ?? "").catch(() => "")) ===
          pathA,
      text(observed).slice(0, 1500),
    );

    // Enroll all three real peer-owned sessions before starting either hold or the timed window.
    const firstFixturePid = first.pid;
    const concurrency = await withInventorySessions(
      3,
      async ([left, right, observer]) => {
        const operationStartedAtMs = Date.now();
        let settledCount = 0;
        const held = [
          left.query(firstFixturePid, id, 3_000),
          right.query(firstFixturePid, id, 3_000),
        ].map((promise) =>
          promise.finally(() => {
            settledCount++;
          }),
        );
        const settling = Promise.allSettled(held);
        try {
          await Bun.sleep(75);
          let capacity = false;
          const deadline = operationStartedAtMs + 1_500;
          while (!capacity && Date.now() < deadline) {
            const timeout = Math.max(1, deadline - Date.now());
            const extra = await observer
              .query(firstFixturePid, id, 0, undefined, timeout)
              .catch((error) => ({ ok: false, error: String(error) }));
            capacity =
              !extra.ok &&
              (JSON.stringify(extra.error) ?? "").includes(
                "capacity exhausted",
              );
            if (!capacity && Date.now() < deadline) await Bun.sleep(25);
          }
          const heldBeforeNative = settledCount === 0;
          const concurrent =
            capacity && heldBeforeNative
              ? await readJs(
                  `{ const a=await cua.getApp(${JSON.stringify(String(firstFixturePid))}); const w=await a.getWindows({emit:false}); nodeRepl.write("DUP_WINDOWS:"+JSON.stringify(w)); }`,
                )
              : undefined;
          const heldAfterNative = settledCount === 0;
          const heldResults = await settling;
          return {
            capacity,
            heldBeforeNative,
            heldAfterNative,
            heldResults,
            native: concurrent ? text(concurrent).slice(0, 1500) : null,
            nativeOk:
              !!concurrent &&
              !concurrent.isError &&
              text(concurrent).includes("DUP_WINDOWS:"),
            operationStartedAtMs,
            capacityDeadlineMs: deadline,
          };
        } finally {
          // Never disconnect a session until its own in-flight read has settled.
          await settling;
        }
      },
    );
    check(
      "saturated inventory admission does not consume native AX window-read slots",
      concurrency.value.capacity &&
        concurrency.value.heldBeforeNative &&
        concurrency.value.heldAfterNative &&
        concurrency.value.nativeOk,
      { ...concurrency.value, sessionLifecycle: concurrency.lifecycle },
    );

    // Start of the other real path is only supported after the first same-ID process exits.
    const firstIdentity = probe(first.pid).directPID;
    if (
      firstIdentity?.pid !== first.pid ||
      !firstIdentity.isRunning ||
      (await realpath(firstIdentity.path ?? "").catch(() => "")) !== pathA
    )
      throw new Error("owned first fixture identity changed before cleanup");
    firstSignalSent = true;
    first.kill();
    let firstExited = false;
    void first.exited.then(() => {
      firstExited = true;
    });
    const kernelAbsent = (pid: number) => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH";
      }
    };
    const firstExitDeadline = Date.now() + 5_000;
    while (
      !(firstExited && kernelAbsent(first.pid)) &&
      Date.now() < firstExitDeadline
    )
      await Bun.sleep(50);
    const firstExitConfirmed = firstExited && kernelAbsent(first.pid);
    check(
      "owned first fixture exit is confirmed within the deadline",
      firstExitConfirmed,
      { pid: first.pid, firstExited },
    );
    if (!firstExitConfirmed)
      throw new Error(
        "first fixture exit was not confirmed; second copy was not launched",
      );
    first = undefined;
    const goneBy = Date.now() + 5_000;
    while (
      (probe(0).bundleMatches ?? []).some((app) => app.isRunning) &&
      Date.now() < goneBy
    )
      await Bun.sleep(50);
    const absent = !(probe(0).bundleMatches ?? []).some((app) => app.isRunning);
    check(
      "owned same-bundle process exited before launching the stopped copy",
      absent,
    );
    if (absent) {
      attemptedSecond = true;
      const launched = await readJs(
        `{ const r=await cua.launch(${JSON.stringify(pathB)},{placement:"none"}); nodeRepl.write("DUP_LAUNCH:"+JSON.stringify(r)); }`,
      );
      const launchedMatch = text(launched).match(/DUP_LAUNCH:(\{[^\n]*\})/);
      const launch = launchedMatch
        ? (JSON.parse(launchedMatch[1]) as {
            app?: { pid?: number; path?: string };
          })
        : undefined;
      launchedPid = launch?.app?.pid;
      const actual = launchedPid ? probe(launchedPid) : undefined;
      check(
        "returned stopped path launches the owned second copy with a verified PID",
        !launched.isError &&
          !!launchedPid &&
          launch?.app?.path === pathB &&
          actual?.directPID?.pid === launchedPid &&
          (await realpath(actual?.directPID?.path ?? "").catch(() => "")) ===
            pathB,
        {
          launch,
          actual,
          launchIsError: launched.isError === true,
          launchText: launchedMatch ? null : text(launched).slice(0, 600),
        },
      );
    }
  } catch (error) {
    check("duplicate fixture completed", false, String(error));
    if (inventorySessionOwnershipUncertain(error)) sessionFailure = error;
  } finally {
    // Signal only processes independently confirmed to execute a uniquely owned bundle path.
    const pathA = await realpath(appA).catch(() => "");
    const pathB = await realpath(appB).catch(() => "");
    const owned: AppRow[] = [];
    try {
      for (const app of probe(0).bundleMatches ?? []) {
        const actualPath = await realpath(app.path ?? "").catch(() => "");
        if (
          app.pid &&
          app.isRunning &&
          actualPath &&
          ((pathA && actualPath === pathA) || (pathB && actualPath === pathB))
        )
          owned.push(app);
      }
      for (const app of owned) {
        if (!app.pid || (app.pid === firstPid && firstSignalSent)) continue;
        const current = probe(app.pid).directPID;
        const actualPath = await realpath(current?.path ?? "").catch(() => "");
        if (
          current?.pid === app.pid &&
          current.isRunning &&
          actualPath &&
          ((pathA && actualPath === pathA) || (pathB && actualPath === pathB))
        )
          process.kill(app.pid, "SIGTERM");
        else
          check("duplicate cleanup identity", false, { prior: app, current });
      }
      const until = Date.now() + 5_000;
      while (
        owned.some((app) =>
          (probe(0).bundleMatches ?? []).some(
            (now) => now.pid === app.pid && now.isRunning,
          ),
        ) &&
        Date.now() < until
      )
        await Bun.sleep(50);
      const remaining = (probe(0).bundleMatches ?? []).filter(
        (app) => app.isRunning,
      );
      const knownPids = [firstPid, launchedPid].filter(
        (pid): pid is number => !!pid,
      );
      const alive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code !== "ESRCH";
        }
      };
      // LaunchServices can drop a signalled process before launchd reaps it. Fixture exit only.
      const reapedBy = Date.now() + 5_000;
      while (knownPids.some(alive) && Date.now() < reapedBy)
        await Bun.sleep(50);
      // An unacknowledged launch is uncertain even when a bundle lookup currently finds no app.
      cleanupProved =
        remaining.length === 0 &&
        knownPids.every((pid) => !alive(pid)) &&
        (!attemptedFirst || !!firstPid) &&
        (!attemptedSecond || !!launchedPid);
      check("owned duplicate process cleanup", cleanupProved, {
        remaining,
        knownPids,
        attemptedFirst,
        attemptedSecond,
      });
    } catch (error) {
      check("duplicate cleanup verified", false, String(error));
    }
    if (cleanupProved || (!attemptedFirst && !attemptedSecond)) {
      for (const path of created.reverse()) {
        try {
          await rm(path, { recursive: true, force: true });
        } catch (error) {
          check("duplicate fixture removal", false, String(error));
        }
      }
    } else
      check(
        "retain owned bundles when process outcome is unknown",
        false,
        created,
      );
  }
  if (sessionFailure !== undefined) throw sessionFailure;
  return checks;
}
