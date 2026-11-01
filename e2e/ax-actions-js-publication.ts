// VM-only real-server coverage of JS look publication. No successful keyboard, pointer or menu
// action is needed: the disabled menu reports whether the freshness gate was passed, and the
// fixture's independent state proves that no input or menu command was delivered.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { jsPublicationProbe } from "./ax-actions-js-publication-probe.js";
import { publicationProxy } from "./ax-actions-publication-proxy.js";
import { socketPath } from "./socket-dir.js";

type Context = {
  connectSession: typeof import("./ax-actions.js").connectSession;
  callOn: typeof import("./ax-actions.js").callOn;
  app: typeof import("./ax-actions.js").app;
  state: typeof import("./ax-actions.js").state;
  dir: string;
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
async function within<T>(
  operation: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
function requireVM() {
  assert.equal(
    process.env.MACOS_COMPUTER_USE_E2E_VM,
    "1",
    "VM-only publication E2E",
  );
  assert.equal(
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
      encoding: "utf8",
    }).trim(),
    "1",
  );
}

export async function jsPublication(context: Context) {
  requireVM();
  const { app, callOn, connectSession, state, dir, root, socket } = context;
  const session = await connectSession("js-publication");
  const mutator = await connectSession("js-publication-competing-mutator");
  const perceptionArgs = {
    observe: {
      target: { kind: "pid", pid: Number(app()) },
      limit: 500,
      maxDepth: 14,
      includeBlockers: false,
      requestWebAccessibility: false,
    },
    image: {},
    text: { level: "fast" },
    includeScreenshot: false,
    captureAuthority: false,
  };
  const receipt: Record<string, unknown>[] = [];
  const initial = await state();
  const assertNoInput = async (label: string) => {
    await Bun.sleep(150);
    const current = await state();
    assert.equal(current.field, initial.field, `${label}: field changed`);
    assert.deepEqual(
      current.invocations,
      initial.invocations,
      `${label}: menu invoked`,
    );
    assert.deepEqual(
      current.keyEvents,
      initial.keyEvents,
      `${label}: key event delivered`,
    );
  };
  const js = (code: string) => callOn(session, "js", { code });
  const assertJs = async (code: string) => {
    const reply = await js(code);
    assert.equal(reply.ok, true, `JS cell failed: ${text(reply)}`);
    return reply;
  };
  const armFence = async () => {
    const observed = await callOn(mutator, "macos_observe", {
      app: app(),
      limit: 500,
    });
    assert.equal(observed.ok, true, JSON.stringify(observed));
    const windows = observed.data?.windows as
      | { windowId: number }[]
      | undefined;
    assert.ok(windows?.length, "fixture window not observed");
    const windowId = windows[0]?.windowId;
    assert.equal(typeof windowId, "number", "fixture window ID missing");
    const raised = await callOn(mutator, "macos_window", {
      app: app(),
      operation: "raise",
      windowId,
    });
    assert.equal(raised.ok, true, JSON.stringify(raised));
  };
  const gate = async (label: string, blocked: boolean) => {
    const reply = await callOn(session, "macos_menu", {
      app: app(),
      action: "invoke",
      path: ["Actions", "Disabled Command"],
    });
    assert.equal(
      reply.ok,
      false,
      `${label}: disabled command unexpectedly succeeded`,
    );
    assert.equal(
      reply.error?.code,
      blocked ? "observation_required" : "menu_item_disabled",
      JSON.stringify(reply),
    );
    await assertNoInput(label);
    receipt.push({ label, gate: reply.error?.code });
  };
  try {
    await assertJs(
      `var publicationApp=await cua.getApp(${JSON.stringify(app())}); void 0;`,
    );

    // An implicit auto-refresh cannot repair a gate raised after the last explicit look.
    await armFence();
    const hidden = await assertJs(
      `var hiddenResult; try { await publicationApp.pressKey("a"); hiddenResult="unexpected-success"; } catch(e) { hiddenResult=String(e.code||e.message); } nodeRepl.write(hiddenResult);`,
    );
    assert.match(text(hidden), /observation_required/, text(hidden));
    await gate("implicit refresh sends no key", true);
    const privateRoute = await assertJs(
      `var privateError; try { await cua.call("native.refresh",{app:${JSON.stringify(app())}}); privateError="unexpected-success"; } catch(e) { privateError=String(e.code||e.message); } nodeRepl.write(privateError);`,
    );
    assert.match(text(privateRoute), /unsupported_api/);
    await gate("private refresh is not a public raw call", true);

    // Script-visible reads accepted by the whole successful cell publish their exact ID.
    await assertJs(
      `await publicationApp.getAXState({emit:false,disableDiffing:true}); void 0;`,
    );
    await gate("emit:false explicit state", false);
    await armFence();
    const successive = await assertJs(
      `await publicationApp.getAXState({emit:false,disableDiffing:true}); await publicationApp.getAXState({emit:false,disableDiffing:true}); nodeRepl.write("two same-app looks");`,
    );
    assert.doesNotMatch(
      text(successive),
      /observation could not be confirmed/i,
      "a retired older same-app look created a false warning",
    );
    await gate("successive same-app reads", false);
    await armFence();
    await assertJs(
      `await cua.call("native.observe",{app:${JSON.stringify(app())},limit:500,max_depth:14}); void 0;`,
    );
    await gate("raw explicit observation", false);
    await armFence();
    const failedRaw = await js(
      `await cua.call("native.observe",{app:${JSON.stringify(app())},limit:500,max_depth:14}); throw Error("failed-raw-observe");`,
    );
    assert.equal(failedRaw.ok, false);
    assert.match(text(failedRaw), /failed-raw-observe/);
    await gate("failed raw observation", true);
    await armFence();
    await assertJs(
      `var rawPerception=await cua.call("native.perceive",${JSON.stringify(perceptionArgs)}); if(!rawPerception.observation?.observationId) throw Error("missing perception observation"); void 0;`,
    );
    await gate("raw explicit perception", false);
    await armFence();
    const failedPerception = await js(
      `await cua.call("native.perceive",${JSON.stringify(perceptionArgs)}); throw Error("failed-raw-perception");`,
    );
    assert.equal(failedPerception.ok, false);
    assert.match(text(failedPerception), /failed-raw-perception/);
    await gate("failed raw perception", true);

    // A read in a failed cell never publishes, even if the read itself completed.
    await armFence();
    const failed = await js(
      `await publicationApp.getAXState({emit:false,disableDiffing:true}); throw new Error("failed-cell-after-read");`,
    );
    assert.equal(failed.ok, false);
    assert.match(text(failed), /failed-cell-after-read/);
    await gate("failed cell read", true);

    // Deliberately fail OCR output preparation and catch it in user JS. A failed read must keep
    // both the same app object's local fence and the engine's global look gate closed.
    await armFence();
    const caught = await assertJs(
      `var savedMap=Array.prototype.map, readFailure="", readGuard=""; try { Array.prototype.map=function(){throw new Error("read-output-marker")}; await publicationApp.readText({emit:true}); } catch(e) { readFailure=String(e); } finally { Array.prototype.map=savedMap; } try { await publicationApp.pressKey("a"); readGuard="unexpected-success"; } catch(e) { readGuard=String(e.code||e.message); } nodeRepl.write(JSON.stringify({readFailure,readGuard}));`,
    );
    assert.match(text(caught), /read-output-marker/);
    assert.match(text(caught), /observation_required/);
    await gate("caught read output failure", true);

    // A successful read prepared under modified intrinsics may be returned to the script, but
    // the facade must not attest to its transformed output as a newly published look.
    await armFence();
    const modified = await assertJs(
      `var savedJSONHook=Object.getOwnPropertyDescriptor(Object.prototype,"toJSON"); try { Object.defineProperty(Object.prototype,"toJSON",{configurable:true,value(){return "modified"}}); var modifiedTree=await publicationApp.getAXState({emit:false,disableDiffing:true}); if(typeof modifiedTree!=="string") throw Error("missing state"); } finally { if(savedJSONHook) Object.defineProperty(Object.prototype,"toJSON",savedJSONHook); else delete Object.prototype.toJSON; } nodeRepl.write("modified intrinsic read returned");`,
    );
    assert.match(text(modified), /modified intrinsic read returned/);
    await gate("modified intrinsic read", true);
    await armFence();
    const contaminated = await assertJs(
      `var originalKeys=Object.keys, contaminatedApp; try { Object.keys=function(value){return originalKeys(value)}; contaminatedApp=await cua.getApp("dev.novnski.macos-computer-use.fixture.ax-actions"); } finally { Object.keys=originalKeys; } await contaminatedApp.getAXState({emit:false,disableDiffing:true}); nodeRepl.write("contaminated binding restored");`,
    );
    assert.match(text(contaminated), /contaminated binding restored/);
    await gate("binding created under modified intrinsic", true);

    // A retained image must not stand in for a paired text segment removed by output shaping.
    await armFence();
    const paired = await assertJs(
      `nodeRepl.write("p".repeat(24570)); await publicationApp.getAXStateAndScreenshot({emit:true,disableDiffing:true}); void 0;`,
    );
    assert.equal(
      hasImage(paired),
      true,
      "paired image was not actually published",
    );
    assert.match(
      text(paired),
      /truncated|shortened/i,
      "expected text budget clipping",
    );
    await gate("paired image with clipped text", true);
    await armFence();
    const marked = await assertJs(
      `nodeRepl.write("m".repeat(24570)); await publicationApp.getMarks({emit:true,annotate:true}); void 0;`,
    );
    assert.equal(
      hasImage(marked),
      true,
      "annotated marks image was not actually published",
    );
    assert.match(
      text(marked),
      /truncated|shortened/i,
      "expected marks text budget clipping",
    );
    await gate("annotated marks image with clipped text", true);

    // Failed cells can retain their user image, but must never publish a look.
    await armFence();
    const failedImage = await js(
      `await publicationApp.getScreenshot({emit:true}); throw new Error("failed-image-cell");`,
    );
    assert.equal(failedImage.ok, false);
    assert.match(text(failedImage), /failed-image-cell/);
    assert.equal(
      hasImage(failedImage),
      true,
      "failed cell did not retain an image",
    );
    await gate("failed cell retained image", true);
    await assertNoInput("before reset race");

    await jsPublicationProbe({
      app,
      callOn,
      armFence,
      assertNoInput,
      perceptionArgs,
      receipt,
      root,
      socket,
    });

    // A real engine ACK reply is held after the engine has produced it. The same MCP session's
    // reset must invalidate immediately and cannot report success while that ACK owns the gate.
    const proxyPath = socketPath("js-publication.sock.engine");
    const proxyWorkerPath = proxyPath.slice(0, -".engine".length);
    const proxy = await publicationProxy(proxyPath, `${socket}.engine`);
    const raceRecord: Record<string, unknown> = {
      label: "delayed ACK/reset",
      transport: proxy.receipt,
    };
    receipt.push(raceRecord);
    let delayed: Awaited<ReturnType<Context["connectSession"]>> | undefined;
    try {
      await chmod(proxyPath, 0o600);
      delayed = await connectSession("js-publication-delayed", {
        MACOS_COMPUTER_USE_SOCKET_PATH: proxyWorkerPath,
        MACOS_COMPUTER_USE_ENGINE_SOCKET: proxyPath,
      });
      const init = await callOn(delayed, "js", {
        code: `var delayedApp=await cua.getApp(${JSON.stringify(app())}); void 0;`,
      });
      assert.equal(init.ok, true, text(init));
      const methods = (method: string) =>
        proxy.receipt.filter(
          (event) => event.event === "request" && event.method === method,
        ).length;
      const ackBeforeRefresh = methods("observation_published"),
        refreshBefore = methods("observe_refresh");
      const refreshProbe = await callOn(delayed, "js", {
        code: `var refreshFailure; try { await delayedApp.click(-1); refreshFailure="unexpected-success"; } catch(e) { refreshFailure=String(e.message); } nodeRepl.write(refreshFailure);`,
      });
      assert.equal(refreshProbe.ok, true, text(refreshProbe));
      assert.match(
        text(refreshProbe),
        /element index is not in the preceding observation/,
      );
      assert.equal(
        methods("observe_refresh"),
        refreshBefore + 1,
        "the private refresh route was not used",
      );
      assert.equal(
        methods("observation_published"),
        ackBeforeRefresh,
        "a hidden refresh staged an ACK",
      );
      await assertNoInput("private refresh probe");
      const raceBefore = await state();
      const ackBefore = methods("observation_published");
      proxy.arm();
      const read = callOn(delayed, "js", {
        code: `await cua.call("native.observe",{app:${JSON.stringify(app())},limit:500,max_depth:14}); void 0;`,
      });
      void read.catch(() => undefined);
      await proxy.waitCaptured();
      assert.equal(
        proxy.heldReply?.ok,
        true,
        "the held reply was not a successful engine ACK",
      );
      const resetStarted = Date.now();
      let resetSettled = false;
      const reset = callOn(delayed, "js_reset").finally(() => {
        resetSettled = true;
      });
      void reset.catch(() => undefined);
      await Bun.sleep(150);
      assert.equal(
        resetSettled,
        false,
        "reset reported completion while ACK reply was held",
      );
      proxy.release();
      const resetReply = await within(reset, 5000, "reset drain");
      assert.equal(resetReply.ok, true, JSON.stringify(resetReply));
      const resetCompleted = Date.now();
      const readReply = await within(read, 5000, "held read completion");
      const ackCount = proxy.receipt.filter(
        (event) =>
          event.event === "request" && event.method === "observation_published",
      ).length;
      assert.equal(
        ackCount,
        ackBefore + 1,
        "expected exactly one ACK for the delayed read",
      );
      await Bun.sleep(150);
      assert.equal(
        proxy.receipt.filter(
          (event) =>
            event.event === "request" &&
            event.method === "observation_published",
        ).length,
        ackCount,
        "an old-generation ACK started after reset completed",
      );

      // A genuinely undrained ACK must make reset report unconfirmed after its bounded wait.
      // Release the held reply and observe the new isolate without replaying the reset.
      const reinit = await callOn(delayed, "js", {
        code: `var delayedAgain=await cua.getApp(${JSON.stringify(app())}); void 0;`,
      });
      assert.equal(reinit.ok, true, text(reinit));
      proxy.arm();
      const slowRead = callOn(delayed, "js", {
        code: `await cua.call("native.observe",{app:${JSON.stringify(app())},limit:500,max_depth:14}); void 0;`,
      });
      void slowRead.catch(() => undefined);
      await proxy.waitCaptured();
      assert.equal(
        proxy.heldReply?.ok,
        true,
        "the second held reply was not a successful engine ACK",
      );
      const timeoutStart = Date.now();
      const timeoutReset = await within(
        callOn(delayed, "js_reset"),
        4500,
        "reset-unconfirmed result",
      );
      assert.equal(
        timeoutReset.ok,
        false,
        "reset silently succeeded with an undrained ACK",
      );
      assert.match(text(timeoutReset), /reset_unconfirmed/);
      assert.ok(
        Date.now() - timeoutStart >= 1500,
        "reset-unconfirmed returned before its drain budget",
      );
      proxy.release();
      const slowReadReply = await within(
        slowRead,
        5000,
        "second held read completion",
      );
      const afterSlowAck = methods("observation_published");
      const postDrain = await within(
        callOn(delayed, "js", { code: `nodeRepl.write(typeof delayedAgain);` }),
        5000,
        "new isolate after drain",
      );
      assert.equal(postDrain.ok, true, text(postDrain));
      assert.match(
        text(postDrain),
        /undefined/,
        "reset did not replace the prior isolate",
      );
      assert.equal(
        methods("observation_published"),
        afterSlowAck,
        "an old ACK started after the unconfirmed reset drained",
      );
      await armFence();
      const newerFence = await callOn(delayed, "macos_menu", {
        app: app(),
        action: "invoke",
        path: ["Actions", "Disabled Command"],
      });
      assert.equal(
        newerFence.error?.code,
        "observation_required",
        "the delayed ACK cleared a newer look barrier",
      );
      const raceAfter = await state();
      assert.equal(raceAfter.field, raceBefore.field);
      assert.deepEqual(raceAfter.invocations, raceBefore.invocations);
      assert.deepEqual(raceAfter.keyEvents, raceBefore.keyEvents);
      Object.assign(raceRecord, {
        resetStarted,
        resetCompleted,
        ackCount,
        reset: resetReply.ok,
        read: readReply.ok,
        timeoutReset: text(timeoutReset),
        slowRead: slowReadReply.ok,
        postDrain: text(postDrain),
        newerFence: newerFence.error?.code,
        before: raceBefore,
        after: raceAfter,
      });
    } finally {
      proxy.release();
      await delayed?.close().catch(() => undefined);
      await proxy.close();
    }
    await assertNoInput("publication suite");
    await writeFile(
      resolve(dir, "js-publication-receipt.json"),
      `${JSON.stringify({ passed: true, receipt, finalState: await state() }, null, 2)}\n`,
    );
    return {
      artifact: resolve(dir, "js-publication-receipt.json"),
      cases: receipt.length,
    };
  } catch (error) {
    await writeFile(
      resolve(dir, "js-publication-receipt.json"),
      `${JSON.stringify({ passed: false, error: String(error), receipt, finalState: await state().catch(() => undefined) }, null, 2)}\n`,
    );
    throw error;
  } finally {
    await session.close().catch(() => undefined);
    await mutator.close().catch(() => undefined);
  }
}
