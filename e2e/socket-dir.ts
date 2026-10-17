import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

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
  for (const base of [tmpdir(), "/tmp"]) {
    if (Buffer.byteLength(resolve(base, "mcu-XXXXXX", longestName)) > limit)
      continue;
    directory = mkdtempSync(resolve(base, "mcu-"));
    const created = directory;
    process.once("exit", () => {
      endWorkers(created);
      rmSync(created, { recursive: true, force: true });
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
      !command.includes("/Contents/MacOS/macos-computer-use-worker ") ||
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
