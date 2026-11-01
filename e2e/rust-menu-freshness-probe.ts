// VM-only helper: an explicit migration observation clears the gate; raw pixels do not.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { processEnv } from "./rust-action-settle-helpers.js";
import { migrationProbeEnvironment } from "./rust-environment.js";

type Row = { name: string; active: boolean };
export async function verifyMenuProbeFreshness(context: {
  client: Client;
  root: string;
  engineSocket: string;
  primaryPid: number | null;
  app: string;
  readState: () => Promise<{ invocations: Row[] }>;
  refuse: (args: Record<string, unknown>, error: RegExp) => Promise<void>;
  invoke: (path: string[], invocation: string) => Promise<unknown>;
  records: Record<string, unknown>[];
}) {
  const {
    client,
    root,
    engineSocket,
    primaryPid,
    app,
    readState,
    refuse,
    invoke,
    records,
  } = context;
  const record: Record<string, unknown> = {
    scenario: "probe output and freshness",
  };
  records.push(record);
  const count = (await readState()).invocations.length;
  const peer = new Client({ name: "rust-menu-probe-peer", version: "1" });
  const transport = new StdioClientTransport({
    command: resolve(root, "dist/mcu-server"),
    env: migrationProbeEnvironment({
      ...processEnv(),
      MACOS_COMPUTER_USE_ENGINE_SOCKET: engineSocket,
      MACOS_COMPUTER_USE_ENGINE_SESSION_ID: "menu-probe-peer-" + randomUUID(),
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
    }),
    stderr: "pipe",
  });
  try {
    await peer.connect(transport);
    assert(
      transport.pid && primaryPid && transport.pid !== primaryPid,
      "distinct real MCP processes",
    );
    record.peerPid = transport.pid;
    // A different pre-enrolled session performs the real window action. Its internal reads
    // cannot count as an explicit observation in the primary session.
    const raised = await peer.callTool(
      {
        name: "mcu_rust_js",
        arguments: {
          code: `var freshnessApp=await cua.getApp(${JSON.stringify(app)}); var freshnessRaise=await freshnessApp.raiseWindow(); nodeRepl.write(JSON.stringify(freshnessRaise));`,
          timeout_ms: 20000,
        },
      },
      { timeout: 30000 },
    );
    record.raise = raised;
    assert.notEqual(
      raised.isError,
      true,
      "window action must complete without replay",
    );
    const raiseText = raised.content.find(
      (item) => item.type === "text" && item.text.startsWith("{"),
    );
    assert(raiseText?.type === "text", "window action returns JSON result");
    const raiseResult = JSON.parse(raiseText.text) as { dispatched?: boolean };
    assert.equal(
      raiseResult.dispatched,
      true,
      "the fixture window action was actually dispatched",
    );
    record.raiseResult = raiseResult;
    await refuse(
      { action: "invoke", path: ["Actions", "Delegate Command"] },
      /observation_required/,
    );
    assert.equal((await readState()).invocations.length, count);
    const screenshot = await client.callTool(
      {
        name: "mcu_rust_screenshot",
        arguments: { app },
      },
      { timeout: 30000 },
    );
    record.rawScreenshot = {
      isError: screenshot.isError,
      imageCount: screenshot.content.filter((item) => item.type === "image")
        .length,
    };
    assert.notEqual(
      screenshot.isError,
      true,
      "the raw probe really captured pixels",
    );
    assert.equal(
      record.rawScreenshot &&
        (record.rawScreenshot as { imageCount: number }).imageCount,
      1,
    );
    await refuse(
      { action: "invoke", path: ["Actions", "Delegate Command"] },
      /observation_required/,
    );
    assert.equal(
      (await readState()).invocations.length,
      count,
      "raw screenshot did not authorize input",
    );
    const observed = await client.callTool(
      {
        name: "mcu_rust_observe",
        arguments: { app, format: "json" },
      },
      { timeout: 30000 },
    );
    assert.notEqual(
      observed.isError,
      true,
      "explicit probe observation succeeded",
    );
    const shaped = observed.structuredContent as
      | { ok?: boolean; data?: { observationId?: string } }
      | undefined;
    assert.equal(shaped?.ok, true);
    assert.match(shaped?.data?.observationId ?? "", /^[0-9a-f-]{36}$/);
    record.explicitObservationId = shaped?.data?.observationId;
    await invoke(["Actions", "Delegate Command"], "delegate");
    const after = await readState();
    assert.deepEqual(
      after.invocations.slice(count).map((row) => row.name),
      ["delegate"],
    );
    assert.equal(after.invocations[count]?.active, false);
    record.invocations = after.invocations.slice(count);
  } finally {
    await peer.close();
  }
}
