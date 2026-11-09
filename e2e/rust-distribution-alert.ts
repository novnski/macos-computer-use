// The first capture by a newly installed app raises a macOS Screen Recording alert from
// com.apple.UserNotificationCenter after the capture returns. Until it is answered the engine
// refuses captures with screen_recording_consent_required, and the worker defers idle shutdown.
// The distribution suite answers it as the user who started that capture would.
//
// Failure inventory (written before implementation):
// - The alert is left on screen, so later suites' capture checks fail (`cli`, `doctor`).
// - A control other than the alert's Allow is pressed (Open System Settings, Deny), or an alert
//   that does not name this product is touched.
// - The helper lacks Accessibility, so an unreadable screen reads as "no alert".
// - The worker exits before the answer is recorded; macOS then discards it.
// - A refused capture is retried as if it passed, or the next capture races the engine's own
//   observation of the answer.
// - The permission-window watch accepts any protected window, not only the answered alert.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import type { WatchedWindow } from "./prompt-watch.js";
import { signForTests } from "./sign.js";

export type AlertAnswer = {
  label: string;
  exit: number;
  outcome:
    | "observed"
    | "absent"
    | "answered"
    | "answered_several"
    | "no_allow_button"
    | "still_visible"
    | "untrusted"
    | "usage"
    | "helper_failed";
  /** Wall-clock milliseconds when the capture that may raise the alert started. */
  since: number;
  startedAt?: number;
  appearedAt?: number;
  goneAt?: number;
  finishedAt?: number;
  pid?: number;
  trusted?: boolean;
  answers?: {
    pid: number;
    texts: string[];
    buttons: string[];
    pressed?: string;
    pressResult?: number;
  }[];
  /** Notification windows that did not name the product, recorded when none did. */
  others?: { pid: number; texts: string[]; buttons: string[] }[];
  stderr?: string;
};

/** Compiles the helper into a private directory and returns a bounded answering function. */
export function alertAnswerer(root: string, directory: string) {
  const binary = resolve(directory, "capture-alert");
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-O",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      resolve(root, "e2e/CaptureAlert.swift"),
      "-o",
      binary,
    ],
    { stdio: "pipe" },
  );
  signForTests(binary);
  // Recovery intentionally renames this suite's installed predecessor before its first capture.
  // macOS may retain that bundle filename in its capture-consent alert after restoration.
  const names = ["macOS Computer Use Worker", ".macos-computer-use-rollback"];
  return async (
    label: string,
    waitMs: number,
    since = Date.now(),
    inspect = false,
  ) => {
    const child = Bun.spawn(
      [
        binary,
        JSON.stringify(names),
        String(waitMs),
        ...(inspect ? ["inspect"] : []),
      ],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    let report: Partial<AlertAnswer>;
    try {
      report = JSON.parse(stdout);
    } catch {
      report = { outcome: "helper_failed" };
    }
    return {
      ...report,
      label,
      exit,
      since,
      stderr: stderr || undefined,
    } as AlertAnswer;
  };
}

/**
 * Permission windows that are not the alert this suite answered: wrong owner, wrong process, or
 * shown outside the span from the triggering capture to the alert's disappearance.
 */
export function unexplainedPrompts(
  prompts: WatchedWindow[],
  answers: AlertAnswer[],
) {
  return prompts.filter(
    (row) =>
      !(
        row.bundleId === "com.apple.UserNotificationCenter" &&
        answers.some(
          (answer) =>
            answer.outcome === "answered" &&
            answer.label !== "cleanup" &&
            answer.pid === row.pid &&
            Date.parse(row.at) >= answer.since &&
            Date.parse(row.at) <= (answer.goneAt ?? 0) + 1000,
        )
      ),
  );
}

type Doctor = { status: string; checks: { id: string; status: string }[] };
type Until = <T>(
  read: () => Promise<T>,
  accept: (value: T) => boolean,
  label: string,
) => Promise<T>;

/** The suite's alert handling around captures by newly started builds, and its cleanup. */
export function captureAlertFlow(options: {
  root: string;
  directory: string;
  mcu: (args: string[], expected?: number) => Promise<Doctor>;
  worker: () => Promise<Record<string, unknown>>;
  until: Until;
}) {
  const { mcu, worker, until } = options;
  const answer = alertAnswerer(options.root, options.directory);
  const alerts: AlertAnswer[] = [];
  let captureAttempted = false;
  async function baseline() {
    const row = await answer("baseline", 0, Date.now(), true);
    alerts.push(row);
    assert.ok(
      row.outcome === "observed" && row.others?.length === 0,
      `Notification baseline is not clear; nothing was pressed: ${JSON.stringify(row)}`,
    );
  }
  /**
   * Answer the alert a capture may raise just after it returns, then wait until the engine's own
   * observation agrees, so the next capture neither races the answer nor is retried.
   */
  async function settle(label: string, since: number) {
    const row = await answer(label, 12_000, since);
    alerts.push(row);
    assert.ok(
      row.outcome === "absent" || row.outcome === "answered",
      `${label} Screen Recording alert: ${JSON.stringify(row)}`,
    );
    await until(
      worker,
      (value) => value.pendingCaptureConfirmation === false,
      `${label}: engine observes no unresolved capture confirmation`,
    );
    return row.outcome;
  }
  /**
   * Active doctor's 2x2 probe is a new build's first capture. When the alert appears before the
   * probe's reply, the engine discards that probe and reports the pending answer, so doctor is
   * degraded for exactly that reason; the user answers and asks again. Anything else fails.
   */
  async function activeDoctor(label: string) {
    const since = Date.now();
    captureAttempted = true;
    const first = await mcu(["doctor"], -1);
    const outcome = await settle(label, since);
    if (first.status === "ok") return outcome;
    const rows = first.checks as {
      id: string;
      status: string;
      detail?: { outcome?: string };
    }[];
    const degraded = rows.filter((row) =>
      ["warn", "fail"].includes(row.status),
    );
    assert.ok(
      outcome === "answered" &&
        degraded.length === 1 &&
        degraded[0]?.id === "screen_recording" &&
        degraded[0].detail?.outcome === "screen_recording_consent_required",
      `${label}: doctor ${first.status}: ${JSON.stringify(rows)}`,
    );
    assert.equal((await mcu(["doctor"])).status, "ok");
    return `${outcome} before the probe reply`;
  }
  /**
   * Cleanup, also after a failure. An alert still up here was not handled by the flow: answer it
   * so it cannot break later suites' captures, and report it. Then uninstall, once more after a
   * late alert, which defers the worker's idle shutdown.
   */
  async function leaveNothingBehind(
    waitMs: number,
    uninstall?: () => Promise<unknown>,
  ) {
    let failure: string | undefined;
    const sweep = async (wait: number) => {
      const row = await answer("cleanup", wait);
      alerts.push(row);
      if (row.outcome === "absent") return;
      failure ??= `A Screen Recording alert was left on screen: ${JSON.stringify(row)}`;
      await until(
        worker,
        (value) => value.pendingCaptureConfirmation !== true,
        "cleanup: capture confirmation settles",
      ).catch(() => {});
    };
    if (captureAttempted) await sweep(waitMs);
    if (uninstall)
      try {
        await uninstall();
      } catch {
        if (captureAttempted) await sweep(10_000);
        try {
          await uninstall();
        } catch (error) {
          failure ??= `Cleanup failed: ${String(error)}`;
        }
      }
    return failure;
  }
  return { alerts, baseline, activeDoctor, leaveNothingBehind };
}
