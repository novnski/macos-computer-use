// Read-only runner commands: neither boots a VM, builds, nor calls a model.
import { resolve } from "node:path";
import { offlineNative } from "./offline-native.js";
import { benchmarkLedgerPath } from "./spend.js";
import type { SkippedTask } from "./tasks.js";

type Flag = (name: string) => string | undefined;

export const benchmarkFamily = (suite: string) =>
  suite === "osworld-port"
    ? "osworld"
    : suite === "macosworld-port"
      ? "macosworld"
      : "macarena";

type TaskList = {
  suite: string;
  catalogued: number;
  runnable: number;
  selected: string[];
  excluded: SkippedTask[];
};

/** What a run would select and leave out, decided by the developer driver (`eval-task-list`). */
export async function tasksCommand(root: string, flag: Flag) {
  const listed = offlineNative<TaskList>("eval-task-list", {
    operation: "tasks",
    root,
    suite: flag("suite"),
    base: resolve(flag("base") ?? resolve(root, "eval/vendor/MacArena")),
    exclusions: flag("exclusions"),
    tasks: flag("tasks"),
  });
  // The printed keys keep the runner's order, whatever order the driver wrote them in.
  console.log(
    JSON.stringify(
      {
        suite: listed.suite,
        catalogued: listed.catalogued,
        runnable: listed.runnable,
        selected: listed.selected,
        excluded: listed.excluded.map(
          ({ id, family, source, reason, decision, restore }) => ({
            id,
            family,
            source,
            reason,
            decision,
            restore,
          }),
        ),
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
