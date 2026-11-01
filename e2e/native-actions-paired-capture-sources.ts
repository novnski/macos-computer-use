import assert from "node:assert/strict";
import type { Element, Observation, Reply } from "./native-actions.js";
import {
  type AliasContext,
  dispatched,
  effects,
  guarded,
  marker,
  type Pair,
  pixelClick,
  refusal,
  screenClick,
} from "./native-actions-capture-alias-support.js";

type Source = "observe" | "batch-capture" | "batch-final";
type Direction = "pixel" | "screen";
type ImageMeta = {
  captureId?: string;
  pixelWidth?: number;
  pixelHeight?: number;
  bounds?: { x: number; y: number; width: number; height: number };
};
function fromImage(
  context: AliasContext,
  axId: unknown,
  image: ImageMeta | undefined,
  canvas: Element,
): Pair {
  assert.ok(
    typeof axId === "string",
    "paired result must include its AX observationId",
  );
  assert.ok(
    typeof image?.captureId === "string",
    "paired result must include screenshot.captureId",
  );
  assert.notEqual(
    axId,
    image.captureId,
    "AX and pixel capture IDs must be distinct",
  );
  assert.ok(
    canvas.bounds &&
      image.bounds &&
      image.pixelWidth &&
      image.pixelHeight &&
      image.bounds.width > 0 &&
      image.bounds.height > 0,
  );
  const screen = context.center(canvas);
  const pixel = {
    x: ((screen.x - image.bounds.x) * image.pixelWidth) / image.bounds.width,
    y: ((screen.y - image.bounds.y) * image.pixelHeight) / image.bounds.height,
  };
  assert.ok(
    pixel.x >= 0 &&
      pixel.y >= 0 &&
      pixel.x < image.pixelWidth &&
      pixel.y < image.pixelHeight,
  );
  return {
    axId,
    captureId: image.captureId,
    elementId: canvas.elementId,
    screen,
    canvasBounds: canvas.bounds,
    pixel,
    width: image.pixelWidth,
    height: image.pixelHeight,
  };
}

async function observePair(context: AliasContext, marks = false) {
  await context.fixtureCommand("focus canvas");
  const reply = await guarded(context, "paired observe", () =>
    context.call("macos_observe", {
      app: context.app(),
      includeScreenshot: true,
      format: "json",
      ...(marks
        ? { marks: { sources: ["ax"], level: "fast", annotate: true } }
        : {}),
    }),
  );
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  const observation = reply.data as unknown as Observation;
  const canvas = context.find(observation, "Canvas");
  const image = reply.data?.screenshot as ImageMeta | undefined;
  return {
    pair: fromImage(context, observation.observationId, image, canvas),
    observation,
    data: reply.data!,
  };
}

function batchData(reply: Reply): Record<string, unknown> {
  if (typeof reply.data?.status === "string") return reply.data;
  const content = reply.data?.content as
    | { type: string; text?: string }[]
    | undefined;
  const text = content?.find((item) => item.type === "text")?.text;
  assert.ok(text, "batch must expose its JSON result in text content");
  const envelope = JSON.parse(text) as {
    ok?: boolean;
    data?: Record<string, unknown>;
  };
  assert.equal(envelope.ok, true, "batch text envelope must report success");
  assert.ok(envelope.data);
  return envelope.data;
}

async function batchPair(context: AliasContext, final: boolean) {
  await context.fixtureCommand("focus canvas");
  const initial = await context.observe();
  const canvas = context.find(initial, "Canvas");
  const before = await marker(context);
  const reply = await guarded(context, "paired batch capture", () =>
    context.call("macos_batch", {
      app: context.app(),
      observationId: initial.observationId,
      steps: final ? [{ type: "wait", ms: 50 }] : [{ type: "capture" }],
      ...(final ? { finalCapture: true } : {}),
    }),
  );
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  const data = batchData(reply);
  assert.equal(data.status, "completed");
  assert.equal(data.requiresObservation, false);
  const steps = data.steps as {
    observationValid?: boolean;
    capture?: Record<string, unknown>;
  }[];
  const capture = (final ? data.finalCapture : steps?.[0]?.capture) as
    | Record<string, unknown>
    | undefined;
  assert.ok(capture, "batch paired capture must be returned");
  if (!final) assert.equal(steps[0]?.observationValid, true);
  assert.equal(
    capture.observationId,
    data.observationId,
    "batch exposes its paired AX authority",
  );
  await effects(context, before, 0, "passive batch capture");
  return fromImage(
    context,
    data.observationId,
    capture.screenshot as ImageMeta | undefined,
    canvas,
  );
}

export async function pairedSource(
  context: AliasContext,
  source: Source,
  direction: Direction,
) {
  const captured =
    source === "observe"
      ? (await observePair(context)).pair
      : await batchPair(context, source === "batch-final");
  const since = await marker(context);
  const use =
    direction === "pixel" ? pixelClick(captured) : screenClick(captured);
  const sibling =
    direction === "pixel" ? screenClick(captured) : pixelClick(captured);
  const reply = await guarded(context, `${source} ${direction} action`, () =>
    context.call("macos_click", use),
  );
  await dispatched(context, reply, `${source} ${direction} action`);
  await effects(context, since, 1, `${source} ${direction} action`);
  await refusal(
    context,
    `${source} sibling is stale`,
    () => context.call("macos_click", sibling),
    "stale_observation",
  );
  await effects(context, since, 1, `${source} sibling after consumption`);
  return { source, direction, distinctIds: true, fixtureEffects: 1 };
}

export async function pairedMarks(context: AliasContext) {
  const paired = await observePair(context, true);
  const target = context.find(paired.observation, "Refusing press", "AXButton");
  const marks = paired.data.marks as
    | { items?: { id: string; elementId?: string; source?: string }[] }
    | undefined;
  const matching = (marks?.items ?? []).filter(
    (mark) => mark.elementId === target.elementId && mark.source === "ax",
  );
  assert.equal(
    matching.length,
    1,
    "paired observe returns the fixture's AX-backed mark",
  );
  const markId = matching[0]!.id;
  const since = await marker(context);
  const reply = await guarded(context, "paired mark action", () =>
    context.call("macos_click", {
      observationId: paired.pair.axId,
      markId,
    }),
  );
  await dispatched(context, reply, "paired mark action");
  try {
    await context.until(
      () => context.eventsSince(since, ["refusing_click"]),
      (rows) => rows.length > 0,
      "marked fixture click",
    );
    await Bun.sleep(300);
    const rows = await context.eventsSince(since, ["refusing_click"]);
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(rows[0]?.label, "Refusing press");
  } catch (error) {
    await context.state().catch(() => undefined);
    context.stopAfterRecoveryFailure(
      "paired mark effect uncertain; do not replay",
    );
    throw error;
  }
  await refusal(
    context,
    "mark action consumed screenshot alias",
    () => context.call("macos_click", pixelClick(paired.pair)),
    "stale_observation",
  );
  await refusal(
    context,
    "mark action consumed observation",
    () =>
      context.call("macos_click", {
        observationId: paired.pair.axId,
        markId,
      }),
    "stale_observation",
  );
  await Bun.sleep(300);
  const allEffects = await context.eventsSince(since, [
    "refusing_click",
    "canvas_click",
    "canvas_press",
  ]);
  assert.equal(allEffects.length, 1, JSON.stringify(allEffects));
  assert.equal(allEffects[0]?.kind, "refusing_click");
  return { markSource: "ax", distinctIds: true, fixtureEffects: 1 };
}
