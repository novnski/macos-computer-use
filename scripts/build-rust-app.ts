// Builds the production Rust app. Build-time Bun is never copied into the app.
// bun scripts/build-rust-app.ts [--source-checkout PATH] [--out PATH] [--skip-build]
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmod,
  cp,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import {
  inventoryPackage,
  normalizePackageModes,
  packageFiles,
  packageProblems,
} from "./product-entrypoints.js";
import { sourceIdentity } from "./workflow-plan.js";

const args = process.argv.slice(2);
const option = (key: string) => {
  const index = args.indexOf(key);
  return index < 0 ? undefined : args[index + 1];
};
for (const arg of args.filter((value) => value.startsWith("--")))
  assert.ok(
    ["--source-checkout", "--out", "--skip-build"].includes(arg),
    `Unknown option ${arg}`,
  );
const root = await realpath(
  resolve(option("--source-checkout") ?? resolve(import.meta.dir, "..")),
);
const destination = resolve(
  option("--out") ?? resolve(root, "build/macOS Computer Use Worker.app"),
);
const run = async (command: string[], env: Record<string, string> = {}) => {
  const child = Bun.spawn(command, {
    cwd: root,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const code = await child.exited;
  if (code)
    throw new Error(
      `${command[0]} exited ${code}: ${(stderr || stdout).slice(-2000)}`,
    );
  return { stdout, stderr };
};
assert.equal(
  (await run(["git", "rev-parse", "--show-toplevel"])).stdout.trim(),
  root,
);
const source = async () => ({
  commit: (await run(["git", "rev-parse", "HEAD"])).stdout.trim(),
  diff: createHash("sha256")
    .update((await run(["git", "diff", "HEAD", "--", "."])).stdout)
    .digest("hex"),
  dirty:
    // Linked worktrees use generated node_modules symlinks, which directory-only Git ignores
    // do not cover. Dependency manifests/locks and every other untracked source still count.
    (
      await run([
        "git",
        "status",
        "--porcelain",
        "--untracked-files=normal",
        "--",
        ".",
        ":(exclude)node_modules",
        ":(exclude)eval/node_modules",
      ])
    ).stdout.length > 0,
  generatedDependencyPathsExcluded: ["node_modules", "eval/node_modules"],
  // Covers untracked bytes too, which the commit, diff and dirty flag cannot see.
  digest: sourceIdentity(root).digest,
});
const before = await source();
const version: string = JSON.parse(
  await readFile(resolve(root, "package.json"), "utf8"),
).version;
const workspace = await readFile(resolve(root, "Cargo.toml"), "utf8");
for (const name of [
  "app",
  "cli",
  "scripts",
  "server",
  "gateway",
  "browser",
  "substitution-guard",
])
  assert.ok(
    workspace.includes(`"crates/mcu-${name}"`),
    `Missing Rust package ${name}`,
  );
// A crash between the two promotion renames leaves only the old generation, under a private name.
const orphans = (
  await readdir(dirname(destination)).catch(() => [] as string[])
)
  .filter((name) => name.startsWith(`${basename(destination)}.previous-`))
  .map((name) => resolve(dirname(destination), name));
if (orphans.length && !(await stat(destination).catch(() => undefined))) {
  assert.equal(
    orphans.length,
    1,
    `Cannot tell which interrupted generation to restore: ${orphans.join(", ")}`,
  );
  await rename(orphans[0] as string, destination);
}
const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
const staging = resolve(root, `build/rust-staging-${process.pid}`);
const app = resolve(staging, "macOS Computer Use Worker.app");
const contents = resolve(app, "Contents");
const helper = resolve(contents, "Helpers/macOS Computer Use Scripts.app");
const products = [
  "mcu",
  "mcu-app",
  "mcu-server",
  "mcu-gateway",
  "mcu-browser-host",
  "mcu-substitution-guard",
  "mcu-scripts",
];
const universal = process.env.MACOS_COMPUTER_USE_UNIVERSAL === "1";
const architectures = universal
  ? ["aarch64-apple-darwin", "x86_64-apple-darwin"]
  : [undefined];
const identities = (
  await run(["security", "find-identity", "-v", "-p", "codesigning"])
).stdout;
const suitable = [
  ...identities.matchAll(
    /\b([A-F0-9]{40}) "(?:Apple Development|Developer ID Application):[^"\n]+"/g,
  ),
].map((match) => match[1] as string);
const identity =
  process.env.MACOS_COMPUTER_USE_SIGNING_IDENTITY ??
  (suitable.length === 1 ? suitable[0] : undefined);
assert.ok(
  identity,
  "Select MACOS_COMPUTER_USE_SIGNING_IDENTITY; ad-hoc requires explicit '-'",
);
const distribution = process.env.MACOS_COMPUTER_USE_RELEASE_TIMESTAMP === "1";
const buildId = createHash("sha256")
  .update(before.commit)
  .update(before.diff)
  .update(version)
  .digest("hex")
  .slice(0, 16);
await mkdir(resolve(contents, "MacOS"), { recursive: true });
await mkdir(resolve(helper, "Contents/MacOS"), { recursive: true });
const slices: string[] = [];
try {
  for (const target of architectures) {
    const output = resolve(
      root,
      "target",
      ...(target ? [target] : []),
      "release",
    );
    if (!args.includes("--skip-build"))
      await run(
        [
          "python3",
          resolve(root, "scripts/cargo.py"),
          "build",
          "--release",
          "--locked",
          "--bins",
          ...(target ? ["--target", target] : []),
          ...[
            "app",
            "cli",
            "scripts",
            "server",
            "gateway",
            "browser",
            "substitution-guard",
          ].flatMap((name) => ["-p", `mcu-${name}`]),
        ],
        { MACOSX_DEPLOYMENT_TARGET: "14.2" },
      );
    const slice = resolve(staging, target ?? process.arch);
    await mkdir(slice, { recursive: true });
    for (const name of products)
      await cp(resolve(output, name), resolve(slice, name));
    slices.push(slice);
  }
  const copied: {
    path: string;
    sha256?: string;
    bytes: number;
    dependencies: string[];
  }[] = [];
  for (const name of products) {
    const path =
      name === "mcu-scripts"
        ? resolve(helper, "Contents/MacOS/macos-computer-use-scripts")
        : resolve(
            contents,
            "MacOS",
            name === "mcu-app" ? "macos-computer-use-worker" : name,
          );
    if (slices.length > 1)
      await run([
        "xcrun",
        "lipo",
        "-create",
        ...slices.map((slice) => resolve(slice, name)),
        "-output",
        path,
      ]);
    else await cp(resolve(slices[0] as string, name), path);
    await chmod(path, 0o755);
    if (universal)
      for (const arch of ["arm64", "x86_64"])
        await run(["xcrun", "lipo", path, "-verify_arch", arch]);
    const dependencies = (await run(["otool", "-L", path])).stdout
      .split("\n")
      .slice(1)
      .map((line) => line.trim())
      .filter(Boolean);
    assert.ok(
      dependencies.every(
        (line) =>
          !/libswift|node|bun|\/usr\/local\/|\/opt\/homebrew\//i.test(line),
      ),
      `External runtime in ${name}`,
    );
    copied.push({
      path: path.slice(app.length + 1),
      bytes: (await stat(path)).size,
      dependencies,
    });
  }
  const plist = (
    identifier: string,
    name: string,
    executable: string,
    extra: string,
  ) =>
    `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${identifier}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>${executable}</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleVersion</key><string>1</string><key>CFBundleShortVersionString</key><string>${version}</string><key>MacOSComputerUseBuildID</key><string>${buildId}</string><key>LSMinimumSystemVersion</key><string>14.2</string>${extra}</dict></plist>`;
  await writeFile(
    resolve(contents, "Info.plist"),
    plist(
      "dev.novnski.macos-computer-use.worker",
      "macOS Computer Use Worker",
      "macos-computer-use-worker",
      "<key>LSUIElement</key><true/><key>CFBundleIconName</key><string>AppIcon</string><key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>",
    ),
  );
  const usage = Object.entries({
    NSAppleEventsUsageDescription:
      "macOS Computer Use runs the scripts you allow against this app.",
    NSCalendarsUsageDescription: "Run scripts you allow against Calendar.",
    NSCalendarsFullAccessUsageDescription:
      "Run scripts you allow that read and change Calendar events.",
    NSRemindersUsageDescription: "Run scripts you allow against Reminders.",
    NSRemindersFullAccessUsageDescription:
      "Run scripts you allow that read and change reminders.",
    NSContactsUsageDescription: "Run scripts you allow against Contacts.",
    NSPhotoLibraryUsageDescription: "Run scripts you allow against Photos.",
    NSAppleMusicUsageDescription: "Run scripts you allow against Music.",
  })
    .map(([key, value]) => `<key>${key}</key><string>${value}</string>`)
    .join("");
  await writeFile(
    resolve(helper, "Contents/Info.plist"),
    plist(
      "dev.novnski.macos-computer-use.scripts",
      "macOS Computer Use Scripts",
      "macos-computer-use-scripts",
      `<key>LSBackgroundOnly</key><true/>${usage}`,
    ),
  );
  const resources = resolve(contents, "Resources/mcp");
  await mkdir(resolve(contents, "Resources"), { recursive: true });
  await run([
    "xcrun",
    "actool",
    resolve(root, "assets/AppIcon.icon"),
    "--compile",
    resolve(contents, "Resources"),
    "--platform",
    "macosx",
    "--minimum-deployment-target",
    "14.2",
    "--app-icon",
    "AppIcon",
    "--output-partial-info-plist",
    resolve(staging, "icon-partial.plist"),
  ]);
  await mkdir(resolve(resources, "extension"), { recursive: true });
  const extensionBuild = await Bun.build({
    entrypoints: [
      resolve(root, "extension/background.ts"),
      resolve(root, "extension/setup.ts"),
    ],
    outdir: resolve(resources, "extension"),
    target: "browser",
  });
  assert.ok(extensionBuild.success, "Extension build failed");
  for (const file of ["manifest.json", "setup.html"])
    await cp(
      resolve(root, "extension", file),
      resolve(resources, "extension", file),
    );
  // Generate every declared extension icon from the existing build-time artwork in this
  // private staging tree. Missing or malformed assets fail before the bundle is signed.
  const extensionManifest = JSON.parse(
    await readFile(resolve(resources, "extension/manifest.json"), "utf8"),
  ) as { icons?: Record<string, string> };
  const iconset = resolve(staging, "extension-icons.iconset");
  await run(["xcrun", "swift", resolve(root, "scripts/icon.swift"), iconset]);
  for (const size of [16, 32, 128] as const) {
    const name = `icon${size}.png`;
    assert.equal(
      extensionManifest.icons?.[size],
      name,
      `Extension icon declaration ${size}`,
    );
    const generated = resolve(iconset, `icon_${size}x${size}.png`);
    const bytes = await readFile(generated);
    assert.ok(
      bytes.length >= 24 &&
        bytes.length <= 1024 * 1024 &&
        bytes
          .subarray(0, 8)
          .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
        bytes.readUInt32BE(16) === size &&
        bytes.readUInt32BE(20) === size,
      `Generated extension icon has wrong PNG dimensions: ${name}`,
    );
    const packaged = resolve(resources, "extension", name);
    await cp(generated, packaged);
    assert.ok(
      (await stat(packaged)).isFile(),
      `Extension icon is missing: ${name}`,
    );
  }
  await cp(resolve(root, "skills"), resolve(resources, "skills"), {
    recursive: true,
  });
  const entitlements = resolve(staging, "scripts.entitlements");
  await writeFile(
    entitlements,
    '<?xml version="1.0"?><plist version="1.0"><dict><key>com.apple.security.automation.apple-events</key><true/></dict></plist>',
  );
  normalizePackageModes(app);
  const sign = async (path: string, identifier?: string, helperCode = false) =>
    run([
      "codesign",
      "--force",
      "--options",
      "runtime",
      distribution ? "--timestamp" : "--timestamp=none",
      ...(identifier ? ["--identifier", identifier] : []),
      ...(helperCode ? ["--entitlements", entitlements] : []),
      "--sign",
      identity,
      path,
    ]);
  for (const file of await readdir(resolve(contents, "MacOS")))
    if (file !== "macos-computer-use-worker")
      await sign(
        resolve(contents, "MacOS", file),
        `dev.novnski.macos-computer-use.${file}`,
      );
  await sign(helper, "dev.novnski.macos-computer-use.scripts", true);
  for (const product of copied.filter(
    (product) => !product.path.endsWith("/macos-computer-use-worker"),
  )) {
    product.sha256 = createHash("sha256")
      .update(await readFile(resolve(app, product.path)))
      .digest("hex");
    product.bytes = (await stat(resolve(app, product.path))).size;
  }
  const packageInventory = inventoryPackage(app);
  const stagedProblems = packageProblems(app, packageInventory, {
    sealed: false,
  });
  assert.deepEqual(stagedProblems, [], "Incomplete package before signing");
  await writeFile(
    resolve(contents, "Resources/rust-build-manifest.json"),
    `${JSON.stringify({ version: 1, runtime: "rust", buildId, packageVersion: version, source: before, universal, products: copied.map((product) => (product.path.endsWith("/macos-computer-use-worker") ? { path: product.path, dependencies: product.dependencies, sealedByBundle: true } : product)), resources: packageInventory }, null, 2)}\n`,
    { mode: 0o644 },
  );
  await sign(app, "dev.novnski.macos-computer-use.worker");
  await run(["codesign", "--verify", "--deep", "--strict", app]);
  const signedProblems = packageProblems(app, packageInventory);
  assert.deepEqual(signedProblems, [], "Incomplete package after signing");
  for (const product of copied) {
    product.sha256 = createHash("sha256")
      .update(await readFile(resolve(app, product.path)))
      .digest("hex");
    product.bytes = (await stat(resolve(app, product.path))).size;
  }
  assert.deepEqual(
    await source(),
    before,
    "Source changed during Rust product build",
  );
  const files = packageFiles(app);
  await mkdir(dirname(destination), { recursive: true });
  const previous = `${destination}.previous-${process.pid}`;
  if (await stat(destination).catch(() => undefined))
    await rename(destination, previous);
  try {
    await rename(app, destination);
  } catch (error) {
    await rename(previous, destination).catch(() => {});
    throw error;
  }
  await rm(previous, { recursive: true, force: true });
  await writeFile(
    resolve(root, `build/rust-build-${timestamp}.json`),
    `${JSON.stringify({ ok: true, candidate: destination, buildId, source: before, universal, products: copied, files }, null, 2)}\n`,
  );
  console.log(
    JSON.stringify({
      candidate: destination,
      buildId,
      universal,
      runtime: "rust",
    }),
  );
} finally {
  await rm(staging, { recursive: true, force: true });
}
