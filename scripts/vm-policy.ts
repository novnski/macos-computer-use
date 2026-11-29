import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

import registry from "./vm-suites.json" with { type: "json" };
import { nativeResult, workflowRoot } from "./workflow-plan.js";

export const vmVersions = [registry.vmVersion];
export const vmState = resolve(homedir(), "Library/Caches/mcu-vm");
const lock = resolve(vmState, "workflow.lock");
type Owner = { pid: number; token: string; label: string; startedAt: string };

function owner(): Owner | undefined {
  try {
    return JSON.parse(readFileSync(resolve(lock, "owner.json"), "utf8"));
  } catch {
    return undefined;
  }
}
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function managedVm(version: string) {
  const name = version.startsWith("mcu-macos-") ? version.slice(10) : version;
  if (!vmVersions.includes(name))
    throw new Error(
      `Unmanaged VM ${version}. Use one of ${vmVersions.join(", ")}; duplicate/golden/feature VMs are forbidden.`,
    );
  return `mcu-macos-${name}`;
}

export type VmRow = {
  Name: string;
  State: string;
  Size?: number;
  Disk?: number;
};
export function vmInventory(): VmRow[] {
  const result = Bun.spawnSync(["tart", "list", "--format", "json"], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10000,
  });
  if (result.exitCode !== 0)
    throw new Error(`tart inventory failed: ${result.stderr.toString()}`);
  return JSON.parse(result.stdout.toString());
}

export function assertOnlyTargetRunning(vm: string) {
  nativeResult("vm", resolve(import.meta.dir, ".."), ["check-target", vm]);
}
export function assertOwnedStorage(root = workflowRoot()) {
  return nativeResult("vm", root, ["check-storage"]);
}
export function storageOverview(root = workflowRoot()) {
  return nativeResult<Record<string, unknown>>("vm", root, ["status"]);
}

/** Shared by the session CLI, legacy E2E entry point and benchmark runner across worktrees. */
export function acquireVmLease(label: string) {
  mkdirSync(vmState, { recursive: true });
  const held = owner();
  if (held && held.token === process.env.MCU_VM_LEASE && alive(held.pid))
    return;
  try {
    mkdirSync(lock);
  } catch {
    throw new Error(
      `VM workflow is owned by ${held ? `PID ${held.pid}: ${held.label}` : "another starting job"}. If it crashed, stop its guest and run bun run vm recover.`,
    );
  }
  const record: Owner = {
    pid: process.pid,
    token: randomUUID(),
    label,
    startedAt: new Date().toISOString(),
  };
  writeFileSync(resolve(lock, "owner.json"), JSON.stringify(record));
  process.env.MCU_VM_LEASE = record.token;
  process.on("exit", () => {
    if (owner()?.token === record.token) rmSync(lock, { recursive: true });
  });
}

export function recoverVmLease() {
  const held = owner();
  if (!held && existsSync(lock))
    throw new Error(
      "Workflow owner is initializing or unreadable; inspect owner.json before recovering",
    );
  if (held && alive(held.pid))
    throw new Error(`Owner PID ${held.pid} is alive`);
  if (vmInventory().some((row) => row.State === "running"))
    throw new Error("Stop running VMs before recovering a crashed workflow");
  rmSync(lock, { recursive: true, force: true });
}
