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
  bundleId: string;
  ok: typeof import("./batch.js").ok;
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
async function observeOnError(
  context: Context,
  result: { ok: boolean; error?: unknown },
  label: string,
) {
  if (!result.ok) {
    const state = await context.readState().catch(() => undefined);
    throw new Error(
      `${label}: unexpected result; fixture observed, no replay: ${JSON.stringify({ error: result.error, state }).slice(0, 1600)}`,
    );
  }
}

export async function noopOutputFailure(context: Context) {
  requireVM();
  await context.reset();
  context.ok(await context.call("js_reset"), "reset isolated JS session");
  const failurePath = resolve(context.dir, "js-noop-output-failure.json");
  const guardPath = resolve(context.dir, "js-noop-output-guard.json");
  const aliasPath = resolve(context.dir, "js-noop-output-other-alias.json");
  const recoveryPath = resolve(context.dir, "js-noop-output-recovery.json");
  const recoveryDiffPath = resolve(
    context.dir,
    "js-noop-output-recovery-diff.txt",
  );
  const recoveryTreePath = resolve(
    context.dir,
    "js-noop-output-recovery-tree.txt",
  );
  const recoveryBeforePath = resolve(
    context.dir,
    "js-noop-output-recovery-before.json",
  );
  const recoveryAfterPath = resolve(
    context.dir,
    "js-noop-output-recovery-after.json",
  );
  const tiny = tinyPng();
  const before = Date.now();
  const result = await context.call("js", {
    code: `var noOpFailureApp=await cua.getApp(${JSON.stringify(context.app())});
     var noOpFailureTree=await noOpFailureApp.getAXState({emit:false,disableDiffing:true});
     var sliderLine=noOpFailureTree.split("\\n").find(line=>line.includes("AXSlider")&&line.includes("Output volume"));
     var targetLine=noOpFailureTree.split("\\n").find(line=>line.includes("AXButton")&&line.includes('title="Target"'));
     var sliderRef=sliderLine?.match(/@[^ ]+/)?.[0], blockedTargetRef=targetLine?.match(/@[^ ]+/)?.[0];
     if(!sliderRef||!blockedTargetRef) throw new Error("fixture refs missing");
     var noOpTiny=new Uint8Array(${JSON.stringify([...tiny])}); for(var i=0;i<4;i++) await nodeRepl.emitImage(noOpTiny);
     var noOpFailure=null; try{await noOpFailureApp.setValue(sliderRef,0.75,{includeScreenshot:true});}
     catch(error){noOpFailure={code:error.code,message:String(error),details:error.details??null};}
     var noOpLast=await noOpFailureApp.getLastResult();
     require("fs").writeFileSync(${JSON.stringify(failurePath)},JSON.stringify({error:noOpFailure,last:{dispatched:noOpLast?.dispatched,effect:noOpLast?.effect ? {kind:noOpLast.effect.kind}:undefined,requiresObservation:noOpLast?.requiresObservation,observationId:noOpLast?.observationId,captureId:noOpLast?.screenshot?.captureId,imageHandle:noOpLast?.screenshot?.imageHandle}}));`,
  });
  await observeOnError(context, result, "no-op output failure");
  assert.equal(result.images.length, 4);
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
  assert.ok(failure.error, "fifth emission fails after the zero-step action");
  assert.match(
    `${failure.error.code} ${failure.error.message}`,
    /output_limit/,
  );
  assert.equal(failure.error.details?.delivery, "not_delivered");
  assert.equal(failure.error.details?.requiresObservation, true);
  assert.equal(failure.error.details?.replay, false);
  assert.equal(failure.last?.dispatched, false);
  assert.ok(
    failure.last?.effect && typeof failure.last.effect.kind === "string",
  );
  assert.equal(failure.last?.requiresObservation, true);
  assert.equal(failure.last?.observationId, undefined);
  assert.equal(failure.last?.captureId, undefined);
  assert.equal(failure.last?.imageHandle, undefined);
  await Bun.sleep(350);
  const afterNoop = await context.readState();
  assert.equal(context.events(afterNoop, "step_slider", before).length, 0);
  assert.equal(afterNoop.stepSlider, 0.75);

  // Readback above precedes this different target. The same cached app object must fence it.
  const guardAt = Date.now();
  const guard = await context.call("js", {
    code: `var noOpGuard=null; try{await noOpFailureApp.press(blockedTargetRef);noOpGuard={unexpectedSuccess:true};}
     catch(error){noOpGuard={code:error.code,message:String(error)};}
     require("fs").writeFileSync(${JSON.stringify(guardPath)},JSON.stringify(noOpGuard));`,
  });
  await observeOnError(context, guard, "same-app no-op guard");
  const blocked = await parse<{
    code?: string;
    message?: string;
    unexpectedSuccess?: boolean;
  }>(guardPath);
  assert.equal(blocked.unexpectedSuccess, undefined);
  assert.match(`${blocked.code} ${blocked.message}`, /observation_required/);
  await Bun.sleep(300);
  const afterGuard = await context.readState();
  assert.equal(context.events(afterGuard, "target_pressed", guardAt).length, 0);
  assert.equal(context.events(afterGuard, "target_clicked", guardAt).length, 0);

  // A separate cached identity obtains its own observation; the fence is not session-global.
  const aliasAt = Date.now();
  const alias = await context.call("js", {
    code: `var otherAppAlias=await cua.getApp(${JSON.stringify(context.bundleId)});
     if(otherAppAlias===noOpFailureApp) throw new Error("expected a distinct cached app object");
     var otherTree=await otherAppAlias.getAXState({emit:false,disableDiffing:true});
     var otherLine=otherTree.split("\\n").find(line=>line.includes("AXButton")&&line.includes('title="Target"'));
     var otherRef=otherLine?.match(/@[^ ]+/)?.[0]; if(!otherRef) throw new Error("other alias target missing");
     var otherResult=await otherAppAlias.press(otherRef);
     require("fs").writeFileSync(${JSON.stringify(aliasPath)},JSON.stringify({dispatched:otherResult.dispatched}));`,
  });
  await observeOnError(context, alias, "other app alias action");
  assert.equal(
    (await parse<{ dispatched: boolean }>(aliasPath)).dispatched,
    true,
  );
  await context.eventually(
    context.readState,
    (state) => context.events(state, "target_pressed", aliasAt).length >= 1,
    "other alias action",
  );
  await Bun.sleep(300);
  const afterAlias = await context.readState();
  assert.equal(context.events(afterAlias, "target_pressed", aliasAt).length, 1);
  assert.equal(context.events(afterAlias, "step_slider", before).length, 0);
  const recovered = await context.call("js", {
    code: `var noOpRecoveryDiff=await noOpFailureApp.getAXState({emit:false});
     require("fs").writeFileSync(${JSON.stringify(recoveryDiffPath)},noOpRecoveryDiff);
     var noOpRecovered=await noOpFailureApp.getAXState({emit:false,disableDiffing:true});
     require("fs").writeFileSync(${JSON.stringify(recoveryTreePath)},noOpRecovered);
     if(!noOpRecovered.includes("Output volume")) throw new Error("fresh state unavailable");
     var recoveryLine=noOpRecovered.split("\\n").find(line=>line.includes("AXButton")&&line.includes('title="Shift target"'));
     var recoveryRef=recoveryLine?.match(/@[^ ]+/)?.[0]; if(!recoveryRef) throw new Error("fresh Shift target ref missing");`,
  });
  const beforeRecovery = await context.readState();
  await writeFile(recoveryBeforePath, JSON.stringify(beforeRecovery, null, 2));
  context.ok(recovered, "explicit read restores affected app object");
  // This is a different target and operation, using a fresh reference on the same cached app.
  // It never repeats the zero-step slider operation whose image output failed.
  const recoveryAt = Date.now();
  const recoveryAction = await context.call("js", {
    code: `var recoveredAction=await noOpFailureApp.press(recoveryRef);
     require("fs").writeFileSync(${JSON.stringify(recoveryPath)},JSON.stringify({dispatched:recoveredAction.dispatched}));`,
  });
  const afterRecoveryCall = await context.readState();
  await writeFile(
    recoveryAfterPath,
    JSON.stringify(afterRecoveryCall, null, 2),
  );
  await observeOnError(context, recoveryAction, "same-app recovery action");
  assert.equal(
    (await parse<{ dispatched: boolean }>(recoveryPath)).dispatched,
    true,
  );
  await context.eventually(
    context.readState,
    (state) => context.events(state, "shifted", recoveryAt).length >= 1,
    "same-app recovery action",
  );
  await Bun.sleep(300);
  const afterRecovery = await context.readState();
  await writeFile(recoveryAfterPath, JSON.stringify(afterRecovery, null, 2));
  assert.equal(context.events(afterRecovery, "shifted", recoveryAt).length, 1);
  assert.equal(context.events(afterRecovery, "step_slider", before).length, 0);
  return {
    failure: "js-noop-output-failure.json",
    guard: "js-noop-output-guard.json",
    alias: "js-noop-output-other-alias.json",
    recovery: "js-noop-output-recovery.json",
    recoveryDiff: "js-noop-output-recovery-diff.txt",
    recoveryTree: "js-noop-output-recovery-tree.txt",
    recoveryBefore: "js-noop-output-recovery-before.json",
    recoveryAfter: "js-noop-output-recovery-after.json",
    delivery: "not_delivered",
    sliderSteps: 0,
    otherAliasEffects: 1,
  };
}
