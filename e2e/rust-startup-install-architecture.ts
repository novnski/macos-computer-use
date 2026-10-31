// Public SDK and translated-image checks for the real startup suite.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Row } from "./rust-startup-install-wire.js";
import { signForTests } from "./sign.js";

export function verifyPublicLayout(layout: Row) {
  for (const [key, expected] of Object.entries({
    kernelReplyBytes: 1272,
    expectedStructBytes: 1272,
    regionInfoBytes: 96,
    vnodeStatBytes: 136,
    vnodeInfoBytes: 152,
    vnodeInfoPathBytes: 1176,
    vnodeOffset: 96,
    vnodePathOffset: 152,
    loadedHeaderBytes: 32,
  }))
    assert.equal(layout[key], expected, key);
  assert.equal(layout.regionContainsHeader, true);
  assert.equal(layout.mappedDevice, layout.pinnedDevice);
  assert.equal(layout.mappedInode, layout.pinnedInode);
}

export async function verifyRosetta(h: {
  root: string;
  artifact: string;
  appExecutable: string;
  runApp: () => Promise<Row>;
}) {
  const packageFiles = spawnSync(
    "/usr/sbin/pkgutil",
    ["--files", "com.apple.pkg.RosettaUpdateAuto"],
    { encoding: "utf8" },
  );
  const installedRuntime =
    packageFiles.status === 0
      ? packageFiles.stdout
          .split("\n")
          .find(
            (path) =>
              path.endsWith("libRosettaRuntime") &&
              existsSync(resolve("/", path)),
          )
      : undefined;
  const architectures = execFileSync(
    "xcrun",
    ["lipo", "-archs", h.appExecutable],
    { encoding: "utf8" },
  )
    .trim()
    .split(/\s+/);
  // Do not cause a Rosetta installation prompt. An unavailable compatibility lane is
  // explicit evidence, never a passing translated-process result or an install request.
  if (!installedRuntime || !architectures.includes("x86_64"))
    return {
      status: "unavailable",
      runtimeVerified: Boolean(installedRuntime),
      architectures,
      reason: !installedRuntime
        ? "No existing Rosetta runtime verified from its package file receipt"
        : "Candidate has no x86_64 slice",
    };
  const helper = resolve(h.artifact, "startup-admission-fixture-x86_64");
  const compilation = spawnSync(
    "xcrun",
    [
      "clang",
      "-arch",
      "x86_64",
      "-std=c11",
      "-Wall",
      "-Wextra",
      "-Werror",
      "e2e/StartupInstallAdmissionFixture.c",
      "-o",
      helper,
    ],
    { cwd: h.root, encoding: "utf8" },
  );
  await writeFile(
    resolve(h.artifact, "fixture-x86_64-compile.log"),
    `${compilation.stdout}${compilation.stderr}`,
  );
  assert.equal(compilation.status, 0, "x86_64 public SDK fixture compile");
  signForTests(helper);
  const layout = JSON.parse(
    execFileSync("/usr/bin/arch", ["-x86_64", helper, "layout"], {
      env: process.env,
      encoding: "utf8",
      timeout: 10_000,
    }),
  );
  verifyPublicLayout(layout);
  return {
    status: "passed",
    architectures,
    sdkLayout: layout,
    app: await h.runApp(),
  };
}
