// VM-only: stop a real capture-ID pointer hold after the fixture has observed mouse-down.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Observation } from "./ax-actions.js";
import { captureMetadata } from "./ax-actions-capture-metadata.js";
import { StopLifecycleUncertain } from "./ax-actions-case-27-an-observation-free-shortcut-on-an-app-the-user-stopped-reads-no.js";

type Context = {
  foregroundAllowed: typeof import("./ax-actions.js").foregroundAllowed;
  skipped: typeof import("./ax-actions.js").skipped;
  dir: typeof import("./ax-actions.js").dir;
  root: typeof import("./ax-actions.js").root;
  statePath: typeof import("./ax-actions.js").statePath;
  fixturePid: typeof import("./ax-actions.js").fixturePid;
  state: typeof import("./ax-actions.js").state;
  fixtureCommand: typeof import("./ax-actions.js").fixtureCommand;
  app: typeof import("./ax-actions.js").app;
  call: typeof import("./ax-actions.js").call;
  callOn: typeof import("./ax-actions.js").callOn;
  connectSession: typeof import("./ax-actions.js").connectSession;
  find: typeof import("./ax-actions.js").find;
  ok: typeof import("./ax-actions.js").ok;
  until: typeof import("./ax-actions.js").until;
};
type Reply = Awaited<ReturnType<Context["callOn"]>>;
type StopReport = {
  ok?: boolean;
  ownerVerified?: boolean;
  initialClosed?: boolean;
  openAttempted?: boolean;
  openObserved?: boolean;
  openCode?: number | null;
  parentAttempted?: boolean;
  submenuObserved?: boolean;
  parentCode?: number | null;
  leafAttempted?: boolean;
  closed?: boolean;
  workerPid?: number;
  parent?: string;
  stop?: string;
};

async function within<T>(
  operation: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function stopOnce(binary: string, worker: number) {
  return new Promise<{
    status: number | null;
    signal: string | null;
    error?: string;
    stdout: string;
    stderr: string;
    pid?: number;
    closed: boolean;
    termAttempted: boolean;
    termSent: boolean;
    killAttempted: boolean;
    killSent: boolean;
  }>((finish) => {
    const child = spawn(
      binary,
      [String(worker), "AX Actions Fixture", "Stop using AX Actions Fixture"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "",
      stderr = "",
      error: string | undefined;
    let done = false,
      termAttempted = false,
      termSent = false,
      killAttempted = false,
      killSent = false;
    let termTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    const live = () =>
      typeof child.pid === "number" &&
      child.exitCode === null &&
      child.signalCode === null;
    const finishOnce = (
      closed: boolean,
      status: number | null,
      signal: string | null,
    ) => {
      if (done) return;
      done = true;
      if (termTimer) clearTimeout(termTimer);
      if (killTimer) clearTimeout(killTimer);
      if (closeTimer) clearTimeout(closeTimer);
      if (!closed) {
        // Closing inherited pipes cannot confirm that the owned helper exited.
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
      }
      finish({
        status,
        signal,
        error,
        stdout,
        stderr,
        pid: child.pid,
        closed,
        termAttempted,
        termSent,
        killAttempted,
        killSent,
      });
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdout = (stdout + chunk.toString()).slice(0, 8192);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(0, 4096);
    });
    child.on("error", (cause) => {
      if (!done) error = String(cause);
    });
    child.on("close", (status, signal) => finishOnce(true, status, signal));
    termTimer = setTimeout(() => {
      error = "helper timed out";
      if (live()) {
        termAttempted = true;
        try {
          termSent = child.kill("SIGTERM");
        } catch (cause) {
          error += "; SIGTERM: " + String(cause);
        }
      }
      killTimer = setTimeout(() => {
        if (live()) {
          killAttempted = true;
          try {
            killSent = child.kill("SIGKILL");
          } catch (cause) {
            error += "; SIGKILL: " + String(cause);
          }
        }
        closeTimer = setTimeout(() => {
          error += "; helper close unconfirmed after escalation";
          finishOnce(false, null, null);
        }, 2_000);
      }, 1_000);
    }, 25_000);
  });
}

export async function captureStopGate(context: Context) {
  const {
    foregroundAllowed,
    skipped,
    root,
    dir,
    app,
    state,
    fixtureCommand,
    statePath,
    fixturePid,
    call,
    callOn,
    connectSession,
    find,
    ok,
    until,
  } = context;
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "VM-only Stop E2E");
  assert.equal(
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
      encoding: "utf8",
    }).trim(),
    "1",
  );
  if (!foregroundAllowed) {
    skipped.push("capture-ID pointer Stop (opens the status menu)");
    return { skipped: true };
  }
  const artifact = resolve(dir, "capture-stop-gate.json");
  const menuTool = resolve(dir, "capture-stop-menu");
  await mkdir(dir, { recursive: true });
  execFileSync(
    "xcrun",
    ["swiftc", "e2e/AXStopFixtureTarget.swift", "-o", menuTool],
    { cwd: root, stdio: "pipe" },
  );
  const worker = Number((await ok("macos_permissions")).pid);
  assert.ok(worker > 0 && fixturePid > 0);
  const receipt: Record<string, unknown> = { fixturePid, workerPid: worker };
  const save = () =>
    writeFile(artifact, `${JSON.stringify(receipt, null, 2)}\n`, {
      mode: 0o600,
    });
  const owner = await connectSession("capture-stop-owner");
  let peer: Awaited<ReturnType<Context["connectSession"]>>;
  try {
    peer = await connectSession("capture-stop-peer");
  } catch (error) {
    let ownerClosed = false;
    receipt.failure = String(error);
    receipt.failureOccurred = true;
    try {
      await within(
        owner.close(),
        5_000,
        "owner close after peer connection failure",
      );
      ownerClosed = true;
    } catch (closeError) {
      receipt.sessionClose = {
        owner: { closed: false, error: String(closeError) },
      };
    }
    if (ownerClosed) receipt.sessionClose = { owner: { closed: true } };
    receipt.safeToContinue = ownerClosed;
    try {
      await save();
    } catch {
      /* Preserve the original connection failure. */
    }
    if (!ownerClosed) {
      const unsafe = new StopLifecycleUncertain(
        `Owner close was not confirmed after peer connection failure; abort the suite. Receipt: ${artifact}; original failure: ${String(error)}`,
      );
      Object.defineProperty(unsafe, "cause", { value: error });
      throw unsafe;
    }
    throw error;
  }
  let action: Promise<Reply> | undefined;
  let actionSettled = false,
    stopConfirmed = false,
    peerEnded = false;
  let helperStarted = false,
    completed = false,
    report: StopReport | undefined,
    failure: unknown;
  let failureOccurred = false;
  const keepFailure = (error: unknown) => {
    if (!failureOccurred) {
      failureOccurred = true;
      failure = error;
    }
  };
  const stopRead = () =>
    callOn(peer, "macos_observe", { app: app(), limit: 1 });
  const validations = async () => {
    const nonce = randomUUID();
    const path = `${statePath}.cmd.${nonce}`;
    await writeFile(path, `snapshot ${nonce}\n`, { flag: "wx" });
    await rename(path, `${statePath}.cmd`);
    const value = await until(
      async () =>
        (await state()) as Awaited<ReturnType<Context["state"]>> & {
          commandReceipt?: string;
          validationTotal?: number;
        },
      (snapshot) =>
        snapshot.pid === fixturePid && snapshot.commandReceipt === nonce,
      "fixture validation snapshot",
    );
    assert.ok(
      typeof value.validationTotal === "number" &&
        Number.isSafeInteger(value.validationTotal),
    );
    return value.validationTotal;
  };
  const menuArgs = {
    action: "invoke",
    app: app(),
    path: ["Actions", "Delegate Command"],
  };
  try {
    // FirstClickField counts its own mouse-downs. While the field is first responder its field
    // editor takes the click and the count never moves, so it gives up focus first.
    await fixtureCommand("blur");
    assert.equal(
      (await state()).fieldFocused,
      false,
      "fixture field was blurred before capture",
    );
    const peerLook = await callOn(peer, "macos_observe", {
      app: app(),
      format: "json",
    });
    assert.equal(peerLook.ok, true, JSON.stringify(peerLook));
    const ownerLook = await callOn(owner, "macos_observe", {
      app: app(),
      format: "json",
    });
    assert.equal(ownerLook.ok, true, JSON.stringify(ownerLook));
    const observed = ownerLook.data as unknown as Observation & {
      windows: { windowId: number }[];
    };
    const field = find(observed, (row) => row.role === "AXTextField", "field");
    const bounds = field.bounds;
    assert.ok(bounds && observed.windows[0]?.windowId);
    const shot = captureMetadata(
      await callOn(owner, "macos_screenshot", {
        app: app(),
        windowId: observed.windows[0].windowId,
      }),
    );
    const before = await state();
    assert.equal(before.pid, fixturePid);
    action = callOn(owner, "macos_click", {
      observationId: shot.captureId,
      durationMs: 30_000,
      x:
        ((bounds.x + bounds.width / 2 - shot.bounds.x) * shot.pixelWidth) /
        shot.bounds.width,
      y:
        ((bounds.y + bounds.height / 2 - shot.bounds.y) * shot.pixelHeight) /
        shot.bounds.height,
    }).finally(() => {
      actionSettled = true;
    });
    void action.catch(() => undefined);
    const down = await until(
      state,
      (value) =>
        value.pid === fixturePid && value.fieldClicks > before.fieldClicks,
      "fixture observed capture mouse-down",
    );
    assert.equal(down.fieldClicks, before.fieldClicks + 1);
    assert.equal(
      actionSettled,
      false,
      "long capture action finished before Stop was requested",
    );
    receipt.mouseDown = {
      before: before.fieldClicks,
      after: down.fieldClicks,
      captureId: shot.captureId,
    };
    helperStarted = true;
    const process = await stopOnce(menuTool, worker);
    receipt.process = process;
    try {
      report = JSON.parse(process.stdout || "{}") as StopReport;
    } catch {
      report = undefined;
    }
    receipt.helper = report ?? null;
    completed =
      process.closed === true &&
      process.error === undefined &&
      process.signal === null &&
      typeof process.status === "number" &&
      report?.ownerVerified === true &&
      typeof report.initialClosed === "boolean" &&
      typeof report.closed === "boolean" &&
      typeof report.leafAttempted === "boolean" &&
      report.workerPid === worker;
    await save();
    if (completed && report?.leafAttempted) {
      await until(
        stopRead,
        (value) => !value.ok && value.error?.code === "app_stopped_by_user",
        "Stop in force",
      );
      stopConfirmed = true;
    }
    assert.equal(
      process.error,
      undefined,
      process.error ?? "Stop helper must complete",
    );
    assert.equal(process.status, 0, JSON.stringify(report));
    assert.equal(report?.ok, true, JSON.stringify(report));
    assert.equal(report?.closed, true, JSON.stringify(report));
    assert.equal(report?.leafAttempted, true, JSON.stringify(report));
    assert.equal(stopConfirmed, true, "Stop was not independently observed");
    assert.ok(
      report?.parent === "AX Actions Fixture" ||
        report?.parent?.startsWith("AX Actions Fixture · "),
    );
    assert.equal(report?.stop, "Stop using AX Actions Fixture");
    const interrupted = await within(
      action,
      5_000,
      "stopped pointer completion",
    );
    receipt.interrupted = interrupted;
    assert.equal(interrupted.ok, false, JSON.stringify(interrupted));
    assert.equal(
      interrupted.error?.code,
      "physical_input_interrupted",
      JSON.stringify(interrupted),
    );
    const details = (
      interrupted.error as
        | { details?: { outcome?: string; replay?: boolean } }
        | undefined
    )?.details;
    assert.equal(details?.outcome, "unknown", JSON.stringify(interrupted));
    assert.equal(details?.replay, false, JSON.stringify(interrupted));
    assert.match(interrupted.error?.message ?? "", /do not replay/i);
    await Bun.sleep(1200);
    const count = (await state()).invocations.length;
    const validationBefore = await validations();
    const stoppedMenu = await callOn(peer, "macos_menu", menuArgs);
    assert.equal(stoppedMenu.ok, false);
    assert.equal(
      stoppedMenu.error?.code,
      "app_stopped_by_user",
      JSON.stringify(stoppedMenu),
    );
    await Bun.sleep(300);
    const validationAfter = await validations();
    assert.equal(
      validationAfter,
      validationBefore,
      "the stopped command read the fixture menu",
    );
    assert.equal((await state()).invocations.length, count);
    const ended = await callOn(peer, "turn_ended");
    assert.equal(ended.ok, true, JSON.stringify(ended));
    peerEnded = true;
    const gated = await callOn(peer, "macos_menu", menuArgs);
    assert.equal(gated.ok, false);
    assert.equal(
      gated.error?.code,
      "observation_required",
      JSON.stringify(gated),
    );
    assert.equal(
      (await state()).invocations.length,
      count,
      "gated menu must send no command",
    );
    const fresh = await callOn(peer, "macos_observe", {
      app: app(),
      format: "json",
    });
    assert.equal(fresh.ok, true, JSON.stringify(fresh));
    assert.equal(typeof fresh.data?.observationId, "string");
    const allowed = await callOn(peer, "macos_menu", menuArgs);
    assert.equal(allowed.ok, true, JSON.stringify(allowed));
    const after = await until(
      state,
      (value) => value.invocations.length > count,
      "distinct fresh menu command",
    );
    assert.equal(after.invocations.length, count + 1);
    assert.equal(after.invocations.at(-1)?.name, "delegate");
    assert.equal(
      after.fieldClicks,
      before.fieldClicks + 1,
      "the pointer action was never replayed",
    );
    receipt.proof = {
      validationBefore,
      validationAfter,
      stopped: stoppedMenu.error?.code,
      gated: gated.error?.code,
      freshObservationId: fresh.data?.observationId,
      invocationsBefore: count,
      invocationsAfter: after.invocations.length,
    };
  } catch (error) {
    keepFailure(error);
  }
  // Never replay a Stop or pointer action. Let the single in-flight pointer finish before cleanup.
  if (action && !actionSettled) {
    try {
      receipt.actionCompletion = await within(
        action,
        35_000,
        "pointer completion before cleanup",
      );
    } catch (error) {
      receipt.actionCompletionError = String(error);
      keepFailure(error);
    }
  }
  if (helperStarted && completed && report?.leafAttempted && !stopConfirmed) {
    try {
      await until(
        stopRead,
        (value) => !value.ok && value.error?.code === "app_stopped_by_user",
        "Stop readback after failure",
      );
      stopConfirmed = true;
    } catch (error) {
      receipt.stopReadbackError = String(error);
    }
  }
  let stopCleared = !stopConfirmed;
  if (stopConfirmed && actionSettled) {
    try {
      if (!peerEnded) {
        const ended = await callOn(peer, "turn_ended");
        assert.equal(ended.ok, true);
        peerEnded = true;
      }
      const ownerEnded = await callOn(owner, "turn_ended");
      assert.equal(ownerEnded.ok, true);
      const mainEnded = await call("turn_ended");
      assert.equal(mainEnded.ok, true);
      await until(
        stopRead,
        (value) => value.ok === true,
        "Stop cleared for peer",
      );
      await until(
        () => callOn(owner, "macos_observe", { app: app(), limit: 1 }),
        (value) => value.ok === true,
        "Stop cleared for owner",
      );
      await until(
        () => call("macos_observe", { app: app(), limit: 1 }),
        (value) => value.ok === true,
        "Stop cleared for primary session",
      );
      receipt.stopClearedSessions = ["peer", "owner", "primary"];
      stopCleared = true;
    } catch (error) {
      receipt.cleanupError = String(error);
      keepFailure(error);
    }
  }
  let sessionsClosed = actionSettled || !action;
  const sessionClose: Record<string, unknown> = {};
  if (sessionsClosed) {
    for (const [name, session] of [
      ["owner", owner],
      ["peer", peer],
    ] as const) {
      try {
        await within(session.close(), 5_000, `${name} session close`);
        sessionClose[name] = { closed: true };
      } catch (error) {
        sessionsClosed = false;
        sessionClose[name] = { closed: false, error: String(error) };
        keepFailure(error);
      }
    }
  } else {
    sessionClose.owner = {
      closed: false,
      reason: "pointer action is still unsettled",
    };
    sessionClose.peer = {
      closed: false,
      reason: "pointer action is still unsettled",
    };
  }
  receipt.sessionClose = sessionClose;
  const openSettled =
    report?.openAttempted === false ||
    report?.openCode === 0 ||
    report?.openObserved === true;
  const parentSettled =
    report?.parentAttempted === false ||
    report?.parentCode === 0 ||
    report?.submenuObserved === true;
  const safe =
    sessionsClosed &&
    (!action || actionSettled) &&
    (!helperStarted ||
      (completed &&
        report?.initialClosed === true &&
        report.closed === true &&
        openSettled &&
        parentSettled &&
        (report.leafAttempted === false || (stopConfirmed && stopCleared))));
  receipt.stopConfirmed = stopConfirmed;
  receipt.stopCleared = stopCleared;
  receipt.safeToContinue = safe;
  if (failureOccurred) {
    receipt.failureOccurred = true;
    receipt.failure = String(failure);
  }
  try {
    await save();
  } catch (error) {
    keepFailure(error);
  }
  if (!safe) {
    const unsafe = new StopLifecycleUncertain(
      `Capture Stop lifecycle or session cleanup was not settled; abort the suite. Receipt: ${artifact}; original failure: ${failureOccurred ? String(failure) : "unknown outcome"}`,
    );
    if (failureOccurred)
      Object.defineProperty(unsafe, "cause", { value: failure });
    throw unsafe;
  }
  if (failureOccurred) throw failure;
  return { artifact, proof: receipt.proof };
}
