import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { tinyPng } from "./image-fixture.js";

function requireVM() {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "VM-only E2E");
  assert.equal(
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
      encoding: "utf8",
    }).trim(),
    "1",
    "verified VM required",
  );
}

type Context = {
  reset: typeof import("./batch.js").reset;
  dir: typeof import("./batch.js").dir;
  call: typeof import("./batch.js").call;
  app: typeof import("./batch.js").app;
  ok: typeof import("./batch.js").ok;
  decodePng: typeof import("./batch.js").decodePng;
  magentaBox: typeof import("./batch.js").magentaBox;
  readState: typeof import("./batch.js").readState;
  eventually: typeof import("./batch.js").eventually;
  events: typeof import("./batch.js").events;
};
type ImageMeta = {
  imageHandle: string;
  captureId?: string;
  pixelWidth: number;
  pixelHeight: number;
  pixelsPerPoint?: number;
  pixelsPerPointY?: number;
  bounds: { x: number; y: number; width: number; height: number };
};
async function fixtureAfterUncertain(
  context: Context,
  result: { ok: boolean; error?: unknown },
  label: string,
) {
  if (!result.ok) {
    const state = await context.readState().catch(() => undefined);
    throw new Error(
      `${label}: result uncertain; fixture observed and action not replayed: ${JSON.stringify({ error: result.error, state }).slice(0, 1600)}`,
    );
  }
}
const parse = async <T>(path: string): Promise<T> =>
  JSON.parse(await readFile(path, "utf8")) as T;

export async function actionImageSuccess(context: Context) {
  requireVM();
  await context.reset();
  const resetJs = await context.call("js_reset");
  context.ok(resetJs, "reset isolated JS session");
  const metadataPath = resolve(context.dir, "js-action-image-meta.json");
  const samplePath = resolve(context.dir, "js-action-image-pixel.json");
  const clickPath = resolve(context.dir, "js-action-image-click.json");
  const before = Date.now();
  const result = await context.call("js", {
    code: `var actionImageApp = await cua.getApp(${JSON.stringify(context.app())});
      var actionTree = await actionImageApp.getAXState({emit:false,disableDiffing:true});
      var noopLine = actionTree.split("\\n").find(line => line.includes("AXButton") && line.includes('title="No-op"'));
      if (!noopLine) throw new Error("No-op button not observed");
      var noopRef = noopLine.match(/@[^ ]+/)?.[0]; if (!noopRef) throw new Error("No-op ref missing");
      var actionImageResult = await actionImageApp.click(noopRef,{includeScreenshot:true});
      var actionImageLast = await actionImageApp.getLastResult();
      var imageSummary = image => image ? ({imageHandle:image.imageHandle,captureId:image.captureId,pixelWidth:image.pixelWidth,pixelHeight:image.pixelHeight,bounds:image.bounds,pixelsPerPoint:image.pixelsPerPoint,pixelsPerPointY:image.pixelsPerPointY}) : null;
      require("fs").writeFileSync(${JSON.stringify(metadataPath)},JSON.stringify({dispatched:actionImageResult.dispatched,screenshot:imageSummary(actionImageResult.screenshot),last:imageSummary(actionImageLast?.screenshot)}));`,
  });
  await fixtureAfterUncertain(context, result, "action image");
  assert.equal(
    result.images.length,
    1,
    "the confirmed action emits exactly one image",
  );
  assert.equal(result.images[0]?.mimeType, "image/png");
  const bytes = Buffer.from(result.images[0]!.data, "base64");
  assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  const png = context.decodePng(bytes);
  const metadata = await parse<{
    dispatched: boolean;
    screenshot: ImageMeta;
    last: ImageMeta;
  }>(metadataPath);
  assert.equal(metadata.dispatched, true);
  assert.ok(
    metadata.screenshot?.imageHandle,
    "action exposes its generation-scoped image handle",
  );
  assert.equal(metadata.last?.imageHandle, metadata.screenshot.imageHandle);
  assert.equal(png.width, metadata.screenshot.pixelWidth);
  assert.equal(png.height, metadata.screenshot.pixelHeight);
  const sx = png.width / metadata.screenshot.bounds.width;
  const sy = png.height / metadata.screenshot.bounds.height;
  assert.ok(Number.isFinite(sx) && Number.isFinite(sy) && sx > 0 && sy > 0);
  assert.ok(
    Math.abs(sx - 1) > 0.02 || Math.abs(sy - 1) > 0.02,
    `action screenshot must use non-unit scale: ${sx}, ${sy}`,
  );
  const paired = await context.eventually(
    context.readState,
    (state) => context.events(state, "noop", before).length >= 1,
    "one action before image",
  );
  assert.equal(context.events(paired, "noop", before).length, 1);
  await writeFile(resolve(context.dir, "js-action-image.png"), bytes);
  const box = context.magentaBox(png);
  const x = Math.round((box.minX + box.maxX) / 2);
  const y = Math.round((box.minY + box.maxY) / 2);
  const sample = await context.call("js", {
    code: `var beforePixel = await actionImageApp.getLastResult();
      var sampledPixel = await actionImageApp.getPixel(${x},${y});
      var afterPixel = await actionImageApp.getLastResult();
      require("fs").writeFileSync(${JSON.stringify(samplePath)},JSON.stringify({pixel:sampledPixel,before:beforePixel?.screenshot?.imageHandle,after:afterPixel?.screenshot?.imageHandle,beforeCapture:beforePixel?.screenshot?.captureId,afterCapture:afterPixel?.screenshot?.captureId}));`,
  });
  context.ok(sample, "getPixel from action image");
  const sampled = await parse<{
    pixel: { r: number; g: number; b: number; hex: string };
    before: string;
    after: string;
    beforeCapture?: string;
    afterCapture?: string;
  }>(samplePath);
  assert.equal(sampled.before, metadata.screenshot.imageHandle);
  assert.equal(
    sampled.after,
    metadata.screenshot.imageHandle,
    "getPixel kept the exact action image; no fresh capture",
  );
  assert.equal(sampled.beforeCapture, sampled.afterCapture);
  const offset = (y * png.width + x) * png.channels;
  assert.deepEqual(
    [sampled.pixel.r, sampled.pixel.g, sampled.pixel.b],
    [...png.pixels.subarray(offset, offset + 3)],
  );
  assert.ok(
    sampled.pixel.r > 200 && sampled.pixel.g < 100 && sampled.pixel.b > 200,
  );
  const clickedAt = Date.now();
  const clicked = await context.call("js", {
    code: `var imagePixelClick = await actionImageApp.click([${x},${y}]); require("fs").writeFileSync(${JSON.stringify(clickPath)},JSON.stringify({dispatched:imagePixelClick.dispatched}));`,
  });
  await fixtureAfterUncertain(context, clicked, "action image pixel click");
  assert.equal(
    (await parse<{ dispatched: boolean }>(clickPath)).dispatched,
    true,
  );
  await context.eventually(
    context.readState,
    (state) => context.events(state, "target_clicked", clickedAt).length >= 1,
    "action image target click",
  );
  await Bun.sleep(350);
  const finalState = await context.readState();
  const target = context.events(finalState, "target_clicked", clickedAt);
  assert.equal(target.length, 1, JSON.stringify(target));
  assert.equal(
    context.events(finalState, "target_pressed", clickedAt).length,
    0,
  );
  return {
    image: "js-action-image.png",
    metadata: "js-action-image-meta.json",
    sample: "js-action-image-pixel.json",
    click: "js-action-image-click.json",
    pixels: [x, y],
    dimensions: [png.width, png.height],
    scale: [sx, sy],
    fixtureEffects: target.length,
  };
}

export async function actionImageOutputFailure(context: Context) {
  requireVM();
  await context.reset();
  const resetJs = await context.call("js_reset");
  context.ok(resetJs, "reset isolated JS session");
  const failurePath = resolve(
    context.dir,
    "js-action-image-output-failure.json",
  );
  const guardPath = resolve(
    context.dir,
    "js-action-image-observation-guard.json",
  );
  const rereadFailurePath = resolve(
    context.dir,
    "js-action-image-reread-failure.json",
  );
  const tiny = tinyPng();
  const before = Date.now();
  const result = await context.call("js", {
    code: `var imageFailureApp = await cua.getApp(${JSON.stringify(context.app())});
      var failureTree = await imageFailureApp.getAXState({emit:false,disableDiffing:true});
      var incLine = failureTree.split("\\n").find(line => line.includes("AXButton") && line.includes('title="Increment"'));
      var targetLine = failureTree.split("\\n").find(line => line.includes("AXButton") && line.includes('title="Target"'));
      var incRef = incLine?.match(/@[^ ]+/)?.[0], otherRef = targetLine?.match(/@[^ ]+/)?.[0];
      if (!incRef || !otherRef) throw new Error("fixture refs missing");
      var tiny = new Uint8Array(${JSON.stringify([...tiny])});
      for (var i=0;i<4;i++) await nodeRepl.emitImage(tiny);
      var imageOutputFailure = null;
      try { await imageFailureApp.click(incRef,{includeScreenshot:true}); }
      catch (error) { imageOutputFailure={code:error.code,message:String(error),details:error.details??null}; }
      var lastAfterFailure = await imageFailureApp.getLastResult();
      require("fs").writeFileSync(${JSON.stringify(failurePath)},JSON.stringify({error:imageOutputFailure,last:{dispatched:lastAfterFailure?.dispatched,effect:lastAfterFailure?.effect ? {kind:lastAfterFailure.effect.kind} : undefined,status:lastAfterFailure?.status,requiresObservation:lastAfterFailure?.requiresObservation,observationId:lastAfterFailure?.observationId,captureId:lastAfterFailure?.screenshot?.captureId,imageHandle:lastAfterFailure?.screenshot?.imageHandle}}));`,
  });
  await fixtureAfterUncertain(
    context,
    result,
    "action image output failure cell",
  );
  assert.equal(
    result.images.length,
    4,
    "only the four synthetic budget images are emitted",
  );
  for (const image of result.images)
    assert.deepEqual(Buffer.from(image.data, "base64"), tiny);
  const failure = await parse<{
    error?: {
      code?: string;
      message?: string;
      details?: Record<string, unknown>;
    };
    last?: {
      dispatched?: boolean;
      effect?: { kind?: string };
      requiresObservation?: boolean;
      observationId?: string;
      captureId?: string;
      imageHandle?: string;
    };
  }>(failurePath);
  assert.ok(failure.error, "fifth emission must fail");
  assert.match(
    `${failure.error.code} ${failure.error.message}`,
    /output_limit/,
  );
  const details = failure.error.details ?? {};
  assert.ok(
    details.delivery === "delivered_unverified" ||
      details.delivery === "unknown",
    `post-action image failure must never say not_delivered: ${JSON.stringify(details)}`,
  );
  assert.equal(details.requiresObservation, true);
  assert.equal(
    details.replay,
    false,
    "caller is explicitly told not to replay",
  );
  assert.equal(
    failure.last?.dispatched,
    true,
    "last result preserves the delivered action",
  );
  assert.ok(
    failure.last?.effect && typeof failure.last.effect.kind === "string",
    "last result preserves the action effect",
  );
  assert.equal(failure.last?.requiresObservation, true);
  assert.equal(
    failure.last?.observationId,
    undefined,
    "failed image does not expose an AX authority",
  );
  assert.equal(
    failure.last?.captureId,
    undefined,
    "failed image does not expose a capture authority",
  );
  assert.equal(
    failure.last?.imageHandle,
    undefined,
    "failed image does not expose an image handle",
  );
  await context.eventually(
    context.readState,
    (state) => context.events(state, "increment", before).length >= 1,
    "output-failed action reached fixture",
  );
  await Bun.sleep(350);
  const afterFailure = await context.readState();
  assert.equal(
    context.events(afterFailure, "increment", before).length,
    1,
    "exactly one action was delivered",
  );
  // A second, read-only screenshot fails its own emission. It must not clear the existing
  // explicit-read gate or expose its un-emitted authority.
  const rereadFailure = await context.call("js", {
    code: `var rereadTiny=new Uint8Array(${JSON.stringify([...tiny])}); for(var k=0;k<4;k++) await nodeRepl.emitImage(rereadTiny);
      var rereadError=null; try { await imageFailureApp.getScreenshot(); }
      catch(error) { rereadError={code:error.code,message:String(error)}; }
      require("fs").writeFileSync(${JSON.stringify(rereadFailurePath)},JSON.stringify(rereadError));`,
  });
  await fixtureAfterUncertain(
    context,
    rereadFailure,
    "failed screenshot emission",
  );
  assert.equal(rereadFailure.images.length, 4);
  for (const image of rereadFailure.images)
    assert.deepEqual(Buffer.from(image.data, "base64"), tiny);
  const rereadError = await parse<{ code?: string; message?: string } | null>(
    rereadFailurePath,
  );
  assert.ok(rereadError, "fifth screenshot emission must fail");
  assert.match(`${rereadError.code} ${rereadError.message}`, /output_limit/);
  assert.equal(
    context.events(await context.readState(), "increment", before).length,
    1,
  );
  const guardAt = Date.now();
  // State was independently observed above. This is a different fixture target, never a replay.
  const guard = await context.call("js", {
    code: `var blockedAfterImage = null; try { await imageFailureApp.click(otherRef); blockedAfterImage={unexpectedSuccess:true}; }
      catch (error) { blockedAfterImage={code:error.code,message:String(error)}; }
      require("fs").writeFileSync(${JSON.stringify(guardPath)},JSON.stringify(blockedAfterImage));`,
  });
  await fixtureAfterUncertain(context, guard, "observation guard probe");
  const blocked = await parse<{
    code?: string;
    message?: string;
    unexpectedSuccess?: boolean;
  }>(guardPath);
  assert.equal(
    blocked.unexpectedSuccess,
    undefined,
    "a new action must not pass without a fresh read",
  );
  assert.match(`${blocked.code} ${blocked.message}`, /observation_required/);
  await Bun.sleep(350);
  const guardedState = await context.readState();
  assert.equal(context.events(guardedState, "increment", before).length, 1);
  assert.equal(
    context.events(guardedState, "target_pressed", guardAt).length,
    0,
  );
  assert.equal(
    context.events(guardedState, "target_clicked", guardAt).length,
    0,
  );
  const fresh = await context.call("js", {
    code: `var recoveredTree = await imageFailureApp.getAXState({emit:false,disableDiffing:true}); if (!recoveredTree.includes("No-op")) throw new Error("fresh read unavailable");`,
  });
  context.ok(fresh, "explicit fresh state after output failure");
  // A separate confirmed-read scenario uses a different fixture action; the failed Increment
  // is never replayed. Leave this second failure uncaught to verify the cell's delivery ledger.
  const uncaughtAt = Date.now();
  const uncaught = await context.call("js", {
    code: `var otherLine = recoveredTree.split("\\n").find(line => line.includes("AXButton") && line.includes('title="No-op"'));
      var distinctRef = otherLine?.match(/@[^ ]+/)?.[0]; if (!distinctRef) throw new Error("distinct fixture ref missing");
      var moreTiny = new Uint8Array(${JSON.stringify([...tiny])});
      for (var j=0;j<4;j++) await nodeRepl.emitImage(moreTiny);
      await imageFailureApp.click(distinctRef,{includeScreenshot:true});`,
  });
  // Regardless of cell status, inspect fixture evidence; never retry the action.
  await context.eventually(
    context.readState,
    (state) => context.events(state, "noop", uncaughtAt).length >= 1,
    "uncaught output-failed action reached fixture",
  );
  await Bun.sleep(350);
  const afterUncaught = await context.readState();
  assert.equal(context.events(afterUncaught, "noop", uncaughtAt).length, 1);
  assert.equal(context.events(afterUncaught, "increment", before).length, 1);
  assert.equal(
    uncaught.ok,
    false,
    "uncaught fifth-image failure remains a failed cell",
  );
  assert.equal(uncaught.images.length, 4);
  for (const image of uncaught.images)
    assert.deepEqual(Buffer.from(image.data, "base64"), tiny);
  const guidance = uncaught.text ?? "";
  assert.match(guidance, /output_limit/);
  assert.match(
    guidance,
    /Native actions attempted before this cell failed:.*click: (?:delivered_unverified|unknown)/s,
  );
  assert.match(guidance, /observe before deciding.*do not replay/i);
  await writeFile(
    resolve(context.dir, "js-action-image-uncaught-guidance.txt"),
    guidance,
  );
  return {
    failure: "js-action-image-output-failure.json",
    rereadFailure: "js-action-image-reread-failure.json",
    guard: "js-action-image-observation-guard.json",
    uncaught: "js-action-image-uncaught-guidance.txt",
    syntheticImages: 4,
    fixtureEffects: 1,
    freshRead: true,
  };
}

export async function actionImageNoop(context: Context) {
  requireVM();
  await context.reset();
  const resetJs = await context.call("js_reset");
  context.ok(resetJs, "reset isolated JS session");
  const path = resolve(context.dir, "js-action-image-noop.json");
  const before = Date.now();
  const result = await context.call("js", {
    code: `var noopImageApp = await cua.getApp(${JSON.stringify(context.app())});
      var noopTree = await noopImageApp.getAXState({emit:false,disableDiffing:true});
      var sliderLine = noopTree.split("\\n").find(line => line.includes("AXSlider") && line.includes("Output volume"));
      var sliderRef = sliderLine?.match(/@[^ ]+/)?.[0]; if (!sliderRef) throw new Error("step slider ref missing");
      var noopImageResult = await noopImageApp.setValue(sliderRef,0.75,{includeScreenshot:true});
      var shot = noopImageResult.screenshot;
      require("fs").writeFileSync(${JSON.stringify(path)},JSON.stringify({dispatched:noopImageResult.dispatched,observationId:noopImageResult.observationId,slider:noopImageResult.slider,screenshot:shot?{imageHandle:shot.imageHandle,captureId:shot.captureId,pixelWidth:shot.pixelWidth,pixelHeight:shot.pixelHeight}:null}));`,
  });
  await fixtureAfterUncertain(context, result, "no-dispatch action image");
  assert.equal(
    result.images.length,
    1,
    "successful no-op emits its paired screenshot",
  );
  assert.equal(result.images[0]?.mimeType, "image/png");
  const png = context.decodePng(Buffer.from(result.images[0]!.data, "base64"));
  const data = await parse<{
    dispatched: boolean;
    observationId: string;
    slider?: { steps?: number; value?: number };
    screenshot: {
      imageHandle: string;
      captureId: string;
      pixelWidth: number;
      pixelHeight: number;
    };
  }>(path);
  assert.equal(
    data.dispatched,
    false,
    "already-satisfied non-settable slider dispatches no input",
  );
  assert.equal(data.slider?.steps, 0);
  assert.equal(data.slider?.value, 0.75);
  assert.ok(
    typeof data.observationId === "string" && data.observationId.length > 0,
  );
  assert.ok(
    typeof data.screenshot?.captureId === "string" &&
      data.screenshot.captureId.length > 0,
  );
  assert.notEqual(data.observationId, data.screenshot.captureId);
  assert.ok(data.screenshot.imageHandle);
  assert.equal(png.width, data.screenshot.pixelWidth);
  assert.equal(png.height, data.screenshot.pixelHeight);
  await Bun.sleep(350);
  const state = await context.readState();
  assert.equal(context.events(state, "step_slider", before).length, 0);
  assert.equal(state.stepSlider, 0.75);
  await writeFile(
    resolve(context.dir, "js-action-image-noop.png"),
    Buffer.from(result.images[0]!.data, "base64"),
  );
  return {
    image: "js-action-image-noop.png",
    metadata: "js-action-image-noop.json",
    dispatched: false,
    steps: 0,
  };
}
