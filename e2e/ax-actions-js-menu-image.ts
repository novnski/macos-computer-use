import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { decodePng } from "./batch-support.js";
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
  call: typeof import("./ax-actions.js").call;
  app: typeof import("./ax-actions.js").app;
  state: typeof import("./ax-actions.js").state;
  until: typeof import("./ax-actions.js").until;
  dir: typeof import("./ax-actions.js").dir;
};
type Content = {
  type: string;
  data?: string;
  mimeType?: string;
  text?: string;
};
const content = (reply: Awaited<ReturnType<Context["call"]>>) =>
  (reply.data?.content as Content[] | undefined) ?? [];
const count = (state: Awaited<ReturnType<Context["state"]>>, name: string) =>
  state.invocations.filter((entry) => entry.name === name).length;
const parse = async <T>(path: string): Promise<T> =>
  JSON.parse(await readFile(path, "utf8")) as T;
async function call(
  context: Context,
  label: string,
  name: string,
  args: Record<string, unknown> = {},
) {
  try {
    return await context.call(name, args);
  } catch (error) {
    await context.state().catch(() => undefined);
    throw new Error(
      `${label}: delivery uncertain; fixture observed and action not replayed: ${String(error)}`,
    );
  }
}

export async function jsMenuImage(context: Context) {
  requireVM();
  const reset = await call(context, "reset", "js_reset");
  assert.equal(reset.ok, true);
  // This check is about the action image. An earlier failed cell leaves the look gate closed,
  // because its read was never published; the gate has its own checks.
  const look = await call(context, "look before menu image", "macos_observe", {
    app: context.app(),
    format: "json",
  });
  assert.equal(look.ok, true, JSON.stringify(look.error));
  const successPath = resolve(context.dir, "js-menu-image.json");
  const samplePath = resolve(context.dir, "js-menu-pixel.json");
  const failurePath = resolve(context.dir, "js-menu-output-failure.json");
  const guardPath = resolve(context.dir, "js-menu-observation-guard.json");
  const rawScopePath = resolve(context.dir, "js-menu-raw-scope.json");
  const tiny = tinyPng();
  const before = await context.state();
  const nestedBefore = count(before, "nested");
  const receiptPath = resolve(
    context.dir,
    "js-menu-image-first-call-receipt.json",
  );
  let success: Awaited<ReturnType<Context["call"]>>;
  try {
    success = await context.call("js", {
      code: `var menuImageApp=await cua.getApp(${JSON.stringify(context.app())});
     var menuImageResult=await menuImageApp.invokeMenu(["Actions","More","Nested Command"],{includeScreenshot:true});
     var menuImageLast=await menuImageApp.getLastResult();
     var shot=menuImageResult.screenshot;
     require("fs").writeFileSync(${JSON.stringify(successPath)},JSON.stringify({dispatched:menuImageResult.dispatched,observationId:menuImageResult.observationId,screenshot:shot?{imageHandle:shot.imageHandle,captureId:shot.captureId,pixelWidth:shot.pixelWidth,pixelHeight:shot.pixelHeight}:null,lastHandle:menuImageLast?.screenshot?.imageHandle}));`,
    });
  } catch (error) {
    const after = await context
      .state()
      .catch((failure) => ({ readError: String(failure) }));
    await writeFile(
      receiptPath,
      JSON.stringify(
        {
          label: "menu action image",
          transportError: String(error),
          delivery: "unknown",
          nestedBefore,
          fixtureAfter: after,
          replay: false,
        },
        null,
        2,
      ),
    );
    throw new Error(
      `menu action image: delivery uncertain; fixture observed and action not replayed: ${String(error)}`,
    );
  }
  const afterFirstCall = await context
    .state()
    .catch((failure) => ({ readError: String(failure) }));
  const retainedContent = content(success).map((item) => ({
    type: item.type,
    mimeType: item.mimeType,
    text: item.text?.slice(0, 25_000),
    textTruncated: (item.text?.length ?? 0) > 25_000,
    encodedImageLength: item.data?.length,
  }));
  await writeFile(
    receiptPath,
    JSON.stringify(
      {
        label: "menu action image",
        ok: success.ok,
        error: success.error,
        content: retainedContent,
        nestedBefore,
        fixtureAfter: afterFirstCall,
        replay: false,
      },
      null,
      2,
    ),
  );
  if (!success.ok) {
    throw new Error(
      `menu action result uncertain; not replayed: ${JSON.stringify({ error: success.error, content: retainedContent, fixtureAfter: afterFirstCall })}`,
    );
  }
  const images = content(success).filter((item) => item.type === "image");
  assert.equal(images.length, 1, "menu action emits one paired image");
  assert.equal(images[0]?.mimeType, "image/png");
  const bytes = Buffer.from(images[0]?.data ?? "", "base64");
  assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  const png = decodePng(bytes);
  const metadata = await parse<{
    dispatched: boolean;
    observationId: string;
    lastHandle: string;
    screenshot: {
      imageHandle: string;
      captureId: string;
      pixelWidth: number;
      pixelHeight: number;
    };
  }>(successPath);
  assert.equal(metadata.dispatched, true);
  assert.ok(
    metadata.observationId &&
      metadata.screenshot?.captureId &&
      metadata.screenshot.imageHandle,
  );
  assert.notEqual(metadata.observationId, metadata.screenshot.captureId);
  assert.equal(metadata.lastHandle, metadata.screenshot.imageHandle);
  assert.equal(png.width, metadata.screenshot.pixelWidth);
  assert.equal(png.height, metadata.screenshot.pixelHeight);
  await context.until(
    context.state,
    (state) => count(state, "nested") >= nestedBefore + 1,
    "nested command observed",
  );
  await Bun.sleep(250);
  assert.equal(count(await context.state(), "nested"), nestedBefore + 1);
  await writeFile(resolve(context.dir, "js-menu-image.png"), bytes);
  const sample = await call(context, "menu image pixel", "js", {
    code: `var beforeMenuPixel=await menuImageApp.getLastResult(); var menuPixel=await menuImageApp.getPixel(0,0); var afterMenuPixel=await menuImageApp.getLastResult();
     require("fs").writeFileSync(${JSON.stringify(samplePath)},JSON.stringify({pixel:menuPixel,before:beforeMenuPixel?.screenshot?.imageHandle,after:afterMenuPixel?.screenshot?.imageHandle}));`,
  });
  assert.equal(sample.ok, true, JSON.stringify(sample.error));
  const pixel = await parse<{
    pixel: { r: number; g: number; b: number };
    before: string;
    after: string;
  }>(samplePath);
  assert.equal(pixel.before, metadata.screenshot.imageHandle);
  assert.equal(
    pixel.after,
    metadata.screenshot.imageHandle,
    "getPixel keeps the menu action image",
  );
  assert.deepEqual(
    [pixel.pixel.r, pixel.pixel.g, pixel.pixel.b],
    [...png.pixels.subarray(0, 3)],
  );

  const delegateBefore = count(await context.state(), "delegate");
  const failed = await call(context, "caught menu image failure", "js", {
    code: `await menuImageApp.getAXState({emit:false}); var menuTiny=new Uint8Array(${JSON.stringify([...tiny])});
     for(var i=0;i<4;i++) await nodeRepl.emitImage(menuTiny);
     var menuImageError=null; try { await menuImageApp.invokeMenu(["Actions","Delegate Command"],{includeScreenshot:true}); }
     catch(error){menuImageError={code:error.code,message:String(error),details:error.details??null};}
     require("fs").writeFileSync(${JSON.stringify(failurePath)},JSON.stringify(menuImageError));`,
  });
  if (!failed.ok) {
    await context.state().catch(() => undefined);
    throw new Error(
      `menu output failure cell escaped; not replayed: ${JSON.stringify(failed.error)}`,
    );
  }
  const emitted = content(failed).filter((item) => item.type === "image");
  assert.equal(emitted.length, 4);
  for (const image of emitted)
    assert.deepEqual(Buffer.from(image.data ?? "", "base64"), tiny);
  const failure = await parse<{
    code?: string;
    message?: string;
    details?: Record<string, unknown>;
  } | null>(failurePath);
  assert.ok(failure, "fifth emission throws after the menu action");
  assert.match(`${failure.code} ${failure.message}`, /output_limit/);
  assert.ok(
    failure.details?.delivery === "delivered_unverified" ||
      failure.details?.delivery === "unknown",
  );
  assert.equal(failure.details?.requiresObservation, true);
  assert.equal(failure.details?.replay, false);
  await context.until(
    context.state,
    (state) => count(state, "delegate") >= delegateBefore + 1,
    "delegate command observed",
  );
  await Bun.sleep(250);
  assert.equal(
    count(await context.state(), "delegate"),
    delegateBefore + 1,
    "failed image output never repeats the action",
  );

  // The fixture was independently read. A raw observe and a different raw menu command are
  // not blocked by the cached facade's fence; the failed Delegate Command is never replayed.
  const arrowBefore = count(await context.state(), "arrow");
  const rawScope = await call(context, "independent raw menu command", "js", {
    code: `await cua.call("native.observe",{app:${JSON.stringify(context.app())},limit:500,max_depth:14});
     var rawMenuScope=await cua.call("native.menu.invoke",{app:${JSON.stringify(context.app())},path:["Actions","Arrow Command"]});
     require("fs").writeFileSync(${JSON.stringify(rawScopePath)},JSON.stringify({dispatched:rawMenuScope.dispatched}));`,
  });
  if (!rawScope.ok) {
    await context.state().catch(() => undefined);
    throw new Error("raw menu scope outcome uncertain; no replay");
  }
  assert.equal(
    (await parse<{ dispatched: boolean }>(rawScopePath)).dispatched,
    true,
  );
  await context.until(
    context.state,
    (state) => count(state, "arrow") >= arrowBefore + 1,
    "raw arrow command observed",
  );
  await Bun.sleep(250);
  assert.equal(count(await context.state(), "arrow"), arrowBefore + 1);
  assert.equal(count(await context.state(), "delegate"), delegateBefore + 1);

  const upperBefore = count(await context.state(), "upperKey");
  // Raw observation did not clear the affected cached app's own explicit-read gate.
  const guard = await call(context, "menu observation guard", "js", {
    code: `var menuGuard=null; try{await menuImageApp.invokeMenu(["Actions","Upper Key Command"]);menuGuard={unexpectedSuccess:true};}catch(error){menuGuard={code:error.code,message:String(error)};}
     require("fs").writeFileSync(${JSON.stringify(guardPath)},JSON.stringify(menuGuard));`,
  });
  if (!guard.ok) {
    await context.state().catch(() => undefined);
    throw new Error("menu guard outcome uncertain; no replay");
  }
  const blocked = await parse<{
    code?: string;
    message?: string;
    unexpectedSuccess?: boolean;
  }>(guardPath);
  assert.equal(blocked.unexpectedSuccess, undefined);
  assert.match(`${blocked.code} ${blocked.message}`, /observation_required/);
  await Bun.sleep(250);
  assert.equal(
    count(await context.state(), "upperKey"),
    upperBefore,
    "guarded command never reached fixture",
  );
  assert.equal(count(await context.state(), "delegate"), delegateBefore + 1);
  const fresh = await call(context, "fresh menu state", "js", {
    code: `await menuImageApp.getAXState({emit:false});`,
  });
  assert.equal(fresh.ok, true);

  const chordBefore = count(await context.state(), "chord");
  // A different command, once, after explicit observation; leave the fifth-image error uncaught.
  const uncaught = await call(context, "uncaught menu image failure", "js", {
    code: `var menuTiny2=new Uint8Array(${JSON.stringify([...tiny])}); for(var j=0;j<4;j++) await nodeRepl.emitImage(menuTiny2);
     await menuImageApp.invokeMenu(["Actions","Chord Command [⌘K ⌘J]"],{includeScreenshot:true});`,
  });
  await context.until(
    context.state,
    (state) => count(state, "chord") >= chordBefore + 1,
    "chord command observed",
  );
  await Bun.sleep(250);
  const final = await context.state();
  assert.equal(count(final, "arrow"), arrowBefore + 1);
  assert.equal(count(final, "chord"), chordBefore + 1);
  assert.equal(count(final, "delegate"), delegateBefore + 1);
  assert.equal(count(final, "upperKey"), upperBefore);
  assert.equal(
    uncaught.ok,
    false,
    "uncaught output failure remains a failed cell",
  );
  const blocks = content(uncaught);
  const uncaughtImages = blocks.filter((item) => item.type === "image");
  assert.equal(uncaughtImages.length, 4);
  for (const image of uncaughtImages)
    assert.deepEqual(Buffer.from(image.data ?? "", "base64"), tiny);
  const text = blocks
    .filter((item) => item.type === "text")
    .map((item) => item.text ?? "")
    .join("\n");
  assert.match(text, /output_limit/);
  assert.match(
    text,
    /Native actions attempted before this cell failed:.*menu_invoke: (?:delivered_unverified|unknown)/s,
  );
  assert.match(text, /observe before deciding.*do not replay/i);
  await writeFile(resolve(context.dir, "js-menu-uncaught-guidance.txt"), text);
  return {
    image: "js-menu-image.png",
    metadata: "js-menu-image.json",
    pixel: "js-menu-pixel.json",
    failure: "js-menu-output-failure.json",
    rawScope: "js-menu-raw-scope.json",
    guard: "js-menu-observation-guard.json",
    uncaught: "js-menu-uncaught-guidance.txt",
    commands: { nested: 1, delegate: 1, arrow: 1, chord: 1, upperKey: 0 },
  };
}
