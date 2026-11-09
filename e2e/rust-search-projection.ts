// Production public MCP + native fixture + real engine IPC. Only the existing macOS 27 VM.
import assert from "node:assert/strict";
import {
  type ChildProcessWithoutNullStreams,
  execFileSync,
  spawn,
} from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { appBinary, privateEngineEnvironment } from "./rust-environment.js";
import {
  legacySearchOracle,
  normalizeSearchRows,
  type SearchQuery,
  type SearchRow,
} from "./rust-search-projection-oracle.js";
import {
  type OracleReadiness,
  stableSearchOracle,
} from "./rust-search-projection-readiness.js";
import { searchProjectionWire } from "./rust-search-projection-wire.js";
import { signForTests } from "./sign.js";

assert.equal(
  process.env.MACOS_COMPUTER_USE_E2E_VM,
  "1",
  "VM-only native search projection",
);
const root = resolve(import.meta.dir, "..");
const artifact = resolve(
  root,
  `artifacts/rust-search-projection-${Date.now()}`,
);
const privateDirectory = resolve(artifact, "private");
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
await chmod(privateDirectory, 0o700);
const fixtureDirectory = resolve(artifact, "Search Projection Fixture.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/search-fixture",
);
const fixtureState = resolve(privateDirectory, "fixture.json");
const bundleId = "dev.novnski.macos-computer-use.fixture.search-projection";
await mkdir(resolve(fixtureDirectory, "Contents/MacOS"), { recursive: true });
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/RustSearchProjectionFixture.swift",
    "-o",
    fixtureBinary,
  ],
  { cwd: root, stdio: "inherit" },
);
await writeFile(
  resolve(fixtureDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Search Projection Fixture</string><key>CFBundleExecutable</key><string>search-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);
const injector = resolve(privateDirectory, "external-input");
execFileSync("xcrun", ["swiftc", "e2e/ExternalInput.swift", "-o", injector], {
  cwd: root,
  stdio: "inherit",
});

type FixtureState = {
  pid: number;
  epoch: number;
  mode: string;
  presses: Record<string, number>;
  editedValue: string;
  secureValueReads: number;
  secureChildrenReads: number;
};
type SearchData = {
  observationId: string;
  elements?: SearchRow[];
  matches?: SearchRow[];
  searched: number;
  total: number;
  truncated: boolean;
  truncatedByTime?: boolean;
  appUnresponsive?: unknown;
  intervention?: {
    available: boolean;
    requiresRequery: boolean;
    quietRemainingMs: number;
    lastSource: string;
  };
  [key: string]: unknown;
};
type Result = {
  ok: boolean;
  data?: SearchData;
  error?: { code: string; message: string };
};
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  ),
);
const state = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(fixtureState, "utf8"));
async function until(
  test: () => boolean | Promise<boolean>,
  label: string,
  timeout = 10_000,
) {
  const deadline = Date.now() + timeout;
  while (!(await test())) {
    assert.ok(Date.now() < deadline, label);
    await Bun.sleep(50);
  }
}
async function reset(mode = "dense") {
  const epoch = (await state()).epoch;
  await writeFile(`${fixtureState}.cmd`, `${mode}\n`);
  await until(
    async () => (await state()).epoch > epoch && (await state()).mode === mode,
    `fixture reset ${mode}`,
  );
}
async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<Result> {
  const result = await client.callTool(
    { name, arguments: args },
    { timeout: 60_000 },
  );
  const structured = result.structuredContent as Result | undefined;
  assert.equal(
    typeof structured?.ok,
    "boolean",
    `${name} must return its public structured envelope`,
  );
  return structured as Result;
}
async function ok(client: Client, name: string, args: Record<string, unknown>) {
  const result = await call(client, name, args);
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.ok(result.data);
  return result.data;
}
const queryCases: SearchQuery[] = [
  { title: "Duplicate Save", limit: 1 },
  { title: "Duplicate Save", limit: 20 },
  { title: "Duplicate Save", limit: 200 },
  { role: "AXButton", title: "Save", interactive: true },
  { role: "axaxbutton", title: "Save" },
  { role: "textfield", value: "initial" },
  { text: "Description-only needle" },
  { title: "does-not-exist" },
  { title: "σ" },
  { title: "ς" },
  { title: "i\u0307" },
  { title: "STRASSE" },
  { title: "é" },
  { title: "e\u0301" },
  { text: "🚀" },
  { title: "  padded  " },
  { value: "fixture-search-secret-82b39" },
  { value: "[redacted]" },
];
const clients: { client: Client; transport: StdioClientTransport }[] = [];
const record: Record<string, unknown> = { outcome: "failed", artifact };
const userFront = frontmostApp();
let host: ChildProcessWithoutNullStreams | undefined;
let fixture: BackgroundApp | undefined;
let wire: Awaited<ReturnType<typeof searchProjectionWire>> | undefined;
const socket = resolve(privateDirectory, "engine.sock");
const relaySocket = resolve(privateDirectory, "relay.sock");
const stop = resolve(privateDirectory, "stop");
const ready = resolve(privateDirectory, "ready");
async function connect(name: string) {
  const serverEnv: Record<string, string> = {
    ...env,
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    MACOS_COMPUTER_USE_ENGINE_SOCKET: relaySocket,
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
    MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
  };
  delete serverEnv.MACOS_COMPUTER_USE_MIGRATION_PROBE;
  const transport = new StdioClientTransport({
    command: resolve(root, "dist/mcu-server"),
    env: serverEnv,
    stderr: "pipe",
  });
  const client = new Client({
    name: `search-projection-${name}`,
    version: "1",
  });
  clients.push({ client, transport });
  await client.connect(transport);
  return client;
}
function perceiveFrames(start = 0) {
  return (wire?.frames.slice(start) ?? []).filter(
    (frame) =>
      (frame.request.request as { method?: string } | undefined)?.method ===
      "perceive",
  );
}
try {
  fixture = await launchInBackground(
    fixtureDirectory,
    [fixtureState],
    async () => (existsSync(fixtureState) ? (await state()).pid : undefined),
  );
  host = spawn(appBinary(root), ["--engine-host"], {
    cwd: root,
    env: privateEngineEnvironment(
      root,
      {
        ...env,
        MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
        MACOS_COMPUTER_USE_READY_FILE: ready,
        MACOS_COMPUTER_USE_STOP_FILE: stop,
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
      },
      "engine-host",
    ),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let hostError = "";
  host.stderr.on("data", (chunk) => {
    hostError = `${hostError}${chunk}`.slice(-4000);
  });
  await until(
    () => (existsSync(ready) && existsSync(socket)) || host?.exitCode !== null,
    "private host readiness",
    15_000,
  );
  assert.equal(host.exitCode, null, hostError);
  wire = await searchProjectionWire(relaySocket, socket);
  const primary = await connect("primary");
  const comparisons: Record<string, unknown>[] = [];
  const normalized: Record<string, unknown[]> = {};
  for (const transportMode of ["legacy", "native"] as const) {
    wire.setMode(transportMode);
    await reset();
    const readiness: OracleReadiness[] = [];
    record["oracleReadiness:" + transportMode] = readiness;
    const full = await stableSearchOracle(
      () =>
        ok(primary, "macos_observe", {
          app: bundleId,
          limit: 2000,
          depth: 30,
          format: "json",
        }),
      readiness,
    );
    await writeFile(
      resolve(privateDirectory, transportMode + "-oracle.json"),
      JSON.stringify(full, null, 2) + "\n",
    );
    assert.equal(
      full.truncated,
      false,
      "dense fixture must fit the complete traversal",
    );
    assert.ok(full.elements);
    assert.equal(
      full.elements.filter((row) => row.title === "Duplicate Save").length,
      250,
    );
    assert.equal(
      full.elements.filter((row) => row.identifier === "search.cycle").length,
      1,
    );
    normalized[transportMode] = [];
    for (const [index, query] of queryCases.entries()) {
      const firstFrame = wire.frames.length;
      const result = await ok(primary, "macos_find", {
        app: bundleId,
        ...query,
        format: "json",
      });
      await writeFile(
        resolve(privateDirectory, transportMode + "-" + index + ".json"),
        JSON.stringify(result, null, 2) + "\n",
      );
      const matching = legacySearchOracle(full.elements, query);
      assert.equal(result.searched, full.elements.length);
      assert.equal(result.total, matching.length);
      assert.equal(result.truncated, false);
      assert.deepEqual(result.matches, matching.slice(0, query.limit ?? 20));
      assert.equal(
        result.elements,
        undefined,
        "public find omits the whole tree",
      );
      const frames = perceiveFrames(firstFrame);
      assert.equal(frames.length, 1, "exactly one observation, with no retry");
      const request = frames[0].request.request as Record<string, unknown>;
      assert.equal(request.search !== undefined, transportMode === "native");
      normalized[transportMode].push({
        searched: result.searched,
        total: result.total,
        truncated: result.truncated,
        truncatedByTime: result.truncatedByTime ?? false,
        matches: normalizeSearchRows(result.matches ?? [], full.elements),
      });
      comparisons.push({
        transportMode,
        index,
        query,
        allExchangeBytes: wire.frames
          .slice(firstFrame)
          .reduce(
            (bytes, frame) =>
              bytes + frame.requestBytes + frame.deliveredReplyBytes,
            0,
          ),
        requestBytes: frames[0].requestBytes,
        responseBytes: frames[0].replyBytes,
        deliveredResponseBytes: frames[0].deliveredReplyBytes,
      });
    }
    const plain = await primary.callTool(
      {
        name: "macos_find",
        arguments: { app: bundleId, title: "Duplicate Save", format: "text" },
      },
      { timeout: 60_000 },
    );
    const plainText = plain.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    assert.match(plainText, /20 of 250 matches in \d+ elements:/);
    await writeFile(
      resolve(privateDirectory, `${transportMode}-text.txt`),
      plainText,
    );
    const current = await state();
    assert.equal(current.secureValueReads, 0);
    assert.equal(current.secureChildrenReads, 0);
  }
  assert.deepEqual(
    normalized.native,
    normalized.legacy,
    "independently reset native and compatibility results",
  );
  for (let index = 0; index < queryCases.length; index += 1) {
    const baseline = comparisons.find(
      (row) => row.transportMode === "legacy" && row.index === index,
    );
    const candidate = comparisons.find(
      (row) => row.transportMode === "native" && row.index === index,
    );
    assert.ok(baseline && candidate);
    assert.ok(
      Number(candidate.responseBytes) < Number(baseline.responseBytes),
      `query ${index} projected IPC response must shrink`,
    );
  }
  record.comparisons = comparisons;
  record.normalized = normalized;
  for (const mode of ["overflow", "depth", "slow"]) {
    const outcomes: unknown[] = [];
    for (const transportMode of ["legacy", "native"] as const) {
      wire.setMode(transportMode);
      await reset(mode);
      const result = await ok(primary, "macos_find", {
        app: bundleId,
        title: mode === "depth" ? "Deep needle" : "Late needle",
        format: "json",
      });
      assert.equal(result.truncated, true);
      assert.equal(
        result.total,
        0,
        "target beyond traversal boundary remains absent",
      );
      assert.equal(result.matches?.length, 0);
      outcomes.push({
        searched: result.searched,
        total: result.total,
        truncated: result.truncated,
        truncatedByTime: result.truncatedByTime ?? false,
        appUnresponsive: result.appUnresponsive,
      });
    }
    assert.deepEqual(
      outcomes[0],
      outcomes[1],
      `${mode} traversal stays unchanged`,
    );
    record[mode] = outcomes;
  }
  wire.setMode("native");
  await reset();
  const second = await connect("second");
  const editable = await ok(primary, "macos_find", {
    app: bundleId,
    role: "textfield",
    title: "Editable field",
    format: "json",
  });
  const field = editable.matches?.[0];
  assert.ok(field);
  const foreign = await call(second, "macos_set_value", {
    observationId: editable.observationId,
    elementId: field.elementId,
    text: "foreign",
  });
  assert.equal(foreign.ok, false);
  assert.equal(foreign.error?.code, "stale_observation");
  assert.equal((await state()).editedValue, "initial editable value");
  await ok(second, "macos_find", {
    app: bundleId,
    title: "Duplicate Save",
    limit: 1,
    format: "json",
  });
  await ok(primary, "macos_set_value", {
    observationId: editable.observationId,
    elementId: field.elementId,
    text: "owner succeeded",
  });
  await until(
    async () => (await state()).editedValue === "owner succeeded",
    "owning session action readback",
  );
  const consumed = await call(primary, "macos_set_value", {
    observationId: editable.observationId,
    elementId: field.elementId,
    text: "replayed",
  });
  assert.equal(consumed.ok, false);
  assert.equal(consumed.error?.code, "stale_observation");
  assert.equal((await state()).editedValue, "owner succeeded");
  const buttons = await ok(primary, "macos_find", {
    app: bundleId,
    title: "Duplicate Save",
    limit: 1,
    format: "json",
  });
  const button = buttons.matches?.[0];
  assert.ok(button?.identifier);
  await ok(primary, "macos_click", {
    observationId: buttons.observationId,
    elementId: button.elementId,
  });
  const key = button.identifier.replace(/^search\./, "");
  await until(
    async () => (await state()).presses[key] === 1,
    "returned button clicked exactly once",
  );
  const all = await ok(primary, "macos_observe", {
    app: bundleId,
    limit: 2000,
    depth: 30,
    format: "json",
  });
  const hidden = all.elements?.find(
    (row) => row.identifier === "search.late-target",
  );
  assert.ok(hidden);
  const selective = await ok(primary, "macos_find", {
    app: bundleId,
    title: "Duplicate Save",
    limit: 1,
    format: "json",
  });
  assert.ok(
    !selective.matches?.some((row) => row.elementId === hidden.elementId),
  );
  await ok(primary, "macos_click", {
    observationId: selective.observationId,
    elementId: hidden.elementId,
  });
  await until(
    async () => (await state()).presses["late-target"] === 1,
    "full stored tree remains authoritative",
  );
  record.authority = { foreign, consumed, state: await state() };
  await reset();
  let interrupted = await ok(primary, "macos_find", {
    app: bundleId,
    title: "Duplicate Save",
    limit: 1,
    format: "json",
  });
  assert.equal(interrupted.intervention?.available, true);
  execFileSync(injector, [String(fixture.pid)]);
  await until(async () => {
    interrupted = await ok(primary, "macos_find", {
      app: bundleId,
      title: "Duplicate Save",
      limit: 1,
      format: "json",
    });
    return interrupted.intervention?.lastSource === "external_process";
  }, "external intervention observed");
  assert.equal(interrupted.intervention?.requiresRequery, true);
  assert.ok((interrupted.intervention?.quietRemainingMs ?? 0) > 0);
  const interruptedButton = interrupted.matches?.[0];
  assert.ok(interruptedButton);
  const duringInput = await call(primary, "macos_click", {
    observationId: interrupted.observationId,
    elementId: interruptedButton.elementId,
  });
  assert.equal(duringInput.error?.code, "user_interaction_active");
  assert.deepEqual((await state()).presses, {});
  await Bun.sleep((interrupted.intervention?.quietRemainingMs ?? 0) + 150);
  const needsLook = await call(primary, "macos_click", {
    observationId: interrupted.observationId,
    elementId: interruptedButton.elementId,
  });
  assert.equal(needsLook.error?.code, "user_intervention_requires_observation");
  assert.deepEqual((await state()).presses, {});
  const refreshed = await ok(primary, "macos_find", {
    app: bundleId,
    title: "Duplicate Save",
    limit: 1,
    format: "json",
  });
  assert.equal(refreshed.intervention?.requiresRequery, false);
  const refreshedButton = refreshed.matches?.[0];
  assert.ok(refreshedButton?.identifier);
  await ok(primary, "macos_click", {
    observationId: refreshed.observationId,
    elementId: refreshedButton.elementId,
  });
  await until(
    async () =>
      (await state()).presses[
        refreshedButton.identifier!.replace(/^search\./, "")
      ] === 1,
    "fresh search acknowledges intervention",
  );
  record.intervention = { duringInput, needsLook, state: await state() };
  wire.setMode("missing-counts");
  const beforeFault = wire.frames.length;
  const malformed = await call(primary, "macos_find", {
    app: bundleId,
    title: "Duplicate Save",
    format: "json",
  });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.error?.code, "invalid_input");
  assert.equal(
    perceiveFrames(beforeFault).length,
    1,
    "negotiated mismatch never retries",
  );
  record.malformed = malformed;
  assert.ok(
    !wire.frames.some((frame) =>
      frame.replyText.includes("fixture-search-secret-82b39"),
    ),
    "protected value absent from every actual IPC reply",
  );
  assertUserFocusKept(userFront, "native search projection");
  record.outcome = "passed";
} catch (error) {
  record.error = String(error);
  throw error;
} finally {
  record.fixture = await state().catch(() => null);
  record.wire = wire?.frames;
  await writeFile(
    resolve(privateDirectory, "evidence.json"),
    `${JSON.stringify(record, null, 2)}\n`,
  );
  await Promise.all(
    clients.map(({ client }) => client.close().catch(() => undefined)),
  );
  await wire?.close();
  if (host && host.exitCode === null) {
    await writeFile(stop, "stop\n");
    await until(
      () => host?.exitCode !== null,
      "private host stopped",
      5_000,
    ).catch(() => host?.kill("SIGTERM"));
  }
  fixture?.kill();
  await fixture?.exited;
}
console.log(`native search projection passed: ${artifact}`);
