import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";

const families = ["macarena", "macosworld-port", "osworld-port"] as const;
export function benchmarkPlan(args: string[]) {
  const selected: string[] = [];
  const forwarded: string[] = [];
  let approved = false;
  let cap: number | undefined;
  let resume: string | undefined;
  let baselineRoot: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--plan") continue;
    if (arg === "--approved") approved = true;
    else if (arg === "--suite") {
      const name = args[++i];
      if (!(families as readonly string[]).includes(name))
        throw new Error(`Unknown benchmark family ${name}`);
      if (selected.includes(name))
        throw new Error(`Duplicate benchmark family ${name}`);
      selected.push(name);
    } else if (arg === "--max-usd") {
      if (cap !== undefined)
        throw new Error("Specify one aggregate --max-usd cap");
      cap = Number(args[++i]);
    } else if (arg === "--resume") {
      const path = args[++i];
      if (!path || path.startsWith("--") || resume)
        throw new Error("--resume requires one run directory");
      resume = resolve(path);
    } else if (arg === "--baseline-root") {
      const path = args[++i];
      if (!path || path.startsWith("--") || baselineRoot)
        throw new Error("--baseline-root requires one preserved root");
      baselineRoot = resolve(path);
      forwarded.push("--baseline-root", baselineRoot);
    } else if (arg === "--out" || arg === "--lab")
      throw new Error(`${arg} is managed by the VM benchmark session`);
    else forwarded.push(arg);
  }
  if (!approved || cap === undefined || !Number.isFinite(cap) || cap <= 0)
    throw new Error(
      "Benchmark requires --max-usd <positive dollars> and --approved before boot",
    );
  if (resume && selected.length > 1)
    throw new Error(
      "Resume one benchmark family at a time; batch receipts are independent",
    );
  return {
    families: selected.length ? selected : ["macarena"],
    maxUsd: cap,
    args: forwarded,
    resume,
    baselineRoot,
    runtime: baselineRoot ? ("legacy-baseline" as const) : ("rust" as const),
  };
}

type Run = {
  family: string;
  directory: string;
  spentUsd: number;
  stopped?: string;
};
export async function runBenchmarkBatch(
  root: string,
  directory: string,
  plan: ReturnType<typeof benchmarkPlan>,
  step: (name: string, args: string[]) => Promise<void>,
) {
  await mkdir(directory, { recursive: true });
  const runs: Run[] = [];
  let spentUsd = 0;
  let failure: string | undefined;
  let stopped: string | undefined;
  let awaitingSpend = false;
  // Episode screenshots belong to the existing artifact owner, not session-log metadata.
  const output = resolve(
    root,
    "artifacts",
    `benchmark-batch-${basename(directory)}`,
  );
  await mkdir(output, { recursive: true });
  try {
    for (const family of plan.families) {
      const remaining = plan.maxUsd - spentUsd;
      if (remaining <= 0) {
        stopped = "Aggregate benchmark cost cap reached";
        break;
      }
      const runDirectory = plan.resume ?? resolve(output, family);
      awaitingSpend = true;
      await step(`benchmark-${family}`, [
        "bun",
        resolve(root, "eval/runner.ts"),
        "run",
        "--lab",
        "osworld",
        "--suite",
        family,
        "--approved",
        "--max-usd",
        String(remaining),
        plan.resume ? "--resume" : "--out",
        runDirectory,
        ...plan.args,
      ]);
      // Never treat a missing/failed report as zero cost and start another run.
      const receipt = JSON.parse(
        await readFile(resolve(runDirectory, "run-result.json"), "utf8"),
      );
      if (
        receipt.version !== 2 ||
        receipt.runtime !== plan.runtime ||
        receipt.spendComplete !== true ||
        typeof receipt.spentUsd !== "number" ||
        !Number.isFinite(receipt.spentUsd) ||
        receipt.spentUsd < 0 ||
        receipt.maxUsd !== remaining ||
        !Number.isSafeInteger(receipt.episodes) ||
        receipt.episodes <= 0 ||
        !Number.isSafeInteger(receipt.infrastructureFailures) ||
        receipt.infrastructureFailures < 0
      )
        throw new Error(
          `Invalid spend/result receipt for ${family}; no next family started`,
        );
      spentUsd += receipt.spentUsd;
      awaitingSpend = false;
      runs.push({
        family,
        directory: runDirectory,
        spentUsd: receipt.spentUsd,
        stopped: receipt.stopped,
      });
      if (receipt.infrastructureFailures)
        throw new Error(
          `${family} had infrastructure failures; inspect its evidence before continuing`,
        );
      if (receipt.stopped) {
        stopped = `${family}: ${receipt.stopped}`;
        break;
      }
    }
    return {
      runs,
      spentUsd,
      stopped,
      complete: runs.length === plan.families.length && !stopped,
    };
  } catch (error) {
    failure = String(error);
    throw error;
  } finally {
    await writeFile(
      resolve(directory, "benchmark-batch.json"),
      JSON.stringify(
        {
          version: 2,
          runtime: plan.runtime,
          families: plan.families,
          maxUsd: plan.maxUsd,
          spentUsd: awaitingSpend ? null : spentUsd,
          knownSpentUsd: spentUsd,
          spendComplete: !awaitingSpend,
          runs,
          stopped,
          failure,
          complete:
            !failure && !stopped && runs.length === plan.families.length,
        },
        null,
        2,
      ),
    );
  }
}
