// VM-only expanded diagnostic. It reads event type/source PID/counters, never event content.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

type Options = {
  root: string;
  artifact: string;
  label: "pointer" | "key";
  workerPid: number;
  targetFixturePid: number;
  previousFixturePid: number;
};
type Exit = { code: number | null; signal: string | null; error?: string };
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const allMask = "0xffffffffffffffff";
const validMask = (value: unknown): value is string =>
  typeof value === "string" && /^0x[0-9a-f]{16}$/.test(value);
function verifiedMask(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const row = value as Record<string, unknown>;
  if (
    row.listed !== true ||
    row.listEnabled !== true ||
    row.portEnabled !== true ||
    row.portValid !== true ||
    !validMask(row.mask) ||
    !validMask(row.missingMask)
  )
    return undefined;
  const missing = ~BigInt(row.mask) & BigInt(allMask);
  return missing === BigInt(row.missingMask) ? row.mask : undefined;
}
function verifiedCapture(
  capture: Record<string, unknown>,
  options: Options,
): { healthy: boolean; full: boolean } {
  const readbacks =
    capture.maskReadbacks &&
    typeof capture.maskReadbacks === "object" &&
    !Array.isArray(capture.maskReadbacks)
      ? (capture.maskReadbacks as Record<string, unknown>)
      : {};
  const masks = ["initial", "arm", "stop", "final"].map((key) =>
    verifiedMask(readbacks[key]),
  );
  const mask = masks[0];
  const events = capture.events;
  const ticks = capture.ticks;
  const maskBits = validMask(mask) ? BigInt(mask) : 0n;
  const withinMask =
    validMask(mask) &&
    Array.isArray(events) &&
    events.length <= 512 &&
    events.every((item: unknown) => {
      if (!item || typeof item !== "object" || Array.isArray(item))
        return false;
      const type = (item as { type?: unknown }).type;
      return (
        typeof type === "number" &&
        Number.isInteger(type) &&
        type >= 0 &&
        (type >= 64 || (maskBits & (1n << BigInt(type))) !== 0n)
      );
    });
  const healthy =
    capture.workerPid === options.workerPid &&
    capture.targetFixturePid === options.targetFixturePid &&
    capture.previousFixturePid === options.previousFixturePid &&
    capture.requestedMask === allMask &&
    capture.identified === true &&
    capture.maskStable === true &&
    capture.healthy === true &&
    capture.armSeen === true &&
    capture.armAcknowledged === true &&
    capture.stopObserved === true &&
    capture.healthLostDuringPoll === false &&
    capture.clockFailed === false &&
    capture.disabledTimeout === 0 &&
    capture.disabledUser === 0 &&
    capture.nullCallbacks === 0 &&
    capture.droppedEvents === 0 &&
    capture.droppedTicks === 0 &&
    Array.isArray(ticks) &&
    ticks.length <= 128 &&
    !!mask &&
    masks.every((value) => value === mask) &&
    withinMask;
  return { healthy, full: healthy && mask === allMask };
}

export async function prepareAllEventSessionProbe(options: Options) {
  if (
    process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
      encoding: "utf8",
    }).trim() !== "1"
  ) {
    throw new Error("all-event session probe requires the verified VM");
  }
  // A distinct per-run name never overwrites the original or another attempt's receipts.
  const name = `session-tap-all-${options.label}-${randomUUID()}`;
  const executable = resolve(options.artifact, name);
  const ready = resolve(options.artifact, `${name}.ready.json`);
  const arm = resolve(options.artifact, `${name}.arm`);
  const armed = resolve(options.artifact, `${name}.armed.json`);
  const stop = resolve(options.artifact, `${name}.stop`);
  const raw = resolve(options.artifact, `${name}.raw.json`);
  const receiptPath = resolve(options.artifact, `${name}.json`);
  const receipt: Record<string, unknown> = {
    version: 2,
    ...options,
    action: "not_started",
    coverage: "not_started",
    note: "C start/stop markers and callback/counter timestamps use CLOCK_MONOTONIC. Markers are not a global event-delivery fence. Full mask means the OS-reported mask, not proof every event was delivered. CGEvent and JS timestamps are separate domains; no event cause or absence is implied.",
  };
  async function save() {
    await writeFile(
      `${receiptPath}.tmp`,
      `${JSON.stringify(receipt, null, 2)}\n`,
      { mode: 0o600 },
    );
    await rename(`${receiptPath}.tmp`, receiptPath);
  }
  await save();
  let compileFailed = false;
  try {
    execFileSync(
      "xcrun",
      [
        "clang",
        "-std=c11",
        "-framework",
        "ApplicationServices",
        "-framework",
        "CoreFoundation",
        "e2e/AllEventSessionProbe.c",
        "-o",
        executable,
      ],
      { cwd: options.root, stdio: "pipe", timeout: 30_000 },
    );
  } catch (error) {
    compileFailed = true;
    receipt.coverage = "compile_failed";
    receipt.setupError =
      error instanceof Error ? error.message.slice(0, 512) : "compile failed";
    await save();
  }
  let finishing: Promise<void> | undefined;
  const run = async <T>(action: () => Promise<T>): Promise<T> => {
    let child: ReturnType<typeof spawn> | undefined;
    const state: { exit?: Exit; terminationSent?: boolean } = {};
    let exit: Promise<Exit> | undefined;
    let armedForAction = false;
    const terminateOnce = () => {
      if (child && !state.exit && !state.terminationSent) {
        state.terminationSent = true;
        child.kill("SIGTERM");
      }
    };
    if (!compileFailed) {
      child = spawn(
        executable,
        [
          ready,
          arm,
          armed,
          stop,
          raw,
          String(options.workerPid),
          String(options.targetFixturePid),
          String(options.previousFixturePid),
        ],
        { stdio: "ignore" },
      );
      exit = new Promise((done) => {
        child?.once("error", (error) => {
          state.exit = { code: null, signal: null, error: error.message };
          done(state.exit);
        });
        child?.once("exit", (code, signal) => {
          state.exit = { code, signal };
          done(state.exit);
        });
      });
      const until = Date.now() + 5_000;
      while (!existsSync(ready) && !state.exit && Date.now() < until)
        await pause(25);
      try {
        const preflight = JSON.parse(await readFile(ready, "utf8")) as {
          ready?: boolean;
          reason?: string;
          effectiveMask?: string;
          identified?: boolean;
        };
        receipt.preflight = preflight;
        if (
          preflight.ready === true &&
          preflight.identified === true &&
          validMask(preflight.effectiveMask)
        ) {
          // The C process samples its start boundary before atomically writing this acknowledgement.
          await writeFile(arm, "arm\n", { flag: "wx", mode: 0o600 });
          const armUntil = Date.now() + 5_000;
          while (!existsSync(armed) && !state.exit && Date.now() < armUntil)
            await pause(10);
          const acknowledgement = JSON.parse(await readFile(armed, "utf8")) as {
            ready?: boolean;
            reason?: string;
            effectiveMask?: string;
            identified?: boolean;
          };
          receipt.arm = acknowledgement;
          armedForAction =
            acknowledgement.ready === true &&
            acknowledgement.identified === true &&
            validMask(acknowledgement.effectiveMask) &&
            acknowledgement.effectiveMask === preflight.effectiveMask;
        }
        receipt.coverage = armedForAction
          ? "capturing"
          : "preflight_or_arm_unavailable";
      } catch {
        receipt.coverage = "preflight_or_arm_unavailable";
      }
      if (!armedForAction) {
        terminateOnce();
        if (exit) await Promise.race([exit, pause(2_000)]);
        if (!state.exit) {
          receipt.coverage = "probe_termination_unconfirmed";
          await save();
          throw new Error(
            "all-event probe could not be stopped; no action was dispatched",
          );
        }
      }
      await save();
    }
    receipt.action = "started";
    receipt.actionStartHrtimeNs = process.hrtime.bigint().toString();
    await save();
    try {
      const value = await action(); // The existing action is dispatched exactly once.
      receipt.action = "returned";
      return value;
    } catch (error) {
      receipt.action = "threw";
      throw error;
    } finally {
      receipt.actionEndHrtimeNs = process.hrtime.bigint().toString();
      // No post-action wait is inserted before the suite's existing assertions.
      finishing = (async () => {
        if (armedForAction) {
          try {
            await writeFile(stop, "stop\n", { flag: "wx", mode: 0o600 });
          } catch {
            receipt.coverage = "stop_write_failed";
            terminateOnce();
          }
          if (exit) await Promise.race([exit, pause(5_000)]);
          if (!state.exit) {
            receipt.coverage = "probe_timeout";
            terminateOnce();
            if (exit) await Promise.race([exit, pause(2_000)]);
          }
          if (!state.exit) receipt.coverage = "probe_termination_unconfirmed";
        }
        receipt.probeExit = state.exit ?? null;
        try {
          const capture = JSON.parse(await readFile(raw, "utf8")) as Record<
            string,
            unknown
          >;
          receipt.capture = capture;
          if (receipt.coverage === "capturing") {
            const verification = verifiedCapture(capture, options);
            if (state.exit?.code !== 0 || !verification.healthy)
              receipt.coverage = "incomplete";
            else if (
              verification.full &&
              capture.complete === true &&
              capture.allMaskGranted === true
            )
              receipt.coverage = "full_requested_mask";
            else if (
              !verification.full &&
              capture.complete === false &&
              capture.allMaskGranted === false
            )
              receipt.coverage = "partial_requested_mask";
            else receipt.coverage = "incomplete";
          }
        } catch {
          if (receipt.coverage === "capturing")
            receipt.coverage = "missing_capture";
        }
        await save();
      })().catch((error) => {
        console.error(`all-event session receipt failed: ${String(error)}`);
      });
    }
  };
  return {
    run,
    finish: async () => {
      await finishing;
    },
  };
}
