// E2E-only setup. Build the selected clean checkout before recording its commit and binary hashes.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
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

export async function preparePerfRun(
  checkout: string,
  artifact: string,
  role: "main" | "candidate",
): Promise<{ metadata: PerfResult["metadata"]; buildError?: string }> {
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
  const cleanBeforeBuild =
    command(checkout, "git", [
      "status",
      "--porcelain",
      "--untracked-files=normal",
    ]).length === 0;
  const sourceCommit = command(checkout, "git", ["rev-parse", "HEAD"]);
  const buildLog = resolve(privateDir, "build.log");
  const buildStarted = performance.now();
  let buildExitCode = -1;
  let buildError: string | undefined;
  if (cleanBeforeBuild) {
    const logFd = openSync(buildLog, "w", 0o600);
    try {
      const build = spawnSync("bun", ["run", "build"], {
        cwd: checkout,
        stdio: ["ignore", logFd, logFd],
      });
      buildExitCode = build.status ?? -1;
      buildError = build.error?.message;
    } finally {
      closeSync(logFd);
    }
  } else {
    buildError = "selected checkout was dirty before build";
    await writeFile(buildLog, `${buildError}\n`, { mode: 0o600 });
  }
  const buildWallMs = Math.round((performance.now() - buildStarted) * 10) / 10;
  if (command(checkout, "git", ["rev-parse", "HEAD"]) !== sourceCommit) {
    buildExitCode = -1;
    buildError = "selected checkout HEAD moved during build";
    await writeFile(buildLog, `\n${buildError}\n`, { flag: "a" });
  }
  const products: PerfResult["metadata"]["build"]["products"] = {};
  if (buildExitCode === 0) {
    try {
      products["mcu-server"] = await sha256(
        resolve(checkout, "dist/mcu-server"),
      );
      products["mcu-app"] = await sha256(resolve(checkout, "dist/mcu-app"));
    } catch (error) {
      buildExitCode = -1;
      buildError = `build product missing: ${String(error)}`;
      await writeFile(buildLog, `\n${buildError}\n`, { flag: "a" });
    }
  }
  const bootId = createHash("sha256")
    .update(command(checkout, "sysctl", ["-n", "kern.boottime"]))
    .digest("hex")
    .slice(0, 16);
  const metadata: PerfResult["metadata"] = {
    role,
    git: {
      commit: command(checkout, "git", ["rev-parse", "HEAD"]),
      branch: command(checkout, "git", ["rev-parse", "--abbrev-ref", "HEAD"]),
      dirty:
        command(checkout, "git", [
          "status",
          "--porcelain",
          "--untracked-files=normal",
        ]).length > 0,
    },
    build: {
      command: "bun run build",
      sourceCommit,
      exitCode: buildExitCode,
      wallMs: buildWallMs,
      log: "private/build.log",
      products: buildExitCode === 0 ? products : {},
    },
    vm: {
      id: `${hostname()}:${bootId}`,
      hostname: hostname(),
      arch: arch(),
      os: command(checkout, "sw_vers", ["-productVersion"]),
      build: command(checkout, "sw_vers", ["-buildVersion"]),
    },
  };
  return { metadata, buildError };
}
