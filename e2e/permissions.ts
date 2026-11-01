// Permission identity, pasteboard privacy and capability report, through real processes:
//   bun e2e/permissions.ts   (run under the shared E2E lock; needs `bun run build` first)
// - an MCP client calls macos_permissions and js/cua.getState() on this checkout's server
// - the worker runs on a private daemon socket, launched through LaunchServices like a user install
// - clipboard requests go straight to the worker's clipboard method
// - an ungranted fixture app (dev.novnski.macos-computer-use.fixture.permissions) provides an
//   independent symbol probe and the passive status for a second identity
// Background only: nothing is activated, the fixture launches with `open -g`, and the suite fails
// if a test app took the foreground. Clipboard contents never reach the artifacts; the original is
// restored unless someone else replaced the clipboard meanwhile.
// Writes artifacts/permissions-<time>/result.json.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { assertUserFocusKept, frontmostApp } from "./focus-guard.js";
import { phase1 } from "./permissions-phase-01.js";
import { phase2 } from "./permissions-phase-02.js";
import { phase3 } from "./permissions-phase-03.js";
import { phase4 } from "./permissions-phase-04.js";
import { signForTests } from "./sign.js";
import { socketPath } from "./socket-dir.js";
import { removeStoppedSocket, stageTestWorker } from "./test-worker.js";
import { ensureWorkerDaemon } from "./worker-session.js";

export const root = resolve(import.meta.dir, "..");
export const directory = resolve(
  root,
  `artifacts/permissions-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
await mkdir(directory, { recursive: true });
productLaunch(root, "mcp");
// One stable per-user path for every checkout's E2E worker (one capture approval).
export const app = await stageTestWorker(root);
export const socket = socketPath();
process.env.MACOS_COMPUTER_USE_SOCKET_PATH = socket;
assert.ok(existsSync(app), "Run bun run build");

export const focusAtStart = frontmostApp();
export const checks: { check: string; passed: boolean; detail?: unknown }[] =
  [];
export const blocked: { check: string; reason: string }[] = [];
export function check(name: string, passed: boolean, detail?: unknown) {
  checks.push({
    check: name,
    passed,
    ...(detail === undefined ? {} : { detail }),
  });
  console.error(`${passed ? "✓" : "✗"} ${name}`);
}
export async function run(cmd: string[]) {
  const child = Bun.spawn(cmd, { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const code = await child.exited;
  if (code) throw new Error(`${cmd.join(" ")} failed (${code}): ${err || out}`);
  return out.trim();
}
export const version = await run(["sw_vers", "-productVersion"]);
export const build = await run(["sw_vers", "-buildVersion"]);
export const machine = await run(["uname", "-m"]);
export const atLeast = (wanted: string) => {
  const [a = 0, b = 0, c = 0] = wanted.split(".").map(Number);
  const [x = 0, y = 0, z = 0] = version.split(".").map(Number);
  return x !== a ? x > a : y !== b ? y > b : z >= c;
};

export type WorkerReply = {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
};
/** A persistent daemon connection (one worker session); requests answer in order. */
export async function workerSession(): Promise<{
  request(method: string, args?: Record<string, unknown>): Promise<WorkerReply>;
  close(): void;
}> {
  await ensureWorkerDaemon(root, socket);
  return new Promise((resolvePromise, reject) => {
    const connection = createConnection(socket);
    let buffer = "";
    const waiting: ((reply: WorkerReply) => void)[] = [];
    let next = 0;
    connection.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      for (
        let end = buffer.indexOf("\n");
        end >= 0;
        end = buffer.indexOf("\n")
      ) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        waiting.shift()?.(JSON.parse(line) as WorkerReply);
      }
    });
    connection.once("error", reject);
    connection.once("connect", () =>
      resolvePromise({
        request: (method, args = {}) =>
          new Promise<WorkerReply>((done) => {
            waiting.push(done);
            connection.write(
              `${JSON.stringify({ ...args, id: ++next, method })}\n`,
            );
          }),
        close: () => connection.destroy(),
      }),
    );
  });
}

/** One daemon connection; the worker treats it as one session. Lines can be large. */
export async function workerRequest(
  method: string,
  args: Record<string, unknown> = {},
  raw?: string,
): Promise<{
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
}> {
  if (method !== "permissions" && method !== "shutdown_if_idle")
    await ensureWorkerDaemon(root, socket);
  return new Promise((resolvePromise, reject) => {
    const connection = createConnection(socket);
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      connection.destroy();
      reject(new Error(`${method} timed out`));
    }, 20000);
    connection.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    connection.on("connect", () =>
      connection.write(
        raw ?? `${JSON.stringify({ ...args, id: 1, method })}\n`,
      ),
    );
    connection.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      if (!chunk.includes(10)) return;
      clearTimeout(timer);
      connection.destroy();
      const text = Buffer.concat(chunks).toString();
      resolvePromise(JSON.parse(text.slice(0, text.indexOf("\n"))));
    });
  });
}

export const fixtureApp = resolve(
  root,
  "build/macOS Computer Use Permissions Fixture.app",
);
export async function buildFixture() {
  await mkdir(resolve(fixtureApp, "Contents/MacOS"), { recursive: true });
  await writeFile(
    resolve(fixtureApp, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture.permissions</string><key>CFBundleName</key><string>macOS Computer Use Permissions Fixture</string><key>CFBundleExecutable</key><string>permissions-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/></dict></plist>`,
  );
  await run([
    "xcrun",
    "swiftc",
    "-target",
    `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos14.2`,
    "-swift-version",
    "5",
    "-parse-as-library",
    "-O",
    "e2e/PermissionsFixture.swift",
    "e2e/PermissionStatusOracle.swift",
    "-o",
    resolve(fixtureApp, "Contents/MacOS/permissions-fixture"),
  ]);
  signForTests(fixtureApp);
}
export type FixtureReport = {
  pid: number;
  parentPid: number;
  responsiblePid: number | null;
  symbols: Record<string, boolean>;
  classes: Record<string, boolean>;
  selectors: Record<string, boolean>;
  screenAccess: Record<string, unknown>;
  pasteboard: Record<string, unknown>;
};
export async function fixture(launch: "launchservices" | "direct") {
  const out = resolve(directory, `fixture-${launch}.json`);
  await rm(out, { force: true });
  if (launch === "launchservices") {
    // Not open -W: the fixture can exit before open starts watching it ("Unable to block on
    // applications", seen on macOS 26). Wait for its report instead.
    await run(["/usr/bin/open", "-n", "-g", fixtureApp, "--args", out]);
    const deadline = Date.now() + 20000;
    while (true) {
      const text = await readFile(out, "utf8").catch(() => "");
      try {
        return JSON.parse(text) as FixtureReport;
      } catch {}
      if (Date.now() > deadline)
        throw new Error("The LaunchServices fixture wrote no report");
      await Bun.sleep(100);
    }
  } else
    await run([resolve(fixtureApp, "Contents/MacOS/permissions-fixture"), out]);
  return JSON.parse(await readFile(out, "utf8")) as FixtureReport;
}

export const env = {
  ...(process.env as Record<string, string>),
  MACOS_COMPUTER_USE_APP_PATH: app,
  MACOS_COMPUTER_USE_SOCKET_PATH: socket,
  MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
};
export const client = new Client({ name: "permissions-e2e", version: "1" });
export let outcome = "failed";
export let failure: string | undefined;
export const evidence: Record<string, unknown> = {
  macOS: version,
  build,
  machine,
};
export let original: unknown;
export let originalSaved = false;
/** The last text this suite put on the clipboard; restore only while it is still there. */
export let ours: string | undefined;
try {
  const { call, first, second, workerPid, capabilities, launched } =
    await phase1({
      buildFixture,
      client,
      root,
      env,
      check,
      evidence,
      app,
      version,
      build,
      machine,
      atLeast,
      fixture,
    });
  const { session } = await phase2({
    first,
    evidence,
    check,
    atLeast,
    capabilities,
    second,
    blocked,
    launched,
    client,
    version,
    machine,
    workerSession,
  });
  const { saved } = await phase3({
    session,
    check,
    evidence,
    blocked,
    workerRequest,
  });
  await phase4({
    saved,
    blocked,
    get original() {
      return original;
    },
    set original(value) {
      original = value;
    },
    get originalSaved() {
      return originalSaved;
    },
    set originalSaved(value) {
      originalSaved = value;
    },
    workerRequest,
    get ours() {
      return ours;
    },
    set ours(value) {
      ours = value;
    },
    evidence,
    check,
    workerPid,
    workerSession,
    call,
  });
} catch (error) {
  failure =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
} finally {
  if (originalSaved) {
    // Someone else (the user) may have copied something meanwhile: keep theirs.
    const current = await workerRequest("clipboard", {
      operation: "readText",
    }).catch(() => undefined);
    if (current?.ok && current.result?.text !== ours)
      check("clipboard changed by someone else; left as is", true);
    else {
      const items = original as unknown[] | undefined;
      const restore = await workerRequest(
        "clipboard",
        items?.length
          ? { operation: "write", items }
          : { operation: "writeText", text: "" },
      ).catch((error) => ({
        ok: false,
        error: { code: "restore", message: String(error) },
      }));
      check(
        "original clipboard restored",
        restore.ok === true,
        restore.ok ? undefined : restore.error,
      );
    }
  }
  // Background-only suite: no test app may take the foreground (the user may switch apps).
  try {
    const focus = assertUserFocusKept(focusAtStart, "permissions");
    evidence.frontmost = { before: focusAtStart, ...focus };
    check("no test app took the foreground", true, evidence.frontmost);
  } catch (error) {
    check("no test app took the foreground", false, String(error));
  }
  outcome =
    !failure && checks.length > 0 && checks.every((item) => item.passed)
      ? "passed"
      : "failed";
  await client.close().catch(() => {});
  await workerRequest("shutdown_if_idle").catch(() => {});
  await removeStoppedSocket(socket, () => workerRequest("permissions"));
  const failed = checks.filter((item) => !item.passed);
  await writeFile(
    resolve(directory, "result.json"),
    JSON.stringify(
      {
        outcome,
        failure,
        macOS: version,
        passed: checks.length - failed.length,
        failed: failed.length,
        blocked,
        checks,
        evidence,
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({
      outcome,
      passed: checks.length - failed.length,
      failed: failed.map((item) => item.check),
      blocked: blocked.length,
      artifact: directory,
      failure,
    }),
  );
  process.exit(outcome === "passed" ? 0 : 1);
}
