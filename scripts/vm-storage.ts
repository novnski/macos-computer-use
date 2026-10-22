// Explicit, auditable retirement of the old project VM layout. Never removes evidence/caches.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  acquireVmLease,
  managedVm,
  vmInventory,
  vmVersions,
} from "./vm-policy.js";

const apply = process.argv.includes("--apply");
const index = process.argv.indexOf("--retired-utm-dir");
const utmRoot = index >= 0 ? realpathSync(process.argv[index + 1]) : undefined;
acquireVmLease(apply ? "retired VM cleanup" : "VM storage audit");
const tartHome = realpathSync(
  process.env.TART_HOME ?? resolve(homedir(), ".tart"),
);
const before = vmInventory();
if (before.some((row) => row.State === "running"))
  throw new Error("Stop every VM before cleanup/audit");
if (
  Bun.spawnSync(
    ["pgrep", "-f", "^/Applications/UTM.app/Contents/MacOS/UTM|qemu-system-"],
    { stdout: "pipe", stderr: "pipe" },
  ).exitCode === 0
)
  throw new Error("UTM/QEMU is active; cannot retire its bundles");
const obsolete = [
  "mcu-macarena",
  "mcu-macarena-golden",
  "mcu-macos-27-granted",
  "mcu-macos-27b",
  "mcu-osworld",
  "mcu-osworld2",
  "mcu-osworld-golden",
];
const names = obsolete.filter((name) =>
  before.some((row) => row.Name === name),
);
// All four retained targets must exist before even the first destructive operation.
for (const version of vmVersions) {
  const path = resolve(tartHome, "vms", managedVm(version));
  if (
    !lstatSync(path).isDirectory() ||
    realpathSync(path) !== path ||
    !existsSync(resolve(path, "disk.img"))
  )
    throw new Error(`Retained VM missing/redirected: ${path}`);
}
const bundles = utmRoot
  ? [
      "MacArena.utm",
      "macarena-mcu-base.utm",
      "macarena-src.utm",
      "osworld-mcu-base.utm",
      "osworld-src.utm",
      "osworld.utm",
    ]
      .map((name) => resolve(utmRoot, name))
      .filter(existsSync)
  : [];
for (const path of bundles) {
  if (!lstatSync(path).isDirectory() || lstatSync(path).isSymbolicLink())
    throw new Error(`Unexpected bundle: ${path}`);
  const backend = execFileSync(
    "plutil",
    ["-extract", "Backend", "raw", "-o", "-", resolve(path, "config.plist")],
    { encoding: "utf8" },
  ).trim();
  if (backend !== "Apple")
    throw new Error(`Not the expected Apple VM: ${path}`);
}
const directory = resolve(
  import.meta.dir,
  "../artifacts",
  `vm-storage-${new Date().toISOString().replaceAll(/[:.]/g, "-")}`,
);
mkdirSync(directory, { recursive: true });
const free = () => {
  const fs = statfsSync(tartHome);
  return fs.bavail * fs.bsize;
};
const freeBefore = free();
const deleted: string[] = [];
let failure: string | undefined;
try {
  if (apply) {
    for (const name of names) {
      execFileSync("tart", ["delete", name], {
        encoding: "utf8",
        timeout: 120000,
      });
      deleted.push(name);
    }
    for (const path of bundles) {
      rmSync(path, { recursive: true });
      deleted.push(path);
    }
  }
} catch (error) {
  failure = String(error); // Do not replay an uncertain delete; inventory again below.
} finally {
  const freeAfter = free();
  const after = vmInventory();
  writeFileSync(
    resolve(directory, "result.json"),
    JSON.stringify(
      {
        apply,
        outcome: failure ? "failed" : "passed",
        failure,
        planned: { names, bundles },
        deleted,
        before,
        after,
        freeBefore,
        freeAfter,
        recoveredBytes: freeAfter - freeBefore,
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({
      apply,
      deleted: deleted.length,
      recoveredGiB: Math.round((freeAfter - freeBefore) / 2 ** 30),
      report: resolve(directory, "result.json"),
    }),
  );
  if (failure) process.exitCode = 1;
}
