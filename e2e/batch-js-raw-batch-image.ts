import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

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
  readState: typeof import("./batch.js").readState;
  eventually: typeof import("./batch.js").eventually;
  events: typeof import("./batch.js").events;
};

// Raw public JS bridge: one terminal capture is successfully extracted to a handle, then a
// separate batch deliberately exceeds the four-image bridge limit after exactly one action.
export async function rawBatchImage(context: Context) {
  requireVM();
  await context.reset();
  context.ok(await context.call("js_reset"), "reset isolated JS session");
  const successPath = resolve(context.dir, "js-raw-batch-image.json");
  const passive = await context.call("js", {
    code: `var rawAppId=${JSON.stringify(context.app())};
    var passiveObs=await cua.call("native.observe",{app:rawAppId,limit:500,max_depth:14});
    var passiveBatch=await cua.call("native.public_batch",{app:rawAppId,observationId:passiveObs.observationId,steps:[{type:"capture"}]});
    var capture=passiveBatch.steps?.[0]?.capture;
    require("fs").writeFileSync(${JSON.stringify(successPath)},JSON.stringify({status:passiveBatch.status,observationId:passiveBatch.observationId,valid:passiveBatch.steps?.[0]?.observationValid,captureObservationId:capture?.observationId,screenshot:capture?.screenshot?{captureId:capture.screenshot.captureId,imageHandle:capture.screenshot.imageHandle,pixelWidth:capture.screenshot.pixelWidth,pixelHeight:capture.screenshot.pixelHeight}:null}));`,
  });
  context.ok(passive, "raw batch single image extraction");
  assert.equal(
    passive.images.length,
    1,
    "raw capture emits its requested image",
  );
  assert.equal(passive.images[0]?.mimeType, "image/png");
  const returned = JSON.parse(await readFile(successPath, "utf8")) as {
    status: string;
    observationId: string;
    valid: boolean;
    captureObservationId: string;
    screenshot: {
      captureId: string;
      imageHandle: string;
      pixelWidth: number;
      pixelHeight: number;
    };
  };
  assert.equal(returned.status, "completed");
  assert.equal(returned.valid, true);
  assert.ok(
    returned.observationId &&
      returned.screenshot?.captureId &&
      returned.screenshot.imageHandle,
  );
  assert.equal(returned.observationId, returned.captureObservationId);
  assert.notEqual(returned.observationId, returned.screenshot.captureId);
  assert.ok(
    returned.screenshot.pixelWidth > 0 && returned.screenshot.pixelHeight > 0,
  );
  const before = Date.now();
  const result = await context.call("js", {
    timeout_ms: 60_000,
    code: `var rawObs=await cua.call("native.observe",{app:rawAppId,limit:500,max_depth:14});
      var shift=rawObs.elements.find(row=>row.identifier==="batch.shift");
      if(!shift) throw new Error("Shift target not observed");
      await cua.call("native.public_batch",{app:rawAppId,observationId:rawObs.observationId,steps:[
        {type:"click",elementId:shift.id},{type:"capture"},{type:"capture"},{type:"capture"},{type:"capture"},{type:"capture"}
      ]});`,
  });
  // Read independent fixture evidence regardless of error; never replay the batch.
  await context.eventually(
    context.readState,
    (state) => context.events(state, "shifted", before).length >= 1,
    "raw batch fixture action",
  );
  await Bun.sleep(350);
  const state = await context.readState();
  assert.equal(
    context.events(state, "shifted", before).length,
    1,
    "the batch action ran once",
  );
  assert.equal(
    result.ok,
    false,
    "five nested action images exceed the JS extraction bound",
  );
  assert.equal(
    result.images.length,
    0,
    "raw call emits no partial batch images",
  );
  const guidance = result.text ?? "";
  assert.match(guidance, /output_limit/);
  assert.match(
    guidance,
    /Native actions attempted before this cell failed:.*batch: (?:delivered_unverified|unknown)/s,
  );
  assert.match(guidance, /observe before deciding.*do not replay/i);
  await writeFile(
    resolve(context.dir, "js-raw-batch-output-guidance.txt"),
    guidance,
  );
  return {
    metadata: "js-raw-batch-image.json",
    failure: "js-raw-batch-output-guidance.txt",
    captureSteps: 5,
    fixtureEffects: 1,
  };
}
