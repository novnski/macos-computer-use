// Live same-VM comparison. Never import saved timing results, and never run on the host.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { arch, homedir, hostname, loadavg } from "node:os";
import { basename, resolve } from "node:path";
import { finished } from "node:stream/promises";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import {
  atomicJson,
  digest,
  evaluate,
  type Plan,
  protocol,
  type Result,
  type Role,
  roles,
  type Sample,
  sourceDigests,
  type Usage,
  verifyBuild,
} from "./rust-capture-perf-protocol.js";
import { capturePerfReport } from "./rust-capture-perf-report.js";
import {
  assertPrivateCapturePixels,
  type CaptureMetadata,
} from "./rust-capture-pixels.js";
import { eventually, waitForNativeTarget } from "./rust-capture-readiness.js";
import { migrationProbeEnvironment } from "./rust-environment.js";
import { signForTests } from "./sign.js";

assert.equal(
  process.argv.length,
  2,
  "no result files or CLI overrides accepted; stage the exact products first",
);
assert.equal(process.platform, "darwin");
assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "run through vm-e2e");
const command = (file: string, argv: string[]) =>
  execFileSync(file, argv, { encoding: "utf8", timeout: 5_000 }).trim();
assert.equal(
  command("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"]),
  "1",
  "physical-host capture forbidden",
);

const root = resolve(import.meta.dir, "..");
const runId = randomUUID();
const final = resolve(root, "artifacts", `rust-capture-perf-${runId}`);
const pending = `${final}.pending`;
const privateDirectory = resolve(pending, "private");
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
const start = performance.now();
const result: Result = {
  suite: "rust-capture-perf",
  version: 1,
  outcome: "blocked",
  runId,
  startedAt: new Date().toISOString(),
  vm: {
    hostname: hostname(),
    boot: command("/usr/sbin/sysctl", ["-n", "kern.boottime"]),
    bootSessionUuid: command("/usr/sbin/sysctl", [
      "-n",
      "kern.bootsessionuuid",
    ]).toLowerCase(),
    os: command("sw_vers", ["-productVersion"]),
    build: command("sw_vers", ["-buildVersion"]),
    arch: arch(),
    bun: Bun.version,
  },
  processAttribution: {
    mode: "migration_probe_embedded_engine",
    measuredProduct: "mcu-server",
    verifiedOnly: ["mcu-app", "mcu-substitution-guard"],
    resourceAPI: "proc_pid_rusage(RUSAGE_INFO_V4)",
    peakRss: "not measured",
    externalServices: "WindowServer/ScreenCaptureKit excluded",
    runnerPid: process.pid,
  },
  samples: [],
  errors: [],
};
const clients: Client[] = [];
const logs: ReturnType<typeof createWriteStream>[] = [];
const domains: string[] = [];
let fixture: BackgroundApp | undefined;
let plan: Plan | undefined;
let phase = "provenance";
const probe = resolve(privateDirectory, "process-probe");
const pixelProbe = resolve(privateDirectory, "pixel-probe");
const connections = new Map<
  Role,
  { client: Client; pid: number; executable: string; processStart: string }
>();
const directory = (role: Role) =>
  resolve(root, "build/rust-capture-perf", plan?.runId ?? "missing", role);

async function compile(
  source: string,
  output: string,
  frameworks: string[] = [],
) {
  const built = spawnSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      ...frameworks.flatMap((f) => ["-framework", f]),
      source,
      "-o",
      output,
    ],
    {
      cwd: root,
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 2 * 1024 * 1024,
    },
  );
  const compileLog = resolve(
    privateDirectory,
    `${basename(output)}.compile.log`,
  );
  await writeFile(
    compileLog,
    `${built.stdout ?? ""}${built.stderr ?? ""}${built.error ?? ""}`,
  );
  assert.equal(
    built.status,
    0,
    `${source} compilation failed; see ${compileLog}`,
  );
  signForTests(output);
}
function usage(pid: number): Usage {
  const row = JSON.parse(command(probe, [String(pid)])) as Usage;
  assert.equal(row.pid, pid);
  assert.match(row.processStart, /^[1-9][0-9]*$/);
  assert.ok(typeof row.executable === "string" && row.executable.length > 0);
  for (const name of [
    "residentBytes",
    "footprintBytes",
    "lifetimeMaxFootprintBytes",
    "packageIdleWakeups",
    "interruptWakeups",
    "userTimeNs",
    "systemTimeNs",
  ] as const)
    assert.ok(
      Number.isSafeInteger(row[name]) && row[name] >= 0,
      `invalid process ${name}`,
    );
  assert.ok(row.residentBytes > 0 && row.footprintBytes > 0);
  return row;
}
async function verifyInputs() {
  assert.ok(plan);
  assert.deepEqual(
    await sourceDigests(root),
    plan.harness.sources,
    "harness/fixture sources changed",
  );
  for (const role of roles) {
    assert.deepEqual(
      plan.builds[role].manifest.producer,
      plan.harness.sources["scripts/build.ts"],
      "build producer does not match comparison harness",
    );
    await verifyBuild(
      directory(role),
      plan.builds[role],
      plan.builds[role].source.commit,
    );
  }
  await verifyBuild(
    root,
    plan.builds.candidate,
    plan.builds.candidate.source.commit,
  );
}

try {
  const planPath = resolve(root, "build/rust-capture-perf/plan.json");
  plan = JSON.parse(await readFile(planPath, "utf8")) as Plan;
  result.plan = plan;
  result.planDigest = await digest(planPath);
  assert.equal(plan.suite, "rust-capture-perf");
  assert.match(
    plan.runId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assert.deepEqual(plan.protocol, protocol, "unexpected performance protocol");
  assert.ok(plan.target, "missing target VM boot binding");
  assert.match(plan.target.name, /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
  assert.match(
    plan.target.bootSessionUuid,
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
  );
  assert.equal(
    plan.target.bootSessionUuid,
    result.vm.bootSessionUuid,
    "staging plan targets another VM boot",
  );
  const age = Date.now() - Date.parse(plan.createdAt);
  assert.ok(
    Number.isFinite(age) && age >= 0 && age <= protocol.maxPlanAgeMs,
    "stale/future staging plan",
  );
  assert.notEqual(
    plan.builds.baseline.source.commit,
    plan.builds.candidate.source.commit,
  );
  assert.notEqual(
    plan.builds.baseline.products["mcu-server"].sha256,
    plan.builds.candidate.products["mcu-server"].sha256,
  );
  assert.equal(plan.harness.commit, plan.builds.candidate.source.commit);
  assert.equal(plan.harness.tree, plan.builds.candidate.source.tree);
  await verifyInputs();
  const claims = resolve(
    homedir(),
    "Library/Caches/macos-computer-use/capture-perf-consumed",
  );
  await mkdir(claims, { recursive: true, mode: 0o700 });
  // Deliberately outside checkout artifacts: vm-e2e's fresh cleanup cannot erase freshness proof.
  await writeFile(
    resolve(claims, `${plan.runId}.json`),
    JSON.stringify({
      runId,
      vm: result.vm,
      claimedAt: new Date().toISOString(),
      planDigest: result.planDigest,
    }),
    { flag: "wx", mode: 0o600 },
  );
  await atomicJson(resolve(pending, "inputs.json"), plan);
  phase = "native_setup";
  const userFront = frontmostApp();
  await compile("e2e/CapturePerfProbe.swift", probe);
  await compile("e2e/PixelProbe.swift", pixelProbe);
  const app = resolve(privateDirectory, "Capture Perf.app");
  const binary = resolve(app, "Contents/MacOS/fixture");
  const statePath = resolve(privateDirectory, "fixture.json");
  await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
  await compile("e2e/CapturePrivacyFixture.swift", binary, ["AppKit"]);
  const bundleId =
    "dev.novnski.macos-computer-use.fixture.perf.capture-granted";
  await writeFile(
    resolve(app, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Capture Performance Fixture</string><key>CFBundleExecutable</key><string>fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/></dict></plist>`,
  );
  signForTests(app);
  fixture = await launchInBackground(app, [statePath], async () =>
    existsSync(statePath)
      ? (JSON.parse(await readFile(statePath, "utf8")) as { pid: number }).pid
      : undefined,
  );
  await eventually(
    async () =>
      (
        JSON.parse(await readFile(statePath, "utf8")) as {
          compositorReady: boolean;
        }
      ).compositorReady === true,
    "native fixture did not become compositor-ready",
  );
  const state = JSON.parse(await readFile(statePath, "utf8")) as {
    pid: number;
    windowNumber: number;
  };
  assert.equal(state.pid, fixture.pid);
  assert.ok(Number.isInteger(state.windowNumber) && state.windowNumber > 0);
  result.fixture = {
    pid: fixture.pid,
    windowId: state.windowNumber,
    source: plan.harness.sources["e2e/CapturePrivacyFixture.swift"],
    product: await digest(binary),
  };
  result.processAttribution.runnerBefore = usage(process.pid);
  result.processAttribution.fixtureBefore = usage(fixture.pid);
  result.processAttribution.nativeHelpers = {
    processProbe: await digest(probe),
    pixelProbe: await digest(pixelProbe),
  };
  for (const role of roles) {
    const client = new Client({ name: "rust-capture-perf", version: "1" });
    clients.push(client);
    const domain = `dev.novnski.macos-computer-use.capture-perf.${runId}.${role}`;
    domains.push(domain);
    const transport = new StdioClientTransport({
      command: resolve(directory(role), "dist/mcu-server"),
      stderr: "pipe",
      env: migrationProbeEnvironment({
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] =>
              entry[1] !== undefined &&
              !entry[0].startsWith("MACOS_COMPUTER_USE_"),
          ),
        ),
        MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
        MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: domain,
        MACOS_COMPUTER_USE_TRACE_FILE: resolve(
          privateDirectory,
          `${role}.trace.jsonl`,
        ),
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
        MACOS_COMPUTER_USE_SUITE: "rust-capture-perf",
        MACOS_COMPUTER_USE_RUN_ID: runId,
      }),
    });
    const log = createWriteStream(
      resolve(privateDirectory, `${role}.stderr.log`),
    );
    logs.push(log);
    transport.stderr?.pipe(log);
    await client.connect(transport);
    assert.ok(transport.pid);
    const identity = usage(transport.pid);
    const executable = await realpath(
      resolve(directory(role), "dist/mcu-server"),
    );
    assert.equal(identity.executable, executable, "unexpected runtime process");
    connections.set(role, {
      client,
      pid: transport.pid,
      executable,
      processStart: identity.processStart,
    });
    result.processAttribution[role] = identity;
    await waitForNativeTarget(client, fixture.pid);
  }
  phase = "capture";
  let captureGeometry: unknown;
  for (let round = 0; round < protocol.rounds; round++) {
    const order = round === 0 ? roles : [...roles].reverse();
    for (
      let pair = 0;
      pair < protocol.warmupPairsPerRound + protocol.measuredPairsPerRound;
      pair++
    ) {
      for (const role of order) {
        assert.ok(
          performance.now() - start <= protocol.maxRunMs,
          "run freshness deadline exceeded",
        );
        const connection = connections.get(role);
        assert.ok(connection);
        const sample: Sample = {
          sequence: result.samples.length,
          role,
          round,
          pair,
          warmup: pair < protocol.warmupPairsPerRound,
          startedAt: new Date().toISOString(),
          startOffsetMs: performance.now() - start,
          load: loadavg(),
          ok: false,
        };
        result.samples.push(sample);
        try {
          sample.before = usage(connection.pid);
          assert.equal(sample.before.processStart, connection.processStart);
          assert.equal(sample.before.executable, connection.executable);
          const timed = performance.now();
          const response = await connection.client.callTool(
            {
              name: "mcu_rust_screenshot",
              arguments: { app: bundleId, window_id: state.windowNumber },
            },
            { timeout: 15_000 },
          );
          sample.wallMs = performance.now() - timed;
          sample.after = usage(connection.pid);
          assert.equal(sample.after.processStart, connection.processStart);
          assert.equal(sample.after.executable, connection.executable);
          const text =
            response.content.find((item) => item.type === "text")?.text ?? "";
          assert.equal(response.isError, false, text);
          const metadata = JSON.parse(text) as CaptureMetadata;
          assert.equal(metadata.app.pid, fixture.pid);
          assert.equal(metadata.windowId, state.windowNumber);
          assert.equal(metadata.captureEngine, "screen_capture_kit");
          assert.equal(metadata.redactions, 1);
          assert.equal(metadata.redactedRegions.length, 1);
          assert.ok(
            metadata.pixelWidth > 0 &&
              metadata.pixelHeight > 0 &&
              metadata.pixelsPerPoint > 0 &&
              metadata.displays.length > 0,
          );
          const geometry = {
            frame: metadata.frame,
            pixelWidth: metadata.pixelWidth,
            pixelHeight: metadata.pixelHeight,
            pixelsPerPoint: metadata.pixelsPerPoint,
            redactedRegions: metadata.redactedRegions,
            displays: metadata.displays.map((display) => ({
              displayId: display.displayId,
              frame: display.frame,
              scaleX: display.scaleX,
              scaleY: display.scaleY,
              rotationDegrees: display.rotationDegrees,
            })),
          };
          if (captureGeometry === undefined) captureGeometry = geometry;
          assert.deepEqual(
            geometry,
            captureGeometry,
            "capture geometry/privacy work changed between products or samples",
          );
          const image = response.content.find((item) => item.type === "image");
          assert.ok(
            image && image.type === "image" && image.mimeType === "image/png",
          );
          const png = Buffer.from(image.data, "base64");
          assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
          assert.equal(png.readUInt32BE(16), metadata.pixelWidth);
          assert.equal(png.readUInt32BE(20), metadata.pixelHeight);
          sample.textBytes = Buffer.byteLength(text);
          sample.nonImageReplyBytes = Buffer.byteLength(
            JSON.stringify({
              ...response,
              content: response.content.map((item) =>
                item.type === "image"
                  ? { type: item.type, mimeType: item.mimeType }
                  : item,
              ),
            }),
          );
          sample.pngBytes = png.length;
          sample.metadata = metadata;
          const evidenceName = `sample-${sample.sequence}-${role}-round-${round}`;
          const evidence = resolve(pending, evidenceName);
          await mkdir(evidence);
          await assertPrivateCapturePixels(
            pixelProbe,
            privateDirectory,
            evidence,
            metadata,
            png,
          );
          if (sample.sequence === 0) {
            const invalid = resolve(privateDirectory, "invalid-png-control");
            await mkdir(invalid);
            await assert.rejects(
              assertPrivateCapturePixels(
                pixelProbe,
                privateDirectory,
                invalid,
                metadata,
                png.subarray(0, 24),
              ),
              "native decoder must reject a truncated real capture after its header passes",
            );
            result.processAttribution.truncatedPngRejected = true;
          }
          sample.pixelEvidence = evidenceName;
          sample.ok = true;
        } catch (error) {
          sample.error = String(error).slice(0, 2_000);
          throw error;
        }
      }
    }
  }
  result.processAttribution.runnerAfter = usage(process.pid);
  result.processAttribution.fixtureAfter = usage(fixture.pid);
  assert.ok(
    performance.now() - start <= protocol.maxRunMs,
    "run freshness deadline exceeded",
  );
  assertUserFocusKept(userFront, "Rust capture performance");
  await verifyInputs();
  assert.deepEqual(
    await digest(resolve(root, "build/rust-capture-perf/plan.json")),
    result.planDigest,
    "staging plan changed during live run",
  );
  result.gate = evaluate(result.samples);
  result.outcome = result.gate.outcome;
  if (!result.gate.stable)
    result.errors.push(
      "baseline round p50 spread exceeds 5%; no performance verdict",
    );
  phase = "cleanup";
} catch (error) {
  const message = String(error).slice(0, 2_000);
  result.errors.push(`${phase}: ${message}`);
  result.outcome =
    phase === "provenance" ||
    phase === "native_setup" ||
    /permission|consent|required|not.authorized/i.test(message)
      ? "blocked"
      : "failed";
} finally {
  for (const client of clients) {
    try {
      await client.close();
    } catch (error) {
      result.errors.push(`client cleanup: ${String(error)}`);
      result.outcome = "failed";
    }
  }
  for (const log of logs) {
    log.end();
    await finished(log).catch((error) => {
      result.errors.push(`log cleanup: ${String(error)}`);
      result.outcome = "failed";
    });
  }
  if (fixture) {
    fixture.kill();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        fixture.exited,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("fixture did not exit within ten seconds")),
            10_000,
          );
        }),
      ]);
    } catch (error) {
      result.errors.push(`fixture cleanup: ${String(error)}`);
      result.outcome = "failed";
    } finally {
      clearTimeout(timer);
    }
  }
  for (const domain of domains)
    spawnSync("defaults", ["delete", domain], {
      stdio: "ignore",
      timeout: 3_000,
    });
  if (result.gate) {
    try {
      await verifyInputs();
      assert.deepEqual(
        await digest(resolve(root, "build/rust-capture-perf/plan.json")),
        result.planDigest,
        "staging plan changed before artifact publication",
      );
    } catch (error) {
      result.errors.push(`final provenance: ${String(error).slice(0, 2_000)}`);
      result.outcome = "failed";
    }
  }
  result.finishedAt = new Date().toISOString();
  await atomicJson(resolve(pending, "result.json"), result);
  await writeFile(resolve(pending, "report.md"), capturePerfReport(result), {
    flag: "wx",
  });
  await rename(pending, final);
}
console.log(
  JSON.stringify({
    outcome: result.outcome,
    artifact: final,
    runId,
    gate: result.gate?.checks,
    errors: result.errors,
  }),
);
if (result.outcome !== "passed") process.exitCode = 1;
