import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

import registry from "./vm-suites.json" with { type: "json" };

export const guestInputs = registry.guestInputs;
export function workflowRoot() {
  const override = process.env.MCU_WORKFLOW_TEST_ROOT;
  if (override) {
    if (
      process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
      execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
        encoding: "utf8",
      }).trim() !== "1"
    )
      throw new Error("Workflow fixture override is guest-only");
    return resolve(override);
  }
  return resolve(import.meta.dir, "..");
}
export function git(root: string, args: string[]) {
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    maxBuffer: 32 * 2 ** 20,
  });
}

type Source = {
  commit: string;
  branch: string;
  dirty: boolean;
  digest: string;
  files: { path: string; mode: number; sha256: string }[];
};

type Selection = {
  version: number;
  coverage: string;
  suites: string[];
  changed: string[];
  reasons: string[];
  approvedPerformance: boolean;
  costCapUsd: number | null;
  preparedReceipt?: string;
  baseCommit?: string;
};

export function nativeResult<T>(
  command: string,
  root: string,
  args: string[] = [],
): T {
  const output = execFileSync(
    resolve(import.meta.dir, "mcu-dev"),
    [command, "--source-checkout", root, ...args],
    { encoding: "utf8", maxBuffer: 32 * 2 ** 20 },
  );
  return JSON.parse(output) as T;
}

export function sourceIdentity(root: string) {
  return nativeResult<Source>("snapshot", root);
}

export function verificationPlan(root: string, args: string[]) {
  return nativeResult<
    Selection & { source: Source; guestInputs: string[]; vm: string }
  >("vm", root, ["verify", "--plan", ...args]);
}
