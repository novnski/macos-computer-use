// Passive E2E census and same-process raw read for a coordinated VM run. No input or activation.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { engineInventoryProbe } from "./inventory-engine-wire.js";
import { appBinary, privateEngineEnvironment } from "./rust-environment.js";

type CensusRow = {
  pid?: number;
  possiblePublicCandidate?: boolean;
  wouldEnterCurrentInventory?: number;
  directAppkit?: {
    present?: boolean;
    policy?: number;
    terminated?: boolean;
    recognizedSystemUi?: boolean;
    hasBundleId?: number;
    hasBundlePath?: number;
  };
  bsd?: { errno?: number | null };
  killZero?: { errno?: number | null };
  shortBsd?: { effectiveUid?: number | null };
};
type CensusScan = {
  outcome?: string;
  observerEffectiveUid?: number;
  durationNs?: number;
  failureRowsDropped?: number;
  counts?: Record<string, number | null>;
  workspaceFailures?: CensusRow[];
  censusCandidateFailures?: CensusRow[];
  censusOtherFailures?: CensusRow[];
};
const EPERM = 1;
const ESRCH = 3;

// The inventory may skip an unreadable process only as another user's background process
// (InventoryLivePath::Filtered). Any other row it could enter has to fail the list closed.
function filteredContractViolations(row: CensusRow, observerUid?: number) {
  const reasons: string[] = [];
  const owner = row.shortBsd?.effectiveUid;
  if (row.bsd?.errno !== EPERM) reasons.push("birth_read_not_eperm");
  if (row.killZero?.errno !== EPERM) reasons.push("kill_zero_not_eperm");
  if (typeof owner !== "number" || owner === observerUid)
    reasons.push("owner_not_another_user");
  if (row.possiblePublicCandidate) reasons.push("public_candidate");
  if (!row.directAppkit?.present) reasons.push("no_direct_appkit_record");
  if (row.directAppkit?.policy !== 2) reasons.push("not_background_policy");
  if (row.directAppkit?.terminated) reasons.push("terminated");
  if (row.directAppkit?.recognizedSystemUi)
    reasons.push("recognized_system_ui");
  return reasons;
}

// Names why the census binary reported incomplete. It explains the result and changes no verdict.
function incompleteCauses(scan: CensusScan) {
  const counts = scan.counts ?? {};
  const causes: string[] = [];
  if (scan.failureRowsDropped)
    causes.push(`diagnostic_rows_dropped:${scan.failureRowsDropped}`);
  for (const key of [
    "appkitLookupExceptions",
    "appkitScalarExceptions",
    "topLevelAppkitException",
  ])
    if (counts[key]) causes.push(`${key}:${counts[key]}`);
  if (counts.procListErrno != null)
    causes.push(`proc_list_errno:${counts.procListErrno}`);
  if (!counts.workspaceSnapshotCount) causes.push("workspace_snapshot_empty");
  if ((scan.durationNs ?? 0) >= 10_000_000_000) causes.push("deadline_reached");
  return causes;
}

// IDs, uids and errno values only. Every process the census could not read is accounted for here.
function identityEvidence(scan: CensusScan) {
  const other = scan.censusOtherFailures ?? [];
  const rows = [
    ...(scan.workspaceFailures ?? []),
    ...(scan.censusCandidateFailures ?? []),
    ...other,
  ];
  const decisive = rows.filter(
    (row) => row.wouldEnterCurrentInventory || row.possiblePublicCandidate,
  );
  const live = decisive.filter((row) => row.killZero?.errno !== ESRCH);
  const judged = live.map((row) => ({
    row,
    reasons: filteredContractViolations(row, scan.observerEffectiveUid),
  }));
  const otherRowsByOwner: Record<string, number> = {};
  for (const row of other) {
    const key = `uid=${row.shortBsd?.effectiveUid ?? "unknown"} birthErrno=${row.bsd?.errno ?? "none"} killErrno=${row.killZero?.errno ?? "none"}`;
    otherRowsByOwner[key] = (otherRowsByOwner[key] ?? 0) + 1;
  }
  return {
    observerEffectiveUid: scan.observerEffectiveUid ?? null,
    filteredBackground: judged
      .filter((entry) => entry.reasons.length === 0)
      .map(({ row }) => ({
        pid: row.pid,
        effectiveUid: row.shortBsd?.effectiveUid,
        policy: row.directAppkit?.policy,
        hasBundleId: row.directAppkit?.hasBundleId,
        hasBundlePath: row.directAppkit?.hasBundlePath,
      })),
    violations: judged
      .filter((entry) => entry.reasons.length > 0)
      .map(({ row, reasons }) => ({ pid: row.pid, reasons })),
    exitedDuringScan: decisive.length - live.length,
    otherRowsByOwner,
    incompleteCauses: incompleteCauses(scan),
  };
}

const root = resolve(import.meta.dir, "..");
const vm = process.env.MACOS_COMPUTER_USE_E2E_VM;
const hypervisor = spawnSync(
  "/usr/sbin/sysctl",
  ["-n", "kern.hv_vmm_present"],
  {
    encoding: "utf8",
    timeout: 5_000,
  },
);
if (vm !== "1" || hypervisor.status !== 0 || hypervisor.stdout.trim() !== "1") {
  throw new Error("inventory identity census requires the verified VM");
}
const artifact = resolve(
  root,
  `artifacts/inventory-identity-census-${Date.now()}`,
);
const privateDir = resolve(artifact, "private");
await mkdir(privateDir, { recursive: true, mode: 0o700 });
const binary = resolve(artifact, "inventory-identity-census");
const failures: string[] = [];
const compile = spawnSync(
  "xcrun",
  [
    "clang",
    "-fobjc-arc",
    "-framework",
    "AppKit",
    "-framework",
    "Foundation",
    "e2e/InventoryIdentityCensus.m",
    "-o",
    binary,
  ],
  {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 256_000,
  },
);
await writeFile(
  resolve(artifact, "compile.log"),
  `${compile.stdout ?? ""}${compile.stderr ?? ""}`.slice(0, 30_000),
);
let scan: unknown = null;
let identityContract: ReturnType<typeof identityEvidence> | null = null;
let runStatus: number | null = null;
let censusStderrBytes = 0;
if (compile.error || compile.status !== 0) {
  failures.push(`compile_failed: ${String(compile.error ?? compile.status)}`);
} else {
  const run = spawnSync(binary, [], {
    cwd: root,
    encoding: "utf8",
    timeout: 20_000,
    maxBuffer: 1_000_000,
  });
  runStatus = run.status;
  try {
    const parsed = JSON.parse(run.stdout) as CensusScan | null;
    if (!parsed || !["complete", "incomplete"].includes(parsed.outcome ?? ""))
      throw new Error("invalid census shape");
    identityContract = identityEvidence(parsed);
    // The owner histogram above covers every row; the artifact keeps a bounded sample of them.
    const other = parsed.censusOtherFailures ?? [];
    scan = {
      ...parsed,
      censusOtherFailures: other.slice(0, 16),
      censusOtherFailuresTotal: other.length,
    };
    if (identityContract.violations.length)
      failures.push("unreadable_row_outside_filtered_contract");
  } catch {
    failures.push(
      `invalid_or_missing_census_output: ${String(run.error ?? run.status)}`,
    );
  }
  if (run.error) failures.push(`census_process_failed: ${String(run.error)}`);
  if (!run.error && run.status !== 0) failures.push("census_incomplete");
  censusStderrBytes = Buffer.byteLength(run.stderr ?? "");
}

// An isolated instance of the actual signed worker executes one raw, private-VM inventory read.
// The selector uses its spawned PID and signed bundle plist ID; its session owner is the kernel peer.
const ready = resolve(privateDir, "ready");
const stop = resolve(privateDir, "stop");
let workerPid: number | undefined;
let workerExit: number | null = null;
let workerSignal: string | null = null;
let workerError: string | undefined;
let stderrBytes = 0;
let stderrPrefix = "";
let socketDirectory: string | undefined;
let socketBytes: number | null = null;
let socketLockBytes: number | null = null;
let socketCleanupConfirmed = true;
let socketDirectoryRetained = false;
let workerReady = false;
function stderrCategory(text: string): string {
  const categories: [string, string][] = [
    [
      "Private engine socket must be a bounded absolute custom path",
      "private_socket_path_invalid",
    ],
    [
      "Private engine socket directory must be real, owned and private",
      "private_socket_directory_invalid",
    ],
    [
      "Private engine instances require the explicit VM test guards",
      "private_vm_guard_refused",
    ],
    [
      "Headless private engines require the explicit preview guard",
      "preview_guard_refused",
    ],
    ["Startup admission refused", "startup_admission_refused"],
    ["Engine host failed", "engine_host_start_failed"],
    ["Startup receipt failed", "startup_receipt_failed"],
  ];
  return (
    categories.find(([fragment]) => text.includes(fragment))?.[1] ??
    (stderrBytes ? "unclassified" : "empty")
  );
}
let sameProcess: unknown = null;
const previousSocket = process.env.MACOS_COMPUTER_USE_ENGINE_SOCKET;
try {
  const executable = appBinary(root);
  const plist = resolve(dirname(executable), "..", "Info.plist");
  const bundleId = execFileSync(
    "/usr/bin/plutil",
    ["-extract", "CFBundleIdentifier", "raw", "-o", "-", plist],
    {
      encoding: "utf8",
      timeout: 5_000,
    },
  ).trim();
  if (!bundleId || bundleId.length > 512)
    throw new Error("worker bundle identifier unavailable");
  // A uniquely owned short parent avoids the private-engine 100-byte AF_UNIX path limit.
  // Unlike the generic socketDir exit hook, this preserves the directory if stop is unconfirmed.
  socketDirectory = await mkdtemp(
    resolve(await realpath("/tmp"), "mcu-census-"),
  );
  await chmod(socketDirectory, 0o700);
  const socket = resolve(socketDirectory, "i.sock");
  socketBytes = Buffer.byteLength(socket);
  socketLockBytes = Buffer.byteLength(`${socket}.lock`);
  if (socketBytes > 100 || socketLockBytes > 103)
    throw new Error("private diagnostic socket path exceeds its byte limit");
  const host = spawn(executable, ["--engine-host"], {
    cwd: root,
    env: privateEngineEnvironment(
      root,
      {
        ...process.env,
        MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
        MACOS_COMPUTER_USE_READY_FILE: ready,
        MACOS_COMPUTER_USE_STOP_FILE: stop,
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
        MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
        MACOS_COMPUTER_USE_EXIT_AFTER_MS: "30000",
      },
      "engine-host",
    ),
    stdio: ["ignore", "ignore", "pipe"],
  });
  workerPid = host.pid;
  socketCleanupConfirmed = false;
  let exited = false;
  const finished = new Promise<void>((done) => {
    host.once("exit", (code, signal) => {
      workerExit = code;
      workerSignal = signal;
      exited = true;
      socketCleanupConfirmed = true;
    });
    // close follows stderr drain; do not mistake exit notification for complete diagnostics.
    host.once("close", (code, signal) => {
      workerExit = code;
      workerSignal = signal;
      if (host.pid === undefined) {
        exited = true;
        socketCleanupConfirmed = true;
      }
      done();
    });
    host.once("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      workerError = code ? `${error.name}:${code}` : error.name;
      if (host.pid === undefined) {
        exited = true;
        socketCleanupConfirmed = true;
      }
    });
  });
  host.stderr?.on("data", (chunk) => {
    stderrBytes += Buffer.byteLength(chunk);
    if (stderrPrefix.length < 4_096)
      stderrPrefix = `${stderrPrefix}${String(chunk)}`.slice(0, 4_096);
  });
  try {
    const until = Date.now() + 10_000;
    while (
      !(existsSync(ready) && existsSync(socket)) &&
      !exited &&
      Date.now() < until
    )
      await Bun.sleep(50);
    if (!workerPid || exited || !existsSync(ready) || !existsSync(socket))
      throw new Error("private engine did not become ready");
    workerReady = true;
    process.env.MACOS_COMPUTER_USE_ENGINE_SOCKET = socket;
    const reply = await engineInventoryProbe(workerPid, bundleId);
    const error = reply.error as
      | { code?: string; details?: { diagnostic?: unknown } }
      | undefined;
    sameProcess = {
      workerPid,
      processMode: "engine_host",
      ok: reply.ok,
      errorCode: error?.code ?? null,
      diagnostic: error?.details?.diagnostic ?? null,
      sessionLifecycle: reply.sessionLifecycle ?? null,
    };
    if (!reply.ok && !error?.details?.diagnostic)
      failures.push("worker_error_without_identity_diagnostic");
  } finally {
    // One graceful stop request; an uncertain exit is reported and never replayed.
    if (!exited) {
      try {
        await writeFile(stop, "stop\n");
      } catch (error) {
        failures.push(
          `private_engine_stop_file_failed: ${String(error).slice(0, 500)}`,
        );
      }
    }
    await Promise.race([finished, Bun.sleep(5_000)]);
    if (!exited) failures.push("private_engine_stop_unconfirmed");
  }
} catch (error) {
  failures.push(`same_process_probe_failed: ${String(error).slice(0, 1_000)}`);
} finally {
  if (previousSocket === undefined)
    delete process.env.MACOS_COMPUTER_USE_ENGINE_SOCKET;
  else process.env.MACOS_COMPUTER_USE_ENGINE_SOCKET = previousSocket;
  if (socketDirectory) {
    if (socketCleanupConfirmed) {
      try {
        await rm(socketDirectory, { recursive: true, force: true });
        try {
          await lstat(socketDirectory);
          socketDirectoryRetained = true;
          failures.push("private_socket_directory_still_exists");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            socketDirectoryRetained = true;
            failures.push(
              `private_socket_cleanup_failed: ${String(error).slice(0, 500)}`,
            );
          }
        }
      } catch (error) {
        socketDirectoryRetained = true;
        failures.push(
          `private_socket_cleanup_failed: ${String(error).slice(0, 500)}`,
        );
      }
    } else {
      socketDirectoryRetained = true;
      failures.push("private_socket_directory_retained_stop_unconfirmed");
    }
  }
}
const outcome = failures.length ? "incomplete" : "evidence_collected";
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome,
      failures,
      compileStatus: compile.status,
      runStatus,
      censusStderrBytes,
      identityContract,
      scan,
      sameProcess,
      worker: {
        pid: workerPid ?? null,
        exitCode: workerExit,
        signal: workerSignal,
        ready: workerReady,
        socketBytes,
        socketLockBytes,
        socketDirectoryRetained,
        retainedSocketDirectory: socketDirectoryRetained
          ? (socketDirectory ?? null)
          : null,
        error: workerError ?? null,
        stderrBytes,
        stderrTruncated: stderrBytes > 4_096,
        stderrCategory: stderrCategory(stderrPrefix),
      },
    },
    null,
    2,
  )}\n`,
  { mode: 0o600 },
);
console.log(`inventory identity census ${outcome}: ${artifact}`);
if (failures.length) process.exitCode = 1;
