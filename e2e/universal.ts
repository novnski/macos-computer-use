// Inspect the prebuilt development-signed Rust universal candidate in the VM. Builds belong to
// preparation, so this suite never substitutes a freshly rebuilt legacy worker for the candidate.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  productAppPath,
  productRuntime,
  rustBuildManifest,
} from "../scripts/product-entrypoints.js";

assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "VM-only E2E");
assert.equal(
  productRuntime(),
  "rust",
  "Universal acceptance uses the Rust product",
);
const root = resolve(import.meta.dir, "..");
const directory = resolve(root, `artifacts/universal-${Date.now()}`);
await mkdir(directory, { recursive: true });
const app = process.env.MACOS_COMPUTER_USE_UNIVERSAL_APP_PATH
  ? resolve(process.env.MACOS_COMPUTER_USE_UNIVERSAL_APP_PATH)
  : productAppPath(root);
type Check = {
  name: string;
  status: "passed" | "failed" | "blocked";
  detail?: unknown;
};
const checks: Check[] = [];
const check = (name: string, ok: boolean, detail?: unknown) =>
  checks.push({ name, status: ok ? "passed" : "failed", detail });
function run(command: string, args: string[]) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, MACOS_COMPUTER_USE_TOOL_PROFILE: "full" },
    timeout: 30000,
    maxBuffer: 1_000_000,
  });
  return {
    exit: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}
let manifest: ReturnType<typeof rustBuildManifest> | undefined;
try {
  manifest = rustBuildManifest(app);
  if (!manifest.universal) {
    checks.push({
      name: "Prepared universal Rust bundle",
      status: "blocked",
      detail:
        "Prepare with MACOS_COMPUTER_USE_UNIVERSAL=1, or supply MACOS_COMPUTER_USE_UNIVERSAL_APP_PATH. The native-only build cannot prove universal acceptance.",
    });
  } else {
    const expected = [
      "Contents/MacOS/macos-computer-use-worker",
      "Contents/MacOS/mcu",
      "Contents/MacOS/mcu-server",
      "Contents/MacOS/mcu-gateway",
      "Contents/MacOS/mcu-browser-host",
      "Contents/MacOS/mcu-substitution-guard",
      "Contents/Helpers/macOS Computer Use Scripts.app/Contents/MacOS/macos-computer-use-scripts",
    ];
    const signature = run("codesign", ["--verify", "--deep", "--strict", app]);
    check(
      "Signed Rust bundle verifies",
      signature.exit === 0,
      signature.stderr,
    );
    for (const relative of expected) {
      const binary = resolve(app, relative);
      const product = manifest.products.find(
        (entry) => entry.path === relative,
      );
      const bytes = await readFile(binary);
      const actualSha256 = createHash("sha256").update(bytes).digest("hex");
      if (
        relative === "Contents/MacOS/macos-computer-use-worker" &&
        product?.sealedByBundle === true &&
        product.sha256 === undefined
      ) {
        check(
          `${relative}: sealed by the independently verified bundle`,
          signature.exit === 0,
          { actualSha256, sealedByBundle: true, manifestSha256: false },
        );
      } else {
        check(
          `${relative}: matches its exact build receipt`,
          typeof product?.sha256 === "string" &&
            product.sha256 === actualSha256,
          { actualSha256 },
        );
      }
      const slices = run("xcrun", ["lipo", "-archs", binary]);
      check(
        `${relative}: exactly arm64 and x86_64`,
        slices.exit === 0 &&
          slices.stdout.trim().split(/\s+/).sort().join(",") === "arm64,x86_64",
        slices.stdout.trim(),
      );
      const identities: string[][] = [];
      for (const arch of ["arm64", "x86_64"]) {
        const minimum = run("otool", ["-l", "-arch", arch, binary]);
        check(
          `${relative}: ${arch} targets macOS 14.2`,
          minimum.exit === 0 && /minos 14\.2\b/.test(minimum.stdout),
        );
        const identity = run("codesign", [
          "-dv",
          "--verbose=4",
          "--arch",
          arch,
          binary,
        ]);
        identities.push(
          identity.stderr
            .split("\n")
            .filter((line) =>
              /^(Authority|TeamIdentifier|Identifier)=/.test(line),
            ),
        );
      }
      check(
        `${relative}: both slices have the same development identity`,
        identities[0].length >= 2 &&
          JSON.stringify(identities[0]) === JSON.stringify(identities[1]) &&
          identities[0].some((line) => line.startsWith("Authority=")),
        identities,
      );
    }
    for (const arch of ["arm64", "x86_64"]) {
      const prerequisite = run("arch", [`-${arch}`, "/usr/bin/true"]);
      if (prerequisite.exit !== 0) {
        checks.push({
          name: `${arch}: runtime prerequisite`,
          status: "blocked",
          detail: {
            reason:
              arch === "x86_64"
                ? "Rosetta is unavailable; no installation was attempted"
                : "This VM cannot execute arm64",
            stderr: prerequisite.stderr,
          },
        });
        continue;
      }
      const version = run("arch", [
        `-${arch}`,
        resolve(app, "Contents/MacOS/mcu"),
        "version",
        "--json",
      ]);
      const info = JSON.parse(version.stdout || "{}");
      check(
        `${arch}: real Rust CLI starts`,
        version.exit === 0 && info.ok === true && info.data?.runtime === "rust",
        info,
      );
      const catalog = run("arch", [
        `-${arch}`,
        resolve(app, "Contents/MacOS/mcu-server"),
        "--catalog",
      ]);
      const tools = JSON.parse(catalog.stdout || "{}").tools;
      check(
        `${arch}: real production MCP catalog starts`,
        catalog.exit === 0 &&
          Array.isArray(tools) &&
          tools.length === 42 &&
          tools.every(
            (tool: { name: string }) => !tool.name.startsWith("mcu_rust_"),
          ),
      );
    }
  }
} catch (error) {
  checks.push({
    name: "Universal candidate verification",
    status: "failed",
    detail: String(error),
  });
}
const counts = {
  passed: checks.filter((row) => row.status === "passed").length,
  failed: checks.filter((row) => row.status === "failed").length,
  blocked: checks.filter((row) => row.status === "blocked").length,
};
const outcome = counts.failed
  ? "failed"
  : counts.blocked
    ? "blocked"
    : "passed";
const artifact = resolve(directory, "result.json");
await writeFile(
  artifact,
  `${JSON.stringify({ outcome, runtime: "rust", app, buildId: manifest?.buildId, counts, checks, displayScope: "VM only; physical rotation and mixed density excluded", notarizationScope: "Development-signed local release" }, null, 2)}\n`,
);
console.log(JSON.stringify({ outcome, counts, artifact }));
process.exitCode = outcome === "passed" ? 0 : outcome === "blocked" ? 2 : 1;
