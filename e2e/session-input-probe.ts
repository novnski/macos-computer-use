// Opt-in VM diagnostic only. It never posts input or reads key codes, text, coordinates or windows.
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { prepareAllEventSessionProbe } from "./all-event-session-probe.js";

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

export async function prepareSessionInputProbe(options: Options) {
  // The expanded probe takes precedence; never install both taps for one action.
  if (process.env.MACOS_COMPUTER_USE_E2E_SESSION_TAP_ALL === "1") {
    return prepareAllEventSessionProbe(options);
  }
  if (process.env.MACOS_COMPUTER_USE_E2E_SESSION_TAP !== "1") {
    return {
      run: async <T>(action: () => Promise<T>): Promise<T> => action(),
      finish: async () => {},
    };
  }
  if (
    process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
      encoding: "utf8",
    }).trim() !== "1"
  ) {
    throw new Error("session input probe requires the verified VM");
  }
  const name = `session-tap-${options.label}`;
  const executable = resolve(options.artifact, name);
  const ready = resolve(options.artifact, `${name}.ready.json`);
  const stop = resolve(options.artifact, `${name}.stop`);
  const raw = resolve(options.artifact, `${name}.raw.json`);
  const receiptPath = resolve(options.artifact, `${name}.json`);
  const receipt: Record<string, unknown> = {
    version: 1,
    ...options,
    action: "not_started",
    coverage: "not_started",
    actionClock: "process.hrtime.bigint nanoseconds",
    callbackClock: "CLOCK_MONOTONIC nanoseconds",
    note: "The tap only observes its session stream. No event cause or absence is implied; the drain is not a delivery fence.",
  };
  async function save() {
    await writeFile(
      `${receiptPath}.tmp`,
      `${JSON.stringify(receipt, null, 2)}\n`,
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
        "e2e/SessionInputProbe.c",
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
    const state: { exit?: Exit } = {};
    let exit: Promise<Exit> | undefined;
    if (!compileFailed) {
      child = spawn(
        executable,
        [
          ready,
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
        };
        receipt.coverage =
          preflight.ready === true ? "capturing" : "unavailable";
        receipt.preflight = preflight;
      } catch {
        receipt.coverage = "unavailable";
        receipt.preflight = {
          ready: false,
          reason: state.exit ? "probe_exited" : "ready_timeout",
        };
      }
      if (receipt.coverage !== "capturing") {
        if (!state.exit && child) child.kill("SIGTERM");
        if (exit) await Promise.race([exit, pause(2_000)]);
      }
      await save();
    }
    receipt.action = "started";
    receipt.actionStartMonotonicNs = process.hrtime.bigint().toString();
    await save();
    try {
      const value = await action(); // The pre-existing action is dispatched exactly once.
      receipt.action = "returned";
      return value;
    } catch (error) {
      receipt.action = "threw";
      throw error;
    } finally {
      receipt.actionEndMonotonicNs = process.hrtime.bigint().toString();
      // Do not delay existing assertions; the suite's finally block awaits this receipt.
      finishing = (async () => {
        if (receipt.coverage === "capturing") {
          try {
            await writeFile(stop, "stop\n");
          } catch {
            receipt.coverage = "stop_write_failed";
            if (!state.exit && child) child.kill("SIGTERM");
          }
          if (exit) await Promise.race([exit, pause(5_000)]);
          if (!state.exit && child) {
            receipt.coverage = "probe_timeout";
            child.kill("SIGTERM");
            if (exit) await Promise.race([exit, pause(2_000)]);
          }
        }
        receipt.probeExit = state.exit ?? null;
        try {
          const capture = JSON.parse(await readFile(raw, "utf8")) as Record<
            string,
            unknown
          >;
          receipt.capture = capture;
          if (receipt.coverage === "capturing") {
            receipt.coverage =
              capture.complete === true &&
              state.exit?.code === 0 &&
              capture.workerPid === options.workerPid &&
              capture.targetFixturePid === options.targetFixturePid &&
              capture.previousFixturePid === options.previousFixturePid
                ? "complete"
                : "incomplete";
          }
        } catch {
          if (receipt.coverage === "capturing")
            receipt.coverage = "missing_capture";
        }
        await save();
      })().catch((error) => {
        console.error(`session input receipt failed: ${String(error)}`);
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
