// E2E-only setup. Prove that copied Rust binaries came from the selected clean host build.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { arch, hostname } from "node:os";
import { resolve } from "node:path";
import type { PerfResult } from "./rust-action-perf-gate.js";

const command = (checkout: string, file: string, argv: string[]) =>
  execFileSync(file, argv, { cwd: checkout, encoding: "utf8" }).trim();
const sha256 = async (path: string) => {
  const data = await readFile(path);
  return {
    sha256: createHash("sha256").update(data).digest("hex"),
    bytes: data.length,
  };
};
type Product = { sha256: string; bytes: number };
function product(value: unknown): Product | undefined {
  if (!value || typeof value !== "object") return undefined;
  const data = value as Record<string, unknown>;
  if (typeof data.sha256 !== "string" || typeof data.bytes !== "number")
    return undefined;
  return { sha256: data.sha256, bytes: data.bytes };
}

export async function preparePerfRun(
  checkout: string,
  artifact: string,
  role: "main" | "candidate",
): Promise<{ metadata: PerfResult["metadata"]; provenanceError?: string }> {
  const privateDir = resolve(artifact, "private");
  // A reused --out path must not carry a prior result, fixture or socket.
  await mkdir(artifact, { recursive: true });
  if (
    existsSync(privateDir) ||
    existsSync(resolve(artifact, "result.json")) ||
    existsSync(resolve(artifact, "report.md"))
  )
    throw new Error(
      `benchmark --out requires a fresh output directory: ${artifact}`,
    );
  await mkdir(privateDir, { mode: 0o700 });
  await chmod(privateDir, 0o700);
  const cleanBeforeRead =
    command(checkout, "git", [
      "status",
      "--porcelain",
      "--untracked-files=normal",
    ]).length === 0;
  const selectedCommit = command(checkout, "git", ["rev-parse", "HEAD"]);
  const manifestPath = resolve(checkout, "dist/rust-build-manifest.json");
  let manifestSha256: string | null = null;
  let manifestVersion: number | null = null;
  let sourceCommit: string | null = null;
  let sourceDirty: boolean | null = null;
  let wallMs: number | null = null;
  let verificationError: string | undefined;
  const manifestProducts: Record<string, Product> = {};
  const products: PerfResult["metadata"]["build"]["products"] = {};
  try {
    const raw = await readFile(manifestPath);
    manifestSha256 = createHash("sha256").update(raw).digest("hex");
    const data = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
    manifestVersion = typeof data.version === "number" ? data.version : null;
    sourceCommit =
      typeof data.sourceCommit === "string" ? data.sourceCommit : null;
    sourceDirty =
      typeof data.sourceDirty === "boolean" ? data.sourceDirty : null;
    wallMs = typeof data.wallMs === "number" ? data.wallMs : null;
    const listed = data.products as Record<string, unknown> | undefined;
    for (const binary of ["mcu-server", "mcu-app"]) {
      const expected = product(listed?.[binary]);
      if (expected) manifestProducts[binary] = expected;
      products[binary] = await sha256(resolve(checkout, "dist", binary));
    }
  } catch (error) {
    verificationError = `Rust build manifest or binary unavailable: ${String(error)}`;
  }
  const currentCommit = command(checkout, "git", ["rev-parse", "HEAD"]);
  const dirty =
    command(checkout, "git", [
      "status",
      "--porcelain",
      "--untracked-files=normal",
    ]).length > 0;
  const validProducts = ["mcu-server", "mcu-app"].every((binary) => {
    const expected = manifestProducts[binary];
    const actual = products[binary];
    return (
      expected &&
      actual &&
      /^[0-9a-f]{64}$/.test(expected.sha256) &&
      Number.isSafeInteger(expected.bytes) &&
      expected.bytes > 0 &&
      expected.sha256 === actual.sha256 &&
      expected.bytes === actual.bytes
    );
  });
  const verified =
    !verificationError &&
    cleanBeforeRead &&
    !dirty &&
    currentCommit === selectedCommit &&
    manifestVersion === 1 &&
    sourceCommit === selectedCommit &&
    sourceDirty === false &&
    typeof wallMs === "number" &&
    Number.isFinite(wallMs) &&
    wallMs >= 0 &&
    validProducts;
  if (!verified && !verificationError)
    verificationError =
      "Rust build manifest does not match the selected clean checkout and binaries";
  const bootId = createHash("sha256")
    .update(command(checkout, "sysctl", ["-n", "kern.boottime"]))
    .digest("hex")
    .slice(0, 16);
  const metadata: PerfResult["metadata"] = {
    role,
    git: {
      commit: currentCommit,
      branch: command(checkout, "git", ["rev-parse", "--abbrev-ref", "HEAD"]),
      dirty,
    },
    build: {
      manifestPath: "dist/rust-build-manifest.json",
      manifestSha256,
      manifestVersion,
      sourceCommit,
      sourceDirty,
      wallMs,
      manifestProducts,
      products,
      verified,
      verificationError,
    },
    vm: {
      id: `${hostname()}:${bootId}`,
      hostname: hostname(),
      arch: arch(),
      os: command(checkout, "sw_vers", ["-productVersion"]),
      build: command(checkout, "sw_vers", ["-buildVersion"]),
    },
  };
  return { metadata, provenanceError: verificationError };
}
