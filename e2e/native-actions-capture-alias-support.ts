import assert from "node:assert/strict";
import type { Reply } from "./native-actions.js";

export type AliasContext = {
  observe: typeof import("./native-actions.js").observe;
  find: typeof import("./native-actions.js").find;
  center: typeof import("./native-actions.js").center;
  call: typeof import("./native-actions.js").call;
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  fixtureTime: typeof import("./native-actions.js").fixtureTime;
  eventsSince: typeof import("./native-actions.js").eventsSince;
  until: typeof import("./native-actions.js").until;
  state: typeof import("./native-actions.js").state;
  app: typeof import("./native-actions.js").app;
  connectIndependent: typeof import("./native-actions.js").connectIndependent;
  stopAfterRecoveryFailure: typeof import("./native-actions.js").stopAfterRecoveryFailure;
};
export type Pair = {
  axId: string;
  captureId: string;
  elementId: string;
  screen: { x: number; y: number };
  canvasBounds: { x: number; y: number; width: number; height: number };
  pixel: { x: number; y: number };
  width: number;
  height: number;
};
const kinds = ["canvas_click", "canvas_press"];

async function abandon(context: AliasContext, label: string) {
  // A passive fixture read is safe even when the action's delivery is uncertain.
  await context.state().catch(() => undefined);
  context.stopAfterRecoveryFailure(
    `${label}: outcome/effect uncertain; observe and do not replay`,
  );
}

export async function guarded(
  context: AliasContext,
  label: string,
  operation: () => Promise<Reply>,
): Promise<Reply> {
  let reply: Reply;
  try {
    reply = await operation();
  } catch (error) {
    await abandon(context, label);
    throw error;
  }
  if (!reply || typeof reply.ok !== "boolean") {
    await abandon(context, label);
    throw new Error(`${label}: no interpretable result`);
  }
  if (
    !reply.ok &&
    reply.error?.details?.outcome !== "refused" &&
    reply.error?.details?.delivery !== "not_delivered"
  ) {
    await abandon(context, label);
    throw new Error(
      `${label}: refusal is not proven pre-dispatch: ${JSON.stringify(reply.error)}`,
    );
  }
  return reply;
}

export async function dispatched(
  context: AliasContext,
  reply: Reply,
  label: string,
) {
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  if (reply.data?.dispatched !== true) {
    await abandon(context, `${label} dispatch`);
    throw new Error(`${label}: success did not confirm dispatch`);
  }
}

export async function refusal(
  context: AliasContext,
  label: string,
  operation: () => Promise<Reply>,
  code?: string,
): Promise<string> {
  const reply = await guarded(context, label, operation);
  if (reply.ok) {
    await abandon(context, `${label} unexpectedly dispatched`);
    throw new Error(`${label}: expected a pre-dispatch refusal`);
  }
  assert.ok(reply.error?.code, `${label}: missing error code`);
  if (code) assert.equal(reply.error.code, code, JSON.stringify(reply.error));
  return reply.error.code;
}

export async function marker(context: AliasContext): Promise<number> {
  const value = await context.fixtureTime();
  // Fixture timestamps are whole milliseconds; ensure subsequent events compare strictly later.
  await Bun.sleep(20);
  return value;
}

export async function effects(
  context: AliasContext,
  since: number,
  expected: number,
  label: string,
) {
  try {
    if (expected > 0) {
      await context.until(
        () => context.eventsSince(since, kinds),
        (rows) => rows.length >= expected,
        label,
      );
    }
    await Bun.sleep(expected === 0 ? 400 : 300);
    const rows = await context.eventsSince(since, kinds);
    assert.equal(rows.length, expected, `${label}: ${JSON.stringify(rows)}`);
    return rows;
  } catch (error) {
    await abandon(context, `${label} effect`);
    throw error;
  }
}

export async function pair(context: AliasContext): Promise<Pair> {
  await context.fixtureCommand("focus canvas");
  const observed = await context.observe();
  const canvas = context.find(observed, "Canvas");
  assert.equal(
    canvas.focused,
    true,
    "the fixture canvas is an observed focused element",
  );
  const screen = context.center(canvas);
  assert.ok(canvas.bounds);
  const canvasBounds = canvas.bounds;
  const before = await marker(context);
  const reply = await guarded(context, "create action/screenshot pair", () =>
    context.call("macos_click", {
      observationId: observed.observationId,
      elementId: canvas.elementId,
      includeScreenshot: true,
    }),
  );
  await dispatched(context, reply, "paired action");
  await effects(context, before, 1, "paired action fixture effect");
  const axId = reply.data?.observationId;
  const image = reply.data?.screenshot as
    | {
        captureId?: string;
        pixelWidth?: number;
        pixelHeight?: number;
        bounds?: { x: number; y: number; width: number; height: number };
      }
    | undefined;
  assert.ok(typeof axId === "string", JSON.stringify(reply.data));
  assert.ok(typeof image?.captureId === "string", JSON.stringify(image));
  assert.notEqual(
    image?.captureId,
    axId,
    "paired AX and screenshot IDs are distinct",
  );
  assert.ok(
    image?.bounds &&
      image.pixelWidth &&
      image.pixelHeight &&
      Number.isFinite(image.bounds.x) &&
      Number.isFinite(image.bounds.y) &&
      image.bounds.width > 0 &&
      image.bounds.height > 0,
  );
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
    captureId: image.captureId!,
    elementId: canvas.elementId,
    screen,
    canvasBounds,
    pixel,
    width: image.pixelWidth,
    height: image.pixelHeight,
  };
}

export function pixelClick(pair: Pair) {
  return { observationId: pair.captureId, ...pair.pixel };
}
export function screenClick(pair: Pair) {
  return { observationId: pair.axId, ...pair.screen };
}
