// VM-only scoped cleanup: TERM, then KILL the exact test PID if it does not exit.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { BackgroundApp } from "./focus-guard.js";

async function bounded(
  promise: Promise<unknown>,
  ms: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function stopBackgroundApp(
  app: BackgroundApp | undefined,
  label: string,
) {
  if (!app) return;
  app.kill();
  if (await bounded(app.exited, 5_000)) return;
  try {
    process.kill(app.pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  if (!(await bounded(app.exited, 3_000)))
    throw new Error(`${label} did not exit`);
}

function childExit(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null)
    return Promise.resolve();
  return new Promise((resolve) => {
    child.once("exit", () => resolve());
  });
}
export async function stopChild(
  child: ChildProcessWithoutNullStreams | undefined,
  label: string,
) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  if (await bounded(childExit(child), 5_000)) return;
  child.kill("SIGKILL");
  if (!(await bounded(childExit(child), 3_000)))
    throw new Error(`${label} did not exit`);
}
