// Real VM fixtures + app-owned Rust engine. This harness contains no isolated AX implementation.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { startPromptWatch } from "./prompt-watch.js";
import {
  harnessFileDigest,
  verifiedHarnessBuild,
} from "./rust-build-identity.js";
import { privateEngineEnvironment } from "./rust-environment.js";
import { signForTests } from "./sign.js";
import { socketPath } from "./socket-dir.js";

export type Row = {
  id: string;
  role?: string;
  description?: string;
  title?: string;
  value?: string;
  actions: string[];
  frame?: { x: number; y: number; width: number; height: number };
};
export type Observation = { observationId: string; elements: Row[] };
export type Reply = {
  id: string;
  ok: boolean;
  data?: { method: string; data: Record<string, unknown> };
  error?: {
    code: string;
    message: string;
    outcome: string;
    details?: Record<string, unknown>;
  };
};
export function success<T>(reply: Reply): T {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data?.data as T;
}
export function refusal(reply: Reply, code: string) {
  assert.equal(reply.ok, false, JSON.stringify(reply));
  assert.equal(reply.error?.code, code, JSON.stringify(reply));
}
export async function until<T>(
  read: () => Promise<T>,
  accept: (value: T) => boolean,
  label: string,
) {
  const deadline = Date.now() + 15000;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (accept(last)) return last;
    await Bun.sleep(30);
  }
  throw new Error(`${label}: ${JSON.stringify(last)}`);
}
export async function axHarness() {
  assert.equal(
    process.env.MACOS_COMPUTER_USE_E2E_VM,
    "1",
    "VM-only AX primitive suite",
  );
  assert.equal(
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
      encoding: "utf8",
    }).trim(),
    "1",
  );
  const root = resolve(import.meta.dir, "..");
  const directory = resolve(root, `artifacts/rust-ax-primitives-${Date.now()}`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let buildIdentity: ReturnType<typeof verifiedHarnessBuild>;
  let testSources: Record<string, string>;
  try {
    buildIdentity = verifiedHarnessBuild(root);
    testSources = Object.fromEntries(
      [
        "e2e/rust-ax-primitives-harness.ts",
        "e2e/rust-ax-primitives.ts",
        "e2e/AXActionsFixture.swift",
        "e2e/NativeActionsFixture.swift",
        "e2e/rust-ax-primitives-set-value.ts",
        "e2e/RustAXValueFixture.swift",
      ].map((path) => [path, harnessFileDigest(resolve(root, path))]),
    );
  } catch (error) {
    await writeFile(
      resolve(directory, "results.json"),
      JSON.stringify(
        {
          status: "failed",
          phase: "build-identity",
          error: String(error),
        },
        null,
        2,
      ),
    );
    throw error;
  }
  const privateDir = resolve(directory, "private");
  await mkdir(privateDir, { recursive: true, mode: 0o700 });
  const userFront = frontmostApp();
  const fixtures: BackgroundApp[] = [];
  const receipts: object[] = [];
  async function fixture(name: string, source: string, frameworks: string[]) {
    const app = resolve(directory, `${name}.app`);
    const binary = resolve(app, "Contents/MacOS/fixture");
    const state = resolve(privateDir, `${name.replaceAll(" ", "-")}.json`);
    const bundle = `dev.novnski.macos-computer-use.fixture.rust-ax-${fixtures.length}`;
    await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
    let compiledSource = source;
    if (source === "e2e/NativeActionsFixture.swift") {
      const original = await readFile(resolve(root, source), "utf8");
      const probe =
        'record("menu_stall", ["phase": stall.phase, "ms": stall.ms])';
      assert.ok(
        original.includes(probe),
        "native fixture still exposes the real menuWillOpen stall event",
      );
      // Persist the fixture's actual menuWillOpen event before its intentional main-thread stall.
      // This avoids guessing whether an opener dispatched when testing cancellation.
      compiledSource = resolve(
        privateDir,
        "NativeActionsFixture-observed.swift",
      );
      await writeFile(
        compiledSource,
        original.replace(
          probe,
          `${probe}\n        try? Data("opened".utf8).write(to: URL(fileURLWithPath: statePath + ".menu-stall"))`,
        ),
      );
    }
    execFileSync(
      "xcrun",
      [
        "swiftc",
        "-swift-version",
        "5",
        ...frameworks.flatMap((f) => ["-framework", f]),
        compiledSource,
        "-o",
        binary,
      ],
      { cwd: root, stdio: "inherit" },
    );
    await writeFile(
      resolve(app, "Contents/Info.plist"),
      `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundle}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
    );
    signForTests(app);
    const launched = await launchInBackground(app, [state], async () =>
      existsSync(state)
        ? (JSON.parse(await readFile(state, "utf8")) as { pid: number }).pid
        : undefined,
    );
    fixtures.push(launched);
    return {
      app,
      state,
      bundle,
      openedMarker: `${state}.menu-stall`,
      pid: launched.pid,
      read: async () =>
        JSON.parse(await readFile(state, "utf8")) as Record<string, unknown>,
      command: async (command: string) => {
        await writeFile(`${state}.cmd`, command);
        await until(
          async () => !existsSync(`${state}.cmd`),
          Boolean,
          "fixture read command",
        );
      },
    };
  }
  let scroll: Awaited<ReturnType<typeof fixture>>;
  let menus: Awaited<ReturnType<typeof fixture>>;
  let value: Awaited<ReturnType<typeof fixture>>;
  try {
    scroll = await fixture(
      "Rust AX Scroll Fixture",
      "e2e/AXActionsFixture.swift",
      ["AppKit"],
    );
    menus = await fixture(
      "Rust AX Menu Fixture",
      "e2e/NativeActionsFixture.swift",
      ["AppKit", "WebKit"],
    );
    value = await fixture(
      "Rust AX Value Fixture",
      "e2e/RustAXValueFixture.swift",
      ["AppKit"],
    );
  } catch (error) {
    for (const fixture of fixtures) fixture.kill();
    await Promise.all(fixtures.map((f) => f.exited));
    throw error;
  }
  const watch = await startPromptWatch(root, [
    "dev.novnski.macos-computer-use.worker",
  ]);
  const socket = socketPath("ax-primitives.sock");
  const ready = resolve(privateDir, "ready");
  const stop = resolve(privateDir, "stop");
  const operator = resolve(privateDir, "operator.json");
  const domain = `dev.novnski.macos-computer-use.ax-primitives.e2e.${process.pid}`;
  const engine = spawn(buildIdentity.worker, ["--engine-host"], {
    cwd: root,
    env: privateEngineEnvironment(
      root,
      {
        ...process.env,
        MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
        MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
        MACOS_COMPUTER_USE_READY_FILE: ready,
        MACOS_COMPUTER_USE_STOP_FILE: stop,
        MACOS_COMPUTER_USE_OPERATOR_CONTROL_FILE: operator,
        MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: domain,
        MACOS_COMPUTER_USE_TRACE_FILE: resolve(privateDir, "trace.jsonl"),
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
      },
      "engine-host",
    ),
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  engine.stderr.on("data", (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-16000);
  });
  await until(
    async () => existsSync(ready) && existsSync(socket),
    Boolean,
    "engine ready",
  ).catch(async (error) => {
    engine.kill("SIGKILL");
    for (const fixture of fixtures) fixture.kill();
    await Promise.all(fixtures.map((f) => f.exited));
    const promptWatch = await watch.stop();
    await writeFile(
      resolve(directory, "results.json"),
      JSON.stringify(
        { status: "failed", error: String(error), stderr, promptWatch },
        null,
        2,
      ),
    );
    throw error;
  });
  function wire(request: Record<string, unknown>, timeout = 20000) {
    const id = randomUUID();
    const connection = createConnection(socket);
    const reply = new Promise<Reply>((accept, reject) => {
      let bytes = "";
      connection.setTimeout(timeout + 3000, () =>
        connection.destroy(new Error("AX request timed out")),
      );
      connection.on("error", reject);
      connection.on("data", (part) => {
        bytes += part.toString();
        if (bytes.length > 4 << 20) {
          connection.destroy(new Error("oversized AX reply"));
          return;
        }
        const end = bytes.indexOf("\n");
        if (end < 0) return;
        try {
          const value = JSON.parse(bytes.slice(0, end)) as Reply;
          assert.equal(value.id, id);
          receipts.push({ request, reply: value });
          accept(value);
        } catch (error) {
          reject(error);
        } finally {
          connection.destroy();
        }
      });
      connection.on("close", () => {
        if (!bytes.includes("\n"))
          reject(new Error("AX engine closed before reply"));
      });
      connection.on("connect", () =>
        connection.write(
          `${JSON.stringify({ op: "call", id, session_id: "ax-primitives-e2e", timeout_ms: timeout, trace: { traceId: randomUUID(), spanId: randomUUID() }, request })}\n`,
        ),
      );
    });
    void reply.catch(() => {});
    return { id, reply };
  }
  async function cancel(id: string) {
    await new Promise<void>((accept, reject) => {
      const connection = createConnection(socket);
      connection.on("error", reject);
      connection.on("connect", () =>
        connection.end(`${JSON.stringify({ op: "cancel", id })}\n`),
      );
      connection.on("close", () => accept());
    });
  }
  const observe = async (pid: number) =>
    success<Observation>(
      await wire({
        method: "observe",
        target: { kind: "pid", pid },
        limit: 2000,
        maxDepth: 32,
        includeBlockers: false,
        requestWebAccessibility: false,
      }).reply,
    );
  return {
    root,
    directory,
    privateDir,
    scroll,
    menus,
    value,
    domain,
    operator,
    receipts,
    wire,
    cancel,
    observe,
    async finish(error?: unknown) {
      await writeFile(stop, "stop");
      await until(
        async () => engine.exitCode !== null || engine.signalCode !== null,
        Boolean,
        "engine stop",
      ).catch(() => engine.kill("SIGKILL"));
      const finalScroll = await scroll.read();
      const finalMenus = await menus.read();
      const finalValue = await value.read();
      for (const fixture of fixtures) fixture.kill();
      await Promise.all(fixtures.map((f) => f.exited));
      try {
        execFileSync("defaults", ["delete", domain], { stdio: "ignore" });
      } catch {}
      const promptWatch = await watch.stop();
      let focus: unknown;
      let focusError: unknown;
      try {
        focus = assertUserFocusKept(userFront, "Rust AX primitives");
      } catch (error) {
        focusError = String(error);
      }
      const prompts =
        !promptWatch.started ||
        promptWatch.prompts.length > 0 ||
        promptWatch.setupWindows.length > 0 ||
        promptWatch.frontmost.length > 0;
      await writeFile(
        resolve(directory, "results.json"),
        JSON.stringify(
          {
            status: error || focusError || prompts ? "failed" : "passed",
            buildIdentity,
            testSources,
            error: error instanceof Error ? error.stack : error,
            receipts,
            finalScroll,
            finalMenus,
            finalValue,
            promptWatch,
            focus,
            focusError,
            stderr,
            repeat: "bun e2e/rust-ax-primitives.ts (VM only)",
          },
          null,
          2,
        ),
      );
      process.stdout.write(`${directory}\n`);
      assert.equal(focusError, undefined, String(focusError));
      assert.equal(prompts, false, "No system/setup/helper prompt appeared");
    },
  };
}
