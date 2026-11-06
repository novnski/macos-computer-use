// Independent fixture coverage for terminal versus nonterminal healthy-cap actions.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { actionLockAvailable } from "./action-lock.js";
import { element, eventually, type Json, ok } from "./batch-support.js";

export async function terminalHealthyCapScenarios(context: {
  run: typeof import("./batch.js").run;
  reset: typeof import("./batch.js").reset;
  readState: typeof import("./batch.js").readState;
  observe: typeof import("./batch.js").observe;
  call: typeof import("./batch.js").call;
  app: typeof import("./batch.js").app;
  dir: typeof import("./batch.js").dir;
}) {
  const { run, reset, readState, observe, call, app, dir } = context;
  // The previous scenario just killed its own fixture app. Both failures of the first case below
  // followed it (a later successor read overran); Run 5, which never got that far, passed.
  await Bun.sleep(1000);
  async function setup() {
    // Prior case teardown may still own the shared input lock. Observe its release;
    // never replay an action or bypass a busy lock.
    await eventually(
      actionLockAvailable,
      Boolean,
      "previous input lock released",
    );
    await reset();
    const fixture = await readState();
    const observed = await observe();
    const noop = element(observed, "AXButton", "No-op");
    const increment = element(observed, "AXButton", "Increment");
    const priorNoops = fixture.events.filter(
      (event) => event.name === "noop",
    ).length;
    return { fixture, observed, noop, increment, priorNoops };
  }
  async function verifyNoop(priorNoops: number, expectedCount: number) {
    const state = await eventually(
      readState,
      (value) =>
        value.events.filter((event) => event.name === "noop").length >
        priorNoops,
      "the no-op fixture action ran",
    );
    assert.equal(
      state.events.filter((event) => event.name === "noop").length,
      priorNoops + 1,
    );
    assert.equal(
      state.count,
      expectedCount,
      "no increment ran before an explicit fresh action",
    );
    return state;
  }
  function assertNoAuthority(data: Json) {
    assert.equal(data.requiresObservation, true);
    assert.ok(
      data.observationId == null,
      "the terminal result grants no observation ID",
    );
  }
  function assertHealthyCap(step: Json) {
    assert.equal(step.status, "dispatched");
    assert.equal(step.dispatched, true);
    assert.equal(step.effect?.settled, false);
    assert.ok(["changed", "no_visible_change"].includes(step.effect?.kind));
  }

  await run(
    "terminal healthy cap needs an explicit new observation",
    async () => {
      const { fixture, observed, noop, priorNoops } = await setup();
      const result = await call("macos_batch", {
        app: app(),
        observationId: observed.observationId,
        steps: [{ type: "click", elementId: noop.elementId }],
      });
      ok(result, "terminal no-op");
      assert.equal(result.data.status, "completed");
      assert.equal(result.data.steps.length, 1);
      assertHealthyCap(result.data.steps[0]);
      assertNoAuthority(result.data);
      await verifyNoop(priorNoops, fixture.count);
      const fresh = await observe();
      const increment = element(fresh, "AXButton", "Increment");
      ok(
        await call("macos_click", {
          observationId: fresh.observationId,
          elementId: increment.elementId,
        }),
        "a different action after explicit observation",
      );
      const changed = await eventually(
        readState,
        (value) => value.count === fixture.count + 1,
        "fresh action reached fixture",
      );
      assert.equal(
        changed.events.filter((event) => event.name === "noop").length,
        priorNoops + 1,
      );
      return {
        status: result.data.status,
        step: result.data.steps[0],
        freshCount: changed.count,
      };
    },
  );

  await run(
    "nonterminal healthy cap never runs the following action",
    async () => {
      const { fixture, observed, noop, increment, priorNoops } = await setup();
      const result = await call("macos_batch", {
        app: app(),
        observationId: observed.observationId,
        steps: [
          { type: "click", elementId: noop.elementId },
          { type: "click", elementId: increment.elementId },
        ],
      });
      assert.equal(result.ok, false);
      assert.equal(result.data.status, "stopped");
      assert.equal(result.error?.code, "successor_read_incomplete");
      assert.equal(result.data.steps[0].status, "dispatched");
      assert.equal(result.data.steps[0].dispatched, true);
      assert.equal(result.data.steps[0].error.outcome, "unknown");
      assert.equal(result.data.steps[0].error.details.effectSettled, false);
      assert.equal(result.data.steps[1].status, "not_executed");
      assertNoAuthority(result.data);
      await verifyNoop(priorNoops, fixture.count);
      const fresh = await observe();
      assert.equal(element(fresh, "AXButton", "Increment").title, "Increment");
      assert.equal((await readState()).count, fixture.count);
      return { status: result.data.status, steps: result.data.steps };
    },
  );

  await run(
    "terminal healthy cap uses only a fresh explicitly requested final capture",
    async () => {
      const { fixture, observed, noop, priorNoops } = await setup();
      const result = await call("macos_batch", {
        app: app(),
        observationId: observed.observationId,
        steps: [{ type: "click", elementId: noop.elementId }],
        finalCapture: true,
      });
      // If the real capture is refused or fails, validate partial reporting before retaining
      // the failure. This is conditional evidence, not a simulated capture-failure test.
      if (result.data.finalCapture?.error) {
        assert.equal(result.ok, false);
        assert.equal(result.data.status, "stopped");
        assert.equal(
          result.data.error.code,
          result.data.finalCapture.error.code,
        );
        assert.equal(result.data.error.outcome, "delivered_unverified");
        assert.equal(result.data.error.details.phase, "finalCapture");
        assert.equal(result.data.error.details.priorInputDispatched, true);
        assert.equal(result.data.error.details.replay, false);
        assert.equal(result.data.steps[0].status, "dispatched");
        assert.equal(result.data.steps[0].dispatched, true);
        assertNoAuthority(result.data);
        assert.equal(result.images.length, 0);
        await verifyNoop(priorNoops, fixture.count);
        throw new Error(
          `requested final capture failed: ${JSON.stringify(result.data.error)}`,
        );
      }
      ok(result, "terminal no-op with final capture");
      assert.equal(result.data.status, "completed");
      assertHealthyCap(result.data.steps[0]);
      const capture = result.data.finalCapture;
      assert.equal(capture.coherence?.mode, "validated_before_after");
      assert.equal(result.data.requiresObservation, false);
      assert.equal(typeof capture.observationId, "string");
      assert.equal(capture.observationId.length, 36);
      assert.notEqual(capture.observationId, observed.observationId);
      assert.equal(result.data.observationId, capture.observationId);
      assert.equal(result.images.length, 1);
      const index = capture.screenshot.contentIndex;
      assert.ok(Number.isInteger(index));
      const block = result.content?.[index];
      assert.ok(
        block && block.type === "image",
        "contentIndex names the actual image block",
      );
      const png = Buffer.from(block.data ?? "", "base64");
      assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      assert.equal(png.readUInt32BE(16), capture.screenshot.pixelWidth);
      assert.equal(png.readUInt32BE(20), capture.screenshot.pixelHeight);
      await writeFile(resolve(dir, "terminal-final-capture.png"), png);
      await verifyNoop(priorNoops, fixture.count);
      const increment = element(capture, "AXButton", "Increment");
      ok(
        await call("macos_click", {
          observationId: capture.observationId,
          elementId: increment.elementId,
        }),
        "a distinct action with the final capture's fresh authority",
      );
      const after = await eventually(
        readState,
        (value) => value.count === fixture.count + 1,
        "fresh capture action reached fixture",
      );
      assert.equal(
        after.events.filter((event) => event.name === "noop").length,
        priorNoops + 1,
      );
      return {
        status: result.data.status,
        finalCapture: capture,
        freshCount: after.count,
      };
    },
  );

  await run(
    "terminal full-effect unknown needs explicit final capture",
    async () => {
      let current = await setup();
      const captured = await call("macos_batch", {
        app: app(),
        observationId: current.observed.observationId,
        finalCapture: true,
        steps: [
          { type: "click", elementId: current.noop.elementId, effect: "full" },
        ],
      });
      ok(captured, "terminal full-effect No-op with final capture");
      assert.equal(captured.data.status, "completed");
      assert.equal(captured.data.steps[0].dispatched, true);
      assert.equal(captured.data.steps[0].effect.kind, "unknown");
      assert.equal(captured.data.steps[0].effect.settled, false);
      assert.equal(
        captured.data.finalCapture.coherence.mode,
        "validated_before_after",
      );
      assert.equal(captured.data.requiresObservation, false);
      assert.equal(
        captured.data.observationId,
        captured.data.finalCapture.observationId,
      );
      const index = captured.data.finalCapture.screenshot.contentIndex;
      assert.ok(Number.isInteger(index));
      const block = captured.content?.[index];
      assert.ok(
        block && block.type === "image",
        "content index refers to a real image",
      );
      const png = Buffer.from(block.data ?? "", "base64");
      assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      assert.equal(
        png.readUInt32BE(16),
        captured.data.finalCapture.screenshot.pixelWidth,
      );
      assert.equal(
        png.readUInt32BE(20),
        captured.data.finalCapture.screenshot.pixelHeight,
      );
      await writeFile(resolve(dir, "terminal-full-effect.png"), png);
      await verifyNoop(current.priorNoops, current.fixture.count);
      const increment = element(
        captured.data.finalCapture,
        "AXButton",
        "Increment",
      );
      ok(
        await call("macos_click", {
          observationId: captured.data.observationId,
          elementId: increment.elementId,
        }),
        "a distinct action with fresh paired authority",
      );
      await eventually(
        readState,
        (value) => value.count === current.fixture.count + 1,
        "fresh action reached fixture",
      );

      current = await setup();
      const withoutCapture = await call("macos_batch", {
        app: app(),
        observationId: current.observed.observationId,
        steps: [
          { type: "click", elementId: current.noop.elementId, effect: "full" },
        ],
      });
      assert.equal(withoutCapture.ok, false);
      assert.equal(withoutCapture.data.status, "stopped");
      assert.equal(withoutCapture.error?.code, "successor_read_incomplete");
      assert.equal(withoutCapture.data.steps[0].dispatched, true);
      assert.equal(
        withoutCapture.data.steps[0].error.details.effectKind,
        "unknown",
      );
      assert.equal(
        withoutCapture.data.steps[0].error.details.effectSettled,
        false,
      );
      assertNoAuthority(withoutCapture.data);
      await verifyNoop(current.priorNoops, current.fixture.count);
      return {
        captured: captured.data.steps[0],
        withoutCapture: withoutCapture.data.steps[0],
      };
    },
  );

  await run(
    "terminal healthy cap preserves unmet and met expectation guards",
    async () => {
      const evidence: Record<string, unknown> = {};
      const checkpoint = async () =>
        writeFile(
          resolve(dir, "terminal-met-expectation.json"),
          JSON.stringify(evidence, null, 2),
        );
      let current = await setup();
      evidence.unmetSetup = {
        fixture: current.fixture,
        observationId: current.observed.observationId,
      };
      await checkpoint();
      const unmet = await call("macos_batch", {
        app: app(),
        observationId: current.observed.observationId,
        steps: [
          {
            type: "click",
            elementId: current.noop.elementId,
            expect: {
              elementId: current.noop.elementId,
              title: "not the fixture title",
            },
          },
        ],
      });
      evidence.unmet = { ok: unmet.ok, error: unmet.error, data: unmet.data };
      evidence.afterUnmet = await readState();
      await checkpoint();
      assert.equal(unmet.ok, false);
      assert.equal(unmet.data.status, "stopped");
      assert.equal(unmet.error?.code, "successor_read_incomplete");
      assert.equal(
        unmet.data.steps[0].error.details.expectationResult,
        "unmet",
      );
      assertNoAuthority(unmet.data);
      await verifyNoop(current.priorNoops, current.fixture.count);
      current = await setup();
      const met = await call("macos_batch", {
        app: app(),
        observationId: current.observed.observationId,
        finalCapture: false,
        steps: [
          {
            type: "click",
            elementId: current.noop.elementId,
            expect: { elementId: current.noop.elementId, title: "No-op" },
          },
        ],
      });
      evidence.met = { ok: met.ok, error: met.error, data: met.data };
      evidence.afterMet = await readState();
      await checkpoint();
      // Expectations use the full-effect diff. Without successor rows its kind is
      // unknown; a met condition does not itself prove what the action did.
      assert.equal(met.ok, false);
      assert.equal(met.error?.code, "successor_read_incomplete");
      assert.equal(met.data.status, "stopped");
      assert.equal(met.data.steps[0].status, "dispatched");
      assert.equal(met.data.steps[0].dispatched, true);
      assert.equal(met.data.steps[0].error.outcome, "unknown");
      assert.match(String(met.data.steps[0].error.message), /do not replay/i);
      assert.equal(met.data.steps[0].error.details.expectationResult, "met");
      assert.equal(met.data.steps[0].error.details.effectKind, "unknown");
      assert.equal(met.data.steps[0].error.details.effectSettled, false);
      assert.equal(met.data.steps[0].error.details.postReadError, null);
      assert.equal(met.data.steps[0].error.details.hasObservationId, false);
      assert.equal(met.data.steps[0].error.details.hasElements, false);
      assertNoAuthority(met.data);
      await verifyNoop(current.priorNoops, current.fixture.count);

      // A new independent fixture setup explicitly requests the one fresh paired read
      // permitted for a terminal full-effect unknown cap with a met expectation.
      current = await setup();
      const metCaptured = await call("macos_batch", {
        app: app(),
        observationId: current.observed.observationId,
        finalCapture: true,
        steps: [
          {
            type: "click",
            elementId: current.noop.elementId,
            expect: { elementId: current.noop.elementId, title: "No-op" },
          },
        ],
      });
      evidence.metCaptured = {
        ok: metCaptured.ok,
        error: metCaptured.error,
        data: metCaptured.data,
        imageCount: metCaptured.images.length,
      };
      evidence.afterMetCaptured = await readState();
      if (metCaptured.images[0]?.data) {
        await writeFile(
          resolve(dir, "terminal-met-expectation.png"),
          Buffer.from(metCaptured.images[0].data, "base64"),
        );
      }
      await checkpoint();
      ok(metCaptured, "terminal met expectation with explicit final capture");
      assert.equal(metCaptured.data.status, "completed");
      assert.equal(metCaptured.data.steps[0].dispatched, true);
      assert.equal(metCaptured.data.steps[0].expectation.result, "met");
      assert.equal(metCaptured.data.steps[0].effect.kind, "unknown");
      assert.equal(metCaptured.data.steps[0].effect.scope, "full");
      assert.equal(metCaptured.data.steps[0].effect.settled, false);
      const capture = metCaptured.data.finalCapture;
      assert.equal(capture.coherence.mode, "validated_before_after");
      assert.equal(metCaptured.data.requiresObservation, false);
      assert.equal(metCaptured.data.observationId, capture.observationId);
      assert.notEqual(capture.observationId, current.observed.observationId);
      const image = metCaptured.content?.[capture.screenshot.contentIndex];
      assert.equal(image?.type, "image");
      const png = Buffer.from(image?.data ?? "", "base64");
      assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      assert.equal(png.readUInt32BE(16), capture.screenshot.pixelWidth);
      assert.equal(png.readUInt32BE(20), capture.screenshot.pixelHeight);
      await writeFile(resolve(dir, "terminal-met-expectation.png"), png);
      const fixture = await verifyNoop(
        current.priorNoops,
        current.fixture.count,
      );
      evidence.verifiedFixture = fixture;
      await checkpoint();
      return {
        unmet: unmet.data.steps[0].error,
        met: met.data.steps[0].error,
        metCaptured: metCaptured.data.steps[0],
      };
    },
  );

  await run(
    "late AXPress is unconfirmed and never runs a later action",
    async () => {
      await reset();
      const before = await readState();
      const observed = await observe();
      const slow = element(observed, "AXButton", "Slow press");
      const previous = before.events.filter(
        (event) => event.name === "slow_pressed",
      ).length;
      const result = await call("macos_batch", {
        app: app(),
        observationId: observed.observationId,
        steps: [
          { type: "click", elementId: slow.elementId },
          {
            type: "click",
            elementId: element(observed, "AXButton", "Increment").elementId,
          },
        ],
      });
      ok(result, "late AXPress");
      assert.equal(result.data.status, "unconfirmed");
      assert.equal(result.data.outcome, "unknown");
      assert.equal(result.data.replay, false);
      assert.equal(result.data.stoppedAt, 0);
      assert.equal(result.data.completedSteps, 0);
      assert.equal(result.data.steps[0].status, "dispatched");
      assert.equal(result.data.steps[0].dispatched, true);
      assert.deepEqual(result.data.steps[0].result.lateAction, {
        action: "AXPress",
        axError: -25204,
      });
      assert.equal(result.data.steps[1].status, "not_executed");
      assertNoAuthority(result.data);
      assert.equal(result.images.length, 0);
      const after = await eventually(
        readState,
        (value) =>
          value.events.filter((event) => event.name === "slow_pressed").length >
          previous,
        "the late native action reached the fixture",
        15_000,
      );
      assert.equal(
        after.events.filter((event) => event.name === "slow_pressed").length,
        previous + 1,
      );
      assert.equal(
        after.count,
        before.count,
        "the later increment was not dispatched",
      );
      return { result: result.data, count: after.count };
    },
  );
}
