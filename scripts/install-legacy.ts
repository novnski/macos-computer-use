// Explicit historical installer; the production entrypoint uses the native Rust installer.
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { bundleBuildId, queryWorker } from "../src/native.js";

const root = resolve(import.meta.dir, "..");
const source = resolve(root, "build/legacy/macOS Computer Use Worker.app");
const directory = resolve(homedir(), "Applications");
const destination = resolve(directory, "macOS Computer Use Worker.app");
async function run(args: string[]) {
  const child = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (await child.exited) throw new Error(`${args[0]}: ${err || out}`);
  return out + err;
}
await run(["codesign", "--verify", "--strict", source]);
const signature = await run(["codesign", "-d", "-r-", source]);
if (signature.includes("cdhash"))
  throw new Error(
    "Install requires a certificate-signed build to preserve permission identity.",
  );
if (
  await stat(destination).then(
    () => true,
    () => false,
  )
) {
  const oldId = (
    await run([
      "/usr/libexec/PlistBuddy",
      "-c",
      "Print :CFBundleIdentifier",
      resolve(destination, "Contents/Info.plist"),
    ])
  ).trim();
  if (oldId !== "dev.novnski.macos-computer-use.worker")
    throw new Error(
      "Refusing to replace an unrelated app at the installation path",
    );
  const previousSignature = await run(["codesign", "-d", "-r-", destination]);
  const requirement = (value: string) =>
    value.split("\n").find((line) => line.startsWith("designated =>"));
  if (requirement(previousSignature) !== requirement(signature))
    throw new Error(
      "Signing identity changed. Select the original MACOS_COMPUTER_USE_SIGNING_IDENTITY to preserve permissions.",
    );
}
await mkdir(directory, { recursive: true });
const stage = resolve(
  directory,
  `.macos-computer-use-stage-${process.pid}.app`,
);
const backup = resolve(
  directory,
  `.macos-computer-use-backup-${process.pid}.app`,
);
await run(["ditto", source, stage]);
await run(["codesign", "--verify", "--strict", stage]);
try {
  await rename(destination, backup);
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
try {
  await rename(stage, destination);
} catch (error) {
  await rename(backup, destination).catch(() => {});
  throw error;
}
await rm(backup, { recursive: true, force: true });
// A running worker keeps executing the replaced binary. Stop it when idle; the next client
// launches the installed build. A busy worker is replaced by the next client once it is idle.
const installedBuild = await bundleBuildId(destination);
const running = await queryWorker("permissions").catch(() => undefined);
let worker = "not running";
if (running && running.buildId !== installedBuild)
  worker = await queryWorker("shutdown_if_idle").then(
    () => `stopped previous build ${running.buildId}`,
    (error) =>
      `previous build ${running.buildId} is busy (${error instanceof Error ? error.message : error}); it is replaced once idle`,
  );
else if (running) worker = `already running build ${running.buildId}`;
console.log(
  JSON.stringify(
    {
      installed: destination,
      buildId: installedBuild,
      designatedRequirement: signature.trim(),
      worker,
    },
    null,
    2,
  ),
);
