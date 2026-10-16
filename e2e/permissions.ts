// Permission identity, pasteboard privacy and capability report, through real processes:
//   bun e2e/permissions.ts   (run under the shared E2E lock; needs `bun run build` first)
// - an MCP client calls desktop_permissions and js/cua.getState() on this checkout's server
// - the worker runs on a private daemon socket, launched through LaunchServices like a user install
// - clipboard requests go straight to the worker's clipboard method
// - an ungranted fixture app (dev.novnski.desktop-use.fixture.permissions) provides an
//   independent symbol probe and the passive status for a second identity
// Background only: nothing is activated, the fixture launches with `open -g`, and the suite fails
// if the frontmost app changed. Clipboard contents never reach the artifacts; the original is
// restored unless someone else replaced the clipboard meanwhile.
// Writes artifacts/permissions-<time>/result.json.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { stageTestWorker } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const directory = resolve(
  root,
  `artifacts/permissions-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
await mkdir(directory, { recursive: true });
assert.ok(existsSync(resolve(root, "dist/server.js")), "Run bun run build");
// One stable per-user path for every checkout's E2E worker (one capture approval).
const app = await stageTestWorker(root);
const socket = resolve(
  homedir(),
  `Library/Caches/desktop-use-mcp/p-${process.pid}.sock`,
);
assert.ok(existsSync(app), "Run bun run build");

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

const fixtureApp = resolve(root, "build/Desktop Use Permissions Fixture.app");
async function buildFixture() {
  await mkdir(resolve(fixtureApp, "Contents/MacOS"), { recursive: true });
  await writeFile(
    resolve(fixtureApp, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.desktop-use.fixture.permissions</string><key>CFBundleName</key><string>Desktop Use Permissions Fixture</string><key>CFBundleExecutable</key><string>permissions-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/></dict></plist>`,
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
  await run(["codesign", "--force", "--sign", "-", fixtureApp]);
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
  if (launch === "launchservices")
    await run(["/usr/bin/open", "-W", "-n", "-g", fixtureApp, "--args", out]);
  else
    await run([resolve(fixtureApp, "Contents/MacOS/permissions-fixture"), out]);
  return JSON.parse(await readFile(out, "utf8")) as FixtureReport;
}

const env = {
  ...(process.env as Record<string, string>),
  DESKTOP_USE_APP_PATH: app,
  DESKTOP_USE_SOCKET_PATH: socket,
  DESKTOP_USE_WORKER_MODE: "daemon",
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
let frontmostBefore: number | undefined;
let callPermissions: (() => Promise<Record<string, unknown>>) | undefined;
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
  const tool = tools.find((item) => item.name === "desktop_permissions");
  check(
    "desktop_permissions is listed as read-only",
    tool?.annotations?.readOnlyHint === true,
    tool?.annotations,
  );
  const call = async () => {
    const result = await client.callTool({
      name: "desktop_permissions",
      arguments: {},
    });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    return (result.structuredContent as { data: Record<string, unknown> }).data;
  };
  callPermissions = call;
  const first = await call();
  frontmostBefore = first.frontmostPid as number;
  const second = await call();
  const workerPid = first.pid as number;
  evidence.workerPid = workerPid;
  evidence.bundlePath = first.bundlePath;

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
    const token = `desktop-use permissions e2e ${Date.now()} Ω🙂`;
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
        identity.bundleId === "dev.novnski.desktop-use.worker",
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
    const largeRead = await workerRequest("clipboard", {
      operation: "readText",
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
  // Background-only suite: the frontmost app must be the same as when it started.
  if (frontmostBefore !== undefined && callPermissions) {
    const after = await callPermissions().catch(() => undefined);
    const frontmostAfter = after?.frontmostPid as number | undefined;
    const name = async (pid?: number) =>
      pid
        ? await run(["ps", "-o", "comm=", "-p", String(pid)]).catch(() => "?")
        : "?";
    evidence.frontmost = {
      before: { pid: frontmostBefore, app: await name(frontmostBefore) },
      after: { pid: frontmostAfter, app: await name(frontmostAfter) },
    };
    check(
      "frontmost app unchanged by the suite",
      frontmostAfter === frontmostBefore,
      evidence.frontmost,
    );
  }
  outcome =
    !failure && checks.length > 0 && checks.every((item) => item.passed)
      ? "passed"
      : "failed";
  await client.close().catch(() => {});
  await workerRequest("shutdown_if_idle").catch(() => {});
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
