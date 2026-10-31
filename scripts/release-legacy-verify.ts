// Preserved verification stage of the explicit legacy release pipeline.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

export type LegacyRun = (
  command: string[],
  options?: { cwd?: string; env?: Record<string, string>; allowFail?: boolean },
) => Promise<{ code: number; stdout: string; stderr: string; output: string }>;

export type LegacyVerification = {
  check: string;
  passed: boolean;
  expected: string;
  detail: string;
};
export async function verifyLegacyRelease(context: {
  run: LegacyRun;
  stageApp: string;
  worker: (app: string) => string;
  releaseIdentity: boolean;
  distributable: boolean;
  dmg: string;
  embedded: string;
  version: string;
  appName: string;
  verifications: LegacyVerification[];
}) {
  const {
    run,
    stageApp,
    worker,
    releaseIdentity,
    distributable,
    dmg,
    embedded,
    version,
    appName,
    verifications,
  } = context;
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
}
