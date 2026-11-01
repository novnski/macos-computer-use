import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export async function scenario13(suiteContext: {
  reset: typeof import("./batch.js").reset;
  readState: typeof import("./batch.js").readState;
  observe: typeof import("./batch.js").observe;
  element: typeof import("./batch.js").element;
  windowShot: typeof import("./batch.js").windowShot;
  call: typeof import("./batch.js").call;
  connect: typeof import("./batch.js").connect;
  dir: typeof import("./batch.js").dir;
  ok: typeof import("./batch.js").ok;
  center: typeof import("./batch.js").center;
  eventually: typeof import("./batch.js").eventually;
}) {
  const {
    reset,
    readState,
    observe,
    element,
    windowShot,
    call,
    connect,
    dir,
    ok,
    center,
    eventually,
  } = suiteContext;
  const evidence: Record<string, unknown> = {};
  let failure: unknown;
  let details: Record<string, unknown> | undefined;
  try {
    await reset();
    const start = await readState();
    evidence.start = start;
    // A screenshot publishes pixel-only authority and replaces the previous AX look. Obtain
    // the AX observation AFTER the screenshot so the single Increment has live authority.
    const capture = await windowShot();
    const observation = await observe();
    const increment = element(observation, "AXButton", "Increment");
    evidence.capture = capture;
    evidence.observationId = observation.observationId;
    const clicked = await call("macos_click", {
      observationId: observation.observationId,
      elementId: increment.elementId,
    });
    evidence.increment = clicked;
    ok(clicked, "click with the later AX observation");
    assert.equal(clicked.data.dispatched, true);
    assert.notEqual(
      clicked.data.requiresObservation,
      true,
      "successor publication must be confirmed",
    );
    assert.notEqual(clicked.data.observationPublication?.status, "unconfirmed");
    assert.ok(
      typeof clicked.data.observationId === "string" &&
        clicked.data.observationId.length > 0,
      "Increment must return the already-published successor",
    );
    assert.notEqual(clicked.data.observationId, capture.captureId);
    const afterClick = await eventually(
      readState,
      (value) => value.count === start.count + 1,
      "one Increment",
    );
    evidence.afterIncrement = afterClick;

    const staleArgs = { observationId: capture.captureId, x: 5, y: 5 };
    const replaced = await call("macos_click", staleArgs);
    evidence.replaced = replaced;
    assert.equal(
      replaced.error?.code,
      "stale_observation",
      JSON.stringify(replaced.error),
    );
    assert.equal(replaced.error?.details?.outcome, "refused");
    assert.equal(replaced.error?.details?.replay, false);
    assert.ok(
      (replaced.error?.message ?? "").includes(clicked.data.observationId),
      "stale guidance may name only the returned published AX successor",
    );

    const unknown = await call("macos_click", {
      observationId: "00000000-0000-4000-8000-000000000000",
      elementId: increment.elementId,
    });
    evidence.unknown = unknown;
    assert.equal(unknown.error?.code, "stale_observation");
    assert.match(unknown.error?.message ?? "", /not known to this session/);
    const foreign = await connect("batch-stale-foreign");
    try {
      const response = await foreign.callTool(
        { name: "macos_click", arguments: staleArgs },
        { timeout: 30_000 },
      );
      evidence.foreign = {
        isError: response.isError,
        structured: response.structuredContent,
      };
      const body = response.structuredContent as {
        ok?: boolean;
        error?: {
          code?: string;
          message?: string;
          details?: { outcome?: string; replay?: boolean };
        };
      };
      assert.equal(body?.ok, false);
      assert.equal(body.error?.code, "stale_observation");
      assert.equal(
        body.error?.message,
        unknown.error?.message,
        "unknown and foreign IDs must be indistinguishable",
      );
      assert.equal(body.error?.details?.outcome, "refused");
      assert.equal(body.error?.details?.replay, false);
    } finally {
      await foreign.close();
    }
    assert.equal(
      (await readState()).count,
      start.count + 1,
      "all stale probes send no input",
    );

    // A capture-only publication is not a public AX successor. It also retires the earlier AX
    // successor, so neither the old AX ID nor this new capture may appear as its replacement.
    const image = await windowShot();
    const afterRetirement = await call("macos_click", staleArgs);
    evidence.currentCapture = image;
    evidence.retiredSuccessor = afterRetirement;
    assert.equal(afterRetirement.error?.code, "stale_observation");
    assert.doesNotMatch(
      afterRetirement.error?.message ?? "",
      new RegExp(clicked.data.observationId),
    );
    assert.doesNotMatch(
      afterRetirement.error?.message ?? "",
      new RegExp(image.captureId),
    );
    assert.match(afterRetirement.error?.message ?? "", /fresh observation/i);

    const point = center(increment);
    const { x: bx, y: by, width: bw, height: bh } = image.bounds;
    const outside = [
      { x: bx + bw - 2, y: by + bh - 2 },
      { x: bx + 2, y: by + bh - 2 },
      { x: bx + bw - 2, y: by + 2 },
      { x: bx + 2, y: by + 2 },
    ].find(
      (p) =>
        p.x < 0 ||
        p.y < 0 ||
        p.x >= image.pixelWidth ||
        p.y >= image.pixelHeight,
    ) ?? { x: image.pixelWidth + 50, y: 10 };
    const refused = await call("macos_click", {
      observationId: image.captureId,
      x: outside.x,
      y: outside.y,
    });
    evidence.outside = { point: outside, response: refused };
    assert.equal(
      refused.error?.code,
      "outside_app_window",
      JSON.stringify(refused.error ?? refused.data),
    );
    assert.equal(refused.error?.details?.outcome, "refused");
    assert.equal(refused.error?.details?.replay, false);
    assert.match(refused.error?.message ?? "", /pixels per point/);
    if (
      outside.x >= bx &&
      outside.x < bx + bw &&
      outside.y >= by &&
      outside.y < by + bh
    ) {
      const pixel = `pixel (${Math.round(((outside.x - bx) * image.pixelWidth) / bw)}, ${Math.round(((outside.y - by) * image.pixelHeight) / bh)})`;
      assert.ok(
        (refused.error?.message ?? "").includes(pixel),
        `${pixel} not in ${refused.error?.message}`,
      );
    }
    assert.equal(
      (await readState()).count,
      start.count + 1,
      "outside point sent no input",
    );
    const pixel = {
      x: Math.round(((point.x - bx) * image.pixelWidth) / bw),
      y: Math.round(((point.y - by) * image.pixelHeight) / bh),
    };
    assert.ok(
      pixel.x >= 0 &&
        pixel.x < image.pixelWidth &&
        pixel.y >= 0 &&
        pixel.y < image.pixelHeight,
    );
    const accepted = await call("macos_click", {
      observationId: image.captureId,
      ...pixel,
    });
    evidence.acceptedCapture = accepted;
    ok(
      accepted,
      "the refused capture still authorizes one explicit in-bounds click",
    );
    assert.equal(accepted.data.dispatched, true);
    const end = await eventually(
      readState,
      (value) => value.count === start.count + 2,
      "two explicit increments",
    );
    evidence.end = end;
    details = {
      evidence: "batch-case13-stale-guidance.json",
      replacement: clicked.data.observationId,
    };
  } catch (error) {
    failure = error;
    evidence.failure = String(error);
  }
  try {
    evidence.finalFixture = await readState().catch(() => undefined);
    await writeFile(
      resolve(dir, "batch-case13-stale-guidance.json"),
      JSON.stringify(evidence, null, 2),
    );
  } catch (error) {
    failure ??= error;
  }
  if (failure) throw failure;
  return details;
}
