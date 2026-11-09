// Shared complete-inventory verifier for preserved legacy comparison inputs. No import-time I/O.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, readlink, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { promisify } from "node:util";

export type FrozenEntry =
  | { path: string; kind: "file"; sha256: string; bytes: number; mode: number }
  | { path: string; kind: "symlink"; target: string };
export type FrozenManifest = Record<string, unknown> & {
  kind: "frozen-pre-cutover-baseline";
  files: FrozenEntry[];
  inventorySha256?: string;
  rebuilt?: boolean;
  sourceCommit?: string;
};
export const sha256 = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
export async function fileDigest(path: string) {
  const bytes = await readFile(path);
  return { sha256: sha256(bytes), bytes: bytes.length };
}
function inside(root: string, path: string) {
  const child = relative(root, path);
  return (
    child !== "" &&
    child !== ".." &&
    !child.startsWith("../") &&
    !isAbsolute(child)
  );
}
export async function frozenInventory(
  directory: string,
): Promise<FrozenEntry[]> {
  const root = await realpath(directory);
  const files: FrozenEntry[] = [];
  async function visit(path: string) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const full = resolve(path, entry.name);
      const name = relative(root, full);
      if (name === "baseline-manifest.json") continue;
      if (entry.isSymbolicLink()) {
        const target = await readlink(full);
        assert.ok(!isAbsolute(target), `Absolute frozen symlink: ${name}`);
        assert.ok(
          inside(root, await realpath(full)),
          `Escaping frozen symlink: ${name}`,
        );
        files.push({ path: name, kind: "symlink", target });
      } else if (entry.isDirectory()) {
        await visit(full);
      } else {
        assert.ok(entry.isFile(), `Unsupported frozen entry: ${name}`);
        files.push({
          path: name,
          kind: "file",
          ...(await fileDigest(full)),
          mode: (await lstat(full)).mode & 0o777,
        });
      }
    }
  }
  await visit(root);
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
export async function verifyFrozenBaseline(directory: string) {
  const root = await realpath(directory);
  const path = resolve(root, "baseline-manifest.json");
  const manifest = JSON.parse(await readFile(path, "utf8")) as FrozenManifest;
  assert.equal(manifest.kind, "frozen-pre-cutover-baseline");
  assert.ok(Array.isArray(manifest.files) && manifest.files.length > 0);
  if (manifest.rebuilt) {
    for (const entry of manifest.files) {
      if (entry.kind !== "file") continue;
      assert.ok(
        Object.hasOwn(entry, "mode") &&
          Number.isSafeInteger(entry.mode) &&
          entry.mode >= 0 &&
          entry.mode <= 0o777,
        `Invalid rebuilt file mode: ${entry.path}`,
      );
      assert.ok(
        Object.hasOwn(entry, "bytes") &&
          Number.isSafeInteger(entry.bytes) &&
          entry.bytes >= 0,
        `Invalid rebuilt file bytes: ${entry.path}`,
      );
      assert.ok(
        Object.hasOwn(entry, "sha256") &&
          typeof entry.sha256 === "string" &&
          /^[a-f0-9]{64}$/.test(entry.sha256),
        `Invalid rebuilt file SHA256: ${entry.path}`,
      );
    }
  }
  const actual = await frozenInventory(root);
  const actualByPath = new Map(actual.map((entry) => [entry.path, entry]));
  const declared = manifest.files
    .map((entry): FrozenEntry => {
      assert.ok(
        typeof entry.path === "string" &&
          inside(root, resolve(root, entry.path)),
      );
      assert.ok(
        !isAbsolute(entry.path) && !entry.path.split("/").includes(".."),
      );
      assert.notEqual(entry.path, "baseline-manifest.json");
      if (entry.kind === "file")
        return {
          path: entry.path,
          kind: "file",
          sha256: entry.sha256,
          bytes: entry.bytes,
          mode: manifest.rebuilt
            ? entry.mode
            : (entry.mode ??
              (
                actualByPath.get(entry.path) as
                  | Extract<FrozenEntry, { kind: "file" }>
                  | undefined
              )?.mode),
        };
      assert.equal(entry.kind, "symlink");
      return { path: entry.path, kind: "symlink", target: entry.target };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  assert.deepEqual(
    actual,
    declared,
    "Frozen inventory is incomplete or changed",
  );
  const inventorySha256 = sha256(JSON.stringify(actual));
  if (manifest.rebuilt) {
    assert.equal(manifest.originalBytesRecovered, false);
    assert.match(String(manifest.sourceCommit), /^[0-9a-f]{40}$/);
    assert.match(String(manifest.sourceTree), /^[0-9a-f]{40}$/);
    assert.equal(manifest.architecture, "arm64");
    assert.equal(manifest.inventorySha256, inventorySha256);
    assert.match(
      String(manifest.reconstructionReceiptSha256),
      /^[0-9a-f]{64}$/,
    );
    assert.match(String(manifest.sourceArchiveSha256), /^[0-9a-f]{64}$/);
  } else if (manifest.inventorySha256) {
    assert.equal(manifest.inventorySha256, inventorySha256);
  }
  const app = resolve(root, "build/macOS Computer Use Worker.app");
  await promisify(execFile)(
    "/usr/bin/codesign",
    ["--verify", "--deep", "--strict", app],
    { timeout: 30000 },
  );
  const main = resolve(app, "Contents/MacOS/macos-computer-use-worker");
  return {
    manifest,
    manifestDigest: await fileDigest(path),
    app,
    main: await fileDigest(main),
    inventorySha256,
    root,
  };
}
