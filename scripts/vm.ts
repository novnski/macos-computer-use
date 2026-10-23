import { maintain } from "./workflow-maintain.js";
import {
  sourceIdentity,
  verificationPlan,
  workflowRoot,
} from "./workflow-plan.js";
import { captureBuildProvenance, lastResult } from "./workflow-provenance.js";
import { assertOwnedStorage, storageOverview } from "./workflow-storage.js";
// Session gate: all host compilation finishes before a single headless guest starts.

import { closeSync, openSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { checkRunMetadata, checkSessionCapacity } from "./vm-artifacts.js";
import {
  allSuites,
  ordinarySuites,
  performanceSuites,
} from "./vm-e2e-suites.js";
import {
  acquireVmLease,
  managedVm,
  recoverVmLease,
  vmInventory,
  vmState,
} from "./vm-policy.js";

const root = workflowRoot();
let [action = "help", version = "27", ...suites] = process.argv.slice(2);
let plan: (ReturnType<typeof verificationPlan> & { vm: string }) | undefined;
if (action === "verify") {
  const args = process.argv.slice(3);
  const os = args.indexOf("--os");
  version = os >= 0 ? args.splice(os, 2)[1] : "27";
  plan = { ...verificationPlan(root, args), vm: managedVm(version) };
  if (args.includes("--plan")) {
    console.log(JSON.stringify(plan, null, 2));
    process.exit(0);
  }
  action = "run";
  suites = plan.suites;
}
const help = `bun run vm status                    # readiness, owned storage, latest result
bun run vm verify [--plan] [--all] [--suite name] [--os version]
bun run vm maintain --plan [--worktree path]
bun run vm maintain --retire path --approved-sha256 digest
bun run vm status|check|recover
bun run vm run <14|15|26|27> [suite...]  # check/build, refresh, E2E, stop
bun run vm refresh <version>           # reinstall existing build, verify grants, stop
bun run vm bench 15 --suite macarena --max-usd 5 --approved
bun run vm baseline 15                 # ONE verified app/settings baseline, never a VM copy
bun run vm stop <version>
No routine command creates, copies or downloads a VM. See docs/features/reusable-vm.md.`;

if (action === "help" || action === "--help") {
  console.log(help);
} else if (action === "status") {
  console.log(JSON.stringify(await storageOverview(root), null, 2));
} else if (action === "maintain") {
  await maintain(root, process.argv.slice(3));
} else if (action === "recover") {
  recoverVmLease();
  console.log("No live owner/VM; stale workflow lease removed.");
} else {
  if (
    !["run", "refresh", "stop", "check", "bench", "baseline"].includes(action)
  )
    throw new Error(help);
  const vm = managedVm(version);
  if (action === "run" && !suites.length) suites = ordinarySuites();
  if (
    action === "run" &&
    suites.some((name) => performanceSuites.has(name)) &&
    !plan?.approvedPerformance
  )
    throw new Error(
      "Performance suites require explicit approval and cost cap through vm verify",
    );
  if (action === "run")
    for (const suite of suites)
      if (!allSuites[suite]) throw new Error(`Unknown suite ${suite}`);
  if ((action === "bench" || action === "baseline") && vm !== "mcu-macos-15")
    throw new Error(
      "Benchmark tools are provisioned in the canonical macOS 15 VM",
    );
  if (action === "bench") {
    const cap = suites.indexOf("--max-usd");
    if (
      !suites.includes("--approved") ||
      cap < 0 ||
      !(Number(suites[cap + 1]) > 0)
    )
      throw new Error(
        "Benchmark requires --max-usd <positive dollars> and --approved before boot",
      );
  }
  acquireVmLease(`${action} ${vm} ${suites.join(" ")}`);
  // Refuse before creating more session/build logs. Stop remains available at capacity.
  if (action !== "stop") {
    await checkSessionCapacity(resolve(vmState, "sessions"));
    assertOwnedStorage(root);
  }
  const directory = resolve(
    vmState,
    "sessions",
    new Date().toISOString().replaceAll(/[:.]/g, "-"),
  );
  await mkdir(directory, { recursive: true });
  const source = sourceIdentity(root);
  await writeFile(
    resolve(directory, "source-snapshot.json"),
    JSON.stringify(source, null, 2),
  );
  let provenance:
    | Awaited<ReturnType<typeof captureBuildProvenance>>
    | undefined;
  const steps: { name: string; exit: number; ms: number; log: string }[] = [];
  let interrupted = false;
  let interruptChild: (() => void) | undefined;
  const signal = () => {
    interrupted = true;
    interruptChild?.();
  };
  process.on("SIGINT", signal);
  process.on("SIGTERM", signal);
  async function step(name: string, args: string[], cleanup = false) {
    if (interrupted && !cleanup) throw new Error("Session interrupted");
    const log = resolve(directory, `${name}.log`);
    const started = Date.now();
    console.log(`${name} → ${log}`);
    const output = openSync(log, "w");
    const child = Bun.spawn(args, {
      cwd: root,
      env: process.env,
      stdout: output,
      stderr: output,
      // Bound stalled build, suite and cleanup processes; guest shell cleanup runs on SIGTERM.
      timeout: cleanup ? 60_000 : 4 * 3600_000,
    });
    interruptChild = () => child.kill("SIGTERM");
    let metadataFailure: string | undefined;
    while (!cleanup) {
      const done = await Promise.race([
        child.exited.then(() => true),
        Bun.sleep(2000).then(() => false),
      ]);
      if (done) break;
      try {
        await checkRunMetadata(directory);
      } catch (error) {
        metadataFailure = String(error);
        child.kill("SIGTERM");
        break;
      }
    }
    const exit = await child.exited;
    closeSync(output);
    interruptChild = undefined;
    steps.push({ name, exit, ms: Date.now() - started, log });
    if (metadataFailure) throw new Error(metadataFailure);
    if (exit !== 0) throw new Error(`${name}: exit ${exit}; see ${log}`);
    if (!cleanup) await checkSessionCapacity(resolve(vmState, "sessions"));
  }
  let failure: string | undefined;
  try {
    if (["run", "check", "bench", "baseline"].includes(action)) {
      await step("check", ["bun", "run", "check"]);
      await step("rust-check", ["bun", "run", "check:rust"]);
      await step("eval-check", ["bunx", "tsc", "-p", "eval", "--noEmit"]);
      await step("build", ["bun", "run", "build"]);
    }
    if (["run", "check", "bench", "baseline", "refresh"].includes(action))
      provenance = await captureBuildProvenance(root, directory, source);
    if (action === "run" || action === "refresh")
      await step("guest", [
        "bun",
        "scripts/vm-e2e.ts",
        action === "run" ? "session" : "prepare",
        vm,
        ...suites,
      ]);
    if (action === "bench" || action === "baseline") {
      await step("lab-sync", [
        "bun",
        "eval/runner.ts",
        "lab",
        "sync",
        "osworld",
      ]);
      if (action === "baseline")
        await step("baseline", [
          "bun",
          "eval/runner.ts",
          "lab",
          "baseline",
          "osworld",
        ]);
      else {
        await step("lab-refresh", [
          "bun",
          "eval/runner.ts",
          "lab",
          "reset",
          "osworld",
        ]);
        await step("benchmark", [
          "bun",
          "eval/runner.ts",
          "run",
          "--lab",
          "osworld",
          ...suites,
        ]);
      }
    }
  } catch (error) {
    failure = String(error);
    console.error(failure);
  } finally {
    if (action !== "check") {
      if (action === "bench" || action === "baseline") {
        try {
          await step(
            "lab-stop",
            ["bun", "eval/runner.ts", "lab", "down", "osworld"],
            true,
          );
        } catch (error) {
          failure ??= String(error);
        }
      }
      try {
        if (
          vmInventory().some(
            (row) => row.Name === vm && row.State === "running",
          )
        )
          await step("stop", ["tart", "stop", vm, "--timeout", "30"], true);
      } catch (error) {
        failure ??= String(error);
      }
    }
    const inventory = vmInventory();
    if (sourceIdentity(root).digest !== source.digest)
      failure ??= "Source changed during session; coverage receipt invalid";
    if (inventory.some((row) => row.Name === vm && row.State === "running"))
      failure ??= "Guest still running after stop";
    await writeFile(
      resolve(directory, "result.json"),
      JSON.stringify(
        {
          vm,
          source,
          provenance,
          coverage:
            plan?.coverage ??
            (action === "run" ? "explicit-selection" : "not-applicable"),
          plan,
          action,
          suites,
          outcome: failure ? "failed" : "passed",
          failure,
          steps,
          inventory,
        },
        null,
        2,
      ),
    );
    await lastResult(resolve(directory, "result.json"), {
      vm,
      action,
      outcome: failure ? "failed" : "passed",
      sourceDigest: source.digest,
      suites,
    });
    console.log(resolve(directory, "result.json"));
    process.exitCode = failure ? 1 : 0;
  }
}
