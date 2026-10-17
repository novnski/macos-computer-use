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
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { assertUserFocusKept, frontmostApp } from "./focus-guard.js";
import { signForTests } from "./sign.js";
import { socketPath } from "./socket-dir.js";
import { removeStoppedSocket, stageTestWorker } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const directory = resolve(
  root,
  `artifacts/permissions-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
await mkdir(directory, { recursive: true });
assert.ok(existsSync(resolve(root, "dist/server.js")), "Run bun run build");
// One stable per-user path for every checkout's E2E worker (one capture approval).
const app = await stageTestWorker(root);
const socket = socketPath();
assert.ok(existsSync(app), "Run bun run build");

const focusAtStart = frontmostApp();
const checks: { check: string; passed: boolean; detail?: unknown }[] = [];
const blocked: { check: string; reason: string }[] = [];
function check(name: string, passed: boolean, detail?: unknown) {
  checks.push({
    check: name,
    passed,
    ...(detail === undefined ? {} : { detail }),
  });
  console.error(`${passed ? "✓" : "✗"} ${name}`);
}
async function run(cmd: string[]) {
  const child = Bun.spawn(cmd, { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const code = await child.exited;
  if (code) throw new Error(`${cmd.join(" ")} failed (${code}): ${err || out}`);
  return out.trim();
}
const version = await run(["sw_vers", "-productVersion"]);
const build = await run(["sw_vers", "-buildVersion"]);
const machine = await run(["uname", "-m"]);
const atLeast = (wanted: string) => {
  const [a = 0, b = 0, c = 0] = wanted.split(".").map(Number);
  const [x = 0, y = 0, z = 0] = version.split(".").map(Number);
  return x !== a ? x > a : y !== b ? y > b : z >= c;
};

type WorkerReply = {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
};
/** A persistent daemon connection (one worker session); requests answer in order. */
function workerSession(): Promise<{
  request(method: string, args?: Record<string, unknown>): Promise<WorkerReply>;
  close(): void;
}> {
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
function workerRequest(
  method: string,
  args: Record<string, unknown> = {},
  raw?: string,
): Promise<{
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
}> {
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

const fixtureApp = resolve(
  root,
  "build/macOS Computer Use Permissions Fixture.app",
);
async function buildFixture() {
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
    "native/PrivacyStatus.swift",
    "-o",
    resolve(fixtureApp, "Contents/MacOS/permissions-fixture"),
  ]);
  signForTests(fixtureApp);
}
type FixtureReport = {
  pid: number;
  parentPid: number;
  responsiblePid: number | null;
  symbols: Record<string, boolean>;
  classes: Record<string, boolean>;
  screenAccess: Record<string, unknown>;
  pasteboard: Record<string, unknown>;
};
async function fixture(launch: "launchservices" | "direct") {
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

const env = {
  ...(process.env as Record<string, string>),
  MACOS_COMPUTER_USE_APP_PATH: app,
  MACOS_COMPUTER_USE_SOCKET_PATH: socket,
  MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
};
const client = new Client({ name: "permissions-e2e", version: "1" });
let outcome = "failed";
let failure: string | undefined;
const evidence: Record<string, unknown> = {
  macOS: version,
  build,
  machine,
};
let original: unknown;
let originalSaved = false;
/** The last text this suite put on the clipboard; restore only while it is still there. */
let ours: string | undefined;
try {
  await buildFixture();
  await client.connect(
    new StdioClientTransport({
      command: "node",
      args: [resolve(root, "dist/server.js")],
      stderr: "pipe",
      env,
    }),
  );
  const tools = (await client.listTools()).tools;
  const tool = tools.find((item) => item.name === "macos_permissions");
  check(
    "macos_permissions is listed as read-only",
    tool?.annotations?.readOnlyHint === true,
    tool?.annotations,
  );
  const call = async () => {
    const result = await client.callTool({
      name: "macos_permissions",
      arguments: {},
    });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    return (result.structuredContent as { data: Record<string, unknown> }).data;
  };
  const first = await call();
  const second = await call();
  const workerPid = first.pid as number;
  evidence.workerPid = workerPid;
  evidence.bundlePath = first.bundlePath;

  // A grant made while the worker runs (docs/features/tool-loop.md, section 8): a child of the
  // worker reads the stored grant (it only preflights; nothing prompts), and the report says
  // whether this process waits for a restart to use it.
  const probeStarted = Date.now();
  const probe = spawnSync(
    resolve(app, "Contents/MacOS/macos-computer-use-worker"),
    ["--screen-access-probe"],
    { encoding: "utf8", timeout: 5000 },
  );
  const probeMs = Date.now() - probeStarted;
  evidence.screenAccessProbe = {
    status: probe.status,
    stdout: probe.stdout.trim(),
    ms: probeMs,
  };
  check(
    "the screen access probe answers granted or denied and exits",
    probe.status === 0 && ["granted", "denied"].includes(probe.stdout.trim()),
    evidence.screenAccessProbe,
  );
  // The operator's AutomationPrompt default (docs/features/tool-loop.md, section 11r), set the way
  // an operator sets it, in the staged test worker's own defaults domain only. No script runs here,
  // so nothing can prompt.
  const workerId = spawnSync(
    "/usr/bin/defaults",
    ["read", resolve(app, "Contents/Info"), "CFBundleIdentifier"],
    { encoding: "utf8" },
  ).stdout.trim();
  check(
    "macos_permissions reports the Automation prompt default (unset: never)",
    first.automationPrompt === "never",
    { automationPrompt: first.automationPrompt, workerId },
  );
  spawnSync("/usr/bin/defaults", [
    "write",
    workerId,
    "AutomationPrompt",
    "allow",
  ]);
  let allowed: unknown;
  for (let attempt = 0; attempt < 20 && allowed !== "allow"; attempt++) {
    allowed = (await call()).automationPrompt;
    if (allowed !== "allow") await new Promise((r) => setTimeout(r, 100));
  }
  spawnSync("/usr/bin/defaults", ["delete", workerId, "AutomationPrompt"]);
  check(
    "an operator's AutomationPrompt allow is read from the worker's defaults",
    allowed === "allow",
    { allowed },
  );
  check(
    "the probe agrees with a granted worker, and nothing waits for a restart",
    first.screenRecording !== true ||
      (probe.stdout.trim() === "granted" &&
        first.screenRecordingPendingRestart === false),
    {
      screenRecording: first.screenRecording,
      pending: first.screenRecordingPendingRestart,
    },
  );

  // Capability report.
  const capabilities = first.capabilities as {
    schema: number;
    os: { name: string; version: string; build: string };
    arch: string;
    translated: boolean;
    entries: Record<
      string,
      {
        available: boolean;
        kind: string;
        resolution: string;
        since?: string;
        source: string;
        use: string;
        detail?: string;
      }
    >;
    available: string[];
    unavailable: string[];
  };
  evidence.capabilities = capabilities;
  check("capabilities schema 1", capabilities?.schema === 1);
  check(
    "capabilities OS matches sw_vers",
    capabilities.os.version === version && capabilities.os.build === build,
    capabilities.os,
  );
  check(
    "capabilities arch matches uname",
    capabilities.arch === machine && capabilities.translated === false,
    { arch: capabilities.arch, translated: capabilities.translated },
  );
  const required = [
    "CGEventSetWindowLocation",
    "SLEventPostToPid",
    "CGVirtualDisplay",
    "SLSCopyManagedDisplaySpaces",
    "_AXUIElementGetWindow",
    "SCRecordingOutput",
    "RecognizeDocumentsRequest",
    "AudioHardwareCreateProcessTap",
    "NSPasteboard.accessBehavior",
  ];
  check(
    "every required capability is reported",
    required.every((id) => id in capabilities.entries),
    Object.keys(capabilities.entries),
  );
  const ids = Object.keys(capabilities.entries);
  check(
    "available and unavailable partition the entries",
    [...capabilities.available, ...capabilities.unavailable].sort().join() ===
      ids.sort().join() &&
      capabilities.available.every(
        (id) => capabilities.entries[id].available,
      ) &&
      capabilities.unavailable.every(
        (id) => !capabilities.entries[id].available,
      ),
  );
  check(
    "entries carry kind, source, use and resolution",
    Object.values(capabilities.entries).every(
      (entry) =>
        ["public", "private"].includes(entry.kind) &&
        entry.source &&
        entry.use &&
        entry.resolution,
    ),
  );
  const publicEntries = Object.entries(capabilities.entries).filter(
    ([, entry]) => entry.kind === "public",
  );
  check(
    "public entries agree with the OS version",
    publicEntries.every(
      ([, entry]) =>
        entry.since !== undefined &&
        (entry.available ? atLeast(entry.since) : true),
    ) &&
      publicEntries
        .filter(([, entry]) => entry.resolution === "os_version")
        .every(([, entry]) => entry.available === atLeast(entry.since ?? "99")),
    publicEntries.map(([id, entry]) => ({
      id,
      since: entry.since,
      available: entry.available,
    })),
  );
  check(
    "capability report is stable across reads",
    JSON.stringify(second.capabilities) === JSON.stringify(first.capabilities),
  );

  // An independent probe in another process: same machine, same answers for presence.
  const launched = await fixture("launchservices");
  const direct = await fixture("direct");
  evidence.fixture = { launched, direct };
  const independent = {
    ...launched.symbols,
    CGVirtualDisplay: [
      "CGVirtualDisplay",
      "CGVirtualDisplayDescriptor",
      "CGVirtualDisplaySettings",
      "CGVirtualDisplayMode",
    ].every((name) => launched.classes[name]),
    SCRecordingOutput: launched.classes.SCRecordingOutput,
  };
  const mismatches = Object.entries(independent).filter(
    ([id, present]) =>
      capabilities.entries[id] &&
      capabilities.entries[id].available !== present,
  );
  check(
    "worker presence matches an independent probe",
    mismatches.length === 0,
    { mismatches, independent },
  );

  // R1 premise and fix, observed: a direct spawn is charged to its spawner; LaunchServices is not.
  check(
    "direct spawn is charged to the spawning host",
    direct.responsiblePid !== null && direct.responsiblePid !== direct.pid,
    { pid: direct.pid, responsiblePid: direct.responsiblePid },
  );
  check(
    "LaunchServices launch is its own responsible process",
    launched.responsiblePid === launched.pid,
    { pid: launched.pid, responsiblePid: launched.responsiblePid },
  );

  // Paste from Other Apps.
  const pasteboard = first.pasteboard as {
    available: boolean;
    behavior: string;
    raw: number | null;
    programmaticReads: string;
    settingsURL?: string;
    settingsPane?: string;
  };
  evidence.pasteboard = pasteboard;
  const behaviors: Record<string, number | null> = {
    not_applicable: null,
    default: 0,
    ask: 1,
    always_allow: 2,
    always_deny: 3,
  };
  check(
    "pasteboard availability follows macOS 15.4",
    pasteboard.available === atLeast("15.4"),
    pasteboard,
  );
  check(
    "pasteboard behavior is consistent with the raw value",
    pasteboard.behavior in behaviors
      ? behaviors[pasteboard.behavior] === pasteboard.raw
      : pasteboard.behavior === "unknown",
    pasteboard,
  );
  check(
    "pasteboard deep link names Privacy_Pasteboard",
    !pasteboard.available ||
      (pasteboard.settingsPane === "Privacy_Pasteboard" &&
        pasteboard.settingsURL ===
          "x-apple.systempreferences:com.apple.preference.security?Privacy_Pasteboard"),
  );
  check(
    "capability entry agrees with pasteboard availability",
    capabilities.entries["NSPasteboard.accessBehavior"].available ===
      pasteboard.available,
  );

  // Passive screen access.
  const screen = first.screenAccess as {
    passive: boolean;
    screenRecordingGrant: boolean;
    windowTitles: string;
    state: string;
    remoteDesktopPane: boolean;
    evidence: string;
  };
  evidence.screenAccess = screen;
  const expectedState = screen.screenRecordingGrant
    ? "granted"
    : screen.windowTitles === "visible"
      ? screen.remoteDesktopPane
        ? "possibly_remote_desktop"
        : "unknown"
      : screen.windowTitles === "hidden"
        ? "missing"
        : "unknown";
  check(
    "screenAccess is passive and labelled inferred",
    screen.passive === true && screen.evidence === "inferred",
  );
  check(
    "screenAccess grant matches the raw preflight field",
    screen.screenRecordingGrant === first.screenRecording,
  );
  check(
    "screenAccess state follows its evidence",
    screen.state === expectedState,
    screen,
  );
  check(
    "Remote Desktop pane follows macOS 15",
    screen.remoteDesktopPane === atLeast("15.0"),
  );
  const consentBefore = first.screenCapture as {
    state: string;
    checkedAt?: string;
  };
  const consentAfter = second.screenCapture as {
    state: string;
    checkedAt?: string;
  };
  check(
    "status reads never ran a capture check",
    consentBefore.checkedAt === consentAfter.checkedAt &&
      consentAfter.state === consentBefore.state &&
      (consentAfter.checkedAt === undefined ||
        consentAfter.checkedAt === consentBefore.checkedAt),
    { consentBefore, consentAfter },
  );
  const keepAlive = second.consentKeepAlive as
    | { pending: boolean; windowSeconds: number; exitDeferred: boolean }
    | undefined;
  check(
    "consent keep-alive is reported and idle without a refused capture",
    keepAlive?.windowSeconds === 300 &&
      keepAlive.pending ===
        ((consentAfter as { lastOutcome?: string }).lastOutcome ===
          "declined") &&
      keepAlive.exitDeferred === false,
    keepAlive,
  );
  blocked.push({
    check: "worker outlives a pending Screen Recording confirmation",
    reason:
      "Needs a real pending macOS confirmation; tests never raise one deliberately.",
  });
  const fixtureScreen = launched.screenAccess as {
    screenRecordingGrant: boolean;
    windowTitles: string;
    state: string;
  };
  if (fixtureScreen.screenRecordingGrant)
    blocked.push({
      check: "ungranted identity hides window titles",
      reason:
        "The fixture identity unexpectedly has Screen Recording; cannot observe the ungranted case.",
    });
  else if (fixtureScreen.windowTitles === "indeterminate")
    blocked.push({
      check: "ungranted identity hides window titles",
      reason: "No titled windows from other apps were on screen.",
    });
  else
    check(
      "ungranted identity: preflight false and titles hidden",
      fixtureScreen.windowTitles === "hidden" &&
        fixtureScreen.state === "missing",
      fixtureScreen,
    );
  if (first.screenRecording === true)
    check(
      "granted worker sees other apps' window titles",
      screen.windowTitles !== "hidden",
      screen,
    );

  // cua.getState() carries the capability summary.
  const state = await client.callTool({
    name: "js",
    arguments: {
      code: "const s = await cua.getState({emit:false}); nodeRepl.write('E2E:'+JSON.stringify(s.capabilities ?? null))",
      timeout_ms: 20000,
    },
  });
  const stateText = (state.content as { type: string; text?: string }[])
    .filter((item) => item.type === "text")
    .map((item) => item.text ?? "")
    .find((text) => text.startsWith("E2E:"));
  const summary = JSON.parse(stateText?.slice(4) ?? "null") as {
    os: string;
    arch: string;
    translated: boolean;
    available: string[];
    unavailable: string[];
  } | null;
  evidence.getStateCapabilities = summary;
  check(
    "cua.getState() includes the capability summary",
    summary !== null &&
      summary.os === version &&
      summary.arch === machine &&
      JSON.stringify(summary.available) ===
        JSON.stringify(capabilities.available) &&
      JSON.stringify(summary.unavailable) ===
        JSON.stringify(capabilities.unavailable),
    summary,
  );

  // Mandatory feedback: passive calls leave the menu-bar item hidden; a non-passive call runs
  // inside a feedback frame, so its session shows the item until the turn ends.
  const session = await workerSession();
  try {
    const before = (await session.request("feedback")).result ?? {};
    check(
      "passive calls leave the menu-bar item hidden",
      before.statusItemVisible === false,
      {
        statusItemVisible: before.statusItemVisible,
        activeSessions: before.activeSessions,
      },
    );
    const used = await session.request("clipboard", { operation: "readText" });
    const during = (await session.request("feedback")).result ?? {};
    const targets = (during.targets ?? []) as {
      name: string;
      operation: string;
      sessions: string[];
    }[];
    evidence.statusItem = during.statusItem;
    check(
      "a clipboard call shows the menu-bar item with its row",
      used.ok === true &&
        during.statusItemVisible === true &&
        targets.some((target) => target.operation === "clipboard"),
      {
        statusItemVisible: during.statusItemVisible,
        targets,
        error: used.error,
      },
    );
    const placement = during.statusItem as
      | {
          likelyHidden?: boolean;
          notchedDisplays?: {
            display: string;
            hiddenBehindCameraHousing: boolean;
          }[];
        }
      | undefined;
    check(
      "status item placement is reported",
      typeof placement?.likelyHidden === "boolean",
      placement,
    );
    if (placement?.likelyHidden)
      blocked.push({
        check: "status item can be seen",
        reason: `Finding: the menu-bar item is likely hidden (${JSON.stringify(placement)}); the agent cursor on the target window is the fallback cue.`,
      });
    await session.request("turn_ended");
    const after = (await session.request("feedback")).result ?? {};
    check(
      "ending the turn hides the menu-bar item again",
      after.statusItemVisible === false,
      {
        statusItemVisible: after.statusItemVisible,
        activeSessions: after.activeSessions,
      },
    );
  } finally {
    session.close();
  }

  // Clipboard through the worker: identity, typed round trip, large line, limits, restore.
  const saved = await workerRequest("clipboard", { operation: "read" });
  if (!saved.ok && saved.error?.code === "clipboard_access_denied") {
    blocked.push({
      check: "clipboard round trip",
      reason: saved.error.message,
    });
  } else {
    assert.ok(saved.ok, JSON.stringify(saved.error));
    original = saved.result?.items;
    originalSaved = true;
    const token = `macos-computer-use permissions e2e ${Date.now()} Ω🙂`;
    const write = await workerRequest("clipboard", {
      operation: "writeText",
      text: token,
    });
    if (write.ok) ours = token;
    const read = await workerRequest("clipboard", { operation: "readText" });
    const identity = read.result?.identity as {
      workerPid: number;
      childPid: number;
      responsiblePid: number | null;
      bundleId: string;
    };
    evidence.clipboardIdentity = identity;
    check(
      "clipboard writeText/readText round trip through the worker",
      write.ok && read.ok && read.result?.text === token,
      { write: write.error, read: read.error },
    );
    check(
      "clipboard child runs under the worker identity",
      identity?.workerPid === workerPid &&
        identity.childPid !== workerPid &&
        identity.bundleId === "dev.novnski.macos-computer-use.worker",
      identity,
    );
    if (identity?.responsiblePid === null)
      blocked.push({
        check: "clipboard responsible process",
        reason: "responsibility SPI unavailable",
      });
    else
      check(
        "macOS holds the worker responsible for the clipboard child",
        identity?.responsiblePid === workerPid,
        identity,
      );
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQSX79HwAEkwJyez9mOgAAAABJRU5ErkJggg==";
    const typed = await workerRequest("clipboard", {
      operation: "write",
      items: [
        {
          entries: [
            { mimeType: "text/plain", text: "typed plain" },
            { mimeType: "text/html", text: "<b>typed bold</b>" },
            { mimeType: "image/png", base64: png },
          ],
        },
      ],
    });
    if (typed.ok) ours = "typed plain";
    const typedRead = await workerRequest("clipboard", { operation: "read" });
    const entries =
      ((typedRead.result?.items as {
        entries: { mimeType: string; text?: string; base64?: string }[];
      }[]) ?? [])[0]?.entries ?? [];
    check(
      "typed text/html/png round trip",
      typed.ok &&
        entries.some(
          (entry) =>
            entry.mimeType === "text/html" &&
            entry.text?.includes("typed bold"),
        ) &&
        entries.some(
          (entry) => entry.mimeType === "image/png" && entry.base64 === png,
        ),
      entries.map((entry) => entry.mimeType),
    );
    const large = "x".repeat(2 * 1024 * 1024);
    const largeWrite = await workerRequest("clipboard", {
      operation: "writeText",
      text: large,
    });
    if (largeWrite.ok) ours = large;
    // Another session watches the menu-bar state while the large read is in flight.
    const observer = await workerSession();
    let polling = true;
    let observedDuringCall = false;
    const watching = (async () => {
      while (polling) {
        const state = (await observer.request("feedback")).result ?? {};
        const rows = (state.targets ?? []) as {
          operation: string;
          busy: boolean;
        }[];
        if (
          state.statusItemVisible === true &&
          rows.some((row) => row.operation === "clipboard" && row.busy)
        )
          observedDuringCall = true;
      }
    })();
    const largeRead = await workerRequest("clipboard", {
      operation: "readText",
    });
    polling = false;
    await watching;
    observer.close();
    if (observedDuringCall)
      check("menu-bar item visible and busy while a call is in flight", true);
    else
      blocked.push({
        check: "menu-bar item visible and busy while a call is in flight",
        reason: "Inconclusive: the call finished between two state reads.",
      });
    check(
      "a 2 MiB clipboard line crosses the worker socket",
      largeWrite.ok &&
        (largeRead.result?.text as string | undefined)?.length === large.length,
      {
        write: largeWrite.error,
        length: (largeRead.result?.text as string | undefined)?.length,
      },
    );
    const otherLarge = await workerRequest(
      "feedback",
      {},
      `${JSON.stringify({ id: 1, method: "feedback", padding: large })}\n`,
    );
    check(
      "other methods keep the 1 MB request limit",
      !otherLarge.ok && otherLarge.error?.code === "invalid_request",
      otherLarge.error,
    );
    const invalid = await workerRequest("clipboard", { operation: "erase" });
    check(
      "unknown clipboard operation is refused",
      !invalid.ok && invalid.error?.code === "clipboard_invalid",
      invalid.error,
    );
    const malformed = await workerRequest("clipboard", {
      operation: "write",
      items: [{ entries: [{ mimeType: "image/png", base64: "%%%" }] }],
    });
    const afterMalformed = await workerRequest("clipboard", {
      operation: "readText",
    });
    check(
      "malformed write is refused before clearing",
      !malformed.ok &&
        malformed.error?.code === "clipboard_invalid" &&
        (afterMalformed.result?.text as string | undefined)?.length ===
          large.length,
      malformed.error,
    );
    const tooLarge = await workerRequest("clipboard", {
      operation: "writeText",
      text: "y".repeat(17 * 1024 * 1024),
    });
    check(
      "over-limit clipboard content is refused",
      !tooLarge.ok && tooLarge.error?.code === "clipboard_too_large",
      tooLarge.error,
    );
    const counted = await call();
    const served = (counted.clipboardIdentity as { served: number }).served;
    check(
      "permissions reports served clipboard requests",
      served >= 8,
      counted.clipboardIdentity,
    );
  }
  blocked.push({
    check: "paste lease refuses Deny before reading",
    reason:
      "Requires setting Paste from Other Apps to Deny in System Settings; not changed by tests.",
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
