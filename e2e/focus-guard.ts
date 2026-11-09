import { execFileSync } from "node:child_process";

/**
 * Steps that activate apps, enter full screen, paste in front, open visible browsers or lease the
 * foreground take the user's focus or switch their Space (for example out of a full-screen video).
 * They run only with MACOS_COMPUTER_USE_E2E_FOREGROUND=1, for example in a VM or while nobody is using
 * this Mac, and suites report them as skipped otherwise.
 */
export const foregroundTests =
  process.env.MACOS_COMPUTER_USE_E2E_FOREGROUND === "1";
export const foregroundSkipReason =
  "skipped: takes the user's focus; set MACOS_COMPUTER_USE_E2E_FOREGROUND=1 to run";

export type FrontmostApp = { bundleId: string; pid: number };

/** Reads the frontmost app from LaunchServices without touching any app. */
export function frontmostApp(): FrontmostApp {
  // macOS 14 prints the front ASN as ASN:0x0-2d02d: but `lsappinfo info` only accepts the
  // ASN:0x0-0x2d02d: form (it prints nothing for the short one).
  const asn = execFileSync("lsappinfo", ["front"], { encoding: "utf8" })
    .trim()
    .replace(/^ASN:0x([0-9a-f]+)-([0-9a-f]+):$/i, "ASN:0x$1-0x$2:");
  const bundle = execFileSync("lsappinfo", ["info", "-only", "bundleid", asn], {
    encoding: "utf8",
  });
  const pid = execFileSync("lsappinfo", ["info", "-only", "pid", asn], {
    encoding: "utf8",
  });
  // macOS 27 prints bundleID="…" and pid = 1; macOS 26 and earlier "CFBundleIdentifier"="…" and "pid"=1.
  return {
    bundleId:
      bundle.match(/(?:bundleID|"CFBundleIdentifier")\s*=\s*"([^"]*)"/)?.[1] ??
      "",
    pid: Number(pid.match(/"?pid"?\s*=\s*(\d+)/)?.[1] ?? 0),
  };
}

const testBundles =
  /^(dev\.novnski\.macos-computer-use|com\.google\.chrome\.for\.testing|org\.chromium)/;

/**
 * Fails when a test app or test browser took the foreground away from the user. The user may
 * switch apps themselves while a suite runs; that is reported, not treated as a failure.
 */
export function assertUserFocusKept(
  before: FrontmostApp,
  label: string,
): { userSwitched: boolean; after: FrontmostApp } {
  const after = frontmostApp();
  if (after.pid === before.pid) return { userSwitched: false, after };
  if (testBundles.test(after.bundleId))
    throw new Error(
      `${label}: test app ${after.bundleId} (${after.pid}) took the foreground from ${before.bundleId} (${before.pid})`,
    );
  return { userSwitched: true, after };
}

export type BackgroundApp = {
  pid: number;
  kill(): void;
  exited: Promise<void>;
  /** Releases the exit watcher without signaling the app or reporting a false exit. */
  stopWatching?(): void;
};

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Launches an app through LaunchServices without activating it (`open -g -n`); running the
 * executable directly lets AppKit bring it to the front. `pidOf` reads the pid the app reports.
 */
export async function launchInBackground(
  app: string,
  args: string[],
  pidOf: () => Promise<number | undefined>,
  timeoutMs = 15000,
): Promise<BackgroundApp> {
  execFileSync("open", ["-g", "-n", app, "--args", ...args]);
  const deadline = Date.now() + timeoutMs;
  let pid: number | undefined;
  while (!pid && Date.now() < deadline) {
    pid = await pidOf().catch(() => undefined);
    if (!pid) await Bun.sleep(100);
  }
  if (!pid) throw new Error(`${app} did not report its pid`);
  const known = pid;
  let resolveExit: () => void = () => {};
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  const timer = setInterval(() => {
    if (!alive(known)) {
      clearInterval(timer);
      resolveExit();
    }
  }, 100);
  return {
    pid: known,
    kill: () => {
      if (alive(known)) process.kill(known, "SIGTERM");
    },
    exited,
    stopWatching: () => clearInterval(timer),
  };
}
