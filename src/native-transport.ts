import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  productLaunch,
  productRuntime,
  rustBuildManifest,
} from "../scripts/product-entrypoints.js";
import { NativeError } from "./native-error.js";

export type Reply = {
  id: number;
  ok: boolean;
  /** An interim line before the reply: the worker's progress for this request (protocol.md, item 7). */
  progress?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
};
export type Transport = { input: Writable; close(graceful?: boolean): void };
/** Keep the gateway's transport deadlines outside the worker's own operation budget. */
export function nativeRequestTimeout(
  args: Record<string, unknown> = {},
): number {
  // Operators and the E2E suite (docs/features/worker-health.md, item 12); unset in normal use.
  const override = Number(process.env.MACOS_COMPUTER_USE_NATIVE_TIMEOUT_MS);
  if (Number.isFinite(override) && override > 0) return override;
  const milliseconds = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value > 0
      ? value
      : 0;
  return Math.min(
    2 ** 31 - 1,
    Math.max(
      60000,
      milliseconds(args.durationMs) * Math.max(1, milliseconds(args.count)) +
        milliseconds(args.timeoutMs) +
        (args.foreground === "lease"
          ? milliseconds(args.leaseTimeoutMs ?? 15000)
          : 0) +
        30000,
    ),
  );
}
/**
 * Read at call time: modules that import this one before a caller sets MACOS_COMPUTER_USE_SOCKET_PATH
 * (for example a test choosing a private socket) must not fall back to the user's shared worker.
 */
export function workerSocket(): string {
  return resolve(
    process.env.MACOS_COMPUTER_USE_SOCKET_PATH ?? sharedWorkerSocket(),
  );
}
/** The user's own worker socket, shared by every client they run. */
export function sharedWorkerSocket(): string {
  return resolve(homedir(), "Library/Caches/macos-computer-use/control.sock");
}
/**
 * A test process (MACOS_COMPUTER_USE_E2E_TEST_GRANTS, set by e2e/test-worker.ts) never connects
 * to or launches the user's shared worker: a suite that forgot its private socket fails here
 * instead of starting a test worker on the user's control.sock (docs/FAILURE-CONTRACT.md).
 */
export function refuseSharedSocketInTests(path: string): void {
  if (
    process.env.MACOS_COMPUTER_USE_E2E_TEST_GRANTS === "1" &&
    resolve(path) === sharedWorkerSocket()
  )
    throw new NativeError(
      "test_socket_required",
      "A test process must use a private worker socket (MACOS_COMPUTER_USE_SOCKET_PATH from e2e/socket-dir.ts), never the user's shared control.sock. Nothing was started.",
    );
}
/**
 * The worker bundle a client launches: an explicit override, the bundle this runtime is embedded
 * in (a release keeps the MCP runtime in Contents/Resources/mcp), ~/Applications, /Applications,
 * then this checkout's build.
 */
export function workerAppPath(): string {
  if (process.env.MACOS_COMPUTER_USE_APP_PATH)
    return process.env.MACOS_COMPUTER_USE_APP_PATH;
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const enclosing = root.match(/^(.*\.app)\/Contents\/Resources\/mcp$/)?.[1];
  const name = "macOS Computer Use Worker.app";
  return (
    [
      enclosing,
      resolve(homedir(), "Applications", name),
      resolve("/Applications", name),
    ].find((path): path is string => !!path && existsSync(path)) ??
    resolve(root, "build", name)
  );
}
/** Runtime identity: SHA256 of the signed Rust app executable; legacy baseline uses its plist ID. */
export async function bundleBuildId(app: string): Promise<string | undefined> {
  if (productRuntime() === "rust")
    return readFile(resolve(app, "Contents/MacOS/macos-computer-use-worker"))
      .then((bytes) => createHash("sha256").update(bytes).digest("hex"))
      .catch(() => undefined);
  const plist = await readFile(
    resolve(app, "Contents/Info.plist"),
    "utf8",
  ).catch(() => "");
  return plist.match(
    /<key>MacOSComputerUseBuildID<\/key>\s*<string>([^<]+)<\/string>/,
  )?.[1];
}
/**
 * A launcher that crashed between creating the lock and recording its pid leaves an anonymous
 * lock. A live launcher writes its pid immediately, so one still anonymous after 5 s is abandoned.
 */
export async function abandonedLock(lock: string): Promise<boolean> {
  const pid = Number(
    await readFile(resolve(lock, "pid"), "utf8").catch(() => "0"),
  );
  const created = (await stat(lock).catch(() => null))?.mtimeMs;
  return !(pid > 0) && created !== undefined && Date.now() - created > 5000;
}
/** One request to an already running worker; never launches one. */
export function queryWorker(
  method: string,
  path = workerSocket(),
  timeoutMs = 3000,
): Promise<Record<string, unknown>> {
  if (productRuntime() === "rust")
    return queryRustWorker(method, path, timeoutMs);
  return new Promise((resolvePromise, reject) => {
    const socket = createConnection(path);
    let buffer = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new NativeError("worker_timeout", "Worker did not answer"));
    }, timeoutMs);
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on("connect", () =>
      socket.write(`${JSON.stringify({ id: 1, method })}\n`),
    );
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      clearTimeout(timer);
      socket.destroy();
      const reply = JSON.parse(buffer.slice(0, end)) as Reply;
      if (reply.ok && reply.result) resolvePromise(reply.result);
      else
        reject(
          new NativeError(
            reply.error?.code ?? "native_error",
            reply.error?.message ?? "Native request failed",
            reply.error?.details,
          ),
        );
    });
  });
}
/**
 * After a request timed out on a daemon (docs/features/worker-health.md, items 7 and 8): the
 * daemon answers `ping` on its reader thread, never the main thread, so a busy worker answers.
 * One that does not within 5 s is stopped or deadlocked: it is ended (SIGTERM, then SIGKILL after
 * 2 s) by the pid it records in its process lock, after checking that pid is this user's worker.
 * Resolves true when it ended one.
 */
export async function endUnresponsiveDaemon(path: string): Promise<boolean> {
  const answered = await queryWorker("ping", path, 5000).then(
    () => true,
    () => false,
  );
  if (answered) return false;
  // "<pid> <start in µs since 1970>": a process that reused the pid has another start time.
  // A Rust daemon adds "engine <pid> <start>" for the app process that owns its engine.
  const lockText = await readFile(`${path}.lock`, "utf8").catch(() => "");
  const [pidText, startText] = lockText.trim().split(/\s+/);
  const engineOwner = lockText
    .split("\n")
    .find((line) => line.startsWith("engine "))
    ?.split(/\s+/)
    .slice(1)
    .map(Number);
  const pid = Number(pidText);
  const recordedStart = Number(startText) / 1e6;
  if (!(pid > 0) || pid === process.pid || !(recordedStart > 0)) return false;
  const owner = await promisify(execFile)("/bin/ps", [
    "-o",
    "uid=,etime=,comm=",
    "-p",
    String(pid),
  ]).then(
    ({ stdout }) => stdout.trim().split(/\s+/),
    () => [],
  );
  // etime is [[dd-]hh:]mm:ss since the process started.
  const [days, clock] = (owner[1] ?? "").includes("-")
    ? (owner[1] ?? "").split("-")
    : ["0", owner[1] ?? ""];
  const elapsed =
    Number(days) * 86400 +
    clock
      .split(":")
      .map(Number)
      .reduce((total, part) => total * 60 + part, 0);
  if (
    Number(owner[0]) !== process.getuid?.() ||
    basename(owner.slice(2).join(" ")) !==
      (productRuntime() === "rust"
        ? "mcu-server"
        : "macos-computer-use-worker") ||
    !Number.isFinite(elapsed) ||
    Math.abs(Date.now() / 1000 - elapsed - recordedStart) > 2
  )
    return false;
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  process.stderr.write(
    `macos-computer-use: worker ${pid} did not answer for 5 s after a request timed out; ending it.\n`,
  );
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (!alive()) break;
    process.kill(pid, signal);
    const deadline = Date.now() + 2000;
    while (alive() && Date.now() < deadline) await sleep(50);
  }
  const ended = !alive();
  // The Rust daemon is only the protocol adapter: an engine owner that stopped answering would
  // outlive it and block the next start. End that exact process too (same uid and start time).
  if (ended && engineOwner?.length === 2)
    await endProcessIfSame(
      engineOwner[0] as number,
      (engineOwner[1] as number) / 1e6,
    );
  return ended;
}
async function endProcessIfSame(pid: number, recordedStart: number) {
  if (!(pid > 0) || pid === process.pid || !(recordedStart > 0)) return;
  const owner = await promisify(execFile)("/bin/ps", [
    "-o",
    "uid=,etime=",
    "-p",
    String(pid),
  ]).then(
    ({ stdout }) => stdout.trim().split(/\s+/),
    () => [],
  );
  const [days, clock] = (owner[1] ?? "").includes("-")
    ? (owner[1] ?? "").split("-")
    : ["0", owner[1] ?? ""];
  const elapsed =
    Number(days) * 86400 +
    clock
      .split(":")
      .map(Number)
      .reduce((total, part) => total * 60 + part, 0);
  if (
    Number(owner[0]) !== process.getuid?.() ||
    !Number.isFinite(elapsed) ||
    Math.abs(Date.now() / 1000 - elapsed - recordedStart) > 2
  )
    return;
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (!alive()) break;
    process.kill(pid, signal);
    const deadline = Date.now() + 2000;
    while (alive() && Date.now() < deadline) await sleep(50);
  }
}
/**
 * E2E suites set MACOS_COMPUTER_USE_E2E_TEST_GRANTS=1 (e2e/test-worker.ts). The worker honors the
 * flag only on a private transport and only for fixture bundle IDs (docs/features/consent.md).
 */
export function testGrantFlag(): string[] {
  if (process.env.MACOS_COMPUTER_USE_E2E_TEST_GRANTS !== "1") return [];
  // A fixture `shortcuts` CLI for the structured actions suite (docs/features/structured-actions.md),
  // honored only by a test worker on a private transport.
  const shortcuts = process.env.MACOS_COMPUTER_USE_E2E_SHORTCUTS_CLI;
  return [
    "--e2e-test-grants",
    ...(shortcuts ? ["--e2e-shortcuts-cli", shortcuts] : []),
  ];
}

/** Read/control over the public Rust JSON transport; this probe never starts an app. */
function queryRustWorker(
  method: string,
  path: string,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const launch = productLaunch(root, "cli", {
    ...process.env,
    MACOS_COMPUTER_USE_APP_PATH: workerAppPath(),
    MACOS_COMPUTER_USE_SOCKET_PATH:
      resolve(path) === sharedWorkerSocket() ? undefined : path,
    MACOS_COMPUTER_USE_ENGINE_SOCKET:
      resolve(path) === sharedWorkerSocket()
        ? process.env.MACOS_COMPUTER_USE_ENGINE_SOCKET
        : `${path}.engine`,
  });
  return new Promise((resolveReply, reject) => {
    const child = spawn(launch.command, ["worker-stdio", "--no-launch"], {
      env: launch.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let settled = false;
    const finish = (error?: Error, result?: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.end();
      if (error) reject(error);
      else resolveReply(result ?? {});
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new NativeError("worker_timeout", "Worker did not answer"));
    }, timeoutMs);
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      try {
        const reply = JSON.parse(line) as Reply;
        if (reply.progress) return;
        if (reply.id !== 1) throw new Error("Unexpected worker reply");
        if (reply.ok && reply.result) finish(undefined, reply.result);
        else
          finish(
            new NativeError(
              reply.error?.code ?? "native_error",
              reply.error?.message ?? "Native request failed",
              reply.error?.details,
            ),
          );
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
    child.stdin.once("error", (error) => finish(error));
    child.stderr.resume();
    child.once("error", (error) => finish(error));
    child.once("exit", (code) => {
      lines.close();
      if (!settled)
        finish(
          new NativeError(
            "worker_unreachable",
            `Rust worker probe exited ${code}`,
          ),
        );
    });
    child.stdin.write(`${JSON.stringify({ id: 1, method })}\n`);
  });
}

/** Public lifecycle controls remain readable when an old owner is not ready for actions. */
export async function queryWorkerStatus(path = workerSocket()) {
  return rustLifecycleControl(path, "status");
}
export async function stopWorkerInstance(path: string, instanceId: string) {
  return rustLifecycleControl(path, "stop", [
    "--expected-instance",
    instanceId,
  ]);
}
async function rustLifecycleControl(
  path: string,
  command: string,
  args: string[] = [],
) {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const launch = productLaunch(root, "cli", {
    ...process.env,
    MACOS_COMPUTER_USE_APP_PATH: workerAppPath(),
    MACOS_COMPUTER_USE_SOCKET_PATH:
      resolve(path) === sharedWorkerSocket() ? undefined : path,
    MACOS_COMPUTER_USE_ENGINE_SOCKET:
      resolve(path) === sharedWorkerSocket()
        ? process.env.MACOS_COMPUTER_USE_ENGINE_SOCKET
        : `${path}.engine`,
  });
  try {
    const { stdout } = await promisify(execFile)(
      launch.command,
      [command, ...args, "--json", "--no-launch"],
      {
        env: launch.env,
        timeout: 5000,
        maxBuffer: 32768,
      },
    );
    const reply = JSON.parse(stdout) as {
      ok: boolean;
      data?: Record<string, unknown>;
      error?: { code: string; message: string };
    };
    if (!reply.ok || !reply.data)
      throw new NativeError(
        reply.error?.code ?? "worker_unreachable",
        reply.error?.message ?? "Lifecycle control failed",
      );
    return reply.data;
  } catch (error) {
    const stdout = (error as { stdout?: string }).stdout;
    if (stdout) {
      const reply = JSON.parse(stdout) as {
        error?: { code: string; message: string };
      };
      if (reply.error)
        throw new NativeError(reply.error.code, reply.error.message);
    }
    throw error;
  }
}

/** Refuse a stale legacy endpoint before the first real request on this same connection. */
export function verifyRustDaemon(socket: Socket, app: string): Promise<void> {
  const expected = rustBuildManifest(app).products.find(
    (product) => product.path === "Contents/MacOS/mcu-server",
  )?.sha256;
  if (!expected)
    return Promise.reject(
      new NativeError(
        "worker_missing",
        "Rust server identity is missing from the signed manifest",
      ),
    );
  return new Promise((resolveIdentity, rejectIdentity) => {
    const lines = createInterface({ input: socket });
    const finish = (error?: Error) => {
      clearTimeout(timer);
      lines.close();
      socket.removeListener("error", failed);
      socket.removeListener("close", closed);
      if (error) {
        socket.destroy();
        rejectIdentity(error);
      } else resolveIdentity();
    };
    const failed = (error: Error) => finish(error);
    const closed = () =>
      finish(
        new NativeError(
          "worker_disconnected",
          "Worker closed before identifying its runtime",
        ),
      );
    const timer = setTimeout(
      () =>
        finish(
          new NativeError(
            "worker_timeout",
            "Worker did not identify its runtime",
          ),
        ),
      3000,
    );
    socket.once("error", failed);
    socket.once("close", closed);
    lines.once("line", (line) => {
      try {
        const reply = JSON.parse(line) as Reply;
        if (
          reply.id !== 0 ||
          !reply.ok ||
          reply.result?.runtime !== "rust" ||
          reply.result?.transport !== "worker-json" ||
          reply.result?.serverBuildId !== expected
        )
          throw new NativeError(
            "worker_runtime_mismatch",
            "The socket did not identify as the production Rust JSON worker; a legacy endpoint cannot satisfy Rust acceptance",
          );
        finish();
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
    socket.write(`${JSON.stringify({ id: 0, method: "ping" })}\n`, (error) => {
      if (error) failed(error);
    });
  });
}
