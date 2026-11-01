import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { tinyPng } from "./image-fixture.js";

type Context = {
  reset: typeof import("./batch.js").reset;
  dir: typeof import("./batch.js").dir;
  call: typeof import("./batch.js").call;
  app: typeof import("./batch.js").app;
  ok: typeof import("./batch.js").ok;
  decodePng: typeof import("./batch.js").decodePng;
  readState: typeof import("./batch.js").readState;
  eventually: typeof import("./batch.js").eventually;
  events: typeof import("./batch.js").events;
};

export async function constructorImageSafety(context: Context) {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1");
  assert.equal(
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
      encoding: "utf8",
    }).trim(),
    "1",
  );
  await context.reset();
  context.ok(await context.call("js_reset"), "reset isolated JS session");
  const path = resolve(context.dir, "js-constructor-action-image.json");
  const tiny = tinyPng();
  const before = Date.now();
  const result = await context.call("js", {
    code: `var constructorApp=await cua.getApp(${JSON.stringify(context.app())});
    var constructorTree=await constructorApp.getAXState({emit:false,disableDiffing:true});
    var noopLine=constructorTree.split("\\n").find(line=>line.includes("AXButton")&&line.includes('title="No-op"'));
    var noopRef=noopLine?.match(/@[^ ]+/)?.[0]; if(!noopRef) throw new Error("No-op ref missing");
    var oldUint8=Object.getOwnPropertyDescriptor(globalThis,"Uint8Array");
    if(!oldUint8 || typeof oldUint8.value!=="function" || !oldUint8.configurable) throw new Error("Uint8Array descriptor not replaceable");
    var tinyNative=new oldUint8.value(${JSON.stringify([...tiny])}); var fakeCalls=0;
    function FakeUint8Array(){fakeCalls++;return tinyNative;}
    Object.defineProperty(FakeUint8Array,Symbol.hasInstance,{value:function(){return false;}});
    var constructible=typeof FakeUint8Array==="function" && typeof FakeUint8Array.prototype==="object";
    var hasInstanceFalse=({} instanceof FakeUint8Array)===false;
    var constructorError=null, constructorAction, constructorBefore, constructorPixel, constructorAfter;
    try {
      Object.defineProperty(globalThis,"Uint8Array",{value:FakeUint8Array,writable:oldUint8.writable,enumerable:oldUint8.enumerable,configurable:oldUint8.configurable});
      try { constructorAction=await constructorApp.press(noopRef,{includeScreenshot:true}); constructorBefore=await constructorApp.getLastResult(); constructorPixel=await constructorApp.getPixel(0,0); constructorAfter=await constructorApp.getLastResult(); }
      catch(error){constructorError={code:error.code,message:String(error),details:error.details??null};}
    } finally { Object.defineProperty(globalThis,"Uint8Array",oldUint8); }
    var restored=Object.getOwnPropertyDescriptor(globalThis,"Uint8Array");
    var sameDescriptor=!!restored && restored.value===oldUint8.value && restored.get===oldUint8.get && restored.set===oldUint8.set && restored.writable===oldUint8.writable && restored.enumerable===oldUint8.enumerable && restored.configurable===oldUint8.configurable;
    var shot=constructorAction?.screenshot;
    require("fs").writeFileSync(${JSON.stringify(path)},JSON.stringify({error:constructorError,dispatched:constructorAction?.dispatched,observationId:constructorAction?.observationId,screenshot:shot?{imageHandle:shot.imageHandle,captureId:shot.captureId,pixelWidth:shot.pixelWidth,pixelHeight:shot.pixelHeight}:null,pixel:constructorPixel,beforeHandle:constructorBefore?.screenshot?.imageHandle,afterHandle:constructorAfter?.screenshot?.imageHandle,constructible,hasInstanceFalse,fakeCalls,restored:sameDescriptor}));`,
  });
  if (!result.ok) {
    const state = await context.readState().catch(() => undefined);
    throw new Error(
      `constructor image result uncertain; fixture observed, no replay: ${JSON.stringify({ error: result.error, state }).slice(0, 1600)}`,
    );
  }
  const receipt = JSON.parse(await readFile(path, "utf8")) as {
    error: unknown;
    dispatched?: boolean;
    observationId?: string;
    screenshot?: {
      imageHandle: string;
      captureId: string;
      pixelWidth: number;
      pixelHeight: number;
    };
    pixel?: { r: number; g: number; b: number };
    beforeHandle?: string;
    afterHandle?: string;
    constructible: boolean;
    hasInstanceFalse: boolean;
    fakeCalls: number;
    restored: boolean;
  };
  await context.eventually(
    context.readState,
    (state) => context.events(state, "noop", before).length >= 1,
    "constructor action effect",
  );
  await Bun.sleep(300);
  const state = await context.readState();
  assert.equal(
    context.events(state, "noop", before).length,
    1,
    "one independent fixture effect",
  );
  assert.equal(
    receipt.error,
    null,
    `constructor interference failed; no replay: ${JSON.stringify(receipt.error)}`,
  );
  assert.equal(receipt.constructible, true);
  assert.equal(receipt.hasInstanceFalse, true);
  assert.equal(
    receipt.fakeCalls,
    0,
    "private conversion never invokes the fake constructor",
  );
  assert.equal(
    receipt.restored,
    true,
    "the full global descriptor is restored in finally",
  );
  assert.equal(receipt.dispatched, true);
  assert.equal(result.images.length, 1, "the action emits its native image");
  assert.equal(result.images[0]?.mimeType, "image/png");
  const bytes = Buffer.from(result.images[0]!.data, "base64");
  assert.notDeepEqual(bytes, tiny, "the fake 1px PNG was not emitted");
  const png = context.decodePng(bytes);
  assert.ok(png.width > 1 && png.height > 1, "actual native image is not 1px");
  assert.ok(
    receipt.screenshot?.imageHandle &&
      receipt.screenshot.captureId &&
      receipt.observationId,
  );
  assert.notEqual(receipt.screenshot.captureId, receipt.observationId);
  assert.equal(receipt.screenshot.pixelWidth, png.width);
  assert.equal(receipt.screenshot.pixelHeight, png.height);
  assert.equal(receipt.beforeHandle, receipt.screenshot.imageHandle);
  assert.equal(receipt.afterHandle, receipt.screenshot.imageHandle);
  assert.ok(receipt.pixel);
  assert.deepEqual(
    [receipt.pixel.r, receipt.pixel.g, receipt.pixel.b],
    [...png.pixels.subarray(0, 3)],
  );
  await writeFile(
    resolve(context.dir, "js-constructor-action-image.png"),
    bytes,
  );
  return {
    receipt: "js-constructor-action-image.json",
    image: "js-constructor-action-image.png",
    fakeCalls: 0,
    fixtureEffects: 1,
  };
}
