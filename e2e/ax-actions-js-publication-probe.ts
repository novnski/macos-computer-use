// Probe-mode clients share the real engine with a competing production MCP session.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { processEnv } from "./rust-action-settle-helpers.js";
import { migrationProbeEnvironment } from "./rust-environment.js";

type Context = {
  app: typeof import("./ax-actions.js").app;
  callOn: typeof import("./ax-actions.js").callOn;
  armFence: () => Promise<void>;
  assertNoInput: (label: string) => Promise<void>;
  perceptionArgs: Record<string, unknown>;
  receipt: Record<string, unknown>[];
  root: string;
  socket: string;
};
type Reply = Awaited<ReturnType<Context["callOn"]>>;
const blocks = (reply: Reply) =>
  (reply.data?.content ?? []) as { type: string; text?: string }[];
const text = (reply: Reply) =>
  blocks(reply)
    .filter((item) => item.type === "text")
    .map((item) => item.text ?? "")
    .join("\n");
const hasImage = (reply: Reply) =>
  blocks(reply).some(
    (item) =>
      item.type === "image" ||
      (item.type === "text" && /"imageFile"\s*:/.test(item.text ?? "")),
  );

export async function jsPublicationProbe(context: Context) {
  const {
    app,
    callOn,
    armFence,
    assertNoInput,
    perceptionArgs,
    receipt,
    root,
    socket,
  } = context;
  const probe = new Client({ name: "js-publication-probe", version: "1" });
  try {
    await probe.connect(
      new StdioClientTransport({
        command: resolve(root, "dist/mcu-server"),
        env: migrationProbeEnvironment({
          ...processEnv(),
          MACOS_COMPUTER_USE_ENGINE_SOCKET: `${socket}.engine`,
          MACOS_COMPUTER_USE_LOG_STDERR: "0",
        }),
        stderr: "pipe",
      }),
    );
    const probeGate = async (label: string, blocked: boolean) => {
      const reply = await callOn(probe, "mcu_rust_press_key", {
        app: app(),
        key: "return",
      });
      assert.equal(
        reply.ok,
        false,
        `${label}: unexpected menu shortcut success`,
      );
      assert.match(
        text(reply),
        blocked ? /observation_required/ : /menu_shortcut_not_found/,
        text(reply),
      );
      await assertNoInput(label);
      receipt.push({ label, gate: text(reply).slice(0, 500) });
    };
    await armFence();
    const directProbe = await callOn(probe, "mcu_rust_observe", {
      app: app(),
      limit: 500,
      max_depth: 14,
    });
    assert.equal(directProbe.ok, true, text(directProbe));
    await probeGate("probe observe publishes", false);
    await armFence();
    const directScreenshot = await callOn(probe, "mcu_rust_screenshot", {
      app: app(),
    });
    assert.equal(directScreenshot.ok, true, text(directScreenshot));
    assert.equal(hasImage(directScreenshot), true, "probe screenshot missing");
    await probeGate("raw probe screenshot does not publish", true);
    await armFence();
    const rawProbe = await callOn(probe, "mcu_rust_js", {
      code: `await cua.call("native.observe",{app:${JSON.stringify(app())},limit:500,max_depth:14}); void 0;`,
    });
    assert.equal(rawProbe.ok, true, text(rawProbe));
    await probeGate("probe JS raw observe", false);
    await armFence();
    const failedProbe = await callOn(probe, "mcu_rust_js", {
      code: `await cua.call("native.observe",{app:${JSON.stringify(app())},limit:500,max_depth:14}); throw Error("failed-probe-observe");`,
    });
    assert.equal(failedProbe.ok, false);
    assert.match(text(failedProbe), /failed-probe-observe/);
    await probeGate("failed probe JS observe", true);
    await armFence();
    const rawPerceptionProbe = await callOn(probe, "mcu_rust_js", {
      code: `var probePerception=await cua.call("native.perceive",${JSON.stringify(perceptionArgs)}); if(!probePerception.observation?.observationId) throw Error("missing probe perception"); void 0;`,
    });
    assert.equal(rawPerceptionProbe.ok, true, text(rawPerceptionProbe));
    await probeGate("probe JS raw perception", false);
    await armFence();
    const failedPerceptionProbe = await callOn(probe, "mcu_rust_js", {
      code: `await cua.call("native.perceive",${JSON.stringify(perceptionArgs)}); throw Error("failed-probe-perception");`,
    });
    assert.equal(failedPerceptionProbe.ok, false);
    assert.match(text(failedPerceptionProbe), /failed-probe-perception/);
    await probeGate("failed probe JS perception", true);
  } finally {
    await probe.close().catch(() => undefined);
  }
}
