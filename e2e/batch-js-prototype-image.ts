import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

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
function requireVM() {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1");
  assert.equal(
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
      encoding: "utf8",
    }).trim(),
    "1",
  );
}
const parse = async <T>(path: string): Promise<T> =>
  JSON.parse(await readFile(path, "utf8")) as T;
async function failClosed(
  context: Context,
  result: { ok: boolean; error?: unknown },
  label: string,
) {
  if (!result.ok) {
    const state = await context.readState().catch(() => undefined);
    throw new Error(
      `${label}: uncertain result; fixture observed, no replay: ${JSON.stringify({ error: result.error, state }).slice(0, 1600)}`,
    );
  }
}
type Image = {
  imageHandle: string;
  captureId: string;
  pixelWidth: number;
  pixelHeight: number;
  bounds: { x: number; y: number; width: number; height: number };
};
type Poison = {
  getterReads: number;
  iteratorCalls: number;
  restored: boolean;
  active: boolean;
};

export async function prototypeImageSafety(context: Context) {
  requireVM();
  await context.reset();
  context.ok(await context.call("js_reset"), "reset isolated JS session");
  const actionPath = resolve(context.dir, "js-prototype-action-image.json");
  const beforeAction = Date.now();
  const action = await context.call("js", {
    code: `var prototypeApp=await cua.getApp(${JSON.stringify(context.app())});
     var prototypeTree=await prototypeApp.getAXState({emit:false,disableDiffing:true});
     var targetLine=prototypeTree.split("\\n").find(line=>line.includes("AXButton")&&line.includes('title="Target"'));
     var targetRef=targetLine?.match(/@[^ ]+/)?.[0]; if(!targetRef) throw new Error("target ref missing");
     var sameDescriptor=(a,b)=>a===undefined ? b===undefined : !!b && a.value===b.value && a.get===b.get && a.set===b.set && a.writable===b.writable && a.enumerable===b.enumerable && a.configurable===b.configurable;
     var oldSteps=Object.getOwnPropertyDescriptor(Object.prototype,"steps"), oldIterator=Object.getOwnPropertyDescriptor(Array.prototype,Symbol.iterator);
     if(!oldIterator) throw new Error("iterator descriptor missing");
     var stepsReads=0, iteratorCalls=0, poisonActive=false, actionValue, actionError=null;
     try {
       Object.defineProperty(Object.prototype,"steps",{configurable:true,get(){stepsReads++;throw new Error("inherited-steps-poison");}});
       Object.defineProperty(Array.prototype,Symbol.iterator,{configurable:true,writable:true,value:function(){iteratorCalls++;return {next(){return {done:true};}};}});
       poisonActive=typeof Object.getOwnPropertyDescriptor(Object.prototype,"steps")?.get==="function" && Array.prototype[Symbol.iterator]!==oldIterator.value;
       try { actionValue=await prototypeApp.press(targetRef,{includeScreenshot:true}); }
       catch(error){actionError={code:error.code,message:String(error),details:error.details??null};}
     } finally {
       if(oldSteps) Object.defineProperty(Object.prototype,"steps",oldSteps); else delete Object.prototype.steps;
       Object.defineProperty(Array.prototype,Symbol.iterator,oldIterator);
     }
     var restoredSteps=Object.getOwnPropertyDescriptor(Object.prototype,"steps"), restoredIterator=Object.getOwnPropertyDescriptor(Array.prototype,Symbol.iterator);
     var lastPrototypeAction=await prototypeApp.getLastResult();
     var shot=actionValue?.screenshot;
     require("fs").writeFileSync(${JSON.stringify(actionPath)},JSON.stringify({error:actionError,dispatched:actionValue?.dispatched,observationId:actionValue?.observationId,screenshot:shot?{imageHandle:shot.imageHandle,captureId:shot.captureId,pixelWidth:shot.pixelWidth,pixelHeight:shot.pixelHeight,bounds:shot.bounds}:null,lastHandle:lastPrototypeAction?.screenshot?.imageHandle,poison:{getterReads:stepsReads,iteratorCalls,active:poisonActive,restored:sameDescriptor(restoredIterator,oldIterator) && sameDescriptor(restoredSteps,oldSteps)}}));`,
  });
  await failClosed(context, action, "prototype action screenshot");
  // The fixture is read before interpreting a caught JS error; no action is retried.
  const receipt = await parse<{
    error: unknown;
    dispatched?: boolean;
    observationId?: string;
    screenshot?: Image;
    lastHandle?: string;
    poison: Poison;
  }>(actionPath);
  await Bun.sleep(350);
  const actionState = await context.readState();
  const effects = context.events(actionState, "target_pressed", beforeAction);
  assert.equal(
    receipt.error,
    null,
    `prototype action failed; not replayed: ${JSON.stringify(receipt.error)}`,
  );
  assert.equal(receipt.poison.active, true);
  assert.equal(
    receipt.poison.restored,
    true,
    "all modified descriptors restored in finally",
  );
  assert.equal(
    receipt.poison.getterReads,
    0,
    "inherited throwing steps getter is never read",
  );
  assert.equal(receipt.dispatched, true);
  assert.equal(effects.length, 1, JSON.stringify(effects));
  assert.equal(
    action.images.length,
    1,
    "action screenshot remains emitted under pollution",
  );
  assert.equal(action.images[0]?.mimeType, "image/png");
  assert.ok(
    receipt.screenshot?.imageHandle &&
      receipt.screenshot.captureId &&
      receipt.observationId,
  );
  assert.notEqual(receipt.observationId, receipt.screenshot.captureId);
  assert.equal(receipt.lastHandle, receipt.screenshot.imageHandle);
  const png = context.decodePng(Buffer.from(action.images[0]!.data, "base64"));
  assert.equal(png.width, receipt.screenshot.pixelWidth);
  assert.equal(png.height, receipt.screenshot.pixelHeight);
  const box = context.magentaBox(png);
  const x = Math.round((box.minX + box.maxX) / 2),
    y = Math.round((box.minY + box.maxY) / 2);
  const pixelPath = resolve(context.dir, "js-prototype-action-pixel.json");
  const poisonedPixel = await context.call("js", {
    code: `var pixelOldThen=Object.getOwnPropertyDescriptor(Object.prototype,"then"), pixelOldIterator=Object.getOwnPropertyDescriptor(Array.prototype,Symbol.iterator);
     if(!pixelOldIterator) throw new Error("iterator descriptor missing");
     var pixelThenReads=0, pixelIteratorCalls=0, pixelActive=false, pixelError=null, pixelBefore, pixelValue, pixelAfter;
     var samePixelDescriptor=(a,b)=>a===undefined ? b===undefined : !!b && a.value===b.value && a.get===b.get && a.set===b.set && a.writable===b.writable && a.enumerable===b.enumerable && a.configurable===b.configurable;
     try {
       Object.defineProperty(Object.prototype,"then",{configurable:true,get(){pixelThenReads++;throw new Error("pixel-inherited-then-poison");}});
       Object.defineProperty(Array.prototype,Symbol.iterator,{configurable:true,writable:true,value:function(){pixelIteratorCalls++;return {next(){return {done:true};}};}});
       pixelActive=typeof Object.getOwnPropertyDescriptor(Object.prototype,"then")?.get==="function" && Array.prototype[Symbol.iterator]!==pixelOldIterator.value;
       try { pixelBefore=await prototypeApp.getLastResult(); pixelValue=await prototypeApp.getPixel(${x},${y}); pixelAfter=await prototypeApp.getLastResult(); }
       catch(error){pixelError={code:error.code,message:String(error),details:error.details??null};}
     } finally {
       if(pixelOldThen) Object.defineProperty(Object.prototype,"then",pixelOldThen); else delete Object.prototype.then;
       Object.defineProperty(Array.prototype,Symbol.iterator,pixelOldIterator);
     }
     var pixelRestoredThen=Object.getOwnPropertyDescriptor(Object.prototype,"then"), pixelRestoredIterator=Object.getOwnPropertyDescriptor(Array.prototype,Symbol.iterator);
     require("fs").writeFileSync(${JSON.stringify(pixelPath)},JSON.stringify({error:pixelError,pixel:pixelValue,before:pixelBefore?.screenshot?.imageHandle,after:pixelAfter?.screenshot?.imageHandle,poison:{getterReads:pixelThenReads,iteratorCalls:pixelIteratorCalls,active:pixelActive,restored:samePixelDescriptor(pixelRestoredThen,pixelOldThen)&&samePixelDescriptor(pixelRestoredIterator,pixelOldIterator)}}));`,
  });
  await failClosed(context, poisonedPixel, "prototype action image pixel");
  const pixelReceipt = await parse<{
    error: unknown;
    pixel: { r: number; g: number; b: number };
    before?: string;
    after?: string;
    poison: Poison;
  }>(pixelPath);
  assert.equal(
    pixelReceipt.error,
    null,
    `prototype pixel failed; no action replayed: ${JSON.stringify(pixelReceipt.error)}`,
  );
  assert.equal(pixelReceipt.poison.active, true);
  assert.equal(pixelReceipt.poison.restored, true);
  assert.equal(pixelReceipt.poison.getterReads, 0);
  assert.equal(pixelReceipt.before, receipt.screenshot.imageHandle);
  assert.equal(
    pixelReceipt.after,
    receipt.screenshot.imageHandle,
    "getPixel retained the action image under prototype pollution",
  );
  const offset = (y * png.width + x) * png.channels;
  assert.deepEqual(
    [pixelReceipt.pixel.r, pixelReceipt.pixel.g, pixelReceipt.pixel.b],
    [...png.pixels.subarray(offset, offset + 3)],
  );
  const clickAt = Date.now();
  const pixel = await context.call("js", {
    code: `var prototypePixelAction=await prototypeApp.click([${x},${y}]); if(prototypePixelAction.dispatched!==true) throw new Error("pixel action unconfirmed");`,
  });
  await failClosed(context, pixel, "prototype image pixel action");
  await context.eventually(
    context.readState,
    (state) => context.events(state, "target_clicked", clickAt).length >= 1,
    "prototype image target click",
  );
  await Bun.sleep(300);
  assert.equal(
    context.events(await context.readState(), "target_clicked", clickAt).length,
    1,
  );

  // Fresh fixture/JS state and a distinct Grow command; it is not a retry of Target.
  await context.reset();
  context.ok(await context.call("js_reset"), "reset isolated JS session");
  const batchPath = resolve(context.dir, "js-prototype-raw-batch-image.json");
  const beforeBatch = Date.now();
  const batch = await context.call("js", {
    timeout_ms: 60_000,
    code: `var prototypeRawApp=${JSON.stringify(context.app())};
     var rawObs=await cua.call("native.observe",{app:prototypeRawApp,limit:500,max_depth:14});
     var grow=rawObs.elements.find(row=>row.identifier==="batch.grow"); if(!grow) throw new Error("Grow fixture control missing");
     var rawArgs={app:prototypeRawApp,observationId:rawObs.observationId,steps:[{type:"click",elementId:grow.id},{type:"capture"},{type:"capture"}]};
     var sameRawDescriptor=(a,b)=>a===undefined ? b===undefined : !!b && a.value===b.value && a.get===b.get && a.set===b.set && a.writable===b.writable && a.enumerable===b.enumerable && a.configurable===b.configurable;
     var oldThen=Object.getOwnPropertyDescriptor(Object.prototype,"then"), oldRawIterator=Object.getOwnPropertyDescriptor(Array.prototype,Symbol.iterator);
     if(!oldRawIterator) throw new Error("iterator descriptor missing");
     var thenReads=0, rawIteratorCalls=0, rawPoisonActive=false, rawValue, rawError=null;
     try {
       Object.defineProperty(Object.prototype,"then",{configurable:true,get(){thenReads++;throw new Error("inherited-then-poison");}});
       Object.defineProperty(Array.prototype,Symbol.iterator,{configurable:true,writable:true,value:function(){rawIteratorCalls++;return {next(){return {done:true};}};}});
       rawPoisonActive=typeof Object.getOwnPropertyDescriptor(Object.prototype,"then")?.get==="function" && Array.prototype[Symbol.iterator]!==oldRawIterator.value;
       try { rawValue=await cua.call("native.public_batch",rawArgs); }
       catch(error){rawError={code:error.code,message:String(error),details:error.details??null};}
     } finally {
       if(oldThen) Object.defineProperty(Object.prototype,"then",oldThen); else delete Object.prototype.then;
       Object.defineProperty(Array.prototype,Symbol.iterator,oldRawIterator);
     }
     var restoredThen=Object.getOwnPropertyDescriptor(Object.prototype,"then"), restoredRawIterator=Object.getOwnPropertyDescriptor(Array.prototype,Symbol.iterator);
     var firstCapture=rawValue?.steps?.[1]?.capture, lastCapture=rawValue?.steps?.[2]?.capture;
     var target=lastCapture?.elements?.find(row=>row.identifier==="batch.target");
     var image=lastCapture?.screenshot;
     require("fs").writeFileSync(${JSON.stringify(batchPath)},JSON.stringify({error:rawError,status:rawValue?.status,observationId:rawValue?.observationId,firstHandle:firstCapture?.screenshot?.imageHandle,lastCaptureObservationId:lastCapture?.observationId,lastImage:image?{imageHandle:image.imageHandle,captureId:image.captureId,pixelWidth:image.pixelWidth,pixelHeight:image.pixelHeight,bounds:image.bounds}:null,target:target?{id:target.id,frame:target.frame}:null,poison:{getterReads:thenReads,iteratorCalls:rawIteratorCalls,active:rawPoisonActive,restored:sameRawDescriptor(restoredRawIterator,oldRawIterator) && sameRawDescriptor(restoredThen,oldThen)}}));`,
  });
  await failClosed(context, batch, "prototype raw batch");
  await context.readState();
  const batchReceipt = await parse<{
    error: unknown;
    status?: string;
    observationId?: string;
    firstHandle?: string;
    lastCaptureObservationId?: string;
    lastImage?: Image;
    target?: {
      id: string;
      frame: { x: number; y: number; width: number; height: number };
    };
    poison: Poison;
  }>(batchPath);
  assert.equal(
    batchReceipt.error,
    null,
    `prototype batch failed; not replayed: ${JSON.stringify(batchReceipt.error)}`,
  );
  await context.eventually(
    context.readState,
    (state) => context.events(state, "grown", beforeBatch).length >= 1,
    "prototype batch Grow action",
  );
  await Bun.sleep(300);
  assert.equal(
    context.events(await context.readState(), "grown", beforeBatch).length,
    1,
  );
  assert.equal(batchReceipt.poison.active, true);
  assert.equal(batchReceipt.poison.restored, true);
  assert.equal(
    batchReceipt.poison.getterReads,
    0,
    "inherited throwing then getter is never read",
  );
  assert.equal(batchReceipt.status, "completed");
  assert.ok(batchReceipt.firstHandle && batchReceipt.lastImage?.imageHandle);
  assert.notEqual(
    batchReceipt.firstHandle,
    batchReceipt.lastImage.imageHandle,
    "both batch images have independent handles",
  );
  assert.ok(
    batchReceipt.observationId &&
      batchReceipt.lastImage.captureId &&
      batchReceipt.target,
  );
  assert.equal(
    batchReceipt.observationId,
    batchReceipt.lastCaptureObservationId,
  );
  assert.notEqual(batchReceipt.observationId, batchReceipt.lastImage.captureId);
  // A capture-specific invalid_batch proves the alias is admitted before testing that element
  // addressing refuses without consuming the shared family.
  const refusalAt = Date.now();
  const preflight = await context.call("macos_batch", {
    app: context.app(),
    observationId: batchReceipt.lastImage.captureId,
    steps: [{ type: "wait", ms: 1 }],
  });
  assert.equal(preflight.ok, false);
  assert.equal(
    preflight.error?.code,
    "invalid_batch",
    "capture alias is live and pixel-only",
  );
  const rejected = await context.call("macos_click", {
    observationId: batchReceipt.lastImage.captureId,
    elementId: batchReceipt.target.id,
  });
  assert.equal(
    rejected.ok,
    false,
    "capture authority rejects element addressing",
  );
  assert.ok(
    rejected.error?.details?.outcome === "refused" ||
      rejected.error?.details?.delivery === "not_delivered",
  );
  await Bun.sleep(300);
  const afterRefusals = await context.readState();
  assert.equal(
    context.events(afterRefusals, "target_pressed", refusalAt).length +
      context.events(afterRefusals, "target_clicked", refusalAt).length,
    0,
  );
  const targetAt = Date.now();
  const accepted = await context.call("macos_click", {
    observationId: batchReceipt.observationId,
    elementId: batchReceipt.target.id,
  });
  await failClosed(context, accepted, "prototype batch AX sibling action");
  await context.eventually(
    context.readState,
    (state) =>
      context.events(state, "target_pressed", targetAt).length +
        context.events(state, "target_clicked", targetAt).length >=
      1,
    "prototype batch sibling action",
  );
  await Bun.sleep(300);
  const after = await context.readState();
  assert.equal(
    context.events(after, "target_pressed", targetAt).length +
      context.events(after, "target_clicked", targetAt).length,
    1,
  );
  const frame = batchReceipt.target.frame,
    image = batchReceipt.lastImage;
  const px =
    ((frame.x + frame.width / 2 - image.bounds.x) * image.pixelWidth) /
    image.bounds.width;
  const py =
    ((frame.y + frame.height / 2 - image.bounds.y) * image.pixelHeight) /
    image.bounds.height;
  const stale = await context.call("macos_click", {
    observationId: image.captureId,
    x: px,
    y: py,
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.error?.code, "stale_observation");
  await Bun.sleep(300);
  const final = await context.readState();
  assert.equal(
    context.events(final, "target_pressed", targetAt).length +
      context.events(final, "target_clicked", targetAt).length,
    1,
  );
  return {
    action: "js-prototype-action-image.json",
    pixel: "js-prototype-action-pixel.json",
    batch: "js-prototype-raw-batch-image.json",
    actionEffects: 1,
    pixelEffects: 1,
    batchEffects: 1,
    siblingEffects: 1,
  };
}
