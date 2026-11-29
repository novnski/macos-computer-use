import { execFileSync } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { resolve } from "node:path";
import { checkArtifactCapacity, checkSessionCapacity } from "./vm-artifacts.js";
import { managedVm, vmState, vmStorage, vmVersions } from "./vm-policy.js";
import { git, workflowRoot } from "./workflow-plan.js";
export function worktrees(root = workflowRoot()) {
  return git(root, ["worktree", "list", "--porcelain", "-z"])
    .split("\0")
    .filter((s) => s.startsWith("worktree "))
    .map((s) => s.slice(9));
}
export function allocation(path: string) {
  if (!existsSync(path)) return 0;
  if (lstatSync(path).isSymbolicLink()) return lstatSync(path).size;
  const text = execFileSync("du", ["-sk", path], {
    encoding: "utf8",
    timeout: 60000,
  });
  const value = Number(text.split(/\s/)[0]) * 1024;
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error(`Cannot account for storage: ${path}`);
  return value;
}
export function ownership(root = workflowRoot()) {
  const rows: {
    path: string;
    owner: string;
    policy: string;
    bytes: number;
    limitBytes: number;
    shared: boolean;
  }[] = [];
  for (const checkout of worktrees(root))
    for (const [name, owner, policy, max] of [
      ["artifacts", "evidence", "pinned; archive before retirement", 32],
      ["research", "research evidence", "pinned; archive before retirement", 8],
      [
        "build",
        "build products and scratch",
        "preserve produced evidence; private checkout",
        8,
      ],
      [
        "dist",
        "built distribution",
        "preserve provenance before retirement",
        4,
      ],
      ["node_modules", "dependencies", "reproducible; Bun copy-on-write", 8],
      [
        "eval/node_modules",
        "dependencies",
        "reproducible; Bun copy-on-write",
        8,
      ],
      [
        "eval/.venv-osworld",
        "prepared benchmark environment",
        "pinned environment owner",
        4,
      ],
      ["eval/vendor", "benchmark catalog", "pinned prepared input", 2],
    ] as const) {
      const path = resolve(checkout, name);
      rows.push({
        path,
        owner,
        policy,
        bytes: allocation(path),
        limitBytes: max * 2 ** 30,
        shared: false,
      });
    }
  const grouped = new Map<string, { bytes: number; limitBytes: number }>();
  for (const r of rows) {
    const g = grouped.get(r.owner) ?? { bytes: 0, limitBytes: r.limitBytes };
    g.bytes += r.bytes;
    grouped.set(r.owner, g);
  }
  return {
    rows,
    problems: [...grouped]
      .filter(([, v]) => v.bytes > v.limitBytes)
      .map(
        ([owner, v]) =>
          `${owner} exceeds aggregate ${v.limitBytes / 2 ** 30} GiB budget; preserve/archive evidence before continuing`,
      ),
  };
}
export async function storageOverview(root = workflowRoot()) {
  const local = ownership(root);
  const compiler = Bun.spawnSync(
    [
      resolve(import.meta.dir, "mcu-dev"),
      "cargo",
      "--source-checkout",
      root,
      "--",
      "--status",
    ],
    { cwd: root, stdout: "pipe", stderr: "pipe", timeout: 60000 },
  );
  const artifacts = [];
  for (const version of vmVersions) {
    const path = resolve(vmState, managedVm(version), "out");
    try {
      artifacts.push({ version, path, ...(await checkArtifactCapacity(path)) });
    } catch (error) {
      artifacts.push({ version, path, failure: String(error) });
      local.problems.push(String(error));
    }
  }
  let sessions: unknown;
  try {
    sessions = await checkSessionCapacity(resolve(vmState, "sessions"));
  } catch (error) {
    sessions = { failure: String(error) };
    local.problems.push(String(error));
  }
  let latest: unknown = null;
  const latestPath = resolve(vmState, "last-result.json");
  if (existsSync(latestPath)) latest = await Bun.file(latestPath).json();
  const retiredExports = resolve(root, "artifacts/vm");
  const machines = vmStorage();
  const problems = [...machines.problems, ...local.problems];
  const budget = {
    ...local,
    legacyExports: {
      path: retiredExports,
      bytes: allocation(retiredExports),
      policy:
        "pinned historical evidence; included in checkout artifacts budget",
    },
  };
  return {
    version: 1,
    repository: root,
    worktrees: worktrees(root),
    ...machines,
    problems,
    preservedLegacyScopes: [
      "mcu-macos-14",
      "mcu-macos-15",
      "mcu-macos-26",
      "mcu-macos-27",
      "mcu-macos-27b",
    ]
      .map((name) => resolve(vmState, name, "out"))
      .filter(existsSync),
    legacyPolicy:
      "Loose historical evidence is pinned outside new export quotas. New exports use only bounded object stores; retired VM names cannot receive new sessions.",
    ownership: budget,
    compiler:
      compiler.exitCode === 0
        ? JSON.parse(compiler.stdout.toString())
        : { unavailable: compiler.stderr.toString().slice(-2000) },
    artifacts,
    sessions,
    latest,
    nextActions: problems.length
      ? problems
      : ["bun run vm verify --plan", "bun run vm maintain --plan"],
  };
}
export function assertOwnedStorage(root = workflowRoot()) {
  const r = ownership(root);
  if (r.problems.length) throw new Error(r.problems.join("; "));
  return r;
}
