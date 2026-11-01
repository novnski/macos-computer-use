import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

// The suite must not continue after a Stop or menu outcome that cannot be settled.
export class StopLifecycleUncertain extends Error {
  override name = "StopLifecycleUncertain";
}

type FixtureSnapshot = {
  pid: number;
  commandReceipt?: string;
  validationTotal?: number;
};
type StopReport = {
  ok?: boolean;
  ownerVerified?: boolean;
  initialClosed?: boolean;
  leafAttempted?: boolean;
  openAttempted?: boolean;
  openObserved?: boolean;
  openCode?: number | null;
  parentAttempted?: boolean;
  submenuObserved?: boolean;
  parentCode?: number | null;
  closed?: boolean;
  workerPid?: number;
  parent?: string;
  stop?: string;
  error?: string;
  [key: string]: unknown;
};

export async function scenario27(suiteContext: {
  foregroundAllowed: typeof import("./ax-actions.js").foregroundAllowed;
  skipped: typeof import("./ax-actions.js").skipped;
  dir: typeof import("./ax-actions.js").dir;
  root: typeof import("./ax-actions.js").root;
  ok: typeof import("./ax-actions.js").ok;
  state: typeof import("./ax-actions.js").state;
  statePath: typeof import("./ax-actions.js").statePath;
  fixturePid: typeof import("./ax-actions.js").fixturePid;
  call: typeof import("./ax-actions.js").call;
  app: typeof import("./ax-actions.js").app;
  until: typeof import("./ax-actions.js").until;
  refused: typeof import("./ax-actions.js").refused;
}) {
  const {
    foregroundAllowed,
    skipped,
    dir,
    root,
    ok,
    state,
    statePath,
    fixturePid,
    call,
    app,
    until,
    refused,
  } = suiteContext;

  if (!foregroundAllowed) {
    skipped.push("stopped app shortcut (opens the status menu)");
    return { skipped: true };
  }
  const menuTool = resolve(dir, "menu");
  execFileSync(
    "xcrun",
    ["swiftc", "e2e/AXStopFixtureTarget.swift", "-o", menuTool],
    {
      cwd: root,
      stdio: "pipe",
    },
  );
  const worker = Number((await ok("macos_permissions")).pid);
  assert.ok(worker > 0 && fixturePid > 0);

  // Publish an atomic command and wait for its nonce in the fixture's atomic snapshot.
  // A removed .cmd file alone is not an acknowledgement of the updated state.
  const snapshot = async (command: "clear" | "snapshot") => {
    const nonce = randomUUID();
    const pending = `${statePath}.cmd.${nonce}`;
    await writeFile(pending, `${command} ${nonce}\n`, { flag: "wx" });
    await rename(pending, `${statePath}.cmd`);
    const current = await until(
      async () => (await state()) as FixtureSnapshot,
      (value) => value.pid === fixturePid && value.commandReceipt === nonce,
      `fixture ${command} acknowledgement`,
    );
    assert.ok(
      typeof current.validationTotal === "number" &&
        Number.isSafeInteger(current.validationTotal) &&
        current.validationTotal >= 0,
    );
    return current.validationTotal as number;
  };
  await snapshot("clear");
  await Bun.sleep(1200); // let ordinary AppKit menu validation settle
  const readApp = () => call("macos_observe", { app: app(), limit: 1 });
  const initial = await readApp();
  assert.equal(initial.ok, true, JSON.stringify(initial.error ?? initial));

  const artifact = resolve(dir, "ax-stop-case27.json");
  const receipt: Record<string, unknown> = { workerPid: worker, fixturePid };
  const saveReceipt = () =>
    writeFile(artifact, `${JSON.stringify(receipt, null, 2)}\n`);
  let helperStarted = false;
  let completed = false;
  let report: StopReport | undefined;
  let stopConfirmed = false;
  let stopCleared = false;
  let failure: unknown;
  let shortcutError: unknown;
  try {
    helperStarted = true;
    const execution = spawnSync(
      menuTool,
      [String(worker), "AX Actions Fixture", "Stop using AX Actions Fixture"],
      { encoding: "utf8", timeout: 25_000 },
    );
    let parseError: string | undefined;
    try {
      const parsed: unknown = JSON.parse(execution.stdout || "{}");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("helper output is not an object");
      }
      report = parsed as StopReport;
    } catch (error) {
      parseError = String(error);
    }
    receipt.process = {
      status: execution.status,
      signal: execution.signal,
      error: execution.error?.message,
      stderr: (execution.stderr ?? "").slice(0, 4096),
      stdout: (execution.stdout ?? "").slice(0, 8192),
      parseError,
    };
    receipt.helper = report ?? null;
    completed =
      execution.error === undefined &&
      execution.signal === null &&
      typeof execution.status === "number" &&
      report?.ownerVerified === true &&
      typeof report.initialClosed === "boolean" &&
      typeof report.closed === "boolean" &&
      typeof report.leafAttempted === "boolean" &&
      report.workerPid === worker;
    // Persist the raw process result before making assertions about the helper.
    await saveReceipt();

    // Even a non-success AX leaf press may have taken effect. Observe once; never retry it.
    if (completed && report?.leafAttempted === true) {
      await until(
        readApp,
        (value) => !value.ok && value.error?.code === "app_stopped_by_user",
        "Stop in force",
      );
      stopConfirmed = true;
      receipt.stopConfirmed = true;
    }
    assert.equal(execution.error, undefined, String(execution.error));
    assert.equal(execution.status, 0, JSON.stringify(report));
    assert.equal(report?.ok, true, JSON.stringify(report));
    assert.equal(report?.closed, true, JSON.stringify(report));
    assert.equal(report?.leafAttempted, true, JSON.stringify(report));
    assert.equal(stopConfirmed, true, "Stop was not independently observed");
    assert.ok(
      report?.parent === "AX Actions Fixture" ||
        report?.parent?.startsWith("AX Actions Fixture · "),
    );
    assert.equal(report?.stop, "Stop using AX Actions Fixture");

    const before = await snapshot("snapshot");
    receipt.validationBefore = before;
    shortcutError = await refused(
      "macos_press_key",
      { app: app(), key: "cmd+j" },
      "app_stopped_by_user",
    );
    await Bun.sleep(300);
    const after = await snapshot("snapshot");
    receipt.validationAfter = after;
    assert.equal(
      after,
      before,
      "the stopped shortcut triggered menu validation",
    );
  } catch (error) {
    failure = error;
  }

  // If the helper reached the leaf, settle the effect before clearing it, even if a
  // diagnostic write or a later assertion failed. No Stop or menu press is repeated.
  if (
    helperStarted &&
    completed &&
    report?.leafAttempted === true &&
    !stopConfirmed
  ) {
    try {
      await until(
        readApp,
        (value) => !value.ok && value.error?.code === "app_stopped_by_user",
        "Stop in force after helper failure",
      );
      stopConfirmed = true;
    } catch (error) {
      receipt.stopReadbackError = String(error);
    }
  }
  if (stopConfirmed) {
    try {
      const ended = await call("turn_ended");
      assert.equal(ended.ok, true, JSON.stringify(ended.error ?? ended));
      await until(readApp, (value) => value.ok === true, "Stop cleared");
      stopCleared = true;
    } catch (error) {
      receipt.cleanupError = String(error);
    }
  }
  const openSettled =
    report?.openAttempted === false ||
    report?.openCode === 0 ||
    report?.openObserved === true;
  const parentSettled =
    report?.parentAttempted === false ||
    report?.parentCode === 0 ||
    report?.submenuObserved === true;
  const safe =
    completed &&
    report?.initialClosed === true &&
    report.closed === true &&
    openSettled &&
    parentSettled &&
    (report.leafAttempted === false || (stopConfirmed && stopCleared));
  receipt.stopConfirmed = stopConfirmed;
  receipt.stopCleared = stopCleared;
  receipt.safeToContinue = safe;
  if (failure) receipt.failure = String(failure);
  try {
    await saveReceipt();
  } catch (error) {
    failure ??= error;
  }
  if (helperStarted && !safe) {
    throw new StopLifecycleUncertain(
      `Case 27 menu/Stop lifecycle was not settled; abort the suite. Receipt: ${artifact}; ${String(failure ?? "unknown outcome")}`,
    );
  }
  if (failure) throw failure;
  return shortcutError;
}
