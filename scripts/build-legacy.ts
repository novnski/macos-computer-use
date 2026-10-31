// Explicit historical Node/Swift baseline builder; never selected by the production build.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { resolve } from "node:path";
import { createSwiftCompilerCache } from "./swift-compiler-cache.js";

const arguments_ = process.argv.slice(2);
assert.ok(
  arguments_.length === 0 ||
    (arguments_.length === 2 &&
      arguments_[0] === "--source-checkout" &&
      arguments_[1]),
  "usage: bun scripts/build.ts [--source-checkout PATH]",
);
const selectedRoot = arguments_.length
  ? resolve(arguments_[1])
  : resolve(import.meta.dir, "..");
const root = await realpath(selectedRoot);
const topLevel = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], {
  cwd: root,
  stdout: "pipe",
  stderr: "pipe",
});
assert.equal(topLevel.exitCode, 0, "build source must be a Git worktree root");
assert.equal(
  root,
  await realpath(topLevel.stdout.toString().trim()),
  "build source must be the Git worktree top level",
);
// Reject incomplete/unrelated roots before invalidating any manifest or creating build output.
try {
  const project = JSON.parse(
    await readFile(resolve(root, "package.json"), "utf8"),
  );
  assert.equal(project.name, "macos-computer-use");
  const workspace = await readFile(resolve(root, "Cargo.toml"), "utf8");
  assert.match(workspace, /^\[workspace\]/m);
  const rustCrates = [
    ...workspace.matchAll(/^\s*"crates\/mcu-([a-z0-9-]+)",?\s*$/gm),
  ].map((match) => match[1]);
  for (const required of [
    "app",
    "engine",
    "gateway",
    "protocol",
    "server",
    "substitution-guard",
    "telemetry",
  ])
    assert.ok(rustCrates.includes(required));
  assert.equal(new Set(rustCrates).size, rustCrates.length);
  for (const directory of [
    "native",
    "src",
    "extension",
    "scripts",
    ...rustCrates.map((name) => `crates/mcu-${name}`),
  ]) {
    const path = resolve(root, directory);
    assert.equal(await realpath(path), path);
    assert.ok((await stat(path)).isDirectory());
  }
  for (const file of [
    "Cargo.lock",
    "bun.lock",
    "tsconfig.json",
    "scripts/icon.swift",
    "native/Worker.swift",
    "native/ObjCExceptions.h",
    "native/ScriptRunner.swift",
    "native/Clipboard.swift",
    "native/ClipboardCore.swift",
    ...[
      "server",
      "gateway",
      "repl-worker",
      "service-worker",
      "browser-host",
      "cli",
    ].map((name) => `src/${name}.ts`),
    ...["background.ts", "setup.ts", "manifest.json", "setup.html"].map(
      (name) => `extension/${name}`,
    ),
    ...rustCrates.map((name) => `crates/mcu-${name}/Cargo.toml`),
  ])
    assert.ok((await stat(resolve(root, file))).isFile());
  for (const name of rustCrates) {
    const crate = resolve(root, `crates/mcu-${name}/src`);
    const targets = await Promise.all(
      ["lib.rs", "main.rs"].map(async (file) =>
        (await stat(resolve(crate, file)).catch(() => undefined))?.isFile(),
      ),
    );
    assert.ok(targets.some(Boolean));
  }
} catch {
  throw new Error("invalid build project layout; outputs were not changed");
}
const buildStarted = performance.now();
const producerBytes = await readFile(import.meta.path);
const producer = {
  sha256: createHash("sha256").update(producerBytes).digest("hex"),
  bytes: producerBytes.length,
};
function buildSource() {
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    assert.equal(
      result.exitCode,
      0,
      "Failed to record Rust build source provenance.",
    );
    return result.stdout.toString().trim();
  };
  const commit = git("rev-parse", "HEAD");
  const snapshot = {
    commit,
    tree: git("rev-parse", "HEAD^{tree}"),
    branch: git("rev-parse", "--abbrev-ref", "HEAD"),
    dirty: git("status", "--porcelain", "--untracked-files=normal").length > 0,
  };
  assert.equal(
    git("rev-parse", "HEAD"),
    commit,
    "Source moved during build snapshot.",
  );
  return snapshot;
}
const sourceBefore = buildSource();
// A failed/rejected build must not leave an older manifest describing partially replaced products.
const manifestPath = resolve(root, "dist/rust-build-manifest.json");
await rm(manifestPath, { force: true });
const digest = createHash("sha256");
for (const file of (await readdir(resolve(root, "native")))
  .filter((name) => name.endsWith(".swift"))
  .sort())
  digest.update(await readFile(resolve(root, "native", file)));
const buildId = digest.digest("hex").slice(0, 16);
// Every native source except standalone helpers with their own entry point is part of the worker.
const standaloneHelpers = new Set(["Clipboard.swift", "ScriptRunner.swift"]);
const workerSources = (await readdir(resolve(root, "native")))
  .filter((name) => name.endsWith(".swift") && !standaloneHelpers.has(name))
  .sort()
  .map((name) => `native/${name}`);
const staging = resolve(root, `build/staging-${process.pid}`);
const bundle = resolve(staging, "macOS Computer Use Worker.app/Contents");
await mkdir(`${bundle}/MacOS`, { recursive: true });
await Bun.write(
  `${bundle}/Info.plist`,
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.worker</string><key>CFBundleName</key><string>macOS Computer Use Worker</string><key>CFBundleExecutable</key><string>macos-computer-use-worker</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleVersion</key><string>1</string><key>MacOSComputerUseBuildID</key><string>${buildId}</string><key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict><key>CFBundleIconFile</key><string>AppIcon</string><key>CFBundleShortVersionString</key><string>0.1.0</string><key>LSMinimumSystemVersion</key><string>14.2</string><key>LSUIElement</key><true/></dict></plist>`,
);
async function run(cmd: string[]) {
  const child = Bun.spawn(cmd, {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (await child.exited) throw new Error(`Failed: ${cmd[0]}`);
}
// MACOS_COMPUTER_USE_UNIVERSAL=1 builds arm64 + x86_64 slices (macOS 26 is the last Intel release)
// and lipo's them before signing. The default build stays native-arch only.
const universal = process.env.MACOS_COMPUTER_USE_UNIVERSAL === "1";
const slices = resolve(root, `build/slices-${process.pid}`);
/** Every shipped binary runs on macOS 14.2 and later (LSMinimumSystemVersion). */
const minimumTarget = `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos14.2`;
async function compileSwift(args: string[], output: string, target?: string) {
  if (!universal) {
    await run([
      "xcrun",
      "swiftc",
      ...(target ? ["-target", target] : []),
      ...args,
      "-o",
      output,
    ]);
    return;
  }
  await mkdir(slices, { recursive: true });
  const outputs: string[] = [];
  for (const arch of ["arm64", "x86_64"]) {
    const slice = resolve(slices, `${outputs.length}-${arch}-${Date.now()}`);
    await run([
      "xcrun",
      "swiftc",
      "-target",
      `${arch}-apple-macos14.2`,
      ...args,
      "-o",
      slice,
    ]);
    outputs.push(slice);
  }
  await run(["xcrun", "lipo", "-create", ...outputs, "-output", output]);
  for (const arch of ["arm64", "x86_64"])
    await run(["xcrun", "lipo", output, "-verify_arch", arch]);
  await rm(slices, { recursive: true, force: true });
}
const swiftc = await createSwiftCompilerCache(
  root,
  producerBytes,
  universal,
  compileSwift,
);

await swiftc(
  [
    "-swift-version",
    "5",
    "-O",
    "-framework",
    "AppKit",
    "-framework",
    "ApplicationServices",
    // Requests run inside an Objective-C @try (native/ObjCExceptions.h).
    "-import-objc-header",
    "native/ObjCExceptions.h",
    ...workerSources,
  ],
  `${bundle}/MacOS/macos-computer-use-worker`,
  minimumTarget,
);
await mkdir(`${bundle}/Resources`, { recursive: true });
await run([
  "xcrun",
  "swift",
  "scripts/icon.swift",
  `${staging}/AppIcon.iconset`,
]);
await run([
  "iconutil",
  "-c",
  "icns",
  `${staging}/AppIcon.iconset`,
  "-o",
  `${bundle}/Resources/AppIcon.icns`,
]);
// The layered Liquid Glass icon (assets/AppIcon.icon, design 1C) for macOS 26+, with the renditions
// actool derives for 14/15. Command Line Tools have no actool: the drawn .icns above is used alone.
const iconAssets = `${staging}/icon-assets`;
await mkdir(iconAssets, { recursive: true });
const actool = Bun.spawnSync(
  [
    "xcrun",
    "actool",
    "assets/AppIcon.icon",
    "--compile",
    iconAssets,
    "--platform",
    "macosx",
    "--minimum-deployment-target",
    "14.2",
    "--app-icon",
    "AppIcon",
    "--output-partial-info-plist",
    `${staging}/icon-partial.plist`,
  ],
  { cwd: root, stdout: "pipe", stderr: "pipe" },
);
if (
  actool.exitCode === 0 &&
  (await Bun.file(`${iconAssets}/Assets.car`).exists())
) {
  await copyFile(`${iconAssets}/Assets.car`, `${bundle}/Resources/Assets.car`);
  const plist = await readFile(`${bundle}/Info.plist`, "utf8");
  await Bun.write(
    `${bundle}/Info.plist`,
    plist.replace(
      "<key>CFBundleIconFile</key>",
      "<key>CFBundleIconName</key><string>AppIcon</string><key>CFBundleIconFile</key>",
    ),
  );
} else {
  console.warn(
    "actool unavailable or failed: using the drawn AppIcon.icns only (no Liquid Glass icon).",
  );
}
// The Scripts helper (docs/features/structured-actions.md): a separate background-only app the
// worker launches through LaunchServices, so scripts never inherit the worker's privacy grants.
const scriptsHelper = `${bundle}/Helpers/macOS Computer Use Scripts.app/Contents`;
// Calendar, Reminders, Contacts, Photos and Music guard their data with a privacy permission of
// its own besides Automation. Without these descriptions macOS denies the helper silently (-1743,
// no prompt; round 3, docs/BENCHMARK-2026-10-17.md item 55).
const scriptsHelperDataUsage = Object.entries({
  NSCalendarsUsageDescription:
    "macOS Computer Use runs the scripts you allow against Calendar.",
  NSCalendarsFullAccessUsageDescription:
    "macOS Computer Use runs the scripts you allow against Calendar, which read and change your events.",
  NSRemindersUsageDescription:
    "macOS Computer Use runs the scripts you allow against Reminders.",
  NSRemindersFullAccessUsageDescription:
    "macOS Computer Use runs the scripts you allow against Reminders, which read and change your reminders.",
  NSContactsUsageDescription:
    "macOS Computer Use runs the scripts you allow against Contacts.",
  NSPhotoLibraryUsageDescription:
    "macOS Computer Use runs the scripts you allow against Photos.",
  NSAppleMusicUsageDescription:
    "macOS Computer Use runs the scripts you allow against Music.",
})
  .map(([key, text]) => `<key>${key}</key><string>${text}</string>`)
  .join("");
await mkdir(`${scriptsHelper}/MacOS`, { recursive: true });
await Bun.write(
  `${scriptsHelper}/Info.plist`,
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.scripts</string><key>CFBundleName</key><string>macOS Computer Use Scripts</string><key>CFBundleExecutable</key><string>macos-computer-use-scripts</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleVersion</key><string>1</string><key>CFBundleShortVersionString</key><string>0.1.0</string><key>MacOSComputerUseBuildID</key><string>${buildId}</string><key>LSMinimumSystemVersion</key><string>14.2</string><key>LSBackgroundOnly</key><true/><key>NSAppleEventsUsageDescription</key><string>macOS Computer Use runs the scripts you allow against this app.</string>${scriptsHelperDataUsage}</dict></plist>`,
);
await swiftc(
  [
    "-parse-as-library",
    "-swift-version",
    "5",
    "-O",
    "-framework",
    "AppKit",
    "-framework",
    "Carbon",
    "-framework",
    "OSAKit",
    "native/ScriptRunner.swift",
  ],
  `${scriptsHelper}/MacOS/macos-computer-use-scripts`,
  minimumTarget,
);
const identitiesProcess = Bun.spawn(
  ["security", "find-identity", "-v", "-p", "codesigning"],
  { stdout: "pipe", stderr: "pipe" },
);
const identitiesText = await new Response(identitiesProcess.stdout).text();
await identitiesProcess.exited;
const identities = [
  ...identitiesText.matchAll(
    /\b([A-F0-9]{40}) "(?:Apple Development|Developer ID Application):[^"\n]+"/g,
  ),
].map((match) => match[1]);
const identity =
  process.env.MACOS_COMPUTER_USE_SIGNING_IDENTITY ??
  (identities.length === 1 ? identities[0] : undefined);
if (!identity)
  throw new Error(
    "Select MACOS_COMPUTER_USE_SIGNING_IDENTITY from security find-identity -v -p codesigning. Ad-hoc builds require explicit '-'.",
  );
// Nested code first: the worker's signature seals the signed helper.
await run([
  "codesign",
  "--force",
  "--sign",
  identity,
  "--timestamp=none",
  "--identifier",
  "dev.novnski.macos-computer-use.scripts",
  resolve(scriptsHelper, ".."),
]);
await run([
  "codesign",
  "--force",
  "--sign",
  identity,
  "--timestamp=none",
  "--identifier",
  "dev.novnski.macos-computer-use.worker",
  resolve(bundle, ".."),
]);
await run(["codesign", "--verify", "--strict", resolve(bundle, "..")]);
await mkdir(resolve(root, "build/legacy"), { recursive: true });
const destination = resolve(root, "build/legacy/macOS Computer Use Worker.app");
const previous = resolve(staging, "previous.app");
try {
  await rename(destination, previous);
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
try {
  await rename(resolve(bundle, ".."), destination);
} catch (error) {
  await rename(previous, destination).catch(() => {});
  throw error;
}
await mkdir(resolve(root, "dist/extension"), { recursive: true });
for (const [size, file] of [
  [16, "icon_16x16"],
  [32, "icon_32x32"],
  [128, "icon_128x128"],
] as const)
  await copyFile(
    `${staging}/AppIcon.iconset/${file}.png`,
    resolve(root, `dist/extension/icon${size}.png`),
  );
await rm(staging, { recursive: true, force: true });
const result = await Bun.build({
  entrypoints: [
    resolve(root, "src/server.ts"),
    resolve(root, "src/gateway.ts"),
    resolve(root, "src/repl-worker.ts"),
    resolve(root, "src/service-worker.ts"),
    resolve(root, "src/browser-host.ts"),
    resolve(root, "src/cli.ts"),
  ],
  outdir: resolve(root, "dist"),
  target: "node",
  external: [
    "@modelcontextprotocol/server",
    "@modelcontextprotocol/server/stdio",
    "@modelcontextprotocol/client",
    "@modelcontextprotocol/client/stdio",
    "zod/v4",
    "playwright-core",
    "ws",
  ],
  sourcemap: "external",
});
if (!result.success) throw new Error(result.logs.join("\n"));
await chmod(resolve(root, "dist/cli.js"), 0o755);

// Rust migration candidates. They are built and exercised by VM E2E before either replaces the
// production entrypoint. `--locked` makes the migration dependency graph as reproducible as Bun's
// frozen lockfile; release mode is the only meaningful runtime-performance build.
await run([
  "python3",
  resolve(root, "scripts/cargo.py"),
  "build",
  "--release",
  "--locked",
  "--bins",
  "--examples",
  "-p",
  "mcu-server",
  "-p",
  "mcu-gateway",
  "-p",
  "mcu-app",
  "-p",
  "mcu-engine",
  "-p",
  "mcu-substitution-guard",
  "-p",
  "mcu-telemetry",
  "-p",
  "mcu-browser",
]);
// The subprocess fixture travels to the VM under build/, outside the distributable products.
await copyFile(
  resolve(root, "target/release/examples/telemetry-probe"),
  resolve(root, "build/rust-telemetry-probe"),
);
await chmod(resolve(root, "build/rust-telemetry-probe"), 0o755);
await copyFile(
  resolve(root, "target/release/examples/rm044_transport_fixture"),
  resolve(root, "dist/rm044-transport-fixture"),
);
await chmod(resolve(root, "dist/rm044-transport-fixture"), 0o755);
await copyFile(
  resolve(root, "target/release/examples/owner_protocol_fixture"),
  resolve(root, "dist/mcu-owner-protocol-fixture"),
);
await chmod(resolve(root, "dist/mcu-owner-protocol-fixture"), 0o755);
for (const binary of [
  "mcu-server",
  "mcu-gateway",
  "mcu-app",
  "mcu-substitution-guard",
  "mcu-browser-host",
  "mcu-browser-probe",
]) {
  await copyFile(
    resolve(root, "target/release", binary),
    resolve(root, "dist", binary),
  );
  await chmod(resolve(root, "dist", binary), 0o755);
}
const rustProducts: Record<string, { sha256: string; bytes: number }> = {};
for (const binary of [
  "mcu-server",
  "mcu-app",
  "mcu-substitution-guard",
  "mcu-browser-host",
  "mcu-browser-probe",
]) {
  const bytes = await readFile(resolve(root, "dist", binary));
  rustProducts[binary] = {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
  };
}
const sourceAfter = buildSource();
assert.deepEqual(
  sourceAfter,
  sourceBefore,
  "Source changed during Rust build.",
);
assert.deepEqual(
  await readFile(import.meta.path),
  producerBytes,
  "Build producer changed.",
);
const pendingManifest = `${manifestPath}.${process.pid}.pending`;
await writeFile(
  pendingManifest,
  `${JSON.stringify(
    {
      version: 1,
      sourceCommit: sourceBefore.commit,
      sourceTree: sourceBefore.tree,
      sourceBranch: sourceBefore.branch,
      sourceDirty: sourceBefore.dirty || sourceAfter.dirty,
      sourceProvenance: { before: sourceBefore, after: sourceAfter },
      producer,
      wallMs: Math.round((performance.now() - buildStarted) * 10) / 10,
      products: rustProducts,
    },
    null,
    2,
  )}\n`,
  { flag: "wx" },
);
await rename(pendingManifest, manifestPath);
const extension = await Bun.build({
  entrypoints: [
    resolve(root, "extension/background.ts"),
    resolve(root, "extension/setup.ts"),
  ],
  outdir: resolve(root, "dist/extension"),
  target: "browser",
});
if (!extension.success) throw new Error(extension.logs.join("\n"));
await copyFile(
  resolve(root, "extension/manifest.json"),
  resolve(root, "dist/extension/manifest.json"),
);
await copyFile(
  resolve(root, "extension/setup.html"),
  resolve(root, "dist/extension/setup.html"),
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
  resolve(root, "dist/clipboard-bridge"),
  // Same floor as the worker: without it the SDK's macOS becomes the minimum, #available checks
  // fold to true, and the bridge crashed on macOS 14 calling a macOS 15.4 pasteboard API.
  minimumTarget,
);
await run([
  "codesign",
  "--force",
  "--sign",
  identity,
  "--timestamp=none",
  "--identifier",
  "dev.novnski.macos-computer-use.clipboard",
  resolve(root, "dist/clipboard-bridge"),
]);
console.log(
  `Built standalone worker, clipboard bridge and MCP server${universal ? " (universal arm64 + x86_64)" : ""}.`,
);
