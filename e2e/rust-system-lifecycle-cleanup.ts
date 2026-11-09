// Test-side VM cleanup of exact native fixture executables; imports perform no effects.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { frontmostApp } from "./focus-guard.js";
import { signForTests } from "./sign.js";

type Report = {
  ok: boolean;
  recognizedShapes: { runPrefix: string; binarySuffix: string }[];
  candidates: {
    pid: number;
    path: string;
    startSeconds: number;
    startMicros: number;
    uid: number;
    device: number;
    inode: string;
  }[];
  actions: { pid: number; action: string }[];
  errors: string[];
};
export async function fixtureCleanupSession(
  root: string,
  privateDirectory: string,
  defaultScope: string,
) {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1");
  assert.equal(
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
      encoding: "utf8",
    }).trim(),
    "1",
  );
  const helper = resolve(privateDirectory, "fixture-cleanup");
  const path = resolve(privateDirectory, "fixture-cleanup.json");
  const records: object[] = [];
  async function save() {
    await writeFile(`${path}.tmp`, JSON.stringify({ records }, null, 2), {
      mode: 0o600,
    });
    await rename(`${path}.tmp`, path);
  }
  try {
    execFileSync(
      "xcrun",
      [
        "swiftc",
        "-swift-version",
        "5",
        "e2e/RustSystemLifecycleCleanup.swift",
        "-o",
        helper,
      ],
      { cwd: root, stdio: "pipe", timeout: 30_000 },
    );
    signForTests(helper);
  } catch (error) {
    records.push({ phase: "compile-cleanup", error: String(error) });
    await save();
    throw error;
  }
  async function run(phase: string, scope = defaultScope): Promise<Report> {
    let stdout = "";
    let report: Report | undefined;
    let failure: unknown;
    try {
      stdout = execFileSync(helper, [root, scope], {
        encoding: "utf8",
        timeout: 45_000,
        maxBuffer: 1024 * 1024,
      });
      report = JSON.parse(stdout) as Report;
      assert.equal(report.ok, true, stdout);
      return report;
    } catch (error) {
      failure = error;
      const output = (error as { stdout?: Buffer | string }).stdout;
      if (output) {
        stdout = String(output);
        try {
          report = JSON.parse(stdout) as Report;
        } catch {}
      }
      throw error;
    } finally {
      records.push({
        phase,
        scope,
        observedAt: new Date().toISOString(),
        report,
        raw: report ? undefined : stdout,
        error: failure === undefined ? null : String(failure),
      });
      await save();
    }
  }
  return {
    run,
    async record(value: object) {
      records.push(value);
      await save();
    },
  };
}

export async function fixtureCleanup(root: string, artifact: string) {
  const privateDirectory = resolve(artifact, "private");
  const session = await fixtureCleanupSession(root, privateDirectory, artifact);
  const { run } = session;
  const runnerReport = process.env.MACOS_COMPUTER_USE_LIFECYCLE_PREFRESH_REPORT;
  if (runnerReport) {
    assert.match(
      runnerReport,
      /^\/Volumes\/My Shared Files\/out\/[0-9T-]+Z\/lifecycle-pre-fresh\.json$/,
    );
    const report = JSON.parse(await readFile(runnerReport, "utf8"));
    assert.equal(report.ok, true);
    assert.equal(report.phase, "before-artifact-deletion");
    assert.equal(report.root, root);
    await writeFile(
      resolve(privateDirectory, "runner-pre-fresh.json"),
      JSON.stringify(report, null, 2),
      { mode: 0o600 },
    );
    await session.record({
      phase: "official-runner-ordering",
      report: "runner-pre-fresh.json",
      recoveredBeforeArtifactDeletion: true,
    });
  } else {
    await session.record({
      phase: "official-runner-ordering",
      evidence: "unproven: direct suite invocation has no pre-fresh report",
    });
  }
  await run("recover-earlier-runs", "all");
  async function probe(bundlePath: string, fixturePath: string) {
    // A failed launch can leave an instance without a PID receipt. First prove
    // this exact scope is recognized and empty so setup-failure cleanup owns it.
    const preflight = await run("orphan-probe-preflight", artifact);
    assert.deepEqual(preflight.candidates, []);
    assert.deepEqual(preflight.actions, []);
    const executable = resolve(
      bundlePath,
      "Contents/MacOS/rust-system-lifecycle-fixture",
    );
    assert.ok(
      preflight.recognizedShapes.some(
        (shape) =>
          basename(artifact).startsWith(shape.runPrefix) &&
          executable === `${artifact}${shape.binarySuffix}`,
      ),
      "probe executable matches the exact recognized run shape",
    );
    const metadata = await lstat(executable);
    assert.ok(metadata.isFile() && metadata.uid === process.getuid?.());
    assert.equal(await realpath(executable), executable);
    const before = frontmostApp();
    // Simulate a lost caller: launch the real fixture without retaining a child/PID handle.
    execFileSync("open", ["-g", "-n", bundlePath], { timeout: 10_000 });
    let state: { pid: number } | undefined;
    const deadline = performance.now() + 8_000;
    while (performance.now() < deadline) {
      state = await readFile(fixturePath, "utf8")
        .then((value) => JSON.parse(value) as { pid: number })
        .catch(() => undefined);
      if (state?.pid) break;
      await Bun.sleep(10);
    }
    assert(
      state?.pid,
      "native fixture published the orphan-style probe receipt",
    );
    const first = await run("orphan-probe-reap");
    assert.deepEqual(first.recognizedShapes, [
      {
        runPrefix: "rust-system-lifecycle-",
        binarySuffix:
          "/Rust System Lifecycle Fixture.app/Contents/MacOS/rust-system-lifecycle-fixture",
      },
      {
        runPrefix: "rust-native-compatibility-",
        binarySuffix:
          "/Rust System Lifecycle Fixture.app/Contents/MacOS/rust-system-lifecycle-fixture",
      },
      {
        runPrefix: "cli-enrollment-",
        binarySuffix:
          "/Rust System Lifecycle Fixture.app/Contents/MacOS/rust-system-lifecycle-fixture",
      },
      {
        runPrefix: "rust-publication-authority-",
        binarySuffix:
          "/Rust System Lifecycle Fixture.app/Contents/MacOS/rust-system-lifecycle-fixture",
      },
      {
        runPrefix: "rust-menus-",
        binarySuffix:
          "/AX Actions Fixture.app/Contents/MacOS/ax-actions-fixture",
      },
      ...[
        "rust-capture-artifacts-",
        "rust-capture-artifacts-followthrough-",
        "rust-cli-capture-artifacts-",
      ].map((runPrefix) => ({
        runPrefix,
        binarySuffix:
          "/Rust System Lifecycle Fixture.app/Contents/MacOS/rust-system-lifecycle-fixture",
      })),
    ]);
    assert(
      first.candidates.some((candidate) => candidate.pid === state.pid),
      "exact kernel path discovers the unassigned fixture",
    );
    assert(
      first.actions.some(
        (action) =>
          action.pid === state.pid &&
          action.action === "original-instance-exited",
      ),
    );
    const second = await run("orphan-probe-idempotent");
    assert.deepEqual(second.candidates, []);
    const after = frontmostApp();
    assert.equal(
      after.pid,
      before.pid,
      "background recovery probe preserved foreground",
    );
    await rename(
      fixturePath,
      resolve(privateDirectory, "fixture-repeatability-state.json"),
    );
    await session.record({
      phase: "repeatability-probe",
      pid: state.pid,
      before,
      after,
      exactProcessReaped: true,
      secondSweepEmpty: true,
    });
  }
  return { run, probe };
}
