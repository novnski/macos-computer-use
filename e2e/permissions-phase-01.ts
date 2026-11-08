// Ordered permissions scenario phase 1; the entry owns cleanup and artifacts.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
export async function phase1(suiteContext: {
  buildFixture: typeof import("./permissions.js").buildFixture;
  client: typeof import("./permissions.js").client;
  root: typeof import("./permissions.js").root;
  env: typeof import("./permissions.js").env;
  check: typeof import("./permissions.js").check;
  evidence: typeof import("./permissions.js").evidence;
  app: typeof import("./permissions.js").app;
  version: typeof import("./permissions.js").version;
  build: typeof import("./permissions.js").build;
  machine: typeof import("./permissions.js").machine;
  atLeast: typeof import("./permissions.js").atLeast;
  fixture: typeof import("./permissions.js").fixture;
}) {
  const {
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
  } = suiteContext;

  await buildFixture();
  await client.connect(
    new StdioClientTransport({
      ...productLaunch(root, "mcp", env),
      stderr: "pipe",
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
  // an operator sets it, in the defaults domain the staged test worker reads. In the VM the Rust
  // engine reads `<bundle id>.e2e` (or an explicit settings domain), never the user's real domain.
  // No script runs here, so nothing can prompt.
  const workerId = spawnSync(
    "/usr/bin/defaults",
    ["read", resolve(app, "Contents/Info"), "CFBundleIdentifier"],
    { encoding: "utf8" },
  ).stdout.trim();
  const settingsDomain =
    (env as Record<string, string | undefined>)
      .MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN ?? `${workerId}.e2e`;
  check(
    "macos_permissions reports the Automation prompt default (unset: never)",
    first.automationPrompt === "never",
    { automationPrompt: first.automationPrompt, workerId, settingsDomain },
  );
  spawnSync("/usr/bin/defaults", [
    "write",
    settingsDomain,
    "AutomationPrompt",
    "allow",
  ]);
  let allowed: unknown;
  for (let attempt = 0; attempt < 20 && allowed !== "allow"; attempt++) {
    allowed = (await call()).automationPrompt;
    if (allowed !== "allow") await new Promise((r) => setTimeout(r, 100));
  }
  spawnSync("/usr/bin/defaults", [
    "delete",
    settingsDomain,
    "AutomationPrompt",
  ]);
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
    RecognizeDocumentsRequest:
      atLeast("26.0") &&
      launched.symbols.$s6Vision25RecognizeDocumentsRequestVMn,
    "NSPasteboard.accessBehavior":
      atLeast("15.4") && launched.selectors["NSPasteboard.accessBehavior"],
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
  check(
    "public API probes use actual runtime symbol and selector evidence",
    capabilities.entries.RecognizeDocumentsRequest.resolution === "dlsym" &&
      capabilities.entries["NSPasteboard.accessBehavior"].resolution ===
        "objc_selector" &&
      typeof launched.symbols.$s6Vision25RecognizeDocumentsRequestVMn ===
        "boolean" &&
      typeof launched.selectors["NSPasteboard.accessBehavior"] === "boolean",
    {
      document: capabilities.entries.RecognizeDocumentsRequest,
      pasteboard: capabilities.entries["NSPasteboard.accessBehavior"],
      selectors: launched.selectors,
    },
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
  return { call, first, second, workerPid, capabilities, launched };
}
