// VM-only foreign-popup classification against an independent native fixture.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { signForTests } from "./sign.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

assert.equal(
  process.env.MACOS_COMPUTER_USE_E2E_VM,
  "1",
  "run only in the existing macOS 27 VM",
);
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
);
const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/foreign-popup-${Date.now()}`);
await mkdir(artifact, { recursive: true });
type FixtureState = {
  pid: number;
  actions: number;
  roleReads: number;
  secureValueReads: number;
  editableValueReads: number;
  buttonTitleReads: number;
  windowId: number;
  duplicateWindowId: number;
  windowSubrole: string;
  compositorReady: boolean;
};
type Row = {
  ownerPid: number;
  windowId: number;
  systemLookalike: boolean;
  title: string;
  text: string;
  buttons: string[];
  buttonElementIds: string[];
  appearedAfterLastAction: boolean;
};
const readState = async (path: string) =>
  JSON.parse(await readFile(path, "utf8")) as FixtureState;
async function packageFixture(
  name: string,
  bundle: string,
  executable = "foreign-popup",
) {
  const directory = resolve(artifact, `${name}.app`);
  await mkdir(resolve(directory, "Contents/MacOS"), { recursive: true });
  const binary = resolve(directory, `Contents/MacOS/${executable}`);
  if (name === "Target") {
    try {
      execFileSync(
        "xcrun",
        [
          "swiftc",
          "-swift-version",
          "5",
          "-framework",
          "AppKit",
          "e2e/ForeignPopupFixture.swift",
          "-o",
          binary,
        ],
        { cwd: root, stdio: "pipe" },
      );
    } catch (error) {
      await writeFile(resolve(artifact, "compile.log"), String(error));
      throw error;
    }
  } else {
    await copyFile(
      resolve(artifact, "Target.app/Contents/MacOS/foreign-popup"),
      binary,
    );
  }
  await writeFile(
    resolve(directory, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundle}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>${executable}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  signForTests(directory);
  return directory;
}
const targetBundle = "dev.novnski.macos-computer-use.fixture.foreign-target";
const targetApp = await packageFixture("Target", targetBundle);
const ordinaryApp = await packageFixture(
  "Popup",
  "dev.novnski.macos-computer-use.fixture.foreign-popup",
);
const protectedApp = await packageFixture(
  "Protected",
  "dev.novnski.macos-computer-use.fixture.foreign-protected",
  "SecurityAgent",
);
const appleApp = await packageFixture(
  "Apple",
  "com.apple.macos-computer-use.foreign-control",
);
const focus = frontmostApp();
const client = new Client({ name: "foreign-popup-e2e", version: "1" });
const launched: BackgroundApp[] = [];
const evidence: unknown[] = [];
const calls: unknown[] = [];
let phase = "setup";
let outcome = "failed";
let failure: string | undefined;
try {
  const targetStatePath = resolve(artifact, "target.json");
  const target = await launchInBackground(
    targetApp,
    [targetStatePath, "target"],
    async () => {
      const state = await readState(targetStatePath);
      return state.windowId > 0 && state.compositorReady
        ? state.pid
        : undefined;
    },
  );
  launched.push(target);
  assert.equal(
    (await readState(targetStatePath)).windowSubrole,
    "AXStandardWindow",
  );
  const worker = await stageTestWorker(root);
  await client.connect(
    new StdioClientTransport({
      ...productLaunch(root, "mcp", {
        ...process.env,
        MACOS_COMPUTER_USE_APP_PATH: worker,
        MACOS_COMPUTER_USE_SOCKET_PATH: socketPath(),
        MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
        MACOS_COMPUTER_USE_STRUCTURED_CONTENT: "on",
      }),
      stderr: "pipe",
    }),
  );
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool(
      { name, arguments: args },
      { timeout: 30_000 },
    );
    calls.push({ phase, name, args, result: result.structuredContent });
    assert.notEqual(
      result.isError,
      true,
      JSON.stringify(result.structuredContent),
    );
    const envelope = result.structuredContent as
      | { ok?: unknown; data?: unknown }
      | undefined;
    assert.ok(
      envelope && typeof envelope === "object" && !Array.isArray(envelope),
      `${name} envelope is an object`,
    );
    assert.equal(envelope.ok, true, `${name} has a successful public envelope`);
    assert.ok(
      envelope.data &&
        typeof envelope.data === "object" &&
        !Array.isArray(envelope.data),
      `${name} data is an object`,
    );
    return envelope.data as Record<string, unknown>;
  };
  let actions = 0;
  for (const [mode, app, expected] of [
    ["claim", ordinaryApp, true],
    ["ordinary", ordinaryApp, false],
    ["slow", ordinaryApp, false],
    ["ambiguous", ordinaryApp, false],
    ["claim", protectedApp, null],
    ["claim", appleApp, false],
  ] as const) {
    phase = `${evidence.length}:${mode}:baseline`;
    const observed = await call("macos_observe", {
      app: targetBundle,
      format: "json",
    });
    const button = (
      observed.elements as Array<{ title: string; elementId: string }>
    ).find((row) => row.title === "Allow");
    assert.ok(button);
    await call("macos_click", {
      observationId: observed.observationId,
      elementId: button.elementId,
    });
    actions++;
    assert.equal((await readState(targetStatePath)).actions, actions);
    const statePath = resolve(artifact, `popup-${evidence.length}.json`);
    const popup = await launchInBackground(app, [statePath, mode], async () => {
      const state = await readState(statePath);
      return state.windowId > 0 && state.compositorReady
        ? state.pid
        : undefined;
    });
    launched.push(popup);
    try {
      const before = await readState(statePath);
      assert.equal(
        before.compositorReady,
        true,
        "popup is independently present in the compositor",
      );
      let afterDenial = before;
      if (expected === null) {
        phase = `${evidence.length}:${mode}:protected-denial`;
        const denied = await client.callTool({
          name: "macos_observe",
          arguments: { app: String(before.pid) },
        });
        calls.push({ phase, result: denied.structuredContent });
        assert.equal(denied.isError, true);
        assert.equal(
          (denied.structuredContent as { error?: { code: string } }).error
            ?.code,
          "security_dialog_protected",
        );
        assert.equal(
          denied.content.some((item) => item.type === "image"),
          false,
        );
        assert.equal(
          (denied.structuredContent as { data?: unknown }).data,
          null,
        );
        afterDenial = await readState(statePath);
        calls.push({ phase, before, after: afterDenial });
        assert.ok(
          afterDenial.roleReads - before.roleReads <= 1,
          "direct denial only runs the bounded static prompt probe",
        );
        assert.equal(afterDenial.buttonTitleReads, 0);
        assert.equal(afterDenial.secureValueReads, 0);
        assert.equal(afterDenial.editableValueReads, 0);
        assert.equal(afterDenial.actions, 0);
      }
      phase = `${evidence.length}:${mode}:popup-read`;
      const started = Date.now();
      const report = await call("macos_blockers", { app: targetBundle });
      const elapsedMs = Date.now() - started;
      assert.equal(
        typeof report.blocked,
        "boolean",
        "blocker report has blocked flag",
      );
      assert.ok(
        Array.isArray(report.blockers),
        "blocker report has blocker array",
      );
      assert.equal(
        typeof report.checkedAt,
        "string",
        "blocker report has a timestamp",
      );
      assert.equal(typeof report.windowNamesReadable, "boolean");
      assert.equal(
        (report.target as { pid?: number } | undefined)?.pid,
        target.pid,
      );
      let reported: Row[];
      if (expected === null && !Object.hasOwn(report, "distractions")) {
        // The public serializer omits empty lists. This is expected only for this protected-negative case.
        reported = [];
      } else {
        assert.ok(
          Array.isArray(report.distractions),
          `ready ${mode} popup requires a distraction array: ${JSON.stringify(report)}`,
        );
        reported = report.distractions as Row[];
      }
      for (const row of reported) {
        assert.ok(row && typeof row === "object" && !Array.isArray(row));
        assert.ok(Number.isSafeInteger(row.ownerPid) && row.ownerPid > 0);
        assert.equal(typeof row.systemLookalike, "boolean");
        assert.equal(typeof row.appearedAfterLastAction, "boolean");
        assert.ok(
          Array.isArray(row.buttons) && Array.isArray(row.buttonElementIds),
        );
      }
      const rows = reported.filter((row) => row.ownerPid === before.pid);
      const state = await readState(statePath);
      if (expected === null) {
        assert.equal(
          rows.length,
          0,
          "protected fallback must not enter foreign distraction classification",
        );
        calls.push({ phase, before: afterDenial, after: state });
        assert.ok(
          state.roleReads - afterDenial.roleReads <= 1,
          "blocker read only runs its bounded static prompt probe",
        );
        assert.equal(
          state.buttonTitleReads,
          0,
          "protected controls never enter foreign-window summarization",
        );
        const protectedBlocker = (
          report.blockers as Record<string, unknown>[]
        ).find((row) => row.ownerPid === before.pid);
        assert.ok(protectedBlocker);
        assert.equal(protectedBlocker.protected, true);
        assert.equal(protectedBlocker.readable, false);
        assert.equal(protectedBlocker.agentMayDismiss, false);
        assert.deepEqual(protectedBlocker.buttonElementIds, []);
      } else {
        assert.ok(rows.length > 0, "new foreign popup is reported");
        for (const row of rows) {
          const expectedWindow: boolean =
            mode === "ambiguous" ? row.windowId === state.windowId : expected;
          assert.equal(row.systemLookalike, expectedWindow);
          assert.equal(row.appearedAfterLastAction, true);
          assert.deepEqual(row.buttonElementIds, []);
          assert.equal(row.title, "");
          if (expectedWindow) {
            assert.match(row.text, /macOS Security Alert/);
            assert.ok(row.buttons.includes("Allow"));
          }
          if (mode === "ambiguous" && !expectedWindow) {
            assert.equal(row.text, "");
            assert.deepEqual(row.buttons, []);
          }
        }
        if (mode === "ambiguous") {
          assert.ok(rows.some((row) => row.windowId === state.windowId));
          assert.ok(
            rows.some((row) => row.windowId === state.duplicateWindowId),
          );
        }
        assert.equal(report.blocked, false);
      }
      if (mode === "slow")
        assert.ok(elapsedMs < 2_000, `slow scan bounded at ${elapsedMs}ms`);
      assert.equal(state.actions, 0);
      assert.equal(state.secureValueReads, 0);
      assert.equal(state.editableValueReads, 0);
      assert.equal((await readState(targetStatePath)).actions, actions);
      assertUserFocusKept(focus, `foreign popup ${mode}`);
      evidence.push({ mode, expected, elapsedMs, report, before, state });
    } finally {
      popup.kill();
      await popup.exited;
      launched.splice(launched.indexOf(popup), 1);
    }
  }
  outcome = "passed";
} catch (error) {
  failure =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
} finally {
  await client.close().catch(() => {});
  for (const process of launched.reverse()) {
    process.kill();
    await process.exited;
  }
  await writeFile(
    resolve(artifact, "result.json"),
    JSON.stringify(
      {
        outcome,
        failure,
        evidence,
        phase,
        calls,
        repeat:
          "bun run vm run 27 foreign-popup (after registering this draft suite)",
      },
      null,
      2,
    ),
  );
}
assert.equal(outcome, "passed", failure ?? "foreign popup E2E failed");
console.log(JSON.stringify({ outcome, artifact }));
