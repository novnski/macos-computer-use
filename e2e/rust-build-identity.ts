// Signed candidate and development alias identity for VM-only Rust harness receipts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  productExecutable,
  rustBuildManifest,
} from "../scripts/product-entrypoints.js";
import { appBinary } from "./rust-environment.js";

type Source = { commit: string; diff: string; dirty: boolean };
type Signed = ReturnType<typeof rustBuildManifest> & {
  version: number;
  packageVersion: string;
  source: Source;
};
type Support = {
  version: number;
  runtime: string;
  developmentOnly: boolean;
  bundleBuildId: string;
  products: { path: string; sha256: string; bytes: number; source: string }[];
};
const hash = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
const regular = (path: string) => {
  const metadata = lstatSync(path);
  assert.ok(
    metadata.isFile() && !metadata.isSymbolicLink(),
    `Expected a regular file: ${path}`,
  );
  return metadata;
};
export function harnessFileDigest(path: string) {
  regular(path);
  return hash(readFileSync(path));
}

export function verifiedHarnessBuild(root: string) {
  const worker = appBinary(root);
  const app = dirname(dirname(dirname(worker)));
  const manifestPath = resolve(
    app,
    "Contents/Resources/rust-build-manifest.json",
  );
  const supportPath = resolve(root, "dist/rust-build-manifest.json");
  const alias = resolve(root, "dist/mcu-server");
  regular(manifestPath);
  regular(supportPath);
  const aliasStat = regular(alias);
  const manifestBytes = readFileSync(manifestPath);
  const supportBytes = readFileSync(supportPath);
  const manifest = rustBuildManifest(app) as Signed;
  const support = JSON.parse(supportBytes.toString()) as Support;
  assert.equal(manifest.version, 1);
  assert.match(manifest.buildId, /^[0-9a-f]{16}$/);
  assert.ok(manifest.source && typeof manifest.source === "object");
  assert.match(manifest.source.commit, /^[0-9a-f]{40,64}$/);
  assert.match(manifest.source.diff, /^[0-9a-f]{64}$/);
  assert.equal(typeof manifest.source.dirty, "boolean");
  assert.equal(typeof manifest.packageVersion, "string");
  const packageVersion = JSON.parse(
    readFileSync(resolve(root, "package.json"), "utf8"),
  ).version;
  assert.equal(
    manifest.packageVersion,
    packageVersion,
    "candidate version differs from test source",
  );
  const derived = hash(
    manifest.source.commit + manifest.source.diff + manifest.packageVersion,
  ).slice(0, 16);
  assert.equal(
    manifest.buildId,
    derived,
    "candidate build ID does not match signed source metadata",
  );
  const plistId = execFileSync(
    "/usr/libexec/PlistBuddy",
    [
      "-c",
      "Print :MacOSComputerUseBuildID",
      resolve(app, "Contents/Info.plist"),
    ],
    { encoding: "utf8", timeout: 30000 },
  ).trim();
  assert.equal(
    plistId,
    manifest.buildId,
    "signed plist and bundle manifest differ",
  );
  assert.equal(support.version, 1);
  assert.equal(support.runtime, "rust");
  assert.equal(support.developmentOnly, true);
  assert.equal(
    support.bundleBuildId,
    manifest.buildId,
    "E2E support belongs to another bundle",
  );
  assert.ok(Array.isArray(support.products));
  const bundlePaths = manifest.products.map((product) => product.path);
  const supportPaths = support.products.map((product) => product.path);
  assert.ok(bundlePaths.every((path) => typeof path === "string"));
  assert.ok(supportPaths.every((path) => typeof path === "string"));
  assert.equal(
    new Set(bundlePaths).size,
    bundlePaths.length,
    "duplicate bundle product path",
  );
  assert.equal(
    new Set(supportPaths).size,
    supportPaths.length,
    "duplicate support product path",
  );
  assert.equal(
    bundlePaths.filter(
      (path) => path === "Contents/MacOS/macos-computer-use-worker",
    ).length,
    1,
  );
  const aliases = support.products.filter(
    (product) => product.path === "dist/mcu-server",
  );
  const bundled = manifest.products.filter(
    (product) => product.path === "Contents/MacOS/mcu-server",
  );
  assert.equal(aliases.length, 1);
  assert.equal(bundled.length, 1);
  const entry = aliases[0],
    product = bundled[0];
  assert.equal(entry.source, "signed-bundle:mcu-server");
  assert.match(entry.sha256, /^[0-9a-f]{64}$/);
  assert.equal(entry.bytes, aliasStat.size);
  assert.equal(
    entry.sha256,
    product.sha256,
    "support receipt differs from signed bundle",
  );
  const signedServer = productExecutable(root, "mcu-server", {
    ...process.env,
    MACOS_COMPUTER_USE_E2E_RUNTIME: "rust",
    MACOS_COMPUTER_USE_APP_PATH: app,
  });
  assert.equal(hash(readFileSync(signedServer)), entry.sha256);
  assert.equal(
    hash(readFileSync(alias)),
    entry.sha256,
    "mcu-server alias differs from signed bundle",
  );
  // Verify even if a nonstandard manifest supplies a main-executable hash instead of sealedByBundle.
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app], {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30000,
  });
  assert.equal(
    hash(readFileSync(manifestPath)),
    hash(manifestBytes),
    "candidate manifest changed during verification",
  );
  assert.equal(
    hash(readFileSync(supportPath)),
    hash(supportBytes),
    "support manifest changed during verification",
  );
  return {
    worker,
    serverAlias: alias,
    buildId: manifest.buildId,
    source: manifest.source,
    sourceScope: "signed build metadata; diff covers tracked changes only",
    bundleManifestSha256: hash(manifestBytes),
    supportManifestSha256: hash(supportBytes),
    workerSha256: hash(readFileSync(worker)),
    serverSha256: entry.sha256,
  };
}
