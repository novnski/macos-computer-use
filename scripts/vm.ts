import { nativeWorkerBundle } from "./product-entrypoints.js";
import { benchmarkPlan, runBenchmarkBatch } from "./workflow-benchmark.js";
import {
  sourceIdentity,
  verificationPlan,
  workflowRoot,
} from "./workflow-plan.js";
// Session gate: all host compilation finishes before a single headless guest starts.

import { execFileSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { checkRunMetadata, checkSessionCapacity } from "./vm-artifacts.js";
import {
  allSuites,
  ordinarySuites,
  performanceSuites,
  uniqueSuites,
} from "./vm-e2e-suites.js";
import {
  acquireVmLease,
  assertOwnedStorage,
  managedVm,
  storageOverview,
  vmInventory,
  vmState,
} from "./vm-policy.js";

const sessionStarted = performance.now();
let [action = "help", version = "27", ...suites] = process.argv.slice(2);
if (version.startsWith("--")) {
  suites.unshift(version);
  version = "27";
}
const benchmarkApiKey =
  action === "bench" &&
  !suites.includes("--no-agent") &&
  !suites.includes("--plan")
    ? process.env.ANTHROPIC_API_KEY
    : undefined;
process.env.ANTHROPIC_API_KEY = "";
const root = workflowRoot();
// A benchmark is handed over only for its plan. Booting, leasing and spending stay here.
const benchmarkPlanOnly =
  action === "bench" && process.argv.slice(3).includes("--plan");
if (action === "prepare" || action === "check" || benchmarkPlanOnly) {
  // The native driver owns the host preparation session (its arguments, lease, steps,
  // receipts and result) and the benchmark plan. A signal sent to this process is passed on.
  const session = Bun.spawn(
    [
      resolve(import.meta.dir, "mcu-dev"),
      "vm",
      "--source-checkout",
      root,
      ...process.argv.slice(2),
    ],
    { stdin: "ignore", stdout: "inherit", stderr: "inherit" },
  );
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => session.kill(signal));
  process.exit(await session.exited);
}
let plan: ReturnType<typeof verificationPlan> | undefined;
if (action === "verify") {
  const args = process.argv.slice(3);
  plan = verificationPlan(root, args);
  version = plan.vm;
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
if (action === "bench") managedVm(version);
const benchmark = action === "bench" ? benchmarkPlan(suites) : undefined;
if (benchmark && suites.includes("--plan")) {
  console.log(
    JSON.stringify(
      { vm: managedVm(version), ...benchmark, preparedReceipt },
      null,
      2,
    ),
  );
  process.exit(0);
}
function help() {
  return execFileSync(resolve(import.meta.dir, "mcu-dev"), ["vm", "help"], {
    encoding: "utf8",
  }).trimEnd();
}

if (action === "help" || action === "--help") {
  console.log(help());
} else if (action === "status") {
  console.log(JSON.stringify(await storageOverview(root), null, 2));
} else if (action === "maintain") {
  // The driver owns these bytes, including the one-line retirement receipt.
  const output = execFileSync(
    resolve(import.meta.dir, "mcu-dev"),
    ["vm", "--source-checkout", root, "maintain", ...process.argv.slice(3)],
    { encoding: "utf8", maxBuffer: 32 * 2 ** 20 },
  );
  JSON.parse(output);
  process.stdout.write(output);
} else if (action === "recover") {
  process.exitCode =
    Bun.spawnSync([resolve(import.meta.dir, "mcu-dev"), "vm", "recover"], {
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    }).exitCode ?? 1;
} else if (action === "stop") {
  // The driver owns the stop session: target, lease, stop, final inventory and result.
  const child = Bun.spawn(
    [
      resolve(import.meta.dir, "mcu-dev"),
      "vm",
      "stop",
      ...process.argv.slice(3),
    ],
    { stdin: "ignore", stdout: "inherit", stderr: "inherit" },
  );
  // An interrupt still ends the stop in progress and leaves the session recorded.
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => child.kill(signal));
  process.exitCode = await child.exited;
} else if (action === "rescue-artifacts") {
  // The driver owns the rescue: lease, boot, export, verification, acknowledgement, stop and report.
  const child = Bun.spawn(
    [
      resolve(import.meta.dir, "mcu-dev"),
      "vm",
      "rescue-artifacts",
      ...process.argv.slice(3),
    ],
    {
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
      // Without this the child starts with the environment this process was started with, key included.
      env: { ...process.env, ANTHROPIC_API_KEY: "" },
    },
  );
  // The driver remembers an interrupt: the VM it booted is still stopped and reported.
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => child.kill(signal));
  process.exitCode = await child.exited;
} else {
  if (
    !["run", "refresh", "check", "prepare", "bench", "baseline"].includes(
      action,
    )
  )
    throw new Error(help());
  const vm = managedVm(version);
  if (action === "run")
    suites = suites.length ? uniqueSuites(suites) : ordinarySuites();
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
      if (!Object.hasOwn(allSuites, suite))
        throw new Error(`Unknown suite ${suite}`);
  acquireVmLease(`${action} ${vm} ${suites.join(" ")}`);
  // Refuse before creating more session/build logs.
  await checkSessionCapacity(resolve(vmState, "sessions"));
  assertOwnedStorage(root);
  const focusedDistribution =
    action === "run" &&
    suites.length === 1 &&
    suites[0] === "native-distribution";
  const directory = resolve(
    vmState,
    "sessions",
    new Date().toISOString().replaceAll(/[:.]/g, "-"),
  );
  await mkdir(directory, { recursive: true });
  const source = plan?.source ?? sourceIdentity(root);
  await writeFile(
    resolve(directory, "source-snapshot.json"),
    JSON.stringify(source, null, 2),
  );
  let provenance: Record<string, unknown> | undefined;
  const steps: { name: string; exit: number; ms: number; log: string }[] = [];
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
  async function receipt<T>(
    operation: string,
    extra: Record<string, unknown> = {},
  ): Promise<T> {
    const child = Bun.spawn(
      [
        resolve(import.meta.dir, "mcu-dev"),
        "preparation",
        operation,
        "--source-checkout",
        root,
      ],
      {
        cwd: root,
        env: { ...process.env },
        stdin: new Blob([
          JSON.stringify({
            directory,
            sourceDigest: source.digest,
            bun: Bun.version,
            architecture: process.arch,
            ...extra,
          }),
        ]),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    if (operation !== "last-result")
      interruptChild = () => child.kill("SIGTERM");
    try {
      const [out, err, exit] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (exit !== 0)
        throw new Error(
          err.trim() || `preparation ${operation} exited ${exit}`,
        );
      return JSON.parse(out) as T;
    } finally {
      interruptChild = undefined;
    }
  }
  type Reusable = { provenance: Record<string, unknown>; path: string };
  async function step(
    name: string,
    args: string[],
    cleanup = false,
    modelApiKey?: string,
  ) {
    if (interrupted && !cleanup) throw new Error("Session interrupted");
    const log = resolve(directory, `${name}.log`);
    const started = Date.now();
    console.log(`${name} → ${log}`);
    const output = openSync(log, "w");
    const child = Bun.spawn(args, {
      cwd: root,
      env: {
        ...process.env,
        MCU_HOST_CHECK_ARCH: process.arch,
        ANTHROPIC_API_KEY: modelApiKey ?? "",
        MCU_NATIVE_DISTRIBUTION_SESSION:
          name === "guest" && focusedDistribution ? directory : "",
        ...(name === "build"
          ? { MCU_PRODUCT_BUILD_PHASE_DIRECTORY: directory }
          : {}),
      },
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
      const reused = await receipt<Reusable>("reuse", {
        path: preparedReceipt,
      });
      provenance = reused.provenance;
      preparation = reused.path;
      preparationValidationMs = Date.now() - started;
      console.log(
        `Reused host preparation (${preparationValidationMs} ms): ${preparation}`,
      );
    } else if (
      ["run", "check", "prepare", "bench", "baseline"].includes(action)
    ) {
      const inputs = await receipt("inputs");
      await step("check", ["bun", "run", "check:source"]);
      await step("rust-check", ["bun", "run", "check:rust"]);
      await step("eval-check", [
        resolve(import.meta.dir, "mcu-dev"),
        "check-eval",
        "--source-checkout",
        root,
      ]);
      await step("build", ["bun", "run", "build"]);
      await step("catalog-check", ["bun", "run", "check:catalog"]);
      const saved = await receipt<Reusable>("seal", { inputs, steps });
      provenance = saved.provenance;
      preparation = saved.path;
      console.log(
        `Host checks/build prepared; VM verification pending: ${preparation}`,
      );
    }
    if (action === "refresh") provenance = await receipt("capture");
    if (action === "run" && !focusedDistribution)
      await step("installed-worker-identity", [
        resolve(import.meta.dir, "mcu-dev"),
        "check-installed-worker",
        "--app",
        resolve(root, nativeWorkerBundle),
      ]);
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
          ...(benchmark.baselineRoot
            ? ["--baseline-root", benchmark.baselineRoot]
            : []),
        ]);
        benchmarkResult = await runBenchmarkBatch(
          root,
          directory,
          benchmark,
          (name, args) => step(name, args, false, benchmarkApiKey),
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
    let nativeDistribution: { path: string; sha256: string } | undefined;
    if (focusedDistribution) {
      const path = resolve(directory, "native-distribution.json");
      const file = Bun.file(path);
      if (await file.exists()) {
        const bytes = await file.arrayBuffer();
        nativeDistribution = {
          path,
          sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
        };
      } else {
        failure ??= "Native distribution receipt is missing";
      }
    }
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
          nativeDistribution,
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
    await receipt("last-result");
    console.log(resolve(directory, "result.json"));
    process.exitCode = failure ? 1 : 0;
  }
}
