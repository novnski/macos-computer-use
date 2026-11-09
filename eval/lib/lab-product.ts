// The dedicated benchmark guest's selected product and post-reset configuration.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { verifyLegacyGuest } from "./legacy-baseline.js";
import { type Build, guestProductFiles, type OwnerProbe } from "./product.js";
import type { Exec } from "./vm.js";

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const workerDomain = "dev.novnski.macos-computer-use.worker";
type GuestExec = (command: string, timeoutMs?: number) => Promise<Exec>;
type BrowserRow = {
  id?: string;
  browser?: string;
  installed?: boolean;
  action?: string;
  manifest?: string;
  ownedByThisCopy?: boolean;
};
type Registration = {
  ok?: boolean;
  extensionId?: string;
  extensionPath?: string;
  launcher?: string;
  launcherAction?: string;
  node?: string;
  results?: BrowserRow[];
};

function paths(root: string, build: Build) {
  assert.equal(
    root,
    "/Users/admin/mcu",
    "Unexpected benchmark product directory",
  );
  const legacy = build.runtime === "legacy-baseline";
  const app = `${root}/macOS Computer Use Worker.app`;
  return {
    legacy,
    app,
    cli: legacy
      ? `env MACOS_COMPUTER_USE_PACKAGE_ROOT=${quote(`${root}/legacy`)} node ${quote(`${root}/legacy/dist/cli.js`)}`
      : quote(`${app}/Contents/MacOS/mcu`),
    extension: legacy
      ? `${root}/legacy/dist/extension`
      : `${app}/Contents/Resources/mcp/extension`,
    foregroundFile: `${root}/foreground-policy.json`,
  };
}
export async function verifyGuestProduct(
  root: string,
  expected: Build,
  ssh: GuestExec,
) {
  const selected = paths(root, expected);
  if (selected.legacy) {
    await verifyLegacyGuest(root, expected, ssh);
    return;
  }
  const files = guestProductFiles(root);
  const checked = await ssh(
    [
      `/usr/bin/codesign --verify --deep --strict ${quote(selected.app)}`,
      ...files.map(
        (path) =>
          `test -f ${quote(path)} && /usr/bin/shasum -a 256 ${quote(path)}`,
      ),
    ].join(" && "),
    30000,
  );
  const hashes = checked.stdout
    .trim()
    .split("\n")
    .map((line) => line.split(/\s+/)[0]);
  assert.equal(
    checked.code,
    0,
    "Guest signed Rust package verification failed",
  );
  assert.deepEqual(
    hashes,
    [
      expected.serverTree,
      expected.workerBuildId,
      expected.cliBuildId,
      expected.manifestSha256,
    ],
    "Guest signed Rust product differs from the selected build",
  );
}

export async function configureGuestRuntime(
  root: string,
  build: Build,
  ssh: GuestExec,
) {
  const selected = paths(root, build);
  const policy = selected.legacy
    ? `defaults write ${workerDomain} ForegroundPolicy always`
    : `printf '%s\\n' '{"mode":"always","idleSeconds":30}' > ${quote(selected.foregroundFile)}`;
  const configured = await ssh(
    `${policy} && defaults write ${workerDomain} AutomationPrompt allow`,
  );
  assert.equal(configured.code, 0, "Guest benchmark policy setup failed");
  const registered = await ssh(
    `${selected.cli} install-browser --all --replace --json`,
    60000,
  );
  assert.equal(
    registered.code,
    0,
    `Selected native-host registration failed: ${registered.stderr.slice(-1000)}`,
  );
}

export async function verifyGuestConfiguration(
  root: string,
  build: Build,
  ssh: GuestExec,
) {
  const selected = paths(root, build);
  const [foreground, automation, nativeHost] = await Promise.all([
    ssh(
      selected.legacy
        ? `defaults read ${workerDomain} ForegroundPolicy`
        : `cat ${quote(selected.foregroundFile)}`,
    ),
    ssh(`defaults read ${workerDomain} AutomationPrompt`),
    // Both CLIs compare the actual stored browser manifests with the selected runtime. The
    // legacy dry-run also compares its current Node wrapper bytes with the desired wrapper.
    ssh(
      `${selected.cli} install-browser --all --replace --dry-run --json`,
      60000,
    ),
  ]);
  assert.equal(foreground.code, 0, "Missing guest foreground policy readback");
  const mode = selected.legacy
    ? foreground.stdout.trim()
    : JSON.parse(foreground.stdout).mode;
  assert.equal(
    mode,
    "always",
    "Guest foreground policy changed after reset or task setup",
  );
  assert.equal(automation.code, 0, "Missing guest AutomationPrompt readback");
  assert.equal(
    automation.stdout.trim(),
    "allow",
    "Guest AutomationPrompt changed after reset or task setup",
  );
  assert.equal(nativeHost.code, 0, "Native-host dry-run verification failed");
  const envelope = JSON.parse(nativeHost.stdout) as {
    ok?: boolean;
    data?: Registration;
  };
  assert.equal(envelope.ok, true);
  const registration = envelope.data;
  assert.ok(
    registration && registration.ok !== false,
    "No native-host registration readback",
  );
  assert.equal(registration.extensionPath, selected.extension);
  assert.match(registration.extensionId ?? "", /^[a-p]{32}$/);
  assert.ok(registration.launcher && isAbsolute(registration.launcher));
  if (selected.legacy) {
    assert.equal(
      registration.launcherAction,
      "unchanged",
      "Legacy Node wrapper differs from selected baseline",
    );
    assert.ok(build.guestNode, "Legacy Node identity was not verified");
    assert.equal(registration.node, build.guestNode.path);
  } else {
    assert.equal(
      registration.launcher,
      `${selected.app}/Contents/MacOS/mcu-browser-host`,
    );
  }
  const installed = (registration.results ?? []).filter(
    (row) => row.installed === true,
  );
  assert.ok(
    installed.some((row) => (row.id ?? row.browser) === "chrome"),
    "Benchmark Chrome registration is missing",
  );
  for (const row of installed) {
    assert.equal(
      row.action,
      "unchanged",
      `Native-host manifest changed: ${row.id ?? row.browser}`,
    );
    assert.ok(row.manifest && isAbsolute(row.manifest));
    if (!selected.legacy) assert.equal(row.ownedByThisCopy, true);
  }
  return {
    runtime: build.runtime,
    commit: build.commit,
    manifestSha256: build.manifestSha256,
    foregroundMode: "always",
    automationPrompt: "allow",
    nativeHost: {
      launcher: registration.launcher,
      extensionId: registration.extensionId,
      extensionPath: registration.extensionPath,
      installed: installed.map((row) => ({
        browser: row.id ?? row.browser,
        manifest: row.manifest,
        action: row.action,
      })),
      ...(selected.legacy ? { node: build.guestNode } : {}),
    },
  };
}
export type GuestConfiguration = Awaited<
  ReturnType<typeof verifyGuestConfiguration>
>;

const ownerProbeName = "benchmark-owner-probe";
const ownerProbeSource = "e2e/CapturePerfProbe.swift";
const digestPattern = /^[a-f0-9]{64}$/;
function guestDigest(path: string) {
  return `/usr/bin/shasum -a 256 ${quote(path)} | /usr/bin/awk '{print $1}'`;
}
function guardedProbe(root: string, probe: OwnerProbe) {
  assert.equal(root, "/Users/admin/mcu");
  assert.match(probe.sha256, digestPattern);
  const binary = `${root}/${ownerProbeName}`;
  return `test "$(${guestDigest(binary)})" = ${quote(probe.sha256)} && env MACOS_COMPUTER_USE_E2E_VM=1 ${quote(binary)}`;
}
async function probeSourceHash(checkout: string) {
  return createHash("sha256")
    .update(await readFile(resolve(checkout, ownerProbeSource)))
    .digest("hex");
}
export async function stageBenchmarkOwnerProbe(
  checkout: string,
  root: string,
  ssh: GuestExec,
  rsync: (from: string, to: string) => Promise<void>,
): Promise<OwnerProbe> {
  assert.equal(root, "/Users/admin/mcu");
  const sourceSha256 = await probeSourceHash(checkout);
  const source = `${root}/${ownerProbeName}.swift`;
  const binary = `${root}/${ownerProbeName}`;
  const temporary = `${binary}.partial`;
  await rsync(resolve(checkout, ownerProbeSource), source);
  const staged = await ssh(
    [
      `test "$(${guestDigest(source)})" = ${quote(sourceSha256)}`,
      "/usr/bin/xcode-select -p >/dev/null",
      `/usr/bin/xcrun swiftc -swift-version 5 -O -target arm64-apple-macos27.0 ${quote(source)} -o ${quote(temporary)}`,
      `/usr/bin/codesign --force --sign - ${quote(temporary)} >&2`,
      `/bin/mv -f ${quote(temporary)} ${quote(binary)}`,
      `/usr/bin/codesign --verify --strict ${quote(binary)}`,
      guestDigest(binary),
    ].join(" && "),
    120000,
  );
  assert.equal(
    staged.code,
    0,
    `Guest ownership helper staging failed: ${staged.stderr.slice(-1000)}`,
  );
  const sha256 = staged.stdout.trim();
  assert.match(sha256, digestPattern);
  return { sourceSha256, sha256 };
}
async function verifyBenchmarkOwnerProbe(
  checkout: string,
  root: string,
  probe: OwnerProbe | undefined,
  ssh: GuestExec,
) {
  assert.ok(probe, "Benchmark kernel ownership helper is not staged");
  assert.equal(
    probe.sourceSha256,
    await probeSourceHash(checkout),
    "Benchmark ownership source changed",
  );
  assert.match(probe.sha256, digestPattern);
  const checked = await ssh(
    `test "$(${guestDigest(`${root}/${ownerProbeName}`)})" = ${quote(probe.sha256)} && ${guestDigest(`${root}/${ownerProbeName}.swift`)}`,
    3000,
  );
  assert.equal(
    checked.code,
    0,
    "Benchmark ownership helper changed or is unavailable",
  );
  assert.equal(
    checked.stdout.trim(),
    probe.sourceSha256,
    "Staged ownership helper source changed",
  );
  return probe;
}

type KernelOwner = {
  pid: number;
  executable: string;
  startSeconds: string;
  startMicros: string;
  role: "worker" | "mcp";
};
type KernelSnapshot = {
  owned: KernelOwner[];
  ambiguous: { pid: number; reason: string }[];
};
async function readOwners(ssh: GuestExec, command: string, timeoutMs: number) {
  const result = await ssh(command, timeoutMs);
  assert.equal(result.code, 0, "Cannot verify selected guest kernel owners");
  const snapshot = JSON.parse(result.stdout) as KernelSnapshot;
  assert.ok(Array.isArray(snapshot.owned) && Array.isArray(snapshot.ambiguous));
  const ids = [...snapshot.owned, ...snapshot.ambiguous].map((row) => row.pid);
  assert.ok(
    ids.every((pid) => Number.isSafeInteger(pid) && pid > 1) &&
      new Set(ids).size === ids.length,
  );
  for (const owner of snapshot.owned) {
    assert.ok(
      isAbsolute(owner.executable) &&
        (owner.role === "worker" || owner.role === "mcp"),
    );
    assert.match(owner.startSeconds, /^[0-9]+$/);
    assert.match(owner.startMicros, /^[0-9]+$/);
  }
  for (const candidate of snapshot.ambiguous) assert.ok(candidate.reason);
  return snapshot;
}
function ownerScope(build: Build) {
  const node =
    build.runtime === "legacy-baseline" ? build.guestNode?.path : "-";
  assert.ok(node, "Selected legacy interpreter identity unavailable");
  return `${quote(build.runtime)} ${quote(node)}`;
}
export async function verifyStagedBenchmarkProduct(
  checkout: string,
  root: string,
  build: Build,
  probe: OwnerProbe | undefined,
  ssh: GuestExec,
) {
  await verifyGuestProduct(root, build, ssh);
  const verified = await verifyBenchmarkOwnerProbe(checkout, root, probe, ssh);
  const snapshot = await readOwners(
    ssh,
    `${guardedProbe(root, verified)} --benchmark-owners ${ownerScope(build)}`,
    3000,
  );
  assert.deepEqual(
    snapshot.ambiguous,
    [],
    "Ambiguous guest ownership before model setup",
  );
  return verified;
}
export async function verifyLiveBenchmarkOwners(
  root: string,
  build: Build,
  ssh: GuestExec,
) {
  const probe = build.ownerProbe;
  assert.ok(probe, "Benchmark kernel ownership helper is not staged");
  const live = await readOwners(
    ssh,
    `${guardedProbe(root, probe)} --benchmark-owners ${ownerScope(build)}`,
    3000,
  );
  assert.deepEqual(
    live.ambiguous,
    [],
    "Ambiguous guest ownership during readiness",
  );
  assert.ok(
    live.owned.some((owner) => owner.role === "worker") &&
      live.owned.some((owner) => owner.role === "mcp"),
    "Readiness did not prove both live selected product owners",
  );
  console.log(
    JSON.stringify({
      event: "benchmark_kernel_live_owners",
      runtime: build.runtime,
      probe,
      ...live,
    }),
  );
}
async function teardownGuestRuntime(
  root: string,
  build: Build,
  probe: OwnerProbe,
  ssh: GuestExec,
) {
  const launcher = guardedProbe(root, probe);
  const scope = ownerScope(build);
  const command = `${launcher} --benchmark-owners ${scope}`;
  const before = await readOwners(ssh, command, 3000);
  assert.deepEqual(
    before.ambiguous,
    [],
    "Ambiguous guest owners before teardown",
  );
  let signalExit: number | undefined;
  let signalFailure: string | undefined;
  if (before.owned.length) {
    const attempts = before.owned.map(
      ({ pid, executable, startSeconds, startMicros, role }) => {
        const witness = quote(
          `${pid}\t${startSeconds}\t${startMicros}\t${executable}\t${role}`,
        );
        return `current=$(${launcher} --benchmark-owner ${scope} ${pid})\nmcu_owner_status=$?\nif [ "$mcu_owner_status" = 0 ] && [ "$current" = ${witness} ]; then /bin/kill -TERM ${pid} || mcu_teardown_failed=1; elif [ "$mcu_owner_status" != 0 ] && [ "$mcu_owner_status" != 3 ]; then mcu_teardown_failed=1; fi`;
      },
    );
    try {
      const result = await ssh(
        [
          "mcu_teardown_failed=0",
          ...attempts,
          'exit "$mcu_teardown_failed"',
        ].join("\n"),
        5000,
      );
      signalExit = result.code;
    } catch (error) {
      signalFailure = String(error);
    }
  }
  // No signal is sent from the bounded post-attempt readback loop.
  const deadline = performance.now() + 8000;
  let remaining: KernelSnapshot;
  do {
    remaining = await readOwners(
      ssh,
      command,
      Math.max(1, Math.min(2000, Math.floor(deadline - performance.now()))),
    );
    if (
      (!remaining.owned.length && !remaining.ambiguous.length) ||
      performance.now() >= deadline
    )
      break;
    await Bun.sleep(100);
  } while (performance.now() < deadline);
  const readback = {
    probe,
    before,
    remaining,
    signalExit: signalExit ?? null,
    signalFailure,
  };
  if (
    remaining.owned.length ||
    remaining.ambiguous.length ||
    signalFailure ||
    (signalExit !== undefined && signalExit !== 0)
  ) {
    throw new Error(
      `Selected benchmark kernel teardown failed: ${JSON.stringify(readback)}`,
    );
  }
  return readback;
}

export function benchmarkTeardown(
  root: string,
  build: Build,
  probe: OwnerProbe,
  ssh: GuestExec,
  episode: string,
) {
  return async () => {
    const readback = await teardownGuestRuntime(root, build, probe, ssh);
    console.log(
      JSON.stringify({
        event: "benchmark_runtime_teardown",
        episode,
        runtime: build.runtime,
        ...readback,
      }),
    );
    if (build.runtime === "legacy-baseline")
      await verifyGuestProduct(root, build, ssh);
  };
}
