import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import {
  productLaunch,
  productRuntime,
} from "../scripts/product-entrypoints.js";

// macOS limits a Unix socket path to 104 bytes including its NUL (sockaddr_un.sun_path). A
// checkout's build/ folder inside a worktree is already too deep, so every suite takes its
// sockets from here (docs/FAILURE-CONTRACT.md, "E2E socket directories").
const limit = 103;
const longestName = "gateway/ipc.sock.lock";
let directory: string | undefined;

/**
 * A private (mkdtemp, mode 0700) directory for this run's sockets, created once per process
 * under $TMPDIR, or /tmp when $TMPDIR is too deep, and removed when the process exits. Never
 * the user's shared ~/Library/Caches/macos-computer-use.
 */
export function socketDir(): string {
  if (directory) return directory;
  for (const candidate of [tmpdir(), "/tmp"]) {
    const base = realpathSync(candidate);
    if (Buffer.byteLength(resolve(base, "mcu-XXXXXX", longestName)) > limit)
      continue;
    directory = mkdtempSync(resolve(base, "mcu-"));
    const created = directory;
    process.once("exit", () => {
      if (cleanupResult) return;
      const cleanup = cleanupSocketDirectory();
      if (cleanup.outcome === "failed") {
        process.stderr.write(
          `${JSON.stringify({
            outcome: cleanup.outcome,
            cleanup: "private engine stop was not confirmed",
            directory: created,
            pending: cleanup.pending.map(({ socket, reason }) => ({
              socket,
              reason,
            })),
            artifact: cleanup.artifact,
          })}\n`,
        );
        process.exitCode = 1;
      }
    });
    return directory;
  }
  throw new Error(
    `No temporary directory leaves room for a ${limit}-byte Unix socket path ($TMPDIR is ${tmpdir()}).`,
  );
}

/**
 * Every exit path, normal or not: a worker still serving a socket of this run's directory (the
 * suite failed before its own shutdown_if_idle) is ended. The directory is unique to this run, so
 * no other run's or the user's worker can match. Synchronous, for the exit handler.
 */
function endWorkers(created: string): number[] {
  const ended: number[] = [];
  let listing = "";
  try {
    listing = execFileSync("ps", ["-axo", "pid=,command="], {
      encoding: "utf8",
    });
  } catch {
    return ended;
  }
  for (const line of listing.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!match) continue;
    const [, pid, command] = match;
    if (
      !(
        command.includes("/Contents/MacOS/macos-computer-use-worker ") ||
        command.includes("/Contents/MacOS/mcu-server ")
      ) ||
      !command.includes(`--daemon ${created}/`)
    )
      continue;
    try {
      process.kill(Number(pid), "SIGTERM");
      ended.push(Number(pid));
    } catch {}
  }
  return ended;
}

/** A socket path in this run's directory; refuses a name that would not fit. */
export function socketPath(name = "w.sock"): string {
  const path = resolve(socketDir(), name);
  if (Buffer.byteLength(`${path}.lock`) > limit)
    throw new Error(`Socket path too long for macOS: ${path}`);
  return path;
}

/** A gateway directory the gateway creates itself (with its own private-mode check). */
export function gatewayDir(name = "gateway"): string {
  const path = resolve(socketDir(), name);
  if (Buffer.byteLength(resolve(path, "ipc.sock.lock")) > limit)
    throw new Error(`Gateway socket path too long for macOS: ${path}`);
  return path;
}

type Owner = { pid: number; instanceId: string };
type Status = Owner & {
  busy?: boolean;
  activeSessions?: number;
  stopping?: boolean;
};
type LifecycleReceipt = {
  exit: number | null;
  signal: string | null;
  error?: string;
  stdout: string;
  stderr: string;
};
type EngineCleanup = {
  socket: string;
  owner?: Owner;
  confirmation?: "stop_reply" | "observed_exit" | "endpoint_absent";
  reason?: string;
  status?: LifecycleReceipt;
  stop?: LifecycleReceipt;
  readback?: LifecycleReceipt;
  pidAbsent?: boolean;
};
type SocketCleanup = {
  outcome: "passed" | "failed";
  directory?: string;
  engines: EngineCleanup[];
  pending: EngineCleanup[];
  artifact?: string;
  cleanup?: string;
};
let cleanupResult: SocketCleanup | undefined;

function ownerFrom(value: unknown): Owner | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { pid, instanceId } = value as Partial<Owner>;
  return typeof pid === "number" &&
    Number.isInteger(pid) &&
    pid > 1 &&
    typeof instanceId === "string" &&
    instanceId.length > 0
    ? { pid, instanceId }
    : undefined;
}

function lifecycleCommand(
  selected: ReturnType<typeof productLaunch>,
  args: string[],
  timeout: number,
) {
  const result = spawnSync(
    selected.command,
    [...args, "--json", "--no-launch"],
    {
      env: selected.env,
      encoding: "utf8",
      timeout,
      maxBuffer: 32768,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let reply:
    | {
        ok?: boolean;
        data?: unknown;
        error?: { code?: string; message?: string };
      }
    | undefined;
  try {
    reply = JSON.parse(result.stdout || "null") ?? undefined;
  } catch {}
  const receipt: LifecycleReceipt = {
    exit: result.status,
    signal: result.signal,
    error: result.error?.message.slice(0, 1024),
    stdout: (result.stdout ?? "").slice(0, 4096),
    stderr: (result.stderr ?? "").slice(0, 4096),
  };
  return { reply, receipt };
}

function endpointAbsent(readback: ReturnType<typeof lifecycleCommand>) {
  return (
    readback.receipt.exit === 2 &&
    readback.reply?.error?.code === "engine_transport_failed" &&
    /no such file|connection refused/i.test(readback.reply.error.message ?? "")
  );
}

function pidAbsent(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** Read only after an uncertain stop. Never send another stop or a signal. */
function observeExit(
  selected: ReturnType<typeof productLaunch>,
  owner: Owner,
  row: EngineCleanup,
) {
  const deadline = Date.now() + 3000;
  do {
    const readback = lifecycleCommand(selected, ["status"], 1000);
    row.readback = readback.receipt;
    row.pidAbsent = pidAbsent(owner.pid);
    if (endpointAbsent(readback) && row.pidAbsent) {
      row.confirmation = "observed_exit";
      return;
    }
    const current = ownerFrom(readback.reply?.data);
    if (
      current &&
      (current.instanceId !== owner.instanceId || current.pid !== owner.pid)
    ) {
      row.reason = "A different engine owner was observed; left untouched";
      return;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  } while (Date.now() < deadline);
  row.reason = "Original PID exit and socket absence were not both confirmed";
}

/** Public instance-bound lifecycle control only; never launches a shared app. */
function stopPrivateEngines(
  directory: string,
  expected?: { socket: string; identity?: Record<string, unknown> },
): EngineCleanup[] {
  if (
    productRuntime() !== "rust" ||
    process.env.MACOS_COMPUTER_USE_E2E_VM !== "1"
  )
    return [];
  const sockets = new Set(
    (existsSync(directory) ? readdirSync(directory) : [])
      .filter((name) => name.endsWith(".engine"))
      .map((name) => resolve(directory, name)),
  );
  if (expected) {
    if (
      dirname(expected.socket) !== directory ||
      !expected.socket.endsWith(".engine")
    )
      return [
        {
          socket: expected.socket,
          reason: "Expected engine is outside the private socket directory",
        },
      ];
    sockets.add(expected.socket);
  }
  const engines: EngineCleanup[] = [];
  for (const socket of sockets) {
    const row: EngineCleanup = { socket };
    engines.push(row);
    const bound =
      expected?.socket === socket ? ownerFrom(expected.identity) : undefined;
    row.owner = bound;
    try {
      const control = socket.slice(0, -".engine".length);
      const selected = productLaunch(resolve(import.meta.dir, ".."), "cli", {
        ...process.env,
        MACOS_COMPUTER_USE_SOCKET_PATH: control,
        MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
      });
      const deadline = Date.now() + 5000;
      for (;;) {
        const readback = lifecycleCommand(selected, ["status"], 5000);
        row.status = readback.receipt;
        if (endpointAbsent(readback)) {
          if (row.owner) observeExit(selected, row.owner, row);
          else row.confirmation = "endpoint_absent";
          break;
        }
        const current = ownerFrom(readback.reply?.data);
        if (
          readback.receipt.exit !== 0 ||
          readback.reply?.ok !== true ||
          !current
        )
          throw new Error(
            "Private engine lifecycle status failed or omitted its owner",
          );
        if (
          row.owner &&
          (row.owner.instanceId !== current.instanceId ||
            row.owner.pid !== current.pid)
        )
          throw new Error(
            "Private engine owner changed before stop; left untouched",
          );
        row.owner = current;
        const status = readback.reply.data as Status;
        if (
          !status.busy &&
          !status.stopping &&
          (status.activeSessions ?? 0) === 0
        ) {
          const stopped = lifecycleCommand(
            selected,
            ["stop", "--expected-instance", current.instanceId],
            10000,
          );
          row.stop = stopped.receipt;
          if (
            stopped.receipt.exit === 0 &&
            stopped.reply?.ok === true &&
            (stopped.reply.data as { stopped?: boolean } | undefined)
              ?.stopped === true
          )
            row.confirmation = "stop_reply";
          else observeExit(selected, current, row);
          break;
        }
        if (Date.now() >= deadline)
          throw new Error(
            "Private engine remained busy while its disconnected clients drained",
          );
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      }
    } catch (error) {
      row.reason = error instanceof Error ? error.message : String(error);
    }
  }
  return engines;
}

/** Run normal cleanup once before reporting success. Exit fallback reuses this result. */
export function cleanupSocketDirectory(expected?: {
  socket: string;
  identity?: Record<string, unknown>;
}): SocketCleanup {
  if (cleanupResult) return cleanupResult;
  if (!directory) return { outcome: "passed", engines: [], pending: [] };
  const created = directory;
  const result: SocketCleanup = {
    outcome: "failed",
    directory: created,
    engines: [],
    pending: [],
  };
  // Cache before any mutation so a failed attempt cannot be replayed by the exit hook.
  cleanupResult = result;
  try {
    endWorkers(created);
    result.engines = stopPrivateEngines(created, expected);
    result.pending = result.engines.filter((row) => !row.confirmation);
    if (result.pending.length === 0) {
      rmSync(created, { recursive: true, force: true });
      result.outcome = "passed";
    }
  } catch (error) {
    result.pending.push({
      socket: created,
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  if (result.outcome === "failed") {
    result.cleanup = "private engine stop was not confirmed";
    const artifacts = resolve(import.meta.dir, "../artifacts");
    try {
      mkdirSync(artifacts, { recursive: true });
      result.artifact = resolve(
        artifacts,
        `socket-cleanup-${process.pid}.json`,
      );
      writeFileSync(result.artifact, JSON.stringify(result, null, 2), {
        mode: 0o600,
      });
    } catch (error) {
      result.pending.push({
        socket: created,
        reason: `Cleanup receipt: ${String(error)}`,
      });
    }
  }
  return result;
}
