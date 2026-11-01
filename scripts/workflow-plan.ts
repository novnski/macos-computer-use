import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { resolve } from "node:path";
import {
  legacyBaselineSuites,
  productionAliases,
} from "./retained-suite-coverage.js";
import {
  allSuites,
  expandSuites,
  explicitSuites,
  ordinarySuites,
  performanceSuites,
} from "./vm-e2e-suites.js";
export const guestInputs = [
  "src",
  "native",
  "crates",
  "e2e",
  "scripts",
  "extension",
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
export function sourceIdentity(root: string) {
  const names = [
    ...new Set(
      git(root, [
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
      ])
        .split("\0")
        .filter(Boolean),
    ),
  ].sort();
  const hash = createHash("sha256");
  const files = [];
  for (const name of names) {
    const file = resolve(root, name);
    let digest = "deleted",
      mode = 0;
    try {
      const metadata = lstatSync(file);
      mode = metadata.mode;
      digest = createHash("sha256")
        .update(
          metadata.isSymbolicLink()
            ? `link:${readlinkSync(file)}`
            : readFileSync(file),
        )
        .digest("hex");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    hash.update(JSON.stringify([name, mode, digest]));
    files.push({ path: name, mode, sha256: digest });
  }
  return {
    commit: git(root, ["rev-parse", "HEAD"]).trim(),
    branch: git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(),
    dirty: !!git(root, ["status", "--porcelain"]).trim(),
    digest: hash.digest("hex"),
    files,
  };
}
export function verificationPlan(root: string, args: string[]) {
  const explicit: string[] = [];
  let preparedReceipt: string | undefined;
  let full = false,
    approved = false,
    cap = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--plan") continue;
    if (arg === "--all") full = true;
    else if (arg === "--prepared") {
      const path = args[++i];
      if (!path || path.startsWith("--") || preparedReceipt)
        throw new Error("--prepared requires one preparation receipt path");
      preparedReceipt = resolve(path);
    } else if (arg === "--suite") {
      const name = args[++i];
      if (!name || !allSuites[name]) throw new Error(`Unknown suite ${name}`);
      explicit.push(name);
    } else if (arg === "--approved") approved = true;
    else if (arg === "--max-usd") cap = Number(args[++i]);
    else throw new Error(`Unknown verification option ${arg}`);
  }
  const changed = [
    ...new Set(
      [
        ...git(root, ["diff", "--name-only", "HEAD"]).split("\n"),
        ...git(root, ["ls-files", "--others", "--exclude-standard"]).split(
          "\n",
        ),
      ].filter(Boolean),
    ),
  ];
  const selected = new Set([
    "vm-workflow",
    "workflow-maintenance",
    "native",
    "rust-foundation",
  ]);
  const reasons: string[] = [];
  if (!explicit.length && !full)
    for (const path of changed) {
      const match = Object.entries(allSuites).filter(
        ([name, cmd]) =>
          !performanceSuites.has(name) &&
          !explicitSuites.has(name) &&
          !legacyBaselineSuites.has(name) &&
          !productionAliases.has(name) &&
          cmd.includes(path) &&
          path.startsWith("e2e/"),
      );
      if (match.length) {
        for (const [name] of match) selected.add(name);
        continue;
      }
      if (
        /^(docs\/|README|scripts\/vm|scripts\/workflow|scripts\/storage|scripts\/maintenance)/.test(
          path,
        )
      )
        continue;
      full = true;
      reasons.push(
        `Broad/unknown change requires full ordinary coverage: ${path}`,
      );
    }
  if (
    explicit.some((name) => performanceSuites.has(name)) &&
    (!approved || !Number.isFinite(cap) || cap <= 0)
  )
    throw new Error(
      "Performance suites require explicit approval and cost cap (--approved --max-usd)",
    );
  const suites = full
    ? [...new Set([...ordinarySuites(), ...explicit])]
    : explicit.length
      ? [...new Set([...selected, ...explicit])]
      : [...selected];
  return {
    version: 1,
    coverage: full ? "full-ordinary" : "selected",
    suites: expandSuites(suites),
    changed,
    reasons,
    source: sourceIdentity(root),
    guestInputs,
    approvedPerformance: approved && cap > 0,
    costCapUsd: cap || null,
    preparedReceipt,
  };
}
