// Failure inventory: a shipped file has no identity; a channel changes bytes or modes; a checkout or
// Node masks a missing dependency; a moved app resolves its old root; a signed incomplete bundle
// installs; a damaged candidate replaces a valid install; a refused install changes fixture state;
// extraction leaves a dangling dependency. VM only. The literal lists below are the oracle and are
// deliberately not imported from the production inventory, so a shared omission cannot pass both.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { type BackgroundApp, launchInBackground } from "./focus-guard.js";
import { startPromptWatch } from "./prompt-watch.js";
import { checkRefusals } from "./rust-distribution-package-refusals.js";
import {
  executables,
  extension,
  packageHarness,
  requiredFiles,
  walk,
} from "./rust-distribution-package-support.js";
import { signForTests } from "./sign.js";

assert.equal(
  process.env.MACOS_COMPUTER_USE_E2E_VM,
  "1",
  "VM-only package suite",
);
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
);
const root = resolve(import.meta.dir, "..");
const artifact = resolve(
  root,
  `artifacts/rust-distribution-package-${Date.now()}`,
);
await mkdir(artifact, { recursive: true });
const appName = "macOS Computer Use Worker.app";
const candidate = resolve(root, "build", appName);
const signedIncomplete = resolve(root, "dist/rust-signed-incomplete.app");
const work = await realpath(await mkdtemp(resolve(homedir(), "mcu-pkg-")));
const home = resolve(work, "home");
await mkdir(home);
const checks: string[] = [];
const transcript: unknown[] = [];
const { mcu, mcpRoundTrip, hostHello, runtimeProcesses } = packageHarness(
  work,
  home,
  transcript,
);
const watch = await startPromptWatch(root, [
  "dev.novnski.macos-computer-use.worker",
]);
const hidden: [string, string][] = [];
let fixture: BackgroundApp | undefined;
let failure: string | undefined;
let installedCli: string | undefined;
let installedApp: string | undefined;
try {
  // Every file has an identity, and Chromium's own declarations are satisfied.
  const files = await walk(candidate);
  for (const path of requiredFiles)
    assert.ok(files.has(path), `Candidate lacks ${path}`);
  for (const path of executables)
    assert.equal(files.get(path)?.mode, 0o755, `Mode of ${path}`);
  const manifest = JSON.parse(
    await readFile(
      resolve(candidate, "Contents/Resources/rust-build-manifest.json"),
      "utf8",
    ),
  ) as {
    buildId: string;
    resources: {
      path: string;
      mode: number;
      sha256?: string;
      sealedByBundle?: boolean;
    }[];
  };
  const declared = new Map(
    manifest.resources.map((entry) => [entry.path, entry]),
  );
  assert.equal(
    declared.size,
    manifest.resources.length,
    "Duplicate manifest path",
  );
  for (const [path, file] of files) {
    const entry = declared.get(path);
    assert.ok(entry, `Shipped file has no identity: ${path}`);
    assert.equal(entry.mode, file.mode, `Declared mode of ${path}`);
    if (entry.sealedByBundle)
      assert.ok(
        [
          "Contents/MacOS/macos-computer-use-worker",
          "Contents/_CodeSignature/CodeResources",
          "Contents/Resources/rust-build-manifest.json",
        ].includes(path),
        `Only outer-signing outputs may go unhashed: ${path}`,
      );
    else assert.equal(entry.sha256, file.sha256, `Declared hash of ${path}`);
  }
  for (const path of declared.keys())
    assert.ok(files.has(path), `Declared file not shipped: ${path}`);
  const browser = JSON.parse(
    await readFile(resolve(candidate, extension, "manifest.json"), "utf8"),
  );
  for (const name of [
    browser.background.service_worker,
    browser.action.default_popup,
    browser.options_ui.page,
    ...Object.values(browser.icons),
  ])
    assert.ok(files.has(`${extension}/${name}`), `Chromium declares ${name}`);
  execFileSync("codesign", ["--verify", "--deep", "--strict", candidate]);
  checks.push(`every one of ${files.size} shipped files has an identity`);

  // The real packager builds both channels; each extracted copy equals the candidate.
  const out = resolve(work, "release");
  execFileSync(
    process.execPath,
    [
      "scripts/release-rust.ts",
      "--skip-build",
      "--test-package",
      "--candidate",
      candidate,
      "--out",
      out,
    ],
    { cwd: root, stdio: "pipe", timeout: 300000 },
  );
  const release = JSON.parse(
    await readFile(resolve(out, "release.json"), "utf8"),
  );
  assert.equal(release.ok, true);
  assert.equal(
    release.distributable,
    false,
    "A test package is not distributable",
  );
  assert.equal(release.testPackage, true);
  const inventory = JSON.parse(
    await readFile(resolve(out, "package-inventory.json"), "utf8"),
  );
  await cp(
    resolve(out, "package-inventory.json"),
    resolve(artifact, "package-inventory.json"),
  );
  assert.deepEqual(
    Object.fromEntries(
      inventory.files.map((file: { path: string; sha256: string }) => [
        file.path,
        file.sha256,
      ]),
    ),
    Object.fromEntries([...files].map(([path, file]) => [path, file.sha256])),
  );
  const mountpoint = resolve(work, "mount");
  await mkdir(mountpoint);
  execFileSync("hdiutil", [
    "attach",
    "-readonly",
    "-nobrowse",
    "-mountpoint",
    mountpoint,
    inventory.dmg.path,
  ]);
  try {
    assert.deepEqual(
      Object.fromEntries(await walk(resolve(mountpoint, appName))),
      Object.fromEntries(files),
      "DMG payload equals the candidate",
    );
  } finally {
    execFileSync("hdiutil", ["detach", mountpoint]);
  }
  const extracted = resolve(work, "extracted");
  await mkdir(extracted);
  execFileSync("/usr/bin/tar", ["-xzf", inventory.npm.path, "-C", extracted]);
  const npmApp = resolve(extracted, "package/app", appName);
  assert.deepEqual(
    Object.fromEntries(await walk(npmApp)),
    Object.fromEntries(files),
    "npm payload equals the candidate",
  );
  const npmPackage = JSON.parse(
    await readFile(resolve(extracted, "package/package.json"), "utf8"),
  );
  assert.deepEqual(npmPackage.dependencies, {});
  assert.equal(npmPackage.engines, undefined);
  checks.push("DMG and npm payloads are byte and mode equal to the candidate");

  // Compile the fixture first: nothing below may use the checkout's build outputs.
  const fixtureApp = resolve(work, "Batch Fixture.app");
  const fixtureBinary = resolve(fixtureApp, "Contents/MacOS/batch-fixture");
  const fixtureState = resolve(work, "fixture.json");
  await mkdir(resolve(fixtureApp, "Contents/MacOS"), { recursive: true });
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      "e2e/BatchFixture.swift",
      "-o",
      fixtureBinary,
    ],
    { cwd: root, stdio: "pipe" },
  );
  await writeFile(
    resolve(fixtureApp, "Contents/Info.plist"),
    '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture.batch</string><key>CFBundleName</key><string>Batch Fixture</string><key>CFBundleExecutable</key><string>batch-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>',
  );
  signForTests(fixtureApp);
  fixture = await launchInBackground(fixtureApp, [fixtureState], async () =>
    existsSync(fixtureState)
      ? JSON.parse(await readFile(fixtureState, "utf8")).pid
      : undefined,
  );
  const count = async () =>
    (JSON.parse(await readFile(fixtureState, "utf8")) as { count: number })
      .count;
  const fixturePid = String(
    JSON.parse(await readFile(fixtureState, "utf8")).pid,
  );
  const clickOnce = async (cli: string) => {
    const before = await count();
    await mcu(cli, [
      "click",
      fixturePid,
      "--role",
      "button",
      "--title",
      "Increment",
      "--exact",
    ]);
    const end = Date.now() + 15000;
    while ((await count()) !== before + 1 && Date.now() < end)
      await Bun.sleep(50);
    assert.equal(
      await count(),
      before + 1,
      "one action changes the fixture once",
    );
  };

  await checkRefusals({
    candidate,
    signedIncomplete,
    work,
    home,
    mcu,
    count,
    checks,
  });

  // Package-only: extracted npm app, spaced Unicode path, no checkout outputs to fall back on.
  for (const name of ["build", "dist"]) {
    const away = resolve(root, `.hidden-${name}-${randomUUID()}`);
    await rename(resolve(root, name), away);
    hidden.push([away, resolve(root, name)]);
  }
  const firstRoot = resolve(work, "Pack ünicode one");
  await mkdir(firstRoot);
  const first = resolve(firstRoot, appName);
  await rename(npmApp, first);
  await rm(extracted, { recursive: true });
  const firstCli = resolve(first, "Contents/MacOS/mcu");
  const firstVersion = await mcu(firstCli, ["version"]);
  assert.equal(firstVersion.data.runtime, "rust");
  assert.equal(firstVersion.data.root, first);
  assert.equal(firstVersion.data.sourceBuildId, manifest.buildId);
  await mcpRoundTrip(firstCli, "mcp");
  await mcpRoundTrip(firstCli, "gateway");
  await clickOnce(firstCli);
  const running = runtimeProcesses();
  assert.ok(
    running.some((line) =>
      // LaunchServices reports the decomposed spelling of the same path.
      line
        .normalize("NFC")
        .includes(
          `${first.normalize("NFC")}/Contents/MacOS/macos-computer-use-worker`,
        ),
    ),
    `Worker runs from the package: ${running.join("\n")}`,
  );
  assert.ok(
    !running.some((line) => line.includes(`${root}/`)),
    "Nothing runs from the checkout",
  );
  await writeFile(
    resolve(artifact, "package-only-processes.txt"),
    `${running.join("\n")}\n`,
  );
  await mcu(firstCli, ["stop"]);
  checks.push(
    "package-only MCP, gateway, JS reset and one native action with no script runtime",
  );

  // Move: the old root is gone and every resolution follows the new one.
  const secondRoot = resolve(work, "Moved ✓ pack");
  await mkdir(secondRoot);
  const second = resolve(secondRoot, appName);
  await rename(first, second);
  await rm(firstRoot, { recursive: true });
  const secondCli = resolve(second, "Contents/MacOS/mcu");
  const link = resolve(work, "mcu-link");
  await symlink(secondCli, link);
  for (const executable of [secondCli, link]) {
    const moved = await mcu(executable, ["version"]);
    assert.equal(
      moved.data.root,
      second,
      `${executable} resolves the new root`,
    );
  }
  const skillDry = await mcu(secondCli, ["install-skill", "all", "--dry-run"]);
  assert.ok(skillDry.data.results.length > 0);
  // Registers under this private HOME only, against a seeded browser, as the installer suite does.
  const browsers = resolve(work, "BrowserApps");
  await mkdir(resolve(browsers, "Google Chrome.app/Contents"), {
    recursive: true,
  });
  await writeFile(
    resolve(browsers, "Google Chrome.app/Contents/Info.plist"),
    '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.google.Chrome</string></dict></plist>',
  );
  await mcu(secondCli, ["install-browser", "--dry-run"]);
  const registered = await mcu(secondCli, ["install-browser"]);
  assert.ok(
    registered.data.launcher.startsWith(second),
    registered.data.launcher,
  );
  assert.equal(
    (await hostHello(registered.data.launcher, registered.data.extensionId))
      .type,
    "ready",
  );
  await mcpRoundTrip(secondCli, "mcp");
  await clickOnce(secondCli);
  assert.ok(
    runtimeProcesses().some((line) =>
      line.includes(`${second}/Contents/MacOS/macos-computer-use-worker`),
    ),
    "Worker runs from the moved root",
  );
  await mcu(secondCli, ["stop"]);
  checks.push("moved package and symlinked CLI resolve only the new root");

  // Clean install: the extraction can disappear afterwards.
  installedApp = resolve(home, "Applications", appName);
  const installed = await mcu(secondCli, [
    "install",
    second,
    "--destination",
    installedApp,
  ]);
  assert.equal(installed.data.installed, installedApp);
  await rm(secondRoot, { recursive: true });
  await unlink(link);
  installedCli = resolve(installedApp, "Contents/MacOS/mcu");
  assert.deepEqual(
    Object.fromEntries(await walk(installedApp)),
    Object.fromEntries(files),
    "Installed bytes and modes equal the candidate",
  );
  const passive = await mcu(installedCli, ["doctor", "--passive"], null);
  assert.equal(
    passive.data.checks.find((check) => check.id === "signature")?.status,
    "ok",
  );
  await mcpRoundTrip(installedCli, "gateway");
  await clickOnce(installedCli);
  checks.push(
    "clean install survives removal of its extraction and passes a native action",
  );
  await writeFile(
    resolve(artifact, "installed-inventory.json"),
    `${JSON.stringify(Object.fromEntries(await walk(installedApp)), null, 2)}\n`,
  );
} catch (error) {
  failure = error instanceof Error ? error.stack : String(error);
} finally {
  if (installedCli && installedApp && existsSync(installedApp)) {
    await mcu(
      installedCli,
      ["uninstall", "--destination", installedApp],
      null,
    ).catch((error) => {
      failure ??= `Cleanup failed: ${String(error)}`;
    });
  }
  fixture?.kill();
  await fixture?.exited;
  for (const [away, original] of hidden.reverse())
    await rename(away, original).catch((error) => {
      failure ??= `Could not restore ${original}: ${String(error)}`;
    });
  const observations = await watch.stop();
  if (
    observations.prompts.length ||
    observations.setupWindows.length ||
    observations.frontmost.length
  )
    failure ??=
      "Permission or worker setup windows appeared; see prompt-watch.json";
  await writeFile(
    resolve(artifact, "prompt-watch.json"),
    `${JSON.stringify(observations, null, 2)}\n`,
  );
  await writeFile(
    resolve(artifact, "result.json"),
    `${JSON.stringify({ ok: !failure, suite: "rust-distribution-package", candidate, work, checks, failure, transcript, repeat: "MACOS_COMPUTER_USE_E2E_VM=1 bun e2e/rust-distribution-package.ts" }, null, 2)}\n`,
  );
  await rm(work, { recursive: true, force: true });
}
if (failure) throw new Error(failure);
console.log(JSON.stringify({ ok: true, artifact, checks: checks.length }));
