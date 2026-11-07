// `bun run vm rescue-artifacts 27`: under the workflow lease, export the evidence an interrupted
// session left in the guest, verify it on the host, acknowledge it in the guest and stop the VM.
// Failure contract: docs/features/vm-artifacts.md, "Rescuing an interrupted session".
import { execFileSync, spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  artifactPolicyEnvironment,
  checkArtifactCapacity,
  checkSessionCapacity,
  verifyArtifactSnapshot,
} from "./vm-artifacts.js";
import {
  acquireVmLease,
  managedVm,
  vmInventory,
  vmState,
} from "./vm-policy.js";

const shared = "/Volumes/My Shared Files";
const repository = '"$HOME/macos-computer-use"';
const marker = `${repository}/artifacts/.vm-export-pending`;
const guestBun = 'MACOS_COMPUTER_USE_E2E_VM=1 "$HOME/vm-tools/bun/bun"';

function tart(args: string[], timeoutMs = 120_000) {
  return execFileSync("tart", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
  });
}

export async function rescueArtifacts(version: string) {
  const vm = managedVm(version);
  // Refuses while another owner is live, and never steals a stale lease.
  acquireVmLease(`rescue-artifacts ${vm}`);
  const sessions = resolve(vmState, "sessions");
  await checkSessionCapacity(sessions);
  const stamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
  const directory = resolve(sessions, stamp);
  await mkdir(directory, { recursive: true });
  const out = resolve(vmState, vm, "out");
  const report: Record<string, unknown> = {
    vm,
    action: "rescue-artifacts",
    startedAt: new Date().toISOString(),
    outcome: "failed",
  };
  const steps: { name: string; ms: number; detail?: unknown }[] = [];
  const step = async <T>(name: string, run: () => T | Promise<T>) => {
    const started = Date.now();
    const detail = await run();
    steps.push({ name, ms: Date.now() - started, detail });
    return detail;
  };
  let interrupted: string | undefined;
  const interrupt = (signal: string) => {
    interrupted ??= signal;
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  const live = () => {
    if (interrupted) throw new Error(`rescue interrupted by ${interrupted}`);
  };
  const guest = (script: string, timeoutMs = 120_000) => {
    live();
    const result = tart(["exec", vm, "/bin/zsh", "-lc", script], timeoutMs);
    live();
    return result;
  };
  const markerState = () =>
    guest(`test -e ${marker} && echo pending || echo clear`).trim();
  let booted = false;
  try {
    const inventory = vmInventory();
    const extra = inventory.filter(
      (row) => row.Name.startsWith("mcu-") && row.Name !== vm,
    );
    if (extra.length)
      throw new Error(
        `Redundant project VM(s): ${extra.map((row) => row.Name).join(", ")}`,
      );
    const running = inventory.filter((row) => row.State === "running");
    if (running.some((row) => row.Name === vm))
      throw new Error(
        `${vm} is already running. A crashed session's suites may still be writing; stop it only after verifying its owner is dead, then rescue.`,
      );
    if (running.length)
      throw new Error(
        `Stop the existing VM first: ${running.map((row) => row.Name).join(", ")}`,
      );
    await step("capacity", () => checkArtifactCapacity(out));
    await mkdir(out, { recursive: true });
    await step("boot", async () => {
      // Only the exchange share: the guest's own tools and repository run the export.
      const child = spawn(
        "tart",
        ["run", vm, "--no-clipboard", "--no-graphics", `--dir=out:${out}`],
        { detached: true, stdio: "ignore" },
      );
      child.unref();
      booted = true;
      const deadline = Date.now() + 240_000;
      while (Date.now() < deadline) {
        live();
        try {
          if (guest("echo ready", 5000).trim() === "ready") return "ready";
        } catch {
          /* Not answering yet. */
        }
        await Bun.sleep(2000);
      }
      throw new Error(`${vm} did not answer through the Tart Guest Agent`);
    });
    report.markerBefore = await step("marker-before", markerState);
    if (report.markerBefore !== "pending") {
      report.outcome = "nothing_pending";
      return report;
    }
    const run = `rescue-${stamp}`;
    const hostRun = resolve(out, run);
    report.export = hostRun;
    const policy = artifactPolicyEnvironment().join("; ");
    await step("export", () =>
      guest(
        `${policy ? `${policy}; ` : ""}cd ${repository} && ${guestBun} scripts/vm-artifacts.ts export ${repository}/artifacts "${shared}/out/${run}"`,
        30 * 60_000,
      ),
    );
    report.verified = await step("host-verify", () =>
      verifyArtifactSnapshot(hostRun),
    );
    await step("acknowledge", () =>
      guest(
        `cd ${repository} && ${guestBun} scripts/vm-artifacts.ts acknowledge ${repository}/artifacts "${shared}/out/${run}/artifacts.json"`,
      ),
    );
    report.markerAfter = await step("marker-after", markerState);
    if (report.markerAfter !== "clear")
      throw new Error("pending marker still present after acknowledgement");
    report.outcome = "passed";
    return report;
  } catch (error) {
    report.failure = String(error);
    return report;
  } finally {
    if (booted)
      try {
        await step("stop", () => tart(["stop", vm, "--timeout", "30"], 60_000));
      } catch (error) {
        report.failure ??= `stop failed: ${error}`;
        report.outcome = "failed";
      }
    const final = vmInventory();
    if (
      booted &&
      final.some((row) => row.Name === vm && row.State === "running")
    ) {
      report.failure ??= "Guest still running after stop";
      report.outcome = "failed";
    }
    if (report.markerBefore === "pending" && report.outcome !== "passed")
      report.markerRetained = true;
    Object.assign(report, {
      steps,
      inventory: final,
      finishedAt: new Date().toISOString(),
    });
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    await writeFile(
      resolve(directory, "rescue.json"),
      JSON.stringify(report, null, 2),
    );
    await writeFile(
      resolve(directory, "result.json"),
      JSON.stringify(report, null, 2),
    );
    console.log(resolve(directory, "result.json"));
  }
}

if (import.meta.main) {
  const report = await rescueArtifacts(process.argv[2] ?? "27");
  console.log(
    JSON.stringify({ outcome: report.outcome, failure: report.failure }),
  );
  process.exitCode = report.outcome === "failed" ? 1 : 0;
}
