// Guest-only evidence transport: immutable deduplicated bytes, never loose host .app bundles.

import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, realpathSync } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { promisify } from "node:util";

import {
  restoreIpcNode,
  validateArtifactDestination,
} from "./vm-artifact-nodes.js";

type Entry = {
  path: string;
  kind: "directory" | "file" | "link" | "fifo" | "socket";
  mode: number;
  mtime: number;
  size?: number;
  sha256?: string;
  target?: string;
};
type Manifest = {
  version: 1 | 2;
  store: "../_artifact-objects";
  entries: Entry[];
  addedBytes: number;
  logicalBytes: number;
};
const pending = ".vm-export-pending";
const digestPattern = /^[a-f0-9]{64}$/;
const maxEntries = 100_000;
// Host bootstrapping belongs to the checkout that owns this module. Guests
// use its already-staged native executable, including during artifact rescue.
const execute = promisify(execFile);
function driver() {
  const scripts = realpathSync(import.meta.dir);
  return process.env.MACOS_COMPUTER_USE_E2E_VM === "1"
    ? resolve(scripts, "../dist/mcu-dev")
    : resolve(scripts, "mcu-dev");
}
function policyValue(args: string[]) {
  return JSON.parse(
    execFileSync(driver(), ["artifacts", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
}
const limit = (key: string): number => policyValue(["limit", key]);
export function artifactPolicyEnvironment(): string[] {
  return policyValue(["policy"]);
}
async function inspect(action: string, path: string) {
  const { stdout } = await execute(
    driver(),
    ["artifacts", action, resolve(path)],
    { encoding: "utf8" },
  );
  return stdout;
}
async function hash(path: string) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest("hex");
}
async function directory(path: string) {
  await mkdir(path, { recursive: true });
  await realDirectory(path);
}
async function realDirectory(path: string) {
  if (!(await lstat(path)).isDirectory() || (await realpath(path)) !== path)
    throw new Error(`redirected artifact directory: ${path}`);
}
async function present(path: string) {
  return lstat(path).then(
    () => true,
    (error) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
      throw error;
    },
  );
}
function syncGuestFiles() {
  const flush = Bun.spawnSync(["/bin/sync"], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  if (flush.exitCode !== 0)
    throw new Error(`artifact persistence failed: ${flush.stderr.toString()}`);
}
export async function markArtifactRun(path: string) {
  await inspect("mark", path);
}
export async function checkRunMetadata(path: string): Promise<number> {
  return JSON.parse(await inspect("metadata", path));
}
export async function checkArtifactCapacity(
  path: string,
): Promise<{ payloadBytes: number; metadataBytes: number }> {
  const { payloadBytes, metadataBytes } = JSON.parse(
    await inspect("preflight", path),
  );
  return { payloadBytes, metadataBytes };
}
export async function checkSessionCapacity(
  path: string,
): Promise<{ sessionBytes: number }> {
  const { sessionBytes } = JSON.parse(await inspect("session-preflight", path));
  return { sessionBytes };
}
function safePath(path: string) {
  if (
    !path ||
    isAbsolute(path) ||
    path.includes("\0") ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw new Error(`unsafe artifact path: ${path}`);
}
const objectPath = (store: string, digest: string) =>
  resolve(store, digest.slice(0, 2), `${digest}.blob`);

async function exportArtifacts(source: string, destination: string) {
  source = resolve(source);
  destination = resolve(destination);
  if (
    (await realpath(source)) !== source ||
    !(await lstat(source)).isDirectory()
  )
    throw new Error("artifact source must be a real directory");
  const output = dirname(destination);
  if (destination === source || !relative(source, output).startsWith(".."))
    throw new Error("artifact output must be outside source");
  await directory(output);
  const lock = resolve(output, "_artifact-export.lock");
  await mkdir(lock); // Concurrent writers fail; never silently steal a crashed export lock.
  let flushed = false;
  try {
    await markArtifactRun(destination);
    if ((await readdir(destination)).includes("artifacts.json"))
      throw new Error(
        "artifact manifest already exists; use a new result directory",
      );
    const store = resolve(output, "_artifact-objects");
    await directory(store);
    const budget = limit("MCU_ARTIFACT_STORE_MAX_BYTES");
    const runBudget = limit("MCU_ARTIFACT_RUN_MAX_BYTES");
    let retained = (await checkArtifactCapacity(output)).payloadBytes;
    const entries: Entry[] = [];
    const objects = new Map<string, { path: string; size: number }>();
    let logicalBytes = 0;
    async function scan(path: string) {
      for (const name of (await readdir(path)).sort()) {
        if (path === source && name === pending) continue;
        const file = resolve(path, name);
        const stat = await lstat(file);
        const entry: Entry = {
          path: relative(source, file),
          kind: stat.isDirectory()
            ? "directory"
            : stat.isFile()
              ? "file"
              : stat.isFIFO()
                ? "fifo"
                : stat.isSocket()
                  ? "socket"
                  : "link",
          mode: stat.mode & 0o777,
          mtime: stat.mtimeMs,
        };
        if (entries.length >= maxEntries)
          throw new Error("artifact entry budget exceeded");
        entries.push(entry);
        if (stat.isDirectory()) await scan(file);
        else if (stat.isSymbolicLink()) entry.target = await readlink(file);
        else if (stat.isFile()) {
          logicalBytes += stat.size;
          if (logicalBytes > runBudget)
            throw new Error("artifact budget exceeded: run");
          entry.size = stat.size;
          entry.sha256 = await hash(file);
          objects.set(entry.sha256, { path: file, size: stat.size });
        } else if (!stat.isFIFO() && !stat.isSocket())
          throw new Error(`unsupported artifact file: ${file}`);
      }
    }
    await scan(source);
    const missing: string[] = [];
    for (const [digest, object] of objects) {
      const target = objectPath(store, digest);
      const stat = await lstat(target).catch((error) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (stat) {
        if (
          !stat.isFile() ||
          stat.size !== object.size ||
          (await hash(target)) !== digest
        )
          throw new Error(`corrupt artifact object: ${target}`);
      } else {
        missing.push(digest);
        // Round each new object up conservatively to the volume allocation unit.
        retained += Math.ceil(object.size / 4096) * 4096;
      }
    }
    if (retained > budget)
      throw new Error(
        "artifact budget exceeded: store; preserve guest artifacts and review retention",
      );
    let addedBytes = 0;
    for (const digest of missing) {
      const object = objects.get(digest);
      if (!object) throw new Error("missing export source");
      const target = objectPath(store, digest);
      await directory(dirname(target));
      const temporary = `${target}.${randomUUID()}.partial`;
      try {
        await copyFile(object.path, temporary);
        if (
          (await hash(temporary)) !== digest ||
          (await lstat(temporary)).size !== object.size
        )
          throw new Error("artifact changed during export");
        await chmod(temporary, 0o444);
        await rename(temporary, target);
      } finally {
        await rm(temporary, { force: true });
      }
      addedBytes += object.size;
    }
    const manifest: Manifest = {
      version: entries.some(
        (entry) => entry.kind === "fifo" || entry.kind === "socket",
      )
        ? 2
        : 1,
      store: "../_artifact-objects",
      entries,
      addedBytes,
      logicalBytes,
    };
    await writeFile(
      resolve(destination, "artifacts.json"),
      JSON.stringify(manifest, null, 2),
      { flag: "wx" },
    );
    await checkArtifactCapacity(output);
    syncGuestFiles();
    flushed = true;
    console.log(
      JSON.stringify({
        outcome: "passed",
        message: "artifact export complete",
        entries: entries.length,
        addedBytes,
        logicalBytes,
        retainedBytes: retained,
        budget,
        awaitingHostVerification: true,
      }),
    );
  } finally {
    try {
      if (!flushed) syncGuestFiles();
    } finally {
      await rm(lock, { recursive: true });
    }
  }
}

async function validateManifest(path: string) {
  const manifest: Manifest = JSON.parse(await readFile(path, "utf8"));
  if (
    ![1, 2].includes(manifest.version) ||
    manifest.store !== "../_artifact-objects" ||
    !Array.isArray(manifest.entries) ||
    manifest.entries.length > maxEntries
  )
    throw new Error("unsupported artifact manifest");
  const store = resolve(dirname(path), manifest.store);
  const seen = new Map<string, Entry["kind"]>();
  let logicalBytes = 0;
  const runBudget = limit("MCU_ARTIFACT_RUN_MAX_BYTES");
  for (const entry of manifest.entries) {
    safePath(entry.path);
    if (seen.has(entry.path)) throw new Error("duplicate artifact path");
    if (
      ![
        "file",
        "directory",
        "link",
        ...(manifest.version === 2 ? ["fifo", "socket"] : []),
      ].includes(entry.kind) ||
      !Number.isInteger(entry.mode) ||
      entry.mode < 0 ||
      entry.mode > 0o777 ||
      !Number.isFinite(entry.mtime)
    )
      throw new Error("invalid artifact metadata");
    const parent = dirname(entry.path);
    if (parent !== "." && seen.get(parent) !== "directory")
      throw new Error("unsafe artifact path parent");
    seen.set(entry.path, entry.kind);
    if (entry.kind === "link") {
      const target = entry.target;
      if (!target || target.includes("\0"))
        throw new Error("unsafe artifact link");
    } else if (entry.kind === "file") {
      if (
        !entry.sha256 ||
        !digestPattern.test(entry.sha256) ||
        !Number.isSafeInteger(entry.size) ||
        (entry.size ?? -1) < 0
      )
        throw new Error("invalid artifact digest/size");
      logicalBytes += entry.size ?? 0;
      if (logicalBytes > runBudget)
        throw new Error("artifact budget exceeded: run");
      const object = objectPath(store, entry.sha256);
      if (
        (await realpath(object)) !== object ||
        !(await lstat(object)).isFile() ||
        (await lstat(object)).size !== entry.size ||
        (await hash(object)) !== entry.sha256
      )
        throw new Error(`corrupt artifact object: ${object}`);
    }
  }
  return manifest;
}

export async function verifyArtifactSnapshot(
  directory: string,
  receipt = true,
) {
  if (!(await lstat(directory)).isDirectory())
    throw new Error("redirected artifact run");
  directory = await realpath(directory);
  await checkRunMetadata(directory);
  const path = resolve(directory, "artifacts.json");
  const manifest = await validateManifest(path);
  const capacity = await checkArtifactCapacity(dirname(directory));
  const verified = {
    version: 1,
    manifestSha256: await hash(path),
    files: manifest.entries.filter((entry) => entry.kind === "file").length,
    ...capacity,
  };
  if (receipt)
    await writeFile(
      resolve(directory, "artifacts-verified.json"),
      JSON.stringify(verified, null, 2),
    );
  return verified;
}

async function acknowledgeArtifacts(source: string, manifestPath: string) {
  const receipt = await readFile(
    resolve(dirname(manifestPath), "artifacts-verified.json"),
    "utf8",
  )
    .then((text) => JSON.parse(text))
    .catch(() => {
      throw new Error("unverified artifact snapshot");
    });
  if (
    receipt.version !== 1 ||
    receipt.manifestSha256 !== (await hash(manifestPath))
  )
    throw new Error("artifact verification receipt mismatch");
  // Validate again in the guest before clearing its recovery marker. The host receipt
  // binds the exact manifest; corrupted or substituted bytes keep cleanup blocked.
  await verifyArtifactSnapshot(dirname(manifestPath), false);
  if ((await realpath(source)) !== resolve(source))
    throw new Error("redirected artifact source");
  await unlink(resolve(source, pending)).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  syncGuestFiles();
  if (await present(resolve(source, pending)))
    throw new Error("artifact acknowledgement was recreated");
  console.log(
    "artifact acknowledgement complete; pending marker cleared and synced",
  );
}

async function restoreArtifacts(path: string, destination: string) {
  destination = resolve(destination);
  const manifest = await validateManifest(path);
  const store = resolve(dirname(path), manifest.store);
  for (const entry of manifest.entries)
    validateArtifactDestination(entry, destination);
  // No existing paths can be overwritten; validate every path and object before materializing.
  await directory(dirname(destination));
  await mkdir(destination);
  for (const entry of manifest.entries) {
    const file = resolve(destination, entry.path);
    if (entry.kind === "directory") await mkdir(file);
    else if (entry.kind === "link") await symlink(entry.target ?? "", file);
    else if (entry.kind === "fifo" || entry.kind === "socket")
      restoreIpcNode(entry.kind, file, entry.mode);
    else await copyFile(objectPath(store, entry.sha256 ?? ""), file);
  }
  for (const entry of [...manifest.entries].reverse()) {
    if (entry.kind === "link") continue;
    const file = resolve(destination, entry.path);
    await chmod(file, entry.mode);
    await utimes(file, entry.mtime / 1000, entry.mtime / 1000);
  }
  console.log("artifact restore complete");
}

if (import.meta.main) {
  const [action, source, destination, ...extra] = process.argv.slice(2);
  if (
    (action === "verify" ||
      action === "preflight" ||
      action === "session-preflight") &&
    source &&
    !destination
  ) {
    const result =
      action === "verify"
        ? await verifyArtifactSnapshot(resolve(source))
        : action === "session-preflight"
          ? await checkSessionCapacity(resolve(source))
          : await checkArtifactCapacity(resolve(source));
    console.log(
      JSON.stringify({
        message:
          action === "verify"
            ? "artifact snapshot verified"
            : "artifact capacity available",
        ...result,
      }),
    );
  } else {
    if (process.env.MACOS_COMPUTER_USE_E2E_VM !== "1")
      throw new Error("artifact export/restore/acknowledge is guest-only");
    if (
      !source ||
      !destination ||
      extra.length ||
      !["export", "restore", "acknowledge"].includes(action)
    )
      throw new Error(
        "bun scripts/vm-artifacts.ts export <guest-artifacts> <shared-run> | restore <manifest> <new-guest-directory> | acknowledge <guest-artifacts> <manifest> | verify <shared-run> | preflight <out-root> | session-preflight <sessions-root>",
      );
    if (action === "export") await exportArtifacts(source, destination);
    else if (action === "acknowledge")
      await acknowledgeArtifacts(source, destination);
    else await restoreArtifacts(source, destination);
  }
}
