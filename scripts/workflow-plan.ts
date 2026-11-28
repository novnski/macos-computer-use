import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

export const guestInputs = [
  "src",
  "native",
  "crates",
  "contracts",
  "e2e",
  "scripts",
  "assets",
  "skills",
  "eval",
  "dist",
  "node_modules",
  "packaging",
  "Cargo.toml",
  "Cargo.lock",
  "package.json",
  "bun.lock",
  "tsconfig.json",
  "biome.json",
  "rust-toolchain.toml",
  ".mbx.toml",
  "README.md",
  ".gitignore",
  ".githooks",
];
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

function nativeResult<T>(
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
  return {
    ...nativeResult<Selection>("plan", root, args),
    source: sourceIdentity(root),
    guestInputs,
  };
}
