// Read-only runner commands: neither boots a VM, builds, nor calls a model.
import { resolve } from "node:path";
import { offlineNative } from "./offline-native.js";
import { unsupportedTasks } from "./osworld.js";
import { benchmarkLedgerPath } from "./spend.js";
import { excludedTasks, loadMacArena, selectTasks } from "./tasks.js";

type Flag = (name: string) => string | undefined;

export const benchmarkFamily = (suite: string) =>
  suite === "osworld-port"
    ? "osworld"
    : suite === "macosworld-port"
      ? "macosworld"
      : "macarena";

/** What a run would select and leave out. */
export async function tasksCommand(root: string, flag: Flag) {
  const suite = flag("suite") ?? "macarena";
  const selection = selectTasks(
    await loadMacArena(
      resolve(flag("base") ?? resolve(root, "eval/vendor/MacArena")),
    ),
    {
      family: benchmarkFamily(suite),
      excluded: await excludedTasks(root, flag("exclusions")),
      unsupported: await unsupportedTasks(root),
      only: flag("tasks")?.split(","),
    },
  );
  console.log(
    JSON.stringify(
      {
        suite,
        catalogued: selection.catalogued,
        runnable: selection.runnable,
        selected: selection.selected.map((task) => task.id),
        excluded: selection.skipped,
      },
      null,
      2,
    ),
  );
}

type SpendStatus = {
  capUsd: number;
  reconciledPriorUsd: number;
  spentUsd: number;
  remainingUsd: number;
  unresolved: string[];
  runs: string;
};

/**
 * Reads the shared benchmark ledger; only --init writes, and it never replaces one. The ledger
 * rules run natively (`eval-spend`); this command still resolves the path (with the same refusal
 * outside a test guest), reads its arguments as before, and prints the status in its old layout.
 */
export async function spendCommand(argv: string[], flag: Flag) {
  const path = benchmarkLedgerPath();
  const status = offlineNative<SpendStatus>("eval-spend", {
    ledger: path,
    cwd: process.cwd(),
    file: resolve(path),
    init: argv.includes("--init"),
    amount: flag("reconciled-usd") ?? null,
    note: flag("note") ?? null,
  });
  console.log(
    JSON.stringify(
      {
        ledger: path,
        capUsd: status.capUsd,
        reconciledPriorUsd: status.reconciledPriorUsd,
        spentUsd: status.spentUsd,
        remainingUsd: status.remainingUsd,
        unresolved: status.unresolved,
        runs: JSON.parse(status.runs),
      },
      null,
      2,
    ),
  );
  process.exitCode = status.unresolved.length ? 1 : 0;
}
