// VM-only real-engine gate for retained-element authority.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import {
  prefixFixtureIO,
  preparePrefixBoundary,
  type Row,
  retainedPressButton,
  rowId,
  until,
} from "./restricted-prefix-fixture.js";
import {
  type BoundTarget,
  type RawReply,
  rawOwnerCall,
  sameOwnerRelay,
} from "./restricted-prefix-wire.js";
import { verifiedHarnessBuild } from "./rust-build-identity.js";
import { privateEngineEnvironment } from "./rust-environment.js";
import { signForTests } from "./sign.js";

assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "VM-only driver");
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
);
const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/restricted-prefix-${Date.now()}`);
const privateDir = resolve(artifact, "private");
await mkdir(privateDir, { recursive: true, mode: 0o700 });
const build = verifiedHarnessBuild(root);
const engineSocket = resolve(privateDir, "engine.sock");
const proxySocket = resolve(privateDir, "proxy.sock");
const ready = resolve(privateDir, "ready");
const stop = resolve(privateDir, "stop");
const statePath = resolve(privateDir, "fixture.json");
const bundle = "dev.novnski.macos-computer-use.fixture.restricted-prefix";
const session = `prefix-e2e-${randomUUID()}`;
const settingsDomain = `dev.novnski.macos-computer-use.prefix-e2e.${process.pid}`;
const inheritedEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  ),
);
const fixtureApp = resolve(privateDir, "Prefix Fixture.app");
await mkdir(resolve(fixtureApp, "Contents/MacOS"), { recursive: true });
try {
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      "e2e/PrefixFixture.swift",
      "-o",
      resolve(fixtureApp, "Contents/MacOS/prefix-fixture"),
    ],
    { cwd: root, stdio: "pipe" },
  );
} catch (error) {
  await writeFile(resolve(artifact, "compile.log"), String(error));
  throw error;
}
await writeFile(
  resolve(fixtureApp, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundle}</string><key>CFBundleName</key><string>Prefix Fixture</string><key>CFBundleExecutable</key><string>prefix-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureApp);
type View = {
  observationId: string;
  authorityMode: string;
  truncated: boolean;
  elements: Row[];
  screenshot?: {
    captureId: string;
    authorityMode: string;
    coordinateInput?: boolean;
  };
};
const fixtureIO = prefixFixtureIO(statePath);
const { state, effects, command } = fixtureIO;
const receiptState = (data: Record<string, unknown> | undefined) => ({
  observationId: data?.observationId,
  authorityMode: data?.authorityMode,
  retainedIds: (data?.elements as Row[] | undefined)?.map(rowId),
});
const focus = frontmostApp();
const client = new Client({ name: "restricted-prefix-e2e", version: "1" });
let fixture: BackgroundApp | undefined;
let proxy: Awaited<ReturnType<typeof sameOwnerRelay>> | undefined;
let host: ReturnType<typeof spawn> | undefined;
let transport: StdioClientTransport | undefined;
let bound: BoundTarget | undefined;
let hostLog = "";
let hostFailure: unknown;
const receipts: unknown[] = [];
const savedImages: string[] = [];
let outcome = "failed";
let failure: string | undefined;
let cleanupFailure: string | undefined;
try {
  host = spawn(build.worker, ["--engine-host"], {
    cwd: root,
    env: privateEngineEnvironment(
      root,
      {
        ...inheritedEnv,
        MACOS_COMPUTER_USE_ENGINE_SOCKET: engineSocket,
        MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: settingsDomain,
        MACOS_COMPUTER_USE_READY_FILE: ready,
        MACOS_COMPUTER_USE_STOP_FILE: stop,
        MACOS_COMPUTER_USE_TRACE_FILE: resolve(privateDir, "engine.jsonl"),
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
      },
      "engine-host",
    ),
    stdio: ["ignore", "pipe", "pipe"],
  });
  host.on("error", (error) => {
    hostFailure = error;
  });
  host.stdout?.on("data", () => {});
  host.stderr?.on("data", (chunk) => {
    hostLog = (hostLog + String(chunk)).slice(-16_000);
  });
  await until(async () => {
    if (hostFailure) throw hostFailure;
    if (host?.exitCode !== null)
      throw new Error(`private engine exited before ready: ${hostLog}`);
    return existsSync(ready) && existsSync(engineSocket);
  }, "private engine ready");
  proxy = await sameOwnerRelay(proxySocket, engineSocket);
  transport = new StdioClientTransport({
    command: build.serverAlias,
    env: {
      ...inheritedEnv,
      MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
      MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
      MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
      MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: settingsDomain,
      MACOS_COMPUTER_USE_ENGINE_SOCKET: proxySocket,
      MACOS_COMPUTER_USE_ENGINE_SESSION_ID: session,
      MACOS_COMPUTER_USE_STRUCTURED_CONTENT: "on",
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
    },
    stderr: "pipe",
  });
  transport.stderr?.on("data", () => {});
  await client.connect(transport);
  fixture = await launchInBackground(fixtureApp, [statePath], async () =>
    existsSync(statePath) ? (await state()).pid : undefined,
  );
  const call = async (name: string, args: Record<string, unknown>) => {
    const reply = await client.callTool(
      { name, arguments: args },
      { timeout: 60_000 },
    );
    const body = reply.structuredContent as {
      ok: boolean;
      data?: Record<string, unknown>;
      error?: {
        code: string;
        message?: string;
        details?: Record<string, unknown>;
      };
    };
    receipts.push({
      path: "mcp",
      name,
      args,
      ok: body?.ok ?? !reply.isError,
      error: body?.error,
      ...receiptState(body?.data),
    });
    return { reply, body };
  };
  const initial = await call("macos_observe", {
    app: bundle,
    format: "json",
    limit: 500,
  });
  assert.equal(initial.body.ok, true);
  const boundFrame = proxy.requests.find(
    (row) => row.session_id?.id === session,
  )?.session_id;
  assert.ok(boundFrame?.expectedOwner, "MCP used a bound engine owner");
  bound = structuredClone(boundFrame);
  const invokeRaw = async (
    request: Record<string, unknown>,
  ): Promise<RawReply> => {
    assert.ok(bound);
    const reply = await rawOwnerCall(engineSocket, bound, request);
    receipts.push({
      path: "raw-same-peer",
      request,
      ok: reply.ok,
      error: reply.error,
      ...receiptState(reply.data?.data),
    });
    return reply;
  };
  const publish = async (view: View) => {
    const result = await invokeRaw({
      method: "observation_published",
      observationId: view.observationId,
    });
    assert.equal(result.ok, true, JSON.stringify(result));
  };
  const pair = async () => {
    const { reply, body } = await call("macos_observe", {
      app: bundle,
      format: "json",
      limit: 500,
      includeScreenshot: true,
    });
    assert.equal(body.ok, true, JSON.stringify(body.error));
    const view = body.data as unknown as View;
    assert.equal(
      view.authorityMode,
      "retained_elements_only",
      "driver requires an explicitly reviewed enabled test candidate",
    );
    assert.ok(view.screenshot);
    assert.equal(view.screenshot.authorityMode, view.authorityMode);
    assert.equal(view.screenshot.coordinateInput, false);
    const images = reply.content.filter((part) => part.type === "image");
    assert.equal(images.length, 1);
    const image = images[0];
    assert.equal(image.type, "image");
    const path = resolve(artifact, `pair-${savedImages.length}.png`);
    await writeFile(path, Buffer.from(image.data, "base64"));
    savedImages.push(path);
    return view;
  };
  const assertRefusal = async (
    result: RawReply | Awaited<ReturnType<typeof call>>,
    before: Awaited<ReturnType<typeof effects>>,
  ) => {
    const error = "body" in result ? result.body.error : result.error;
    assert.equal(error?.code, "element_only_authority", JSON.stringify(result));
    assert.equal(error?.details?.delivery, "not_delivered");
    assert.deepEqual(await effects(), before);
  };
  const { dropped, prefixIds, proof } = await preparePrefixBoundary(
    initial.body.data,
    fixtureIO,
    async () => {
      const read = await call("macos_observe", {
        app: bundle,
        format: "json",
        limit: 500,
      });
      assert.equal(read.body.ok, true);
      return read.body.data;
    },
  );
  receipts.push({ path: "fixture-boundary", proof });
  await command("boundary");
  let view = await pair();
  assert.deepEqual(
    view.elements.map(rowId),
    prefixIds,
    "paired authority equals the independently witnessed prefix",
  );
  const refreshOptions = {
    target: { kind: "pid", pid: (await state()).pid },
    limit: 500,
    maxDepth: 14,
    includeBlockers: false,
    includeMenuBar: false,
    requestWebAccessibility: false,
  };
  const ownerProof = await invokeRaw({
    method: "observe_refresh",
    observationId: view.observationId,
    options: refreshOptions,
  });
  assert.equal(
    ownerProof.ok,
    true,
    "raw transport owns the actual MCP observation",
  );
  assert.equal(ownerProof.data?.data?.authorityMode, "retained_elements_only");
  view = await pair();
  const kept = retainedPressButton(view.elements, receipts);
  assert.equal(
    view.elements.some((row) => rowId(row) === rowId(dropped)),
    false,
  );
  const beforeRefusals = await effects();
  for (const id of [view.observationId, view.screenshot?.captureId]) {
    assert.ok(id);
    for (const name of [
      "macos_click",
      "macos_move",
      "macos_scroll",
      "macos_context_menu",
    ]) {
      await assertRefusal(
        await call(name, {
          observationId: id,
          x: 40,
          y: 40,
          ...(name === "macos_scroll" ? { direction: "down", amount: 20 } : {}),
        }),
        beforeRefusals,
      );
    }
    await assertRefusal(
      await call("macos_drag", {
        observationId: id,
        points: [
          { x: 40, y: 40 },
          { x: 60, y: 60 },
        ],
      }),
      beforeRefusals,
    );
    for (const kind of ["point", "capture_point"]) {
      const action = {
        method: "compatibility_action",
        observationId: id,
        target: { kind, x: 40, y: 40 },
        operation: {
          kind: "click",
          button: "left",
          count: 1,
          durationMs: 0,
          delivery: "background",
          pointerRoute: "auto",
        },
      };
      await assertRefusal(await invokeRaw(action), beforeRefusals);
      await assertRefusal(
        await invokeRaw({
          method: "action_contract",
          request: action,
          options: {},
        }),
        beforeRefusals,
      );
    }
    await assertRefusal(
      await invokeRaw({
        method: "drag",
        observationId: id,
        points: [
          { x: 40, y: 40 },
          { x: 60, y: 60 },
        ],
        pointerRoute: "auto",
        delivery: "background",
      }),
      beforeRefusals,
    );
  }
  const badRef = await call("macos_click", {
    observationId: view.observationId,
    elementId: rowId(dropped),
  });
  assert.equal(badRef.body.error?.code, "element_not_observed");
  assert.deepEqual(await effects(), beforeRefusals);
  const pressed = await call("macos_click", {
    observationId: view.observationId,
    elementId: rowId(kept),
  });
  assert.equal(pressed.body.ok, true);
  await until(
    async () => (await effects()).clicks === beforeRefusals.clicks + 1,
    "one retained semantic press",
  );
  assert.equal((await effects()).mouseEvents, beforeRefusals.mouseEvents);
  assert.equal(pressed.body.data?.authorityMode, "retained_elements_only");
  const successor = pressed.body.data as unknown as View;
  assert.equal(
    typeof successor.observationId,
    "string",
    "semantic press returns a restricted successor",
  );
  assert.ok(successor.elements.length > 0);
  assert.equal(successor.truncated, true);
  for (const row of successor.elements)
    assert.ok(view.elements.some((prior) => rowId(prior) === rowId(row)));
  const replayEffects = await effects();
  const replay = await call("macos_click", {
    observationId: view.observationId,
    elementId: rowId(kept),
  });
  assert.equal(replay.body.error?.code, "stale_observation");
  assert.deepEqual(await effects(), replayEffects);

  // A raw refresh of an MCP-issued family must succeed, proving both paths share ownership.
  view = await pair();
  const refresh = await invokeRaw({
    method: "observe_refresh",
    observationId: view.observationId,
    options: refreshOptions,
  });
  assert.equal(refresh.ok, true, JSON.stringify(refresh));
  const refreshed = refresh.data?.data as unknown as View;
  assert.equal(refreshed.authorityMode, "retained_elements_only");
  for (const row of refreshed.elements)
    assert.ok(view.elements.some((prior) => rowId(prior) === rowId(row)));
  await publish(refreshed);
  const beforeRefreshPoint = await effects();
  await assertRefusal(
    await invokeRaw({
      method: "compatibility_action",
      observationId: refreshed.observationId,
      target: { kind: "point", x: 40, y: 40 },
      operation: {
        kind: "click",
        button: "left",
        count: 1,
        durationMs: 0,
        delivery: "background",
        pointerRoute: "auto",
      },
    }),
    beforeRefreshPoint,
  );

  // Binding-level guards and implicit successor propagation on the normal JS API.
  const jsSetup = await call("js", {
    code: `var prefixApp = await cua.getApp(${JSON.stringify(bundle)}); var prefixPair = await prefixApp.getAXStateAndScreenshot({disableDiffing:true}); var prefixMatches = prefixPair.state.split("\\n").map(line => line.match(/^\\s*\\[(\\d+)\\]\\s+@\\S+\\s+AXButton\\s+title="Prefix control 100"(?:\\s|$)/)).filter(Boolean); if(prefixMatches.length!==1) throw new Error("fixture_assertion: one retained button required"); var prefixKeptIndex = Number(prefixMatches[0][1]);`,
  });
  assert.notEqual(jsSetup.reply.isError, true);
  const beforeJs = await effects();
  for (const code of [
    "await prefixApp.click([40,40]);",
    "await prefixApp.hover([40,40]);",
    "await prefixApp.scroll([40,40], 'down', 1);",
    "await prefixApp.contextMenu([40,40]);",
    "await prefixApp.drag([40,40], [60,60]);",
    "await prefixApp.drag(prefixKeptIndex, [60,60]);",
    "await prefixApp.drag([[40,40],[60,60]]);",
  ]) {
    const result = await call("js", { code });
    assert.equal(result.reply.isError, true);
    assert.match(
      JSON.stringify(result.reply.content),
      /element_only_authority/,
    );
    assert.deepEqual(await effects(), beforeJs);
  }
  const jsPress = await call("js", {
    code: "var prefixResult = await prefixApp.click(prefixKeptIndex); nodeRepl.write(prefixResult.authorityMode);",
  });
  assert.notEqual(jsPress.reply.isError, true);
  assert.match(JSON.stringify(jsPress.reply.content), /retained_elements_only/);
  await until(
    async () => (await effects()).clicks === beforeJs.clicks + 1,
    "one JS retained semantic press",
  );

  // An explicit JS tree read must discard its old restricted image, not reinterpret pixels.
  const jsImage = await call("js", {
    code: "await prefixApp.getAXStateAndScreenshot({emit:false, disableDiffing:true});",
  });
  assert.notEqual(jsImage.reply.isError, true);
  await command("stable");
  const jsFreshTree = await call("js", {
    code: "await prefixApp.getAXState({emit:false, disableDiffing:true});",
  });
  assert.notEqual(jsFreshTree.reply.isError, true);
  const beforeOldPixels = await effects();
  const oldPixels = await call("js", {
    code: "await prefixApp.click([40,40]);",
  });
  assert.equal(oldPixels.reply.isError, true);
  assert.match(JSON.stringify(oldPixels.reply.content), /screenshot_required/);
  assert.deepEqual(await effects(), beforeOldPixels);

  // Explicit fresh read is a new standard family; old restricted IDs stay stale.
  await command("boundary");
  view = await pair();
  await command("stable");
  const explicit = await call("macos_observe", { app: bundle, format: "json" });
  assert.equal(explicit.body.ok, true);
  assert.equal(explicit.body.data?.authorityMode, "standard");
  const explicitEffects = await effects();
  for (const id of [view.observationId, view.screenshot?.captureId]) {
    const stale = await call("macos_click", {
      observationId: id,
      x: 40,
      y: 40,
    });
    assert.equal(stale.body.error?.code, "stale_observation");
    assert.deepEqual(await effects(), explicitEffects);
  }
  const stable = await call("macos_observe", {
    app: bundle,
    format: "json",
    includeScreenshot: true,
  });
  assert.equal(stable.body.ok, true);
  assert.equal(stable.body.data?.authorityMode, "standard");
  for (const mode of [
    "in-prefix-value",
    "in-prefix-identity",
    "boundary-with-shared-tail-value",
    "time",
    "privacy",
  ]) {
    await command(mode);
    const refused = await call("macos_screenshot", { app: bundle });
    assert.equal(refused.reply.isError, true, mode);
    assert.equal(
      refused.reply.content.some((part) => part.type === "image"),
      false,
    );
    if (
      mode.startsWith("in-prefix-") ||
      mode === "boundary-with-shared-tail-value"
    ) {
      assert.equal(refused.body.error?.code, "observation_changed");
    }
    if (mode === "boundary-with-shared-tail-value") {
      const { tailValueReads } = await state();
      assert.ok(tailValueReads >= 2);
      receipts.push({ tailValueReads });
      assert.match(
        refused.body.error?.message ?? "",
        /value_fingerprint_changed=true/,
      );
      assert.doesNotMatch(JSON.stringify(refused.body.error), /q{64}/);
    }
  }
  assertUserFocusKept(focus, "restricted-prefix E2E");
  outcome = "passed";
} catch (error) {
  failure =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
} finally {
  await client.close().catch(() => {});
  fixture?.kill();
  await fixture?.exited;
  await proxy?.close().catch(() => {});
  if (host && host.exitCode === null) {
    await writeFile(stop, "stop");
    try {
      await until(
        async () => host?.exitCode !== null,
        "private engine stopped",
      );
    } catch (error) {
      cleanupFailure = String(error);
      host.kill("SIGTERM");
    }
  }
  await writeFile(resolve(artifact, "engine-stderr.log"), hostLog);
  await writeFile(
    resolve(artifact, "result.json"),
    JSON.stringify(
      {
        outcome,
        failure,
        cleanupFailure,
        build,
        peerOwner: {
          driverPid: process.pid,
          mcpPid: transport?.pid,
          enginePid: host?.pid,
          bound,
        },
        receipts,
        savedImages,
        repeat:
          "bun run vm run 27 restricted-prefix (reviewed test candidate only)",
      },
      null,
      2,
    ),
  );
}
assert.equal(
  cleanupFailure,
  undefined,
  cleanupFailure ?? "fixture cleanup failed",
);
assert.equal(
  outcome,
  "passed",
  failure ?? "restricted-prefix verification failed",
);
console.log(JSON.stringify({ outcome, artifact }));
