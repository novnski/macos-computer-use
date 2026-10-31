import { benchmarkPlan, runBenchmarkBatch } from "./workflow-benchmark.js";
import { maintain } from "./workflow-maintain.js";
import {
  sourceIdentity,
  verificationPlan,
  workflowRoot,
} from "./workflow-plan.js";
import {
  preparationInputs,
  reusePreparation,
  savePreparation,
  type WorkflowStep,
} from "./workflow-prepared.js";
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
const sessionStarted = performance.now();
let [action = "help", version = "27", ...suites] = process.argv.slice(2);
if (version.startsWith("--")) {
  suites.unshift(version);
  version = "27";
}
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
let preparedReceipt = plan?.preparedReceipt;
if (["prepare", "check", "bench"].includes(action)) {
  const index = suites.indexOf("--prepared");
  if (index >= 0) {
    const path = suites[index + 1];
    if (
      !path ||
      path.startsWith("--") ||
      suites.lastIndexOf("--prepared") !== index
    )
      throw new Error("--prepared requires one preparation receipt path");
    preparedReceipt = resolve(path);
    suites.splice(index, 2);
  }
  if (action !== "bench" && suites.length)
    throw new Error(`Unknown preparation option: ${suites.join(" ")}`);
}
if (action === "bench" && managedVm(version) !== "mcu-macos-15")
  throw new Error(
    "Benchmark tools are provisioned in the canonical macOS 15 VM",
  );
const benchmark = action === "bench" ? benchmarkPlan(suites) : undefined;
if (benchmark && suites.includes("--plan")) {
  if (managedVm(version) !== "mcu-macos-15")
    throw new Error(
      "Benchmark tools are provisioned in the canonical macOS 15 VM",
    );
  console.log(
    JSON.stringify(
      { vm: managedVm(version), ...benchmark, preparedReceipt },
      null,
      2,
    ),
  );
  process.exit(0);
}
const help = `bun run vm status                    # readiness, owned storage, latest result
bun run vm prepare [--prepared path]  # host checks/build or validate prior preparation
bun run vm verify [--plan] [--all] [--suite name] [--os version] [--prepared path]
bun run vm maintain --plan [--worktree path]
bun run vm maintain --retire path --approved-sha256 digest
bun run vm status|check|recover
bun run vm run <14|15|26|27> [suite...]  # check/build, refresh, E2E, stop
bun run vm refresh <version>           # reinstall existing build, verify grants, stop
bun run vm bench 15 --suite macarena [--suite osworld-port] --max-usd 5 --approved [--prepared path] [--plan]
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
    ![
      "run",
      "refresh",
      "stop",
      "check",
      "prepare",
      "bench",
      "baseline",
    ].includes(action)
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
  const steps: WorkflowStep[] = [];
  let preparation: string | undefined;
  let preparationValidationMs: number | undefined;
  let benchmarkResult:
    | Awaited<ReturnType<typeof runBenchmarkBatch>>
    | undefined;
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
    if (preparedReceipt) {
      const started = Date.now();
      const reused = await reusePreparation(
        root,
        directory,
        source,
        preparedReceipt,
      );
      provenance = reused.provenance;
      preparation = reused.path;
      preparationValidationMs = Date.now() - started;
      console.log(
        `Reused host preparation (${preparationValidationMs} ms): ${preparation}`,
      );
    } else if (
      ["run", "check", "prepare", "bench", "baseline"].includes(action)
    ) {
      const inputs = await preparationInputs(root);
      await step("check", ["bun", "run", "check:source"]);
      await step("rust-check", ["bun", "run", "check:rust"]);
      await step("eval-check", ["bun", "x", "tsc", "-p", "eval", "--noEmit"]);
      await step("build", ["bun", "run", "build"]);
      await step("catalog-check", ["bun", "run", "check:catalog"]);
      provenance = await captureBuildProvenance(root, directory, source);
      preparation = await savePreparation(
        root,
        directory,
        source,
        provenance,
        steps,
        inputs,
      );
      console.log(
        `Host checks/build prepared; VM verification pending: ${preparation}`,
      );
    }
    if (action === "refresh")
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
      if (action === "baseline") {
        await step("lab-sync", [
          "bun",
          "eval/runner.ts",
          "lab",
          "sync",
          "osworld",
        ]);
        await step("baseline", [
          "bun",
          "eval/runner.ts",
          "lab",
          "baseline",
          "osworld",
        ]);
      } else if (benchmark) {
        await step("lab-refresh", [
          "bun",
          "eval/runner.ts",
          "lab",
          "reset",
          "osworld",
        ]);
        benchmarkResult = await runBenchmarkBatch(
          root,
          directory,
          benchmark,
          step,
        );
        if (!benchmarkResult.complete)
          throw new Error(
            `Benchmark batch incomplete: ${benchmarkResult.stopped}`,
          );
      }
    }
  } catch (error) {
    failure = String(error);
    console.error(failure);
  } finally {
    if (action !== "check" && action !== "prepare") {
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
          preparation,
          timings: {
            wallMs: Math.round(performance.now() - sessionStarted),
            preparationValidationMs,
          },
          benchmark: benchmarkResult,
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
