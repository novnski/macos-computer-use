// Repeat: lockf -t 5400 -k ~/Library/Caches/macos-computer-use/e2e-suite.lock bun e2e/universal.ts
// Builds with MACOS_COMPUTER_USE_UNIVERSAL=1, checks both slices of the worker and clipboard bridge and
// that every slice carries the same signing identity, stages the signed bundle at the stable test
// worker path and smoke-runs each slice there through the harmless `--version` path (x86_64 only
// when Rosetta is installed; otherwise blocked), then rebuilds the default native-only build and
// checks that it stayed single-architecture with the same designated requirement. No UI.
// Writes artifacts/universal-<timestamp>/result.json.
import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { stageTestWorker } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const dir = resolve(
  root,
  `artifacts/universal-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
await mkdir(dir, { recursive: true });
const worker = resolve(
  root,
  "build/macOS Computer Use Worker.app/Contents/MacOS/macos-computer-use-worker",
);
const bundle = resolve(root, "build/macOS Computer Use Worker.app");
const bridge = resolve(root, "dist/clipboard-bridge");
const scriptsBundle = resolve(
  bundle,
  "Contents/Helpers/macOS Computer Use Scripts.app",
);
const scriptsBinary = resolve(
  scriptsBundle,
  "Contents/MacOS/macos-computer-use-scripts",
);
type Check = {
  name: string;
  status: "passed" | "failed" | "blocked";
  detail?: unknown;
};
const checks: Check[] = [];
const check = (name: string, ok: boolean, detail?: unknown) =>
  checks.push({ name, status: ok ? "passed" : "failed", detail });
function run(
  command: string,
  args: string[],
  env: Record<string, string> = {},
) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...env },
    input: "",
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}
async function build(label: string, env: Record<string, string>) {
  const result = run(process.execPath, ["scripts/build.ts"], env);
  await writeFile(
    resolve(dir, `build-${label}.log`),
    result.stdout + result.stderr,
  );
  check(`${label} build succeeds`, result.status === 0, {
    log: resolve(dir, `build-${label}.log`),
  });
  return result.status === 0;
}
const archs = (file: string) =>
  run("xcrun", ["lipo", "-archs", file]).stdout.trim().split(/\s+/).sort();
const requirement = (file: string) =>
  `${run("codesign", ["-d", "-r-", file]).stdout}`.trim();
let universalRequirement = "";

if (await build("universal", { MACOS_COMPUTER_USE_UNIVERSAL: "1" })) {
  for (const [name, file] of [
    ["worker", worker],
    ["clipboard bridge", bridge],
    ["Scripts helper", scriptsBinary],
  ] as const) {
    const info = run("xcrun", ["lipo", "-info", file]).stdout.trim();
    // This lipo accepts one architecture per -verify_arch.
    const verified = ["arm64", "x86_64"].every(
      (arch) => run("xcrun", ["lipo", file, "-verify_arch", arch]).status === 0,
    );
    check(
      `${name} contains arm64 and x86_64`,
      verified && archs(file).join(",") === "arm64,x86_64",
      { lipo: info, file: run("file", [file]).stdout.trim() },
    );
    const minimum = run("otool", ["-l", "-arch", "x86_64", file]).stdout;
    check(
      `${name} x86_64 slice targets macOS 14.2`,
      /minos 14\.2/.test(minimum),
      minimum.match(/minos [0-9.]+/)?.[0],
    );
  }
  const signature = run("codesign", [
    "--verify",
    "--strict",
    "--verbose=2",
    bundle,
  ]);
  check(
    "universal worker bundle signature verifies",
    signature.status === 0,
    signature.stderr.trim(),
  );
  const bridgeSignature = run("codesign", ["--verify", "--strict", bridge]);
  check(
    "universal clipboard bridge signature verifies",
    bridgeSignature.status === 0,
    bridgeSignature.stderr.trim(),
  );
  const identity = (arch: string, file: string) =>
    run("codesign", ["-dv", "--verbose=4", "--arch", arch, file])
      .stderr.split("\n")
      .filter((line) => /^(Authority|TeamIdentifier|Identifier)=/.test(line));
  for (const [name, file] of [
    ["worker", bundle],
    ["clipboard bridge", bridge],
    ["Scripts helper", scriptsBundle],
  ] as const) {
    const arm = identity("arm64", file);
    const intel = identity("x86_64", file);
    check(
      `${name} slices are signed with the same identity (not ad hoc)`,
      arm.length >= 2 &&
        JSON.stringify(arm) === JSON.stringify(intel) &&
        !arm.some((line) => line.includes("adhoc")),
      { arm64: arm, x86_64: intel },
    );
  }
  universalRequirement = requirement(bundle);
  // Launch only from the stable test-worker path (one Screen Recording approval for all suites).
  const staged = await stageTestWorker(root);
  const stagedWorker = resolve(
    staged,
    "Contents/MacOS/macos-computer-use-worker",
  );
  check(
    "staged test worker is the signed universal build",
    archs(stagedWorker).join(",") === "arm64,x86_64" &&
      run("codesign", ["--verify", "--strict", staged]).status === 0 &&
      requirement(staged) === universalRequirement,
    { staged, requirement: requirement(staged) },
  );
  const native = run("arch", ["-arm64", stagedWorker, "--version"]);
  const nativeInfo = JSON.parse(native.stdout || "{}");
  check(
    "arm64 slice runs --version natively",
    native.status === 0 &&
      nativeInfo.architecture === "arm64" &&
      nativeInfo.translated === 0,
    nativeInfo,
  );
  const bridgeRun = run("arch", ["-arm64", bridge]);
  check(
    "arm64 clipboard bridge slice starts (rejects empty input)",
    bridgeRun.status !== null && bridgeRun.stdout.includes('"ok"'),
    bridgeRun.stdout.trim().slice(0, 200),
  );
  // Rosetta: the system's own universal /usr/bin/true needs it for its x86_64 slice too.
  const rosetta = run("arch", ["-x86_64", "/usr/bin/true"]);
  if (rosetta.status !== 0) {
    checks.push({
      name: "x86_64 slice runs --version under Rosetta",
      status: "blocked",
      detail: `Rosetta is not installed on this Mac (arch -x86_64 /usr/bin/true: ${rosetta.stderr.trim()}). Installing it is a system change, so it was not attempted; Intel hardware E2E is unavailable.`,
    });
  } else {
    const translated = run("arch", ["-x86_64", stagedWorker, "--version"]);
    const info = JSON.parse(translated.stdout || "{}");
    check(
      "x86_64 slice runs --version under Rosetta",
      translated.status === 0 &&
        info.architecture === "x86_64" &&
        info.translated === 1,
      info,
    );
  }
}
// Restore the default build and prove it is still native-only.
if (await build("default", {})) {
  const expected = process.arch === "arm64" ? "arm64" : "x86_64";
  check(
    "default worker stays native-only",
    archs(worker).join(",") === expected,
    archs(worker),
  );
  check(
    "default clipboard bridge stays native-only",
    archs(bridge).join(",") === expected,
    archs(bridge),
  );
  check(
    "default Scripts helper stays native-only",
    archs(scriptsBinary).join(",") === expected,
    archs(scriptsBinary),
  );
  check(
    "default build keeps the universal build's designated requirement",
    universalRequirement !== "" && requirement(bundle) === universalRequirement,
    requirement(bundle),
  );
}
const counts = {
  passed: checks.filter((row) => row.status === "passed").length,
  failed: checks.filter((row) => row.status === "failed").length,
  blocked: checks.filter((row) => row.status === "blocked").length,
};
const passed = counts.failed === 0;
await writeFile(
  resolve(dir, "result.json"),
  JSON.stringify({ passed, counts, checks }, null, 2),
);
console.log(
  JSON.stringify({ passed, counts, artifact: resolve(dir, "result.json") }),
);
process.exit(passed ? 0 : 1);
