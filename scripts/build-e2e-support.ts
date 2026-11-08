// Development-only Rust fixtures and manifest-bound aliases. Never copied into the product app.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { productExecutable, rustBuildManifest } from "./product-entrypoints.js";
import { createSwiftCompilerCache } from "./swift-compiler-cache.js";

const args = process.argv.slice(2);
assert.ok(
  args.length === 0 ||
    (args.length === 2 &&
      ["--source-checkout", "--prepare-previous"].includes(args[0] as string)),
  "usage: build-e2e-support.ts [--source-checkout ROOT | --prepare-previous REF]",
);
if (args[0] === "--prepare-previous") {
  await preparePrevious(args[1] as string);
  process.exit(0);
}
// Upgrade, rollback and same-signer refusal need real inputs that a single build cannot provide:
// an app from different source, and a validly signed bundle that lost a file. Both stay in dist/.
async function preparePrevious(ref: string) {
  const source = await realpath(resolve(import.meta.dir, ".."));
  const git = (...command: string[]) =>
    execFileSync("git", command, { cwd: source, encoding: "utf8" }).trim();
  const commit = git("rev-parse", "--verify", `${ref}^{commit}`);
  assert.notEqual(commit, git("rev-parse", "HEAD"), "Previous must differ");
  const checkout = resolve(source, `build/previous-source-${process.pid}`);
  const previous = resolve(source, "dist/rust-previous.app");
  const incomplete = resolve(source, "dist/rust-signed-incomplete.app");
  await mkdir(resolve(source, "build"), { recursive: true });
  await mkdir(resolve(source, "dist"), { recursive: true });
  git("worktree", "add", "--detach", checkout, commit);
  try {
    await symlink(
      resolve(source, "node_modules"),
      resolve(checkout, "node_modules"),
    );
    // Build with this checkout's guard: it decides admission, not what the product contains.
    await copyFile(
      resolve(source, "scripts/cargo.py"),
      resolve(checkout, "scripts/cargo.py"),
    );
    execFileSync(
      process.execPath,
      [
        resolve(checkout, "scripts/build-rust-app.ts"),
        "--source-checkout",
        checkout,
        "--out",
        previous,
      ],
      { cwd: checkout, stdio: "inherit" },
    );
  } finally {
    git("worktree", "remove", "--force", checkout);
  }
  await rm(incomplete, { recursive: true, force: true });
  await cp(previous, incomplete, { recursive: true });
  await rm(
    resolve(
      incomplete,
      "Contents/Resources/mcp/skills/macos-computer-use/SKILL.md",
    ),
  );
  const identities = execFileSync(
    "security",
    ["find-identity", "-v", "-p", "codesigning"],
    { encoding: "utf8" },
  );
  const suitable = [
    ...identities.matchAll(
      /\b([A-F0-9]{40}) "(?:Apple Development|Developer ID Application):[^"\n]+"/g,
    ),
  ].map((match) => match[1] as string);
  const identity =
    process.env.MACOS_COMPUTER_USE_SIGNING_IDENTITY ??
    (suitable.length === 1 ? suitable[0] : undefined);
  assert.ok(identity, "Select MACOS_COMPUTER_USE_SIGNING_IDENTITY");
  execFileSync("codesign", [
    "--force",
    "--options",
    "runtime",
    "--timestamp=none",
    "--identifier",
    "dev.novnski.macos-computer-use.worker",
    "--sign",
    identity,
    incomplete,
  ]);
  execFileSync("codesign", ["--verify", "--deep", "--strict", incomplete]);
  console.log(
    JSON.stringify({
      outcome: "passed",
      commit,
      buildId: rustBuildManifest(previous).buildId,
      previous,
      incomplete,
    }),
  );
}
const root = await realpath(resolve(args[1] ?? resolve(import.meta.dir, "..")));
const app = resolve(root, "build/macOS Computer Use Worker.app");
const manifest = rustBuildManifest(app);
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
  "python3",
  resolve(root, "scripts/cargo.py"),
  "build",
  "--release",
  "--locked",
  "--bins",
  "--examples",
  ...(target ? ["--target", target] : []),
  "-p",
  "mcu-engine",
  "-p",
  "mcu-telemetry",
  "-p",
  "mcu-browser",
  "-p",
  "mcu-substitution-guard",
];
const log = resolve(directory, "e2e-support-build.log");
const child = Bun.spawn(command, {
  cwd: root,
  env: { ...process.env, MACOSX_DEPLOYMENT_TARGET: "14.2" },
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
const output = resolve(root, "target", ...(target ? [target] : []), "release");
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
// Remove only the obsolete generated relocation of the bundle-sealed main.
await rm(resolve(root, "dist/mcu-app"), { force: true });
for (const [name, alias] of [
  ["mcu-server", "mcu-server"],
  ["mcu-gateway", "mcu-gateway"],
  ["mcu-substitution-guard", "mcu-substitution-guard"],
  ["mcu-browser-host", "mcu-browser-host"],
] as const)
  await copy(
    productExecutable(root, name, env),
    `dist/${alias}`,
    `signed-bundle:${name}`,
  );
for (const [source, path] of [
  ["examples/telemetry-probe", "build/rust-telemetry-probe"],
  ["examples/rm044_transport_fixture", "dist/rm044-transport-fixture"],
  ["examples/owner_protocol_fixture", "dist/mcu-owner-protocol-fixture"],
  ["mcu-browser-probe", "dist/mcu-browser-probe"],
] as const)
  await copy(resolve(output, source), path, `guarded-rust-build:${source}`);
await buildClipboardBridge();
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
    manifest: resolve(root, "build/e2e-support-manifest.json"),
    log,
  }),
);

// The paste and lease-video suites read and restore the clipboard through this independent
// helper; the product never spawns it (docs/features/permissions.md). Same sources, floor,
// signer and identifier as the retired legacy build, through the shared Swift compiler cache.
async function buildClipboardBridge() {
  const path = "dist/clipboard-bridge";
  const destination = resolve(root, path);
  const temporary = `${destination}.${process.pid}.partial`;
  // A stable unsigned output name: the compiler cache keeps one entry per basename.
  const compiled = resolve(directory, "clipboard-bridge");
  const arch = process.arch === "arm64" ? "arm64" : "x86_64";
  const swiftc = await createSwiftCompilerCache(
    root,
    await readFile(import.meta.path),
    false,
    async (args, output, target) => {
      execFileSync(
        "xcrun",
        [
          "swiftc",
          ...(target ? ["-target", target] : []),
          ...args,
          "-o",
          output,
        ],
        { cwd: root, stdio: "inherit" },
      );
    },
  );
  await swiftc(
    [
      "-parse-as-library",
      "-O",
      "-framework",
      "AppKit",
      "-framework",
      "UniformTypeIdentifiers",
      "native/ClipboardCore.swift",
      "native/Clipboard.swift",
    ],
    compiled,
    `${arch}-apple-macos14.2`,
  );
  await copyFile(compiled, temporary);
  const identities = execFileSync(
    "security",
    ["find-identity", "-v", "-p", "codesigning"],
    { encoding: "utf8" },
  );
  const suitable = [
    ...identities.matchAll(
      /\b([A-F0-9]{40}) "(?:Apple Development|Developer ID Application):[^"\n]+"/g,
    ),
  ].map((match) => match[1] as string);
  const identity =
    process.env.MACOS_COMPUTER_USE_SIGNING_IDENTITY ??
    (suitable.length === 1 ? suitable[0] : undefined);
  assert.ok(identity, "Select MACOS_COMPUTER_USE_SIGNING_IDENTITY");
  execFileSync("codesign", [
    "--force",
    "--sign",
    identity,
    "--timestamp=none",
    "--identifier",
    "dev.novnski.macos-computer-use.clipboard",
    temporary,
  ]);
  await rename(temporary, destination);
  const bytes = await readFile(destination);
  products.push({
    path,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
    source: "swift:native/Clipboard.swift",
  });
}
