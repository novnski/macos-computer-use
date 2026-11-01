import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

type Context = {
  reset: typeof import("./batch.js").reset;
  dir: typeof import("./batch.js").dir;
  call: typeof import("./batch.js").call;
  app: typeof import("./batch.js").app;
  ok: typeof import("./batch.js").ok;
  readState: typeof import("./batch.js").readState;
  eventually: typeof import("./batch.js").eventually;
  events: typeof import("./batch.js").events;
};
const parse = async <T>(path: string): Promise<T> =>
  JSON.parse(await readFile(path, "utf8")) as T;
async function requireKnown(
  context: Context,
  result: { ok: boolean; error?: unknown },
  label: string,
) {
  if (!result.ok) {
    const state = await context.readState().catch(() => undefined);
    throw new Error(
      `${label}: uncertain result; fixture observed and action not replayed: ${JSON.stringify({ error: result.error, state }).slice(0, 1600)}`,
    );
  }
}

export async function actionImageEviction(context: Context) {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1");
  assert.equal(
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
      encoding: "utf8",
    }).trim(),
    "1",
  );
  await context.reset();
  context.ok(await context.call("js_reset"), "reset isolated JS session");
  const actionPath = resolve(context.dir, "js-evicted-action-image.json");
  const batchPath = resolve(context.dir, "js-eviction-captures.json");
  const errorPath = resolve(context.dir, "js-evicted-image-pixel-error.json");
  const before = Date.now();
  const action = await context.call("js", {
    code: `var evictionApp=await cua.getApp(${JSON.stringify(context.app())});
    var evictionTree=await evictionApp.getAXState({emit:false,disableDiffing:true});
    var noopLine=evictionTree.split("\\n").find(line=>line.includes("AXButton")&&line.includes('title="No-op"'));
    var noopRef=noopLine?.match(/@[^ ]+/)?.[0]; if(!noopRef) throw new Error("No-op ref missing");
    var evictionAction=await evictionApp.press(noopRef,{includeScreenshot:true});
    require("fs").writeFileSync(${JSON.stringify(actionPath)},JSON.stringify({dispatched:evictionAction.dispatched,observationId:evictionAction.observationId,imageHandle:evictionAction.screenshot?.imageHandle,captureId:evictionAction.screenshot?.captureId}));`,
  });
  await requireKnown(context, action, "eviction setup action");
  assert.equal(action.images.length, 1, "initial action image is emitted");
  const initial = await parse<{
    dispatched: boolean;
    observationId: string;
    imageHandle: string;
    captureId: string;
  }>(actionPath);
  assert.equal(initial.dispatched, true);
  assert.ok(initial.imageHandle && initial.observationId && initial.captureId);
  await context.eventually(
    context.readState,
    (state) => context.events(state, "noop", before).length >= 1,
    "eviction setup effect",
  );
  await Bun.sleep(300);
  assert.equal(
    context.events(await context.readState(), "noop", before).length,
    1,
  );
  await writeFile(
    resolve(context.dir, "js-evicted-action-image.png"),
    Buffer.from(action.images[0]!.data, "base64"),
  );

  // The bridge retains four images. Four deliberate, passive batch captures insert four new
  // generation-scoped handles and evict the older action handle; none is a retry.
  const batch = await context.call("js", {
    timeout_ms: 60_000,
    code: `var evictionObs=await cua.call("native.observe",{app:${JSON.stringify(context.app())},limit:500,max_depth:14});
    var evictionBatch=await cua.call("native.public_batch",{app:${JSON.stringify(context.app())},observationId:evictionObs.observationId,steps:[{type:"capture"},{type:"capture"},{type:"capture"},{type:"capture"}]});
    var evictionHandles=evictionBatch.steps.map(row=>row.capture?.screenshot?.imageHandle);
    var evictionLast=await evictionApp.getLastResult();
    require("fs").writeFileSync(${JSON.stringify(batchPath)},JSON.stringify({status:evictionBatch.status,handles:evictionHandles,lastHandle:evictionLast?.screenshot?.imageHandle}));`,
  });
  await requireKnown(context, batch, "passive eviction batch");
  assert.equal(
    batch.images.length,
    4,
    "raw batch emits its four explicitly requested captures",
  );
  for (const [index, image] of batch.images.entries()) {
    assert.equal(image.mimeType, "image/png");
    const bytes = Buffer.from(image.data, "base64");
    assert.deepEqual(
      bytes.subarray(0, 8),
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    );
    await writeFile(
      resolve(context.dir, `js-eviction-batch-${index}.png`),
      bytes,
    );
  }
  const retained = await parse<{
    status: string;
    handles: string[];
    lastHandle: string;
  }>(batchPath);
  assert.equal(retained.status, "completed");
  assert.equal(retained.handles.length, 4);
  assert.ok(
    retained.handles.every(
      (handle) => typeof handle === "string" && handle.length > 0,
    ),
  );
  assert.equal(new Set(retained.handles).size, 4);
  assert.ok(!retained.handles.includes(initial.imageHandle));
  assert.equal(
    retained.lastHandle,
    initial.imageHandle,
    "the facade still refers to the action image",
  );
  assert.equal(
    context.events(await context.readState(), "noop", before).length,
    1,
  );

  const pixel = await context.call("js", {
    code: `var evictedPixelError=null,evictedPixelValue;
    try{evictedPixelValue=await evictionApp.getPixel(0,0);}catch(error){evictedPixelError={code:error.code,message:String(error)};}
    var afterEvictedPixel=await evictionApp.getLastResult();
    require("fs").writeFileSync(${JSON.stringify(errorPath)},JSON.stringify({error:evictedPixelError,value:evictedPixelValue,lastHandle:afterEvictedPixel?.screenshot?.imageHandle}));`,
  });
  await requireKnown(context, pixel, "evicted image pixel read");
  assert.equal(pixel.images.length, 0);
  const refused = await parse<{
    error?: { code?: string; message?: string };
    value?: unknown;
    lastHandle?: string;
  }>(errorPath);
  assert.ok(
    refused.error,
    "an evicted handle must refuse rather than recapture",
  );
  assert.match(
    `${refused.error.code} ${refused.error.message}`,
    /stale_image|screenshot_required/,
  );
  assert.equal(
    refused.value,
    undefined,
    "no replacement screenshot supplies a pixel",
  );
  if (refused.lastHandle !== undefined)
    assert.equal(refused.lastHandle, initial.imageHandle);
  await Bun.sleep(300);
  assert.equal(
    context.events(await context.readState(), "noop", before).length,
    1,
    "no action is repeated",
  );
  return {
    action: "js-evicted-action-image.json",
    image: "js-evicted-action-image.png",
    captures: "js-eviction-captures.json",
    error: "js-evicted-image-pixel-error.json",
    fixtureEffects: 1,
  };
}
