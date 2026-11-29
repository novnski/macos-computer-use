// CLI/subprocess E2E: forbidden targets and retired clone entry points must fail before tools run.
// Failure inventory: duplicate names; fallback UTM provisioning; silent host refresh; missing help.
// The host workflow is additionally exercised twice against the real native fixture (see guide).
import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { resolve } from "node:path";
import { acquireVmLease } from "../scripts/vm-policy.js";

if (process.env.MACOS_COMPUTER_USE_E2E_VM !== "1")
  throw new Error("VM workflow E2E is guest-only");
const root = resolve(import.meta.dir, "..");
const results: { args: string[]; exit: number; output: string }[] = [];
async function cli(
  args: string[],
  expected: RegExp,
  succeeds = false,
  env: Record<string, string> = {},
) {
  const child = Bun.spawn([process.execPath, ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10000,
    env: { ...process.env, MCU_VM_LEASE: "", ...env },
  });
  const [out, err, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const output = `${out}${err}`;
  assert.equal(exit === 0, succeeds, output);
  assert.match(output, expected);
  results.push({ args, exit, output });
}
await cli(["scripts/vm.ts", "help"], /No routine command creates/, true);
for (const name of [
  "mcu-macos-14",
  "mcu-macos-15",
  "mcu-macos-26",
  "mcu-macos-27b",
  "mcu-macos-27-granted",
  "mcu-osworld2",
  "mcu-macarena",
  "99",
])
  await cli(["scripts/vm-e2e.ts", "run", name, "native"], /Unmanaged VM/);
await cli(
  ["eval/runner.ts", "prepare-base", "--approved-vm"],
  /cloning is retired/,
);
await cli(
  ["eval/runner.ts", "run", "--approved"],
  /VM-per-episode runs are forbidden/,
);
await cli(["scripts/vm.ts", "bench", "15"], /Unmanaged VM/);
await cli(["scripts/vm-rescue.ts", "repair", "mcu-osworld2"], /Unmanaged VM/);
await cli(
  ["eval/runner.ts", "mock"],
  /Mock evaluation runs only inside a VM/,
  false,
  { MACOS_COMPUTER_USE_E2E_VM: "" },
);
acquireVmLease("guest E2E concurrency owner");
await cli(["scripts/vm.ts", "check"], /VM workflow is owned by/);
await cli(["scripts/vm.ts", "recover"], /Owner PID .* is alive/);

// Export failure inventory (before implementation): repeated runs duplicate bytes;
// loose apps pollute Spotlight; quota failure discards guest evidence; corrupt CAS
// bytes masquerade as evidence; path/link traversal escapes restore; failed export
// is reported as a pass; successful restore loses screenshots, modes or link metadata.
// A sequential cold-boot session must also prove export acknowledgement survives VM stop.
// Additional failure inventory before hardening: guest acknowledgement without host
// verification; a substituted manifest; direct shared-folder .app writes bypassing CAS;
// runner logs/manifests growing without a cap; corrupted bytes after export success.
// Session/build logs must also refuse new runs at capacity while stop/recovery remain available.
const lab = resolve(root, "artifacts/vm-workflow/export-e2e");
const source = resolve(lab, "source");
const output = resolve(lab, "out");
const app = resolve(source, "Protocol Fixture.app/Contents/MacOS");
await mkdir(app, { recursive: true });
await mkdir(output, { recursive: true });
await writeFile(resolve(app, "fixture"), "repeatable fixture bytes", {
  mode: 0o755,
});
// Creation honors the caller's umask. Test transport of the specified executable mode.
await chmod(resolve(app, "fixture"), 0o755);
await writeFile(resolve(source, "result.json"), '{"outcome":"passed"}\n');
await writeFile(resolve(source, "screen.png"), Buffer.from([137, 80, 78, 71]));
await symlink("result.json", resolve(source, "latest"));
const pending = resolve(source, ".vm-export-pending");
const exporter = "scripts/vm-artifacts.ts";
const run1 = resolve(output, "run1");
const run2 = resolve(output, "run2");
await writeFile(pending, "retain until export succeeds");
await cli([exporter, "export", source, run1], /artifact export complete/, true);
assert.equal(await Bun.file(pending).exists(), true);
await cli(
  [exporter, "acknowledge", source, resolve(run1, "artifacts.json")],
  /unverified artifact snapshot/,
);
await cli([exporter, "verify", run1], /artifact snapshot verified/, true);
await cli(
  [exporter, "acknowledge", source, resolve(run1, "artifacts.json")],
  /artifact acknowledgement complete/,
  true,
);
assert.equal(await Bun.file(pending).exists(), false);
await writeFile(pending, "retain until export succeeds");
await cli([exporter, "export", source, run2], /artifact export complete/, true);
await cli([exporter, "verify", run2], /artifact snapshot verified/, true);
await cli(
  [exporter, "acknowledge", source, resolve(run2, "artifacts.json")],
  /artifact acknowledgement complete/,
  true,
);
const manifest = JSON.parse(
  await readFile(resolve(run1, "artifacts.json"), "utf8"),
);
const second = JSON.parse(
  await readFile(resolve(run2, "artifacts.json"), "utf8"),
);
assert.equal(second.addedBytes, 0);
assert.deepEqual(manifest.entries, second.entries);
assert.equal(
  (await readdir(run1)).some((name) => name.endsWith(".app")),
  false,
);
const restored = resolve(lab, "restored");
await cli(
  [exporter, "restore", resolve(run1, "artifacts.json"), restored],
  /artifact restore complete/,
  true,
);
assert.equal(
  await readFile(
    resolve(restored, "Protocol Fixture.app/Contents/MacOS/fixture"),
    "utf8",
  ),
  "repeatable fixture bytes",
);
assert.deepEqual(
  await readFile(resolve(restored, "screen.png")),
  Buffer.from([137, 80, 78, 71]),
);
assert.equal(
  (await stat(resolve(restored, "Protocol Fixture.app/Contents/MacOS/fixture")))
    .mode & 0o777,
  0o755,
);
assert.equal(await readlink(resolve(restored, "latest")), "result.json");
await writeFile(pending, "quota must preserve this");
// Native named pipes are metadata evidence, never streams to drain during export.
const fifo = resolve(source, "telemetry-negative-case.fifo");
const madeFifo = Bun.spawnSync(["mkfifo", "-m", "600", fifo]);
assert.equal(madeFifo.exitCode, 0, madeFifo.stderr.toString());
const socket = resolve(source, "closed.sock");
const madeSocket = Bun.spawnSync([
  "python3",
  "-c",
  "import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]); s.close()",
  socket,
]);
assert.equal(madeSocket.exitCode, 0, madeSocket.stderr.toString());
const fifoRun = resolve(output, "fifo-run");
await cli(
  [exporter, "export", source, fifoRun],
  /artifact export complete/,
  true,
);
await cli([exporter, "verify", fifoRun], /artifact snapshot verified/, true);
const fifoManifest = JSON.parse(
  await readFile(resolve(fifoRun, "artifacts.json"), "utf8"),
);
assert.equal(fifoManifest.version, 2);
assert.equal(
  fifoManifest.entries.find(
    (entry: { path: string }) => entry.path === "telemetry-negative-case.fifo",
  ).kind,
  "fifo",
);
const fifoRestored = resolve(lab, "fifo-restored");
await cli(
  [exporter, "restore", resolve(fifoRun, "artifacts.json"), fifoRestored],
  /artifact restore complete/,
  true,
);
assert(
  (await stat(resolve(fifoRestored, "telemetry-negative-case.fifo"))).isFIFO(),
);
assert.equal(
  (await stat(resolve(fifoRestored, "telemetry-negative-case.fifo"))).mode &
    0o777,
  0o600,
);
assert((await stat(resolve(fifoRestored, "closed.sock"))).isSocket());
// Archive unsafe fixture link text without following it; materialization still fails closed.
const externalTarget = "/not-a-real-external-fixture-target";
await symlink(externalTarget, resolve(source, "external-link"));
const linkRun = resolve(output, "link-metadata-run");
await cli(
  [exporter, "export", source, linkRun],
  /artifact export complete/,
  true,
);
await cli([exporter, "verify", linkRun], /artifact snapshot verified/, true);
const linkManifest = JSON.parse(
  await readFile(resolve(linkRun, "artifacts.json"), "utf8"),
);
assert.equal(
  linkManifest.entries.find(
    (entry: { path: string }) => entry.path === "external-link",
  ).target,
  externalTarget,
);
const unsafeRestore = resolve(lab, "external-link-restore");
await cli(
  [exporter, "restore", resolve(linkRun, "artifacts.json"), unsafeRestore],
  /unsafe artifact link/,
);
assert.equal(
  await stat(unsafeRestore).catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }),
  undefined,
);
await cli([exporter, "preflight", output], /artifact capacity available/, true);
await cli([exporter, "verify", run1], /artifact budget exceeded: run/, false, {
  MCU_ARTIFACT_RUN_MAX_BYTES: "1",
});
const sessions = resolve(lab, "sessions");
await mkdir(resolve(sessions, "session"), { recursive: true });
await writeFile(
  resolve(sessions, "session/build.log"),
  "retained build evidence",
);
await cli(
  [exporter, "session-preflight", sessions],
  /artifact capacity available/,
  true,
);
await cli(
  [exporter, "session-preflight", sessions],
  /session metadata budget exceeded/,
  false,
  { MCU_ARTIFACT_SESSION_MAX_BYTES: "1" },
);
await cli(
  [exporter, "preflight", output],
  /run metadata budget exceeded/,
  false,
  { MCU_ARTIFACT_RUN_METADATA_MAX_BYTES: "1" },
);
await cli([exporter, "preflight", output], /metadata budget exceeded/, false, {
  MCU_ARTIFACT_METADATA_MAX_BYTES: "1",
});
const directApp = resolve(run1, "Unexpected.app");
await mkdir(directApp);
await cli([exporter, "verify", run1], /loose app bundle in artifact output/);
assert.equal(await Bun.file(pending).exists(), true);
await rm(directApp, { recursive: true });
const manifestPath = resolve(run1, "artifacts.json");
const originalManifest = await readFile(manifestPath, "utf8");
await writeFile(manifestPath, JSON.stringify({ ...manifest, addedBytes: 123 }));
await cli(
  [exporter, "acknowledge", source, manifestPath],
  /artifact verification receipt mismatch/,
);
assert.equal(await Bun.file(pending).exists(), true);
await writeFile(manifestPath, originalManifest);
await cli(
  [exporter, "export", source, resolve(output, "quota")],
  /artifact budget exceeded/,
  false,
  { MCU_ARTIFACT_STORE_MAX_BYTES: "1" },
);
assert.equal(await Bun.file(pending).exists(), true);
const file = manifest.entries.find(
  (entry: { kind: string }) => entry.kind === "file",
);
const object = resolve(
  output,
  "_artifact-objects",
  file.sha256.slice(0, 2),
  `${file.sha256}.blob`,
);
const original = await readFile(object);
await chmod(object, 0o644);
await writeFile(object, "corrupt");
await cli(
  [exporter, "export", source, resolve(output, "corrupt")],
  /corrupt artifact object/,
);
await cli([exporter, "verify", run1], /corrupt artifact object/);
await cli(
  [exporter, "acknowledge", source, manifestPath],
  /corrupt artifact object/,
);
assert.equal(await Bun.file(pending).exists(), true);
await writeFile(object, original);
const malicious = resolve(run1, "unsafe.json");
await writeFile(
  malicious,
  JSON.stringify({
    ...manifest,
    entries: [
      {
        kind: "file",
        path: "../escape",
        sha256: file.sha256,
        size: file.size,
        mode: 0o644,
      },
    ],
  }),
);
await cli(
  [exporter, "restore", malicious, resolve(lab, "unsafe")],
  /unsafe artifact path/,
);
await writeFile(
  malicious,
  JSON.stringify({
    ...manifest,
    entries: [
      {
        kind: "link",
        path: "escape",
        target: "../../outside",
        mode: 0o777,
        mtime: 0,
      },
    ],
  }),
);
await cli(
  [exporter, "restore", malicious, resolve(lab, "unsafe-link")],
  /unsafe artifact link/,
);
await cli(
  [exporter, "restore", resolve(run1, "artifacts.json"), resolve(lab, "host")],
  /guest-only/,
  false,
  { MACOS_COMPUTER_USE_E2E_VM: "" },
);
const dir = resolve(root, "artifacts/vm-workflow");
await mkdir(dir, { recursive: true });
const result = { outcome: "passed", checks: results.length, results };
await writeFile(resolve(dir, "result.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
