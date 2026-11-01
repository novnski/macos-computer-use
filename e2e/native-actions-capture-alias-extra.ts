import assert from "node:assert/strict";
import {
  type AliasContext,
  dispatched,
  effects,
  guarded,
  marker,
  pair,
  pixelClick,
  refusal,
  screenClick,
} from "./native-actions-capture-alias-support.js";

export async function concurrentAliases(context: AliasContext) {
  const captured = await pair(context);
  const since = await marker(context);
  const settled = await Promise.allSettled([
    guarded(context, "concurrent AX action", () =>
      context.call("macos_click", screenClick(captured)),
    ),
    guarded(context, "concurrent capture action", () =>
      context.call("macos_click", pixelClick(captured)),
    ),
  ]);
  const errors = settled.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (errors.length)
    throw new AggregateError(errors, "concurrent alias call failed");
  const replies = settled.map((result) => {
    if (result.status !== "fulfilled") throw result.reason;
    return result.value;
  });
  const accepted = replies.filter((reply) => reply.ok);
  if (accepted.length > 1) {
    await context.state().catch(() => undefined);
    context.stopAfterRecoveryFailure(
      "concurrent aliases both reported dispatch; do not issue further fixture actions",
    );
  }
  assert.equal(accepted.length, 1, JSON.stringify(replies));
  await dispatched(context, accepted[0]!, "winning concurrent alias action");
  await effects(context, since, 1, "concurrent alias actions");
  await refusal(
    context,
    "concurrent AX consumed",
    () => context.call("macos_click", screenClick(captured)),
    "stale_observation",
  );
  await refusal(
    context,
    "concurrent capture consumed",
    () => context.call("macos_click", pixelClick(captured)),
    "stale_observation",
  );
  await effects(context, since, 1, "concurrent aliases after consumption");
  return {
    accepted: 1,
    fixtureEffects: 1,
    refused: replies.find((reply) => !reply.ok)?.error?.code,
  };
}

export async function missingVisualMapping(context: AliasContext) {
  const captured = await pair(context);
  const since = await marker(context);
  // An invalid_batch refusal proves this ID is a live capture alias before eviction; a
  // never-bound or already-stale ID must not make the missing-map check pass spuriously.
  await refusal(
    context,
    "live capture alias preflight",
    () =>
      context.call("macos_batch", {
        app: context.app(),
        observationId: captured.captureId,
        steps: [{ type: "click", ...captured.pixel }],
      }),
    "invalid_batch",
  );
  await effects(context, since, 0, "live capture alias preflight");
  const ended = await guarded(context, "turn end clears visual mapping", () =>
    context.call("turn_ended", {}),
  );
  assert.equal(ended.ok, true, JSON.stringify(ended.error));
  // Choose image coordinates that also lie inside the canvas as screen points. If a missing
  // visual mapping accidentally falls back to screen space, the fixture records a canvas click.
  const box = captured.canvasBounds;
  const left = Math.max(0, box.x),
    right = Math.min(captured.width, box.x + box.width);
  const top = Math.max(0, box.y),
    bottom = Math.min(captured.height, box.y + box.height);
  assert.ok(
    right - left > 2 && bottom - top > 2,
    "fixture must expose an in-image screen-space trap",
  );
  const trap = { x: (left + right) / 2, y: (top + bottom) / 2 };
  await refusal(
    context,
    "missing visual mapping",
    () =>
      context.call("macos_click", {
        observationId: captured.captureId,
        ...trap,
      }),
    "stale_observation",
  );
  await effects(context, since, 0, "missing visual mapping");
  // This control proves the failed attempt did not merely encounter a retired AX family.
  const ax = await guarded(context, "AX survives visual-map removal", () =>
    context.call("macos_click", screenClick(captured)),
  );
  await dispatched(context, ax, "AX action after visual-map removal");
  await effects(context, since, 1, "AX survives visual-map removal");
  return { visualRefusal: "stale_observation", axFixtureEffects: 1, trap };
}
