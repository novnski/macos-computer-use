// Release pipeline (docs/features/distribution.md, items 43–49). Never publishes anything.
//   bun scripts/release.ts [--skip-build] [--require-notarization] [--out DIR]
// 1. universal build (arm64 + x86_64) with the MCP runtime embedded in Contents/Resources/mcp
// 2. Developer ID signature with the hardened runtime and a secure timestamp
// 3. notarization of the app (zip) and stapling, then a signed DMG, notarized and stapled
// 4. verification: codesign, spctl, stapler, hdiutil, the embedded CLI, the mounted DMG
// 5. the npm package (npm pack, no publish) and the Homebrew cask rendered with the DMG's SHA-256
// Credentials come from the keychain and are never created here:
//   MACOS_COMPUTER_USE_RELEASE_IDENTITY  "Developer ID Application: …" (auto when exactly one exists)
//   MACOS_COMPUTER_USE_NOTARY_PROFILE    a profile saved with `xcrun notarytool store-credentials`
//   MACOS_COMPUTER_USE_RELEASE_URL       the DMG's download URL for the cask ({{VERSION}} is replaced)
// Without them the distribution steps are skipped with a message and the result says
// distributable: false; a development-signed preview is still built and verified.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};
for (const arg of args)
  if (
    arg.startsWith("--") &&
    !["--skip-build", "--require-notarization", "--out"].includes(arg)
  )
    throw new Error(`Unknown option ${arg}`);
const rootPackage = JSON.parse(
  await readFile(resolve(root, "package.json"), "utf8"),
);
const version: string = rootPackage.version;
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const out = resolve(
  option("out") ?? resolve(root, `build/release/${version}-${stamp}`),
);
const artifacts = resolve(root, `artifacts/release-${stamp}`);
const appName = "macOS Computer Use Worker.app";
const bundleId = "dev.novnski.macos-computer-use.worker";
const dmg = resolve(out, `macOS-Computer-Use-${version}.dmg`);
const stageApp = resolve(out, "stage", appName);
const embedded = resolve(stageApp, "Contents/Resources/mcp");
await mkdir(out, { recursive: true });
await mkdir(artifacts, { recursive: true });

type Status = "ok" | "skipped" | "failed";
type Stage = {
  name: string;
  status: Status;
  detail: string;
  ms: number;
  data?: unknown;
};
const stages: Stage[] = [];
let stopped = false;
async function stage(
  name: string,
  body: () => Promise<{ status?: Status; detail: string; data?: unknown }>,
) {
  const started = Date.now();
  if (stopped) {
    stages.push({
      name,
      status: "skipped",
      detail: "an earlier stage failed",
      ms: 0,
    });
    return;
  }
  try {
    const result = await body();
    stages.push({
      name,
      status: result.status ?? "ok",
      detail: result.detail,
      ms: Date.now() - started,
      ...(result.data === undefined ? {} : { data: result.data }),
    });
  } catch (error) {
    stopped = true;
    stages.push({
      name,
      status: "failed",
      detail: error instanceof Error ? error.message : String(error),
      ms: Date.now() - started,
    });
  }
  const last = stages.at(-1) as Stage;
  console.error(
    `${{ ok: "✓", skipped: "-", failed: "✗" }[last.status]} ${name}: ${last.detail}`,
  );
}

async function run(
  command: string[],
  options: {
    cwd?: string;
    env?: Record<string, string>;
    allowFail?: boolean;
  } = {},
) {
  const child = Bun.spawn(command, {
    cwd: options.cwd ?? root,
    env: { ...process.env, ...options.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const code = await child.exited;
  if (code && !options.allowFail)
    throw new Error(
      `${command.join(" ")} exited ${code}: ${(stderr || stdout).trim().slice(-1500)}`,
    );
  return { code, stdout, stderr, output: `${stdout}${stderr}`.trim() };
}
const sha256 = async (path: string) =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex");

// ------------------------------------------------------------------ credentials
const identities = (
  await run(["security", "find-identity", "-v", "-p", "codesigning"])
).stdout;
const developerIds = [
  ...identities.matchAll(
    /\b([A-F0-9]{40}) "(Developer ID Application:[^"]+)"/g,
  ),
].map((match) => ({ hash: match[1] as string, name: match[2] as string }));
const developmentIds = [
  ...identities.matchAll(/\b([A-F0-9]{40}) "(Apple Development:[^"]+)"/g),
].map((match) => ({ hash: match[1] as string, name: match[2] as string }));
const wanted = process.env.MACOS_COMPUTER_USE_RELEASE_IDENTITY;
const releaseIdentity = wanted
  ? developerIds.find((item) => item.hash === wanted || item.name === wanted)
  : developerIds.length === 1
    ? developerIds[0]
    : undefined;
const notaryProfile = process.env.MACOS_COMPUTER_USE_NOTARY_PROFILE;
const previewIdentity =
  process.env.MACOS_COMPUTER_USE_SIGNING_IDENTITY ??
  (developmentIds.length === 1 ? developmentIds[0]?.hash : undefined);

await stage("credentials", async () => {
  if (wanted && !releaseIdentity)
    throw new Error(
      `MACOS_COMPUTER_USE_RELEASE_IDENTITY=${wanted} is not a valid Developer ID Application identity in the keychain.`,
    );
  const notes: string[] = [];
  if (!releaseIdentity)
    notes.push(
      developerIds.length > 1
        ? "several Developer ID Application identities exist; set MACOS_COMPUTER_USE_RELEASE_IDENTITY to one of them"
        : "no Developer ID Application identity in the keychain; distribution signing, notarization and stapling are skipped (create the certificate in your Apple Developer account, then set MACOS_COMPUTER_USE_RELEASE_IDENTITY)",
    );
  if (!notaryProfile)
    notes.push(
      "MACOS_COMPUTER_USE_NOTARY_PROFILE is not set; notarization and stapling are skipped (save a profile yourself with `xcrun notarytool store-credentials <name>`)",
    );
  return {
    status: releaseIdentity && notaryProfile ? "ok" : "skipped",
    detail: notes.length
      ? notes.join("; ")
      : `${releaseIdentity?.name} with notary profile ${notaryProfile}`,
    data: {
      releaseIdentity: releaseIdentity?.name ?? null,
      notaryProfile: notaryProfile ?? null,
      previewIdentity: previewIdentity
        ? (developmentIds.find((item) => item.hash === previewIdentity)?.name ??
          previewIdentity)
        : null,
    },
  };
});

// ------------------------------------------------------------------ build
const worker = (app: string) =>
  resolve(app, "Contents/MacOS/macos-computer-use-worker");
await stage("build", async () => {
  if (flag("skip-build"))
    return {
      status: "skipped",
      detail: "--skip-build: using the existing build/ and dist/",
    };
  await run(["bun", "scripts/build.ts"], {
    env: { MACOS_COMPUTER_USE_UNIVERSAL: "1" },
  });
  return { detail: "MACOS_COMPUTER_USE_UNIVERSAL=1 bun scripts/build.ts" };
});
await stage("universal", async () => {
  const binary = worker(resolve(root, "build", appName));
  for (const arch of ["arm64", "x86_64"]) {
    const check = await run(["xcrun", "lipo", binary, "-verify_arch", arch], {
      allowFail: true,
    });
    if (check.code)
      throw new Error(
        `The worker has no ${arch} slice; a native-only build cannot be released (run without --skip-build).`,
      );
  }
  return {
    detail: (await run(["xcrun", "lipo", "-archs", binary])).stdout.trim(),
  };
});

// ------------------------------------------------------------------ stage the app with its runtime
const runtimeFiles = [
  "cli.js",
  "server.js",
  "gateway.js",
  "repl-worker.js",
  "service-worker.js",
  "browser-host.js",
];
async function renderPackage() {
  const template = JSON.parse(
    await readFile(resolve(root, "packaging/npm/package.json"), "utf8"),
  );
  return {
    ...template,
    version,
    dependencies: rootPackage.dependencies,
    engines: rootPackage.engines,
  };
}
async function copyRuntime(destination: string) {
  await mkdir(resolve(destination, "dist"), { recursive: true });
  for (const file of runtimeFiles)
    await cp(resolve(root, "dist", file), resolve(destination, "dist", file));
  await chmod(resolve(destination, "dist/cli.js"), 0o755);
  await cp(
    resolve(root, "dist/extension"),
    resolve(destination, "dist/extension"),
    { recursive: true },
  );
  await cp(resolve(root, "skills"), resolve(destination, "skills"), {
    recursive: true,
  });
  await cp(
    resolve(root, "packaging/npm/README.md"),
    resolve(destination, "README.md"),
  );
  await writeFile(
    resolve(destination, "package.json"),
    `${JSON.stringify(await renderPackage(), null, 2)}\n`,
  );
}
await stage("stage", async () => {
  await rm(resolve(out, "stage"), { recursive: true, force: true });
  await mkdir(resolve(out, "stage"), { recursive: true });
  await run(["ditto", resolve(root, "build", appName), stageApp]);
  await copyRuntime(embedded);
  // Production dependencies at the lockfile's exact versions: a production install is frozen, so
  // it runs against the checkout's own manifest and lockfile, then the release manifest goes back.
  await cp(resolve(root, "package.json"), resolve(embedded, "package.json"));
  await cp(resolve(root, "bun.lock"), resolve(embedded, "bun.lock"));
  await run(
    ["bun", "install", "--production", "--frozen-lockfile", "--ignore-scripts"],
    { cwd: embedded },
  );
  await rm(resolve(embedded, "bun.lock"), { force: true });
  await writeFile(
    resolve(embedded, "package.json"),
    `${JSON.stringify(await renderPackage(), null, 2)}\n`,
  );
  const machO = (
    await run([
      "find",
      embedded,
      "-type",
      "f",
      "-perm",
      "+111",
      "-exec",
      "file",
      "{}",
      ";",
    ])
  ).stdout
    .split("\n")
    .filter((line) => line.includes("Mach-O"));
  if (machO.length)
    throw new Error(
      `Unexpected executables in the embedded runtime: ${machO.join(", ")}`,
    );
  const packages = (await readdir(resolve(embedded, "node_modules"))).filter(
    (name) => !name.startsWith("."),
  );
  return {
    detail: `${appName} with dist/, extension, skill and ${packages.length} production packages in Contents/Resources/mcp`,
    data: { packages },
  };
});

// ------------------------------------------------------------------ sign
async function sign(
  path: string,
  identity: string,
  distribution: boolean,
  identifier?: string,
) {
  await run([
    "codesign",
    "--force",
    "--options",
    "runtime",
    distribution ? "--timestamp" : "--timestamp=none",
    ...(identifier ? ["--identifier", identifier] : []),
    "--sign",
    identity,
    path,
  ]);
}
// The Scripts helper (docs/features/structured-actions.md) is nested code: signed first, with the
// hardened runtime and the Apple Events entitlement it needs to send events to the granted app.
const scriptsHelper = resolve(
  stageApp,
  "Contents/Helpers/macOS Computer Use Scripts.app",
);
async function signScriptsHelper(identity: string, distribution: boolean) {
  if (!existsSync(scriptsHelper)) return;
  const entitlements = resolve(out, "scripts-helper.entitlements");
  await writeFile(
    entitlements,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>com.apple.security.automation.apple-events</key><true/></dict></plist>`,
  );
  await run([
    "codesign",
    "--force",
    "--options",
    "runtime",
    distribution ? "--timestamp" : "--timestamp=none",
    "--entitlements",
    entitlements,
    "--identifier",
    "dev.novnski.macos-computer-use.scripts",
    "--sign",
    identity,
    scriptsHelper,
  ]);
}
await stage("sign", async () => {
  if (releaseIdentity) {
    await signScriptsHelper(releaseIdentity.hash, true);
    await sign(stageApp, releaseIdentity.hash, true, bundleId);
    await run([
      "codesign",
      "--verify",
      "--deep",
      "--strict",
      "--verbose=2",
      stageApp,
    ]);
    return {
      detail: `${releaseIdentity.name}, hardened runtime, secure timestamp`,
    };
  }
  if (!previewIdentity)
    throw new Error(
      "No signing identity at all; set MACOS_COMPUTER_USE_SIGNING_IDENTITY for a preview build.",
    );
  // Embedding the runtime changed the bundle; re-sign it so the preview verifies, with the same
  // hardened-runtime flags a release uses.
  await signScriptsHelper(previewIdentity, false);
  await sign(stageApp, previewIdentity, false, bundleId);
  await run([
    "codesign",
    "--verify",
    "--deep",
    "--strict",
    "--verbose=2",
    stageApp,
  ]);
  return {
    status: "skipped",
    detail:
      "no Developer ID identity: re-signed with the development identity and the hardened runtime as a local preview (not distributable)",
  };
});
await stage("hardened runtime launch", async () => {
  const info = await run([worker(stageApp), "--version"]);
  const parsed = JSON.parse(info.stdout);
  return {
    detail: `the signed worker starts under the hardened runtime (${parsed.architecture}, build ${parsed.buildId})`,
    data: parsed,
  };
});

// ------------------------------------------------------------------ notarize and staple
const canNotarize = !!releaseIdentity && !!notaryProfile;
async function notarize(path: string, label: string) {
  const submit = await run(
    [
      "xcrun",
      "notarytool",
      "submit",
      path,
      "--keychain-profile",
      notaryProfile as string,
      "--wait",
      "--output-format",
      "json",
    ],
    { allowFail: true },
  );
  let result: { id?: string; status?: string } = {};
  try {
    result = JSON.parse(submit.stdout);
  } catch {}
  if (result.id)
    await run(
      [
        "xcrun",
        "notarytool",
        "log",
        result.id,
        "--keychain-profile",
        notaryProfile as string,
        resolve(out, `notary-${label}.json`),
      ],
      { allowFail: true },
    );
  if (result.status !== "Accepted")
    throw new Error(
      `Notarization of ${label} ended ${result.status ?? "without a status"}: ${submit.output.slice(-800)}`,
    );
  return result.id as string;
}
await stage("notarize app", async () => {
  if (!canNotarize)
    return {
      status: "skipped",
      detail:
        "needs a Developer ID identity and MACOS_COMPUTER_USE_NOTARY_PROFILE",
    };
  const zip = resolve(out, "app-for-notarization.zip");
  await run(["ditto", "-c", "-k", "--keepParent", stageApp, zip]);
  const id = await notarize(zip, "app");
  await run(["xcrun", "stapler", "staple", stageApp]);
  await rm(zip, { force: true });
  return { detail: `accepted (${id}) and stapled` };
});
await stage("dmg", async () => {
  const folder = resolve(out, "dmg-root");
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true });
  await run(["ditto", stageApp, resolve(folder, appName)]);
  await symlink("/Applications", resolve(folder, "Applications"));
  await writeFile(
    resolve(folder, "README.txt"),
    (
      await readFile(resolve(root, "packaging/dmg/README.txt"), "utf8")
    ).replaceAll("{{VERSION}}", version),
  );
  await rm(dmg, { force: true });
  await run([
    "hdiutil",
    "create",
    "-volname",
    `macOS Computer Use ${version}`,
    "-srcfolder",
    folder,
    "-fs",
    "HFS+",
    "-format",
    "UDZO",
    "-ov",
    dmg,
  ]);
  await rm(folder, { recursive: true, force: true });
  if (releaseIdentity)
    await run([
      "codesign",
      "--force",
      "--timestamp",
      "--sign",
      releaseIdentity.hash,
      dmg,
    ]);
  return {
    detail: `${dmg}${releaseIdentity ? " (signed)" : " (unsigned preview)"}`,
  };
});
await stage("notarize dmg", async () => {
  if (!canNotarize)
    return {
      status: "skipped",
      detail:
        "needs a Developer ID identity and MACOS_COMPUTER_USE_NOTARY_PROFILE",
    };
  const id = await notarize(dmg, "dmg");
  await run(["xcrun", "stapler", "staple", dmg]);
  return { detail: `accepted (${id}) and stapled` };
});

// ------------------------------------------------------------------ verify
type Verification = {
  check: string;
  passed: boolean;
  expected: string;
  detail: string;
};
const verifications: Verification[] = [];
const distributable = canNotarize;
await stage("verify", async () => {
  const add = (
    check: string,
    passed: boolean,
    expected: string,
    detail: string,
  ) =>
    verifications.push({
      check,
      passed,
      expected,
      detail: detail.trim().slice(0, 600),
    });
  const deep = await run(
    ["codesign", "--verify", "--deep", "--strict", "--verbose=2", stageApp],
    { allowFail: true },
  );
  add(
    "codesign --verify --deep --strict",
    deep.code === 0,
    "valid",
    deep.output,
  );
  const details = await run(["codesign", "-dv", "--verbose=4", stageApp], {
    allowFail: true,
  });
  add(
    "hardened runtime flag",
    /flags=0x[0-9a-f]*\([^)]*runtime/.test(details.output),
    "runtime",
    details.output.match(/flags=.*$/m)?.[0] ?? "",
  );
  add(
    "signing authority",
    releaseIdentity
      ? details.output.includes("Authority=Developer ID Application")
      : details.output.includes("Authority=Apple Development"),
    releaseIdentity
      ? "Developer ID Application"
      : "Apple Development (preview)",
    details.output.match(/^Authority=.*$/m)?.[0] ?? "",
  );
  add(
    "secure timestamp",
    releaseIdentity ? /^Timestamp=/m.test(details.output) : true,
    releaseIdentity ? "present" : "not required for a preview",
    details.output.match(/^(Timestamp|Signed Time)=.*$/m)?.[0] ?? "none",
  );
  const archs = await run(["xcrun", "lipo", "-archs", worker(stageApp)]);
  add(
    "universal worker",
    archs.stdout.includes("arm64") && archs.stdout.includes("x86_64"),
    "arm64 x86_64",
    archs.stdout,
  );
  const gatekeeper = await run(
    ["spctl", "--assess", "--type", "execute", "-vv", stageApp],
    { allowFail: true },
  );
  add(
    "Gatekeeper (app)",
    distributable
      ? gatekeeper.code === 0 &&
          gatekeeper.output.includes("Notarized Developer ID")
      : gatekeeper.code !== 0,
    distributable
      ? "accepted, Notarized Developer ID"
      : "rejected (preview is not notarized)",
    gatekeeper.output,
  );
  const stapledApp = await run(["xcrun", "stapler", "validate", stageApp], {
    allowFail: true,
  });
  add(
    "stapled ticket (app)",
    distributable ? stapledApp.code === 0 : stapledApp.code !== 0,
    distributable ? "valid" : "absent (not notarized)",
    stapledApp.output,
  );
  const dmgCheck = await run(["hdiutil", "verify", dmg], { allowFail: true });
  add(
    "hdiutil verify",
    dmgCheck.code === 0,
    "checksum valid",
    dmgCheck.output.split("\n").at(-1) ?? "",
  );
  const dmgGatekeeper = await run(
    [
      "spctl",
      "--assess",
      "--type",
      "open",
      "--context",
      "context:primary-signature",
      "-vv",
      dmg,
    ],
    { allowFail: true },
  );
  add(
    "Gatekeeper (dmg)",
    distributable ? dmgGatekeeper.code === 0 : dmgGatekeeper.code !== 0,
    distributable ? "accepted" : "rejected (unsigned preview)",
    dmgGatekeeper.output,
  );
  const stapledDmg = await run(["xcrun", "stapler", "validate", dmg], {
    allowFail: true,
  });
  add(
    "stapled ticket (dmg)",
    distributable ? stapledDmg.code === 0 : stapledDmg.code !== 0,
    distributable ? "valid" : "absent (not notarized)",
    stapledDmg.output,
  );

  // The embedded runtime runs from inside the bundle and finds that bundle's worker.
  const home = await mkdtemp(resolve(tmpdir(), "mcu-release-"));
  try {
    const env = { HOME: home, PATH: process.env.PATH ?? "" };
    const cli = resolve(embedded, "dist/cli.js");
    const versionRun = await run(["node", cli, "version", "--json"], {
      env: { ...env, MACOS_COMPUTER_USE_APP_PATH: "" },
      allowFail: true,
    });
    const versionData = JSON.parse(versionRun.stdout || "{}").data ?? {};
    add(
      "embedded CLI: layout and enclosing worker",
      versionRun.code === 0 &&
        versionData.layout === "app" &&
        versionData.app === stageApp &&
        versionData.version === version,
      `layout app, worker ${stageApp}`,
      JSON.stringify(versionData),
    );
    const client = await run(
      ["node", cli, "install-client", "claude", "--dry-run", "--json"],
      { env, allowFail: true },
    );
    const clientData = JSON.parse(client.stdout || "{}").data ?? {};
    add(
      "embedded CLI: client config points into the app",
      client.code === 0 &&
        clientData.launch?.args?.[0] === resolve(embedded, "dist/server.js"),
      "dist/server.js inside the app",
      JSON.stringify(clientData.launch ?? client.output),
    );
    const mount = resolve(home, "mount");
    await mkdir(mount);
    await run([
      "hdiutil",
      "attach",
      "-nobrowse",
      "-readonly",
      "-noautoopen",
      "-mountpoint",
      mount,
      dmg,
    ]);
    try {
      const inside = await run(
        ["codesign", "--verify", "--deep", "--strict", resolve(mount, appName)],
        { allowFail: true },
      );
      add(
        "app inside the mounted DMG verifies",
        inside.code === 0 &&
          existsSync(resolve(mount, "README.txt")) &&
          existsSync(resolve(mount, "Applications")),
        "valid, with README and Applications link",
        inside.output,
      );
    } finally {
      await run(["hdiutil", "detach", mount, "-quiet"], { allowFail: true });
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
  const failed = verifications.filter((item) => !item.passed);
  if (failed.length)
    throw new Error(
      `${failed.length} verification(s) failed: ${failed.map((item) => item.check).join(", ")}`,
    );
  return {
    detail: `${verifications.length} checks as expected${distributable ? "" : " for a development preview"}`,
    data: verifications,
  };
});

// ------------------------------------------------------------------ npm package
let tarball: string | undefined;
await stage("npm package", async () => {
  const folder = resolve(out, "npm/macos-computer-use");
  await rm(resolve(out, "npm"), { recursive: true, force: true });
  await copyRuntime(folder);
  const listing = JSON.parse(
    (await run(["npm", "pack", "--dry-run", "--json"], { cwd: folder })).stdout,
  )[0] as { files: { path: string; mode: number }[]; size: number };
  const files = listing.files.map((file) => file.path);
  const cliMode =
    listing.files.find((file) => file.path === "dist/cli.js")?.mode ?? 0;
  if (
    !files.includes("dist/cli.js") ||
    !files.includes("dist/server.js") ||
    !files.includes("skills/macos-computer-use/SKILL.md") ||
    !files.includes("dist/extension/manifest.json") ||
    !(cliMode & 0o111) ||
    files.some((file) => /^(src|e2e|native|scripts)\//.test(file))
  )
    throw new Error(`Unexpected package contents: ${files.join(", ")}`);
  const packed = (
    await run(["npm", "pack", "--json", "--pack-destination", out], {
      cwd: folder,
    })
  ).stdout;
  tarball = resolve(out, JSON.parse(packed)[0].filename);
  // From an npx cache the CLI must write the npx form, never the cache path, and refuse to
  // register a browser host there.
  const npx = await mkdtemp(resolve(tmpdir(), "mcu-npx-"));
  try {
    const modules = resolve(npx, "_npx/0123456789abcdef/node_modules");
    await mkdir(modules, { recursive: true });
    await run(["tar", "-xzf", tarball, "-C", modules]);
    await run([
      "mv",
      resolve(modules, "package"),
      resolve(modules, "macos-computer-use"),
    ]);
    for (const name of await readdir(resolve(embedded, "node_modules")))
      if (!name.startsWith("."))
        await symlink(
          resolve(embedded, "node_modules", name),
          resolve(modules, name),
        );
    const cli = resolve(modules, "macos-computer-use/dist/cli.js");
    const env = { HOME: npx, PATH: process.env.PATH ?? "" };
    const client = JSON.parse(
      (
        await run(
          ["node", cli, "install-client", "codex", "--dry-run", "--json"],
          { env, allowFail: true },
        )
      ).stdout || "{}",
    );
    const launch = client.data?.launch;
    if (
      !launch?.command?.endsWith("/npx") ||
      launch.args?.join(" ") !== `-y macos-computer-use@${version} mcp`
    )
      throw new Error(`npx layout wrote ${JSON.stringify(launch ?? client)}`);
    const browser = await run(["node", cli, "install-browser", "--json"], {
      env,
      allowFail: true,
    });
    if (browser.code !== 1 || !browser.stdout.includes("unstable_install"))
      throw new Error(`install-browser from an npx cache: ${browser.output}`);
  } finally {
    await rm(npx, { recursive: true, force: true });
  }
  return {
    detail: `${tarball} (${listing.files.length} files, ${listing.size} bytes); not published`,
    data: { files },
  };
});

// ------------------------------------------------------------------ Homebrew cask
await stage("homebrew cask", async () => {
  const sum = await sha256(dmg);
  const url = (
    process.env.MACOS_COMPUTER_USE_RELEASE_URL ??
    "https://github.com/novnski/macos-computer-use/releases/download/v{{VERSION}}/macOS-Computer-Use-{{VERSION}}.dmg"
  ).replaceAll("{{VERSION}}", version);
  const cask = (
    await readFile(
      resolve(root, "packaging/homebrew/macos-computer-use.rb.template"),
      "utf8",
    )
  )
    .replaceAll("{{VERSION}}", version)
    .replaceAll("{{SHA256}}", sum)
    .replaceAll("{{URL}}", url)
    .replaceAll(
      "{{HOMEPAGE}}",
      "https://github.com/novnski/macos-computer-use",
    );
  if (/\{\{[A-Z0-9]+\}\}/.test(cask))
    throw new Error("Unrendered placeholder in the cask");
  await mkdir(resolve(out, "Casks"), { recursive: true });
  const path = resolve(out, "Casks/macos-computer-use.rb");
  await writeFile(path, cask);
  const syntax = await run(["ruby", "-c", path], { allowFail: true });
  if (syntax.code) throw new Error(`ruby -c: ${syntax.output}`);
  return {
    detail: `${path} (sha256 ${sum.slice(0, 12)}…, ${distributable ? "ready for a tap" : "preview DMG: do not publish"}); not published`,
  };
});

// ------------------------------------------------------------------ result
const skipped = stages
  .filter((item) => item.status === "skipped")
  .map((item) => item.name);
const failed = stages
  .filter((item) => item.status === "failed")
  .map((item) => item.name);
const result = {
  version,
  out,
  distributable: distributable && !failed.length,
  skipped,
  failed,
  artifacts: {
    app: stageApp,
    dmg: existsSync(dmg) ? { path: dmg, sha256: await sha256(dmg) } : null,
    npm:
      tarball && existsSync(tarball)
        ? { path: tarball, sha256: await sha256(tarball) }
        : null,
    cask: existsSync(resolve(out, "Casks/macos-computer-use.rb"))
      ? resolve(out, "Casks/macos-computer-use.rb")
      : null,
  },
  stages,
};
await writeFile(
  resolve(out, "release.json"),
  `${JSON.stringify(result, null, 2)}\n`,
);
await writeFile(
  resolve(artifacts, "result.json"),
  `${JSON.stringify(result, null, 2)}\n`,
);
console.error(
  failed.length
    ? `Release failed at ${failed.join(", ")} · ${out}/release.json`
    : result.distributable
      ? `Release ready (not published) · ${out}`
      : `Preview built and verified; NOT distributable (skipped: ${skipped.join(", ")}) · ${out}`,
);
if (failed.length || (flag("require-notarization") && !result.distributable))
  process.exitCode = 1;
