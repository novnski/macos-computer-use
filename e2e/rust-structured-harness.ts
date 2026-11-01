// VM-only caller of the real bundled Rust engine and its independently signed Scripts helper.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import {
  assertUserFocusKept,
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

export type Data = Record<string, unknown>;
export type Reply = {
  id: string;
  ok: boolean;
  data?: { method: string; data: Data };
  error?: { code: string; message: string; outcome: string; details?: Data };
};
export async function until<T>(
  read: () => Promise<T>,
  accepts: (value: T) => boolean,
  label: string,
) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (accepts(value)) return value;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out: ${label}`);
}
export function data(reply: Reply) {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.data?.method, "structured");
  return reply.data?.data ?? {};
}
export function refused(reply: Reply, code: string, outcome = "none") {
  assert.equal(reply.ok, false, JSON.stringify(reply));
  assert.equal(reply.error?.code, code);
  assert.equal(reply.error?.details?.outcome, outcome);
  return reply.error?.details ?? {};
}
export async function structuredHarness() {
  assert.equal(
    process.env.MACOS_COMPUTER_USE_E2E_VM,
    "1",
    "VM-only structured suite",
  );
  assert.equal(
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
      encoding: "utf8",
    }).trim(),
    "1",
  );
  const root = resolve(import.meta.dir, "..");
  const directory = resolve(
    root,
    `artifacts/rust-structured-actions-${Date.now()}`,
  );
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let buildIdentity: ReturnType<typeof verifiedHarnessBuild>;
  let testSources: Record<string, string>;
  try {
    buildIdentity = verifiedHarnessBuild(root);
    testSources = Object.fromEntries(
      [
        "e2e/rust-structured-harness.ts",
        "e2e/rust-structured-actions.ts",
        "e2e/ConsentFixture.swift",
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
  const binary = buildIdentity.worker;
  const privateDir = resolve(directory, "private");
  await mkdir(privateDir, { recursive: true, mode: 0o700 });
  const userFront = frontmostApp();
  const app = resolve(directory, "Rust Structured Fixture.app");
  const bundleId = "dev.novnski.macos-computer-use.fixture.rust-structured";
  const fixtureState = resolve(privateDir, "fixture.json");
  await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
  await mkdir(resolve(app, "Contents/Resources/Metadata.appintents"), {
    recursive: true,
  });
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      "e2e/ConsentFixture.swift",
      "-o",
      resolve(app, "Contents/MacOS/consent-fixture"),
    ],
    { cwd: root, stdio: "inherit" },
  );
  await writeFile(
    resolve(app, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Rust Structured Fixture</string><key>CFBundleExecutable</key><string>consent-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSAppleScriptEnabled</key><true/><key>OSAScriptingDefinition</key><string>Structured.sdef</string></dict></plist>`,
  );
  await writeFile(
    resolve(app, "Contents/Resources/Structured.sdef"),
    `<?xml version="1.0"?><dictionary title="Structured Fixture"><suite name="Standard Suite" code="????"><class name="application" code="capp"><cocoa class="NSApplication"/><property name="name" code="pnam" type="text" access="r"/></class></suite></dictionary>`,
  );
  await writeFile(
    resolve(app, "Contents/Resources/Metadata.appintents/extract.actionsdata"),
    JSON.stringify({
      version: 1,
      actions: {
        ReadFixture: {
          title: { key: "Read Fixture" },
          isDiscoverable: true,
          openAppWhenRun: false,
          parameters: [
            { name: "value", title: { key: "Value" }, isOptional: true },
          ],
        },
        HiddenFixture: { title: "Hidden", isDiscoverable: false },
      },
      autoShortcuts: [
        {
          actionIdentifier: "ReadFixture",
          phraseTemplates: [{ key: "Read in applicationName" }],
          shortTitle: { key: "Read" },
        },
      ],
      entities: { FixtureEntity: {} },
    }),
  );
  signForTests(app);
  const fixture = await launchInBackground(app, [fixtureState], async () =>
    existsSync(fixtureState)
      ? (JSON.parse(await readFile(fixtureState, "utf8")) as { pid: number })
          .pid
      : undefined,
  );
  const ids = {
    echo: "AAAAAAAA-0000-4000-8000-000000000001",
    sleep: "AAAAAAAA-0000-4000-8000-000000000002",
    binary: "AAAAAAAA-0000-4000-8000-000000000003",
    twinA: "AAAAAAAA-0000-4000-8000-000000000004",
    twinB: "AAAAAAAA-0000-4000-8000-000000000005",
  };
  const cli = resolve(privateDir, "shortcuts");
  const log = resolve(privateDir, "shortcuts.log");
  const sleeper = resolve(privateDir, "sleep.pid");
  await writeFile(
    cli,
    `#!/bin/sh
echo "$*" >> '${log}'
case "$1" in
list)
 if [ "$2" = "--folders" ]; then exit 0; fi
 echo 'MCU Echo (${ids.echo})'
 echo 'MCU Sleep (${ids.sleep})'
 echo 'MCU Binary (${ids.binary})'
 echo 'MCU Twin (${ids.twinA})'
 echo 'MCU Twin (${ids.twinB})'
 exit 0;;
run)
 id="$2"; shift 2; output=""; input=""; previous=""
 for argument in "$@"; do
  if [ "$previous" = "--output-path" ]; then output="$argument"; fi
  if [ "$previous" = "--input-path" ]; then input="$argument"; fi
  previous="$argument"
 done
 case "$id" in
 '${ids.echo}') printf 'echo:' > "$output"; if [ -n "$input" ]; then cat "$input" >> "$output"; fi; exit 0;;
 '${ids.binary}') printf '\\211PNG\\r\\n\\032\\n\\000\\377' > "$output"; exit 0;;
 '${ids.sleep}') echo $$ > '${sleeper}'; exec sleep 600;;
 esac;;
esac
exit 64
`,
  );
  await chmod(cli, 0o700);
  const socket = socketPath("structured.sock");
  const ready = resolve(privateDir, "ready");
  const stop = resolve(privateDir, "stop");
  const operator = resolve(privateDir, "operator.json");
  const settings = `dev.novnski.macos-computer-use.structured.e2e.${process.pid}`;
  const watch = await startPromptWatch(root, [
    "dev.novnski.macos-computer-use.worker",
    "dev.novnski.macos-computer-use.scripts",
  ]);
  const engine = spawn(binary, ["--engine-host"], {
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
        MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: settings,
        MACOS_COMPUTER_USE_TEST_GRANTS: "1",
        MACOS_COMPUTER_USE_E2E_SHORTCUTS_CLI: cli,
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
    fixture.kill();
    await fixture.exited;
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
  const receipts: object[] = [];
  function call(
    action: string,
    args: Data = {},
    session = "structured-e2e",
    timeoutMs = 20_000,
    requestOverride?: Data,
  ) {
    const id = randomUUID();
    const connection = createConnection(socket);
    const reply = new Promise<Reply>((accept, reject) => {
      let bytes = "";
      connection.setTimeout(timeoutMs + 5000, () =>
        connection.destroy(new Error("engine request timeout")),
      );
      connection.on("error", reject);
      connection.on("data", (part) => {
        bytes += part.toString();
        if (bytes.length > 2 << 20)
          connection.destroy(new Error("oversized reply"));
        const end = bytes.indexOf("\n");
        if (end < 0) return;
        try {
          const result = JSON.parse(bytes.slice(0, end)) as Reply;
          assert.equal(result.id, id);
          receipts.push({ action, args, result });
          accept(result);
        } catch (error) {
          reject(error);
        } finally {
          connection.destroy();
        }
      });
      connection.once("close", () => {
        if (!bytes.includes("\n"))
          reject(new Error("engine closed without reply"));
      });
      connection.once("connect", () =>
        connection.write(
          `${JSON.stringify({ op: "call", id, session_id: session, timeout_ms: timeoutMs, trace: { traceId: randomUUID(), spanId: randomUUID() }, request: requestOverride ?? { method: "structured", action, args } })}\n`,
        ),
      );
    });
    void reply.catch(() => {});
    return { id, reply, disconnect: () => connection.destroy() };
  }
  return {
    root,
    directory,
    privateDir,
    app,
    fixture,
    fixtureState,
    ids,
    log,
    sleeper,
    settings,
    operator,
    receipts,
    call,
    native: (request: Data) =>
      call("native", request, "structured-e2e", 20000, request).reply,
    permissions: () =>
      call("permissions", {}, "structured-e2e", 20000, {
        method: "permissions",
      }).reply,
    async finish(error?: unknown) {
      await writeFile(stop, "stop");
      await until(
        async () => engine.exitCode !== null || engine.signalCode !== null,
        Boolean,
        "engine stopped",
      ).catch(() => engine.kill("SIGKILL"));
      fixture.kill();
      await fixture.exited;
      try {
        execFileSync("defaults", ["delete", settings], { stdio: "ignore" });
      } catch {}
      const promptWatch = await watch.stop();
      const promptFailure =
        !promptWatch.started ||
        promptWatch.prompts.length > 0 ||
        promptWatch.setupWindows.length > 0 ||
        promptWatch.frontmost.length > 0;
      let focus: unknown;
      let focusError: unknown;
      try {
        focus = assertUserFocusKept(userFront, "structured services");
      } catch (error) {
        focusError = error;
      }
      await writeFile(
        resolve(directory, "results.json"),
        JSON.stringify(
          {
            status: error || focusError || promptFailure ? "failed" : "passed",
            buildIdentity,
            testSources,
            error: error instanceof Error ? error.stack : error,
            receipts,
            focus,
            focusError:
              focusError instanceof Error ? focusError.message : focusError,
            stderr,
            promptWatch,
            repeat: "bun e2e/rust-structured-actions.ts (VM only)",
          },
          null,
          2,
        ),
      );
      process.stdout.write(`${directory}\n`);
      if (focusError) throw focusError;
      assert.equal(
        promptFailure,
        false,
        "No permission, helper, setup or security window reached the screen; see artifact",
      );
    },
  };
}
