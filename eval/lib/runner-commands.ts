// Read-only runner commands: neither boots a VM, builds, nor calls a model.
import { resolve } from "node:path";
import { unsupportedTasks } from "./osworld.js";
import {
  benchmarkLedgerPath,
  initLedger,
  ledgerStatus,
  readLedger,
} from "./spend.js";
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

/** Reads the shared benchmark ledger; only --init writes, and it never replaces one. */
export async function spendCommand(argv: string[], flag: Flag) {
  const path = benchmarkLedgerPath();
  if (argv.includes("--init"))
    await initLedger(
      path,
      Number(flag("reconciled-usd") ?? Number.NaN),
      flag("note") ?? "",
    );
  const status = ledgerStatus(await readLedger(path));
  console.log(JSON.stringify({ ledger: path, ...status }, null, 2));
  process.exitCode = status.unresolved.length ? 1 : 0;
}
