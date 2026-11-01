import { execFileSync } from "node:child_process";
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
import { resolve } from "node:path";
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
      endWorkers(created);
      const pending = stopPrivateEngines(created);
      if (pending.length === 0)
        rmSync(created, { recursive: true, force: true });
      else {
        const artifacts = resolve(import.meta.dir, "../artifacts");
        mkdirSync(artifacts, { recursive: true });
        const artifact = resolve(
          artifacts,
          `socket-cleanup-${process.pid}.json`,
        );
        const report = {
          outcome: "failed",
          cleanup: "private engine stop was not confirmed",
          directory: created,
          pending,
          artifact,
        };
        writeFileSync(artifact, JSON.stringify(report, null, 2), {
          mode: 0o600,
        });
        process.stderr.write(`${JSON.stringify(report)}\n`);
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

/** Public instance-bound lifecycle control only; never launches or force-kills a shared app. */
function stopPrivateEngines(
  directory: string,
): { socket: string; reason: string }[] {
  if (
    productRuntime() !== "rust" ||
    process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
    !existsSync(directory)
  )
    return [];
  const pending: { socket: string; reason: string }[] = [];
  for (const name of readdirSync(directory).filter((name) =>
    name.endsWith(".engine"),
  )) {
    const socket = resolve(directory, name);
    const control = socket.slice(0, -".engine".length);
    try {
      const selected = productLaunch(resolve(import.meta.dir, ".."), "cli", {
        ...process.env,
        MACOS_COMPUTER_USE_SOCKET_PATH: control,
        MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
      });
      let status:
        | {
            instanceId?: string;
            busy?: boolean;
            activeSessions?: number;
            stopping?: boolean;
          }
        | undefined;
      const deadline = Date.now() + 5000;
      for (;;) {
        try {
          const output = execFileSync(
            selected.command,
            ["status", "--json", "--no-launch"],
            {
              env: selected.env,
              encoding: "utf8",
              timeout: 5000,
              maxBuffer: 32768,
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          status = JSON.parse(output).data;
        } catch (error) {
          if ((error as { status?: number }).status === 2) {
            status = undefined;
            break;
          }
          throw error;
        }
        if (!status || typeof status.instanceId !== "string")
          throw new Error("Lifecycle status omitted instanceId");
        if (
          !status.busy &&
          !status.stopping &&
          (status.activeSessions ?? 0) === 0
        )
          break;
        if (Date.now() >= deadline)
          throw new Error(
            "Private engine remained busy while its disconnected clients drained",
          );
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      }
      if (!status) continue;
      const expectedInstance = status.instanceId;
      if (typeof expectedInstance !== "string")
        throw new Error("Lifecycle status omitted instanceId");
      execFileSync(
        selected.command,
        [
          "stop",
          "--expected-instance",
          expectedInstance,
          "--json",
          "--no-launch",
        ],
        {
          env: selected.env,
          encoding: "utf8",
          timeout: 10000,
          maxBuffer: 32768,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    } catch (error) {
      pending.push({
        socket,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return pending;
}
