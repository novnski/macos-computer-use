// Local Rust packaging. Notarization is an explicit --notarize operation; never publishes.
// bun scripts/release-rust.ts [--skip-build] [--notarize] [--out DIR]
// --test-package --candidate APP runs every packaging step on an existing app for E2Es. It accepts
// a native or dirty build and its result always says distributable: false.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  cp,
  mkdir,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { resolve } from "node:path";
import {
  packageDifferences,
  packageFiles,
  packageProblems,
  type RustBuildManifest,
  verifyNativeProducts,
} from "./product-entrypoints.js";

const root = resolve(import.meta.dir, "..");
const args = process.argv.slice(2);
for (const arg of args.filter((value) => value.startsWith("--")))
  assert.ok(
    [
      "--skip-build",
      "--notarize",
      "--out",
      "--test-package",
      "--candidate",
    ].includes(arg),
    `Unknown option ${arg}`,
  );
const outIndex = args.indexOf("--out");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const version: string = JSON.parse(
  await readFile(resolve(root, "package.json"), "utf8"),
).version;
const out = resolve(
  outIndex < 0
    ? resolve(root, `build/release-rust/${version}-${stamp}`)
    : (args[outIndex + 1] as string),
);
const artifact = resolve(root, `artifacts/release-rust-${stamp}`);
// An explicit --out must not mix this generation into an earlier one.
const existing = await readdir(out).catch(() => [] as string[]);
assert.equal(existing.length, 0, `Release output is not empty: ${out}`);
await mkdir(out, { recursive: true });
await mkdir(artifact, { recursive: true });
const stages: { name: string; ok: boolean; detail?: unknown }[] = [];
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
  const exit = await child.exited;
  assert.equal(
    exit,
    0,
    `${command[0]} exited ${exit}: ${(stderr || stdout).slice(-1800)}`,
  );
  return { stdout, stderr };
};
const notarize = args.includes("--notarize");
const identity =
  process.env.MACOS_COMPUTER_USE_RELEASE_IDENTITY ??
  process.env.MACOS_COMPUTER_USE_SIGNING_IDENTITY;
const profile = process.env.MACOS_COMPUTER_USE_NOTARY_PROFILE;
const testPackage = args.includes("--test-package");
const candidateIndex = args.indexOf("--candidate");
assert.ok(
  candidateIndex < 0 || testPackage,
  "--candidate is only for --test-package",
);
assert.ok(
  !testPackage || (candidateIndex >= 0 && args.includes("--skip-build")),
  "--test-package requires --candidate and --skip-build",
);
assert.ok(!testPackage || !notarize, "A test package is never notarized");
const candidate = resolve(
  candidateIndex < 0
    ? resolve(root, "build/macOS Computer Use Worker.app")
    : (args[candidateIndex + 1] as string),
);
const appName = "macOS Computer Use Worker.app";
const imageRoot = resolve(out, "image");
const app = resolve(imageRoot, appName);
const dmg = resolve(out, `macOS-Computer-Use-${version}.dmg`);
let mounted: string | undefined;
let failed: string | undefined;
try {
  if (notarize) {
    assert.ok(
      identity && profile,
      "--notarize requires release identity and notary profile",
    );
    const identities = (
      await run(["security", "find-identity", "-v", "-p", "codesigning"])
    ).stdout;
    assert.ok(
      identities
        .split("\n")
        .some(
          (line) =>
            line.includes("Developer ID Application:") &&
            (line.includes(identity) || line.includes(`"${identity}"`)),
        ),
      "Notarization requires a Developer ID Application identity",
    );
  }
  if (!args.includes("--skip-build"))
    await run([resolve(root, "scripts/mcu-dev"), "app"], {
      MACOS_COMPUTER_USE_UNIVERSAL: "1",
      ...(identity ? { MACOS_COMPUTER_USE_SIGNING_IDENTITY: identity } : {}),
      MACOS_COMPUTER_USE_RELEASE_TIMESTAMP: notarize ? "1" : "0",
    });
  await cp(candidate, app, { recursive: true });
  const verifyUniversal = async (binary: string) => {
    // This Xcode lipo accepts one architecture per verification invocation.
    for (const arch of ["arm64", "x86_64"])
      await run(["xcrun", "lipo", binary, "-verify_arch", arch]);
  };
  if (!testPackage) {
    for (const binary of await readdir(resolve(app, "Contents/MacOS")))
      await verifyUniversal(resolve(app, "Contents/MacOS", binary));
    await verifyUniversal(
      resolve(
        app,
        "Contents/Helpers/macOS Computer Use Scripts.app/Contents/MacOS/macos-computer-use-scripts",
      ),
    );
  }
  await run(["codesign", "--verify", "--deep", "--strict", app]);
  const manifest = JSON.parse(
    await readFile(
      resolve(app, "Contents/Resources/rust-build-manifest.json"),
      "utf8",
    ),
  ) as RustBuildManifest & {
    packageVersion: string;
    source: { commit: string; dirty: boolean };
  };
  assert.equal(manifest.runtime, "rust");
  verifyNativeProducts(manifest);
  assert.deepEqual(
    packageProblems(app, manifest.resources),
    [],
    "Candidate package is incomplete",
  );
  assert.equal(manifest.packageVersion, version, "Candidate version differs");
  if (!testPackage) {
    assert.equal(manifest.universal, true);
    assert.equal(
      manifest.source.dirty,
      false,
      "Release packaging requires a clean committed source",
    );
    assert.equal(
      manifest.source.commit,
      (await run(["git", "rev-parse", "HEAD"])).stdout.trim(),
      "Candidate was built from a different commit than this checkout",
    );
  }
  const versionResult = await run([
    resolve(app, "Contents/MacOS/mcu"),
    "version",
    "--json",
  ]);
  assert.equal(JSON.parse(versionResult.stdout).data.runtime, "rust");
  stages.push({
    name: "signed Rust bundle",
    ok: true,
    detail: manifest,
  });
  if (notarize) {
    const zip = resolve(out, "notarization.zip");
    await run(["ditto", "-c", "-k", "--keepParent", app, zip]);
    const result = await run([
      "xcrun",
      "notarytool",
      "submit",
      zip,
      "--keychain-profile",
      profile as string,
      "--wait",
      "--output-format",
      "json",
    ]);
    const submission = JSON.parse(result.stdout);
    assert.equal(submission.status, "Accepted", "App notarization failed");
    await run(["xcrun", "stapler", "staple", app]);
    await run(["xcrun", "stapler", "validate", app]);
    stages.push({ name: "app notarization", ok: true, detail: submission });
  }
  await symlink("/Applications", resolve(imageRoot, "Applications"));
  await writeFile(
    resolve(imageRoot, "README.txt"),
    (
      await readFile(resolve(root, "packaging/dmg/README.txt"), "utf8")
    ).replaceAll("{{VERSION}}", version),
  );
  await run([
    "hdiutil",
    "create",
    "-volname",
    "macOS Computer Use",
    "-srcfolder",
    imageRoot,
    "-format",
    "UDZO",
    "-ov",
    dmg,
  ]);
  if (notarize) {
    await run([
      "codesign",
      "--force",
      "--timestamp",
      "--sign",
      identity as string,
      dmg,
    ]);
    const submission = JSON.parse(
      (
        await run([
          "xcrun",
          "notarytool",
          "submit",
          dmg,
          "--keychain-profile",
          profile as string,
          "--wait",
          "--output-format",
          "json",
        ])
      ).stdout,
    );
    assert.equal(submission.status, "Accepted", "DMG notarization failed");
    await run(["xcrun", "stapler", "staple", dmg]);
    await run(["xcrun", "stapler", "validate", dmg]);
    await run(["spctl", "--assess", "--type", "execute", "--verbose=2", app]);
    stages.push({
      name: "DMG notarization and Gatekeeper",
      ok: true,
      detail: submission,
    });
  }
  await run(["hdiutil", "verify", dmg]);
  mounted = resolve(out, "mounted");
  await mkdir(mounted, { recursive: true });
  await run([
    "hdiutil",
    "attach",
    "-readonly",
    "-nobrowse",
    "-mountpoint",
    mounted,
    dmg,
  ]);
  await run([
    "codesign",
    "--verify",
    "--deep",
    "--strict",
    resolve(mounted, appName),
  ]);
  const mountedVersion = JSON.parse(
    (
      await run([
        resolve(mounted, appName, "Contents/MacOS/mcu"),
        "version",
        "--json",
      ])
    ).stdout,
  );
  assert.equal(mountedVersion.data.runtime, "rust");
  const dmgDifferences = packageDifferences(app, resolve(mounted, appName));
  assert.deepEqual(
    dmgDifferences,
    [],
    "DMG payload differs from the candidate",
  );
  await run(["hdiutil", "detach", mounted]);
  mounted = undefined;
  stages.push({ name: "mounted DMG verification", ok: true });
  const hash = createHash("sha256")
    .update(await readFile(dmg))
    .digest("hex");
  const url =
    process.env.MACOS_COMPUTER_USE_RELEASE_URL?.replaceAll(
      "{{VERSION}}",
      version,
    ) ?? `https://example.invalid/macOS-Computer-Use-${version}.dmg`;
  const template = await readFile(
    resolve(root, "packaging/homebrew/macos-computer-use.rb.template"),
    "utf8",
  );
  const cask = template
    .replaceAll("{{VERSION}}", version)
    .replaceAll("{{SHA256}}", hash)
    .replaceAll("{{URL}}", url);
  await mkdir(resolve(out, "Casks"), { recursive: true });
  const caskPath = resolve(out, "Casks/macos-computer-use.rb");
  await writeFile(caskPath, cask);
  await run(["ruby", "-c", caskPath]);
  const npm = resolve(out, "npm/macos-computer-use");
  await mkdir(npm, { recursive: true });
  await cp(app, resolve(npm, "app", appName), { recursive: true });
  await cp(resolve(root, "packaging/npm/README.md"), resolve(npm, "README.md"));
  await writeFile(
    resolve(npm, "package.json"),
    (
      await readFile(resolve(root, "packaging/npm/package.json"), "utf8")
    ).replace("{{VERSION}}", version),
  );
  const packed = Bun.spawn(
    ["npm", "pack", "--json", "--pack-destination", out],
    { cwd: npm, stdout: "pipe", stderr: "pipe" },
  );
  const packOutput = await new Response(packed.stdout).text();
  const packError = await new Response(packed.stderr).text();
  assert.equal(await packed.exited, 0, packError.slice(-1500));
  await writeFile(resolve(artifact, "npm-pack.json"), packOutput);
  const extracted = resolve(out, "npm-extracted");
  await mkdir(extracted);
  const tarball = resolve(out, JSON.parse(packOutput)[0].filename as string);
  await run(["/usr/bin/tar", "-xzf", tarball, "-C", extracted]);
  const extractedRoot = resolve(extracted, "package");
  assert.deepEqual((await readdir(extractedRoot)).sort(), [
    "README.md",
    "app",
    "package.json",
  ]);
  assert.deepEqual(await readdir(resolve(extractedRoot, "app")), [appName]);
  for (const file of ["README.md", "package.json"])
    assert.deepEqual(
      await readFile(resolve(extractedRoot, file)),
      await readFile(resolve(npm, file)),
      `npm changed ${file}`,
    );
  await run([
    "codesign",
    "--verify",
    "--deep",
    "--strict",
    resolve(extractedRoot, "app", appName),
  ]);
  const npmDifferences = packageDifferences(
    app,
    resolve(extracted, "package/app", appName),
  );
  assert.deepEqual(
    npmDifferences,
    [],
    "npm payload differs from the candidate",
  );
  await rm(extracted, { recursive: true });
  const inventory = {
    version: 1,
    buildId: manifest.buildId,
    source: manifest.source,
    channels: { dmg: "equal", npm: "equal" },
    files: packageFiles(app),
    dmg: { path: dmg, sha256: hash },
    npm: {
      path: tarball,
      sha256: createHash("sha256")
        .update(await readFile(tarball))
        .digest("hex"),
    },
  };
  for (const directory of [out, artifact])
    await writeFile(
      resolve(directory, "package-inventory.json"),
      `${JSON.stringify(inventory, null, 2)}\n`,
    );
  stages.push({
    name: "native npm package and Homebrew cask",
    ok: true,
    detail: {
      hash,
      url,
      notarized: notarize,
      homebrewMode: "stage_only",
      automatedHomebrewInstallUpgradeVerified: false,
    },
  });
} catch (error) {
  failed = error instanceof Error ? error.message : String(error);
  stages.push({ name: "packaging", ok: false, detail: failed });
} finally {
  if (mounted) await run(["hdiutil", "detach", mounted]).catch(() => {});
  const result = {
    ok: !failed,
    runtime: "rust",
    notarized: notarize && !failed,
    distributable: notarize && !failed,
    testPackage,
    localSignedArtifacts: !failed,
    vmRuntimeAcceptance: "not_run_by_packager",
    homebrew: {
      mode: "stage_only",
      installedAppManagedBy: "native mcu install",
      brewUninstallRemovesInstalledApp: false,
      automatedInstallUpgradeVerified: false,
    },
    app,
    dmg,
    stages,
    error: failed ?? null,
  };
  await writeFile(
    resolve(out, "release.json"),
    `${JSON.stringify(result, null, 2)}\n`,
  );
  await writeFile(
    resolve(artifact, "result.json"),
    `${JSON.stringify(result, null, 2)}\n`,
  );
  console.log(
    JSON.stringify({
      ok: !failed,
      report: resolve(artifact, "result.json"),
      out,
    }),
  );
  if (failed) process.exitCode = 1;
}
