import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const driver = resolve(import.meta.dir, "../../scripts/mcu-dev");

/** The only environment a data-only developer command gets; the ledger override only for spend. */
export function offlineEnvironment(spend: boolean) {
  return {
    HOME: process.env.HOME,
    PATH: process.env.PATH,
    MACOS_COMPUTER_USE_BENCHMARK_LEDGER: spend
      ? process.env.MACOS_COMPUTER_USE_BENCHMARK_LEDGER
      : undefined,
    TMPDIR: process.env.TMPDIR,
    LANG: process.env.LANG,
    MACOS_COMPUTER_USE_E2E_VM: process.env.MACOS_COMPUTER_USE_E2E_VM,
  };
}

/** Run a data-only developer command with one JSON request and one JSON response. */
export function offlineNative<T>(command: string, input: unknown): T {
  const run = spawnSync(driver, [command], {
    cwd: process.cwd(),
    env: offlineEnvironment(command === "eval-spend"),
    input: JSON.stringify(input),
    encoding: "utf8",
    maxBuffer: Number.POSITIVE_INFINITY,
  });
  if (run.error) throw run.error;
  if (run.status !== 0)
    throw new Error(run.stderr.trimEnd() || `${command} failed`);
  return JSON.parse(run.stdout) as T;
}
