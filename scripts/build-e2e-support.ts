// Development-only Rust fixtures and manifest-bound aliases. Never copied into the product app.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { prepareUpgradeInputs } from "./build-upgrade-inputs.js";
import {
  productExecutable,
  rustBuildManifest,
  verifyNativeProducts,
} from "./product-entrypoints.js";

const args = process.argv.slice(2);
assert.ok(
  args.length === 0 ||
    (args.length === 2 &&
      ["--source-checkout", "--prepare-previous"].includes(args[0] as string)),
  "usage: build-e2e-support.ts [--source-checkout ROOT | --prepare-previous REF]",
);
// Upgrade, rollback and same-signer refusal need inputs a single build cannot provide: an app
// from different source and a validly signed bundle that lost a file. Every build prepares them
// from the selected predecessor; an explicit REF replaces them until the next build.
if (args[0] === "--prepare-previous") {
  const root = await realpath(resolve(import.meta.dir, ".."));
  const upgradeInputs = await prepareUpgradeInputs(root, args[1] as string);
  for (const path of [
    "build/e2e-support-manifest.json",
    "dist/rust-build-manifest.json",
  ]) {
    const receipt = JSON.parse(await readFile(resolve(root, path), "utf8"));
    const temporary = resolve(root, `${path}.${process.pid}.partial`);
    await writeFile(
      temporary,
      `${JSON.stringify({ ...receipt, upgradeInputs }, null, 2)}\n`,
      { mode: 0o600 },
    );
    await rename(temporary, resolve(root, path));
  }
  console.log(JSON.stringify({ outcome: "passed", upgradeInputs }));
  process.exit(0);
}
const root = await realpath(resolve(args[1] ?? resolve(import.meta.dir, "..")));
const app = resolve(root, "build/macOS Computer Use Worker.app");
const manifest = rustBuildManifest(app);
verifyNativeProducts(manifest);
const manifestPath = resolve(
  app,
  "Contents/Resources/rust-build-manifest.json",
);
const candidateDigest = createHash("sha256")
  .update(await readFile(manifestPath))
  .digest("hex");
const env = { ...process.env, MACOS_COMPUTER_USE_APP_PATH: app };
const directory = resolve(root, "build");
await mkdir(directory, { recursive: true });
await mkdir(resolve(root, "dist"), { recursive: true });
// A universal product already compiled these explicit triples. Reuse its native triple rather
// than creating a third target tree just for examples, within the shared build/storage guard.
const target = manifest.universal
  ? process.arch === "arm64"
    ? "aarch64-apple-darwin"
    : "x86_64-apple-darwin"
  : undefined;
const command = [
  resolve(import.meta.dir, "mcu-dev"),
  "build-fixtures",
  "--stage",
  "--source-checkout",
  root,
  ...(target ? ["--target", target] : []),
];
const log = resolve(directory, "e2e-support-build.log");
const child = Bun.spawn(command, {
  cwd: root,
  env: process.env,
  stdout: "pipe",
  stderr: "pipe",
});
const [stdout, stderr, exit] = await Promise.all([
  new Response(child.stdout).text(),
  new Response(child.stderr).text(),
  child.exited,
]);
await writeFile(log, `${stdout}${stderr}`);
if (exit !== 0) {
  console.error(
    JSON.stringify({
      outcome: "failed",
      phase: "Rust E2E support build",
      exit,
      log,
    }),
  );
  process.exit(exit);
}
const products: {
  path: string;
  sha256: string;
  bytes: number;
  source: string;
}[] = [];
async function copy(source: string, path: string, origin: string) {
  const destination = resolve(root, path);
  await mkdir(dirname(destination), { recursive: true });
  const temporary = `${destination}.${process.pid}.partial`;
  await copyFile(source, temporary);
  await chmod(temporary, 0o755);
  await rename(temporary, destination);
  const bytes = await readFile(destination);
  products.push({
    path,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
    source: origin,
  });
}
// Retired generated aliases must not survive an incremental build or enter guest sync.
for (const name of ["mcu-app", "mcu-browser-host", "mcu-browser-probe"])
  await rm(resolve(root, "dist", name), { force: true });
await copy(
  resolve(root, "target/debug/mcu-dev"),
  "dist/mcu-dev",
  "guarded-rust-build:mcu-dev",
);
for (const name of ["mcu-server", "mcu-gateway", "mcu-substitution-guard"])
  await copy(
    productExecutable(root, name, env),
    `dist/${name}`,
    `signed-bundle:${name}`,
  );
const examples: typeof products = JSON.parse(stdout);
products.push(...examples);
products.push(
  JSON.parse(
    execFileSync(
      resolve(import.meta.dir, "mcu-dev"),
      [
        "stage-clipboard-fixture",
        "--source-checkout",
        root,
        "--arch",
        process.arch === "arm64" ? "arm64" : "x86_64",
      ],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
    ),
  ),
);
const upgradeInputs = await prepareUpgradeInputs(root);
assert.equal(
  createHash("sha256")
    .update(await readFile(manifestPath))
    .digest("hex"),
  candidateDigest,
  "Signed candidate changed during support preparation",
);
for (const product of products.filter((product) =>
  product.source.startsWith("signed-bundle:"),
)) {
  const name = product.source.slice("signed-bundle:".length);
  const recorded = manifest.products.find(
    (entry) => entry.path === `Contents/MacOS/${name}`,
  );
  const expected =
    name === "macos-computer-use-worker" &&
    recorded?.sealedByBundle === true &&
    recorded.sha256 === undefined
      ? createHash("sha256")
          .update(await readFile(productExecutable(root, name, env)))
          .digest("hex")
      : recorded?.sha256;
  assert.equal(
    product.sha256,
    expected,
    "Support alias differs from the verified signed candidate",
  );
}
const receipt = {
  version: 1,
  runtime: "rust",
  developmentOnly: true,
  bundleBuildId: manifest.buildId,
  target: target ?? "native",
  products,
  upgradeInputs,
};
for (const path of [
  "build/e2e-support-manifest.json",
  "dist/rust-build-manifest.json",
]) {
  const temporary = resolve(root, `${path}.${process.pid}.partial`);
  await writeFile(temporary, `${JSON.stringify(receipt, null, 2)}\n`, {
    mode: 0o600,
  });
  await rename(temporary, resolve(root, path));
}
console.log(
  JSON.stringify({
    outcome: "passed",
    runtime: "rust",
    developmentOnly: true,
    artifacts: products.length,
    upgradeInputs: upgradeInputs.prepared
      ? { commit: upgradeInputs.commit, reused: upgradeInputs.reused }
      : { skipped: upgradeInputs.skipped },
    manifest: resolve(root, "build/e2e-support-manifest.json"),
    log,
  }),
);
