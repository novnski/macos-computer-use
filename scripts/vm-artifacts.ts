// Compatibility entry point for VM coordinators that still launch the staged Bun script.

import { execFile, execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";

// Host bootstrapping belongs to the checkout that owns this module. Guests
// use its already-staged native executable, including during artifact rescue.
const execute = promisify(execFile);
function driver() {
  const scripts = realpathSync(import.meta.dir);
  return process.env.MACOS_COMPUTER_USE_E2E_VM === "1"
    ? resolve(scripts, "../dist/mcu-dev")
    : resolve(scripts, "mcu-dev");
}
function policyValue(args: string[]) {
  return JSON.parse(
    execFileSync(driver(), ["artifacts", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
}
export function artifactPolicyEnvironment(): string[] {
  return policyValue(["policy"]);
}
async function inspect(action: string, ...paths: string[]) {
  const { stdout } = await execute(
    driver(),
    ["artifacts", action, ...paths.map((p) => resolve(p))],
    { encoding: "utf8" },
  );
  return stdout;
}
export async function markArtifactRun(path: string) {
  await inspect("mark", path);
}
export async function checkRunMetadata(path: string): Promise<number> {
  return JSON.parse(await inspect("metadata", path));
}
export async function checkArtifactCapacity(
  path: string,
): Promise<{ payloadBytes: number; metadataBytes: number }> {
  const { payloadBytes, metadataBytes } = JSON.parse(
    await inspect("preflight", path),
  );
  return { payloadBytes, metadataBytes };
}
export async function checkSessionCapacity(
  path: string,
): Promise<{ sessionBytes: number }> {
  const { sessionBytes } = JSON.parse(await inspect("session-preflight", path));
  return { sessionBytes };
}
export async function verifyArtifactSnapshot(
  directory: string,
  receipt = true,
) {
  const { message: _message, ...verified } = JSON.parse(
    await inspect(receipt ? "verify" : "verify-readonly", directory),
  );
  return verified as {
    version: number;
    manifestSha256: string;
    files: number;
    payloadBytes: number;
    metadataBytes: number;
  };
}

if (import.meta.main) {
  const [action, source, destination, ...extra] = process.argv.slice(2);
  if (
    (action === "verify" ||
      action === "preflight" ||
      action === "session-preflight") &&
    source &&
    !destination
  ) {
    const result =
      action === "verify"
        ? await verifyArtifactSnapshot(resolve(source))
        : action === "session-preflight"
          ? await checkSessionCapacity(resolve(source))
          : await checkArtifactCapacity(resolve(source));
    console.log(
      JSON.stringify({
        message:
          action === "verify"
            ? "artifact snapshot verified"
            : "artifact capacity available",
        ...result,
      }),
    );
  } else {
    if (process.env.MACOS_COMPUTER_USE_E2E_VM !== "1")
      throw new Error("artifact export/restore/acknowledge is guest-only");
    if (
      !source ||
      !destination ||
      extra.length ||
      !["export", "restore", "acknowledge"].includes(action)
    )
      throw new Error(
        "bun scripts/vm-artifacts.ts export <guest-artifacts> <shared-run> | restore <manifest> <new-guest-directory> | acknowledge <guest-artifacts> <manifest> | verify <shared-run> | preflight <out-root> | session-preflight <sessions-root>",
      );
    process.stdout.write(await inspect(action, source, destination));
  }
}
