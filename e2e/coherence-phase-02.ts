import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { State } from "./coherence.js";
export async function phase2(suiteContext: {
  call: typeof import("./coherence.js").call;
  app: string;
  dir: typeof import("./coherence.js").dir;
  records: typeof import("./coherence.js").records;
  state: State;
  until: typeof import("./coherence.js").until;
  fixtureState: typeof import("./coherence.js").fixtureState;
  command: typeof import("./coherence.js").command;
  stableWindows: (matches: (state: State) => boolean) => Promise<State>;
}) {
  const {
    call,
    app,
    dir,
    records,
    until,
    fixtureState,
    command,
    stableWindows,
  } = suiteContext;

  async function pair(
    name: string,
    windowId?: number,
    expectedText = "Coherence ready 42",
  ) {
    const reply = await call("macos_observe", {
      app,
      includeScreenshot: true,
      windowId,
    });
    const next = reply.data as unknown as State;
    const image = reply.result.content.find((item) => item.type === "image");
    assert.ok(image?.type === "image");
    const bytes = Buffer.from(image.data, "base64");
    assert.equal(bytes.readUInt32BE(16), next.screenshot.pixelWidth);
    assert.equal(bytes.readUInt32BE(20), next.screenshot.pixelHeight);
    assert.equal(next.coherence.mode, "validated_before_after");
    assert.equal(next.coherence.notificationsDuringCapture, 0);
    assert.ok(next.coherence.notificationRegistrations > 0);
    assert.match(next.coherence.stateHash, /^[a-f0-9]{64}$/);
    assert.ok(
      next.windows.some(
        (window) => window.windowId === next.screenshot.windowId,
      ),
    );
    assert.ok(
      next.elements.some(
        (element) =>
          element.value.includes(expectedText) ||
          element.title.includes(expectedText),
      ),
    );
    const path = resolve(dir, `${name}.png`);
    await writeFile(path, bytes);
    const text = JSON.parse(
      execFileSync(resolve(dir, "image-text"), [path], { encoding: "utf8" }),
    ) as string[];
    await writeFile(
      resolve(dir, `${name}-ocr.json`),
      JSON.stringify(text, null, 2),
    );
    assert.ok(text.join("\n").includes(expectedText), JSON.stringify(text));
    records.push({
      check: "image OCR agrees with returned accessibility state",
      image: path,
      expectedText,
      windowId: next.screenshot.windowId,
    });
    return next;
  }
  suiteContext.state = await pair("stable-pair");
  const primaryWindow = suiteContext.state.screenshot.windowId;
  const button = suiteContext.state.elements.find(
    (element) => element.title === "Increment",
  );
  assert.ok(button);
  await call("macos_click", {
    observationId: suiteContext.state.observationId,
    elementId: button.elementId,
    delivery: "background",
  });
  await until(fixtureState, (value) => value.clicks === 1);
  await call(
    "macos_observe",
    { app, includeScreenshot: true, windowId: 2147483647 },
    "wrong_window",
  );
  // A tree cut by limit is cut at the same place in both reads: the paired read is returned,
  // marked truncated (docs/features/tool-loop.md, section 5). The Rust engine fills every image
  // from complete window scans before and after its pixels, so a cut tree cannot miss a secure
  // field; it reports source "scan", not the Swift "observation+scan" (capture-privacy-rust.md).
  const limited = await call("macos_observe", {
    app,
    includeScreenshot: true,
    limit: 1,
  });
  const limitedShot = limited.data.screenshot as
    | { redaction?: { source?: string; complete?: boolean } }
    | undefined;
  assert.equal(limited.data.truncated, true);
  assert.equal(
    limited.result.content.filter((item) => item.type === "image").length,
    1,
  );
  assert.equal(limitedShot?.redaction?.source, "scan");
  assert.equal(limitedShot?.redaction?.complete, true);

  await command("secondwindow");
  await until(fixtureState, (value) => value.secondaryWindow);
  suiteContext.state = await stableWindows(
    (value) => value.windows.length === 2,
  );
  // Without windowId a screenshot takes the focused (else main) window and lists the other one
  // (docs/features/tool-loop.md, section 3).
  const shot = await call("macos_screenshot", { app });
  // The text block is the {ok, data} envelope; the screenshot fields are in data.
  const shotText = JSON.parse(
    (
      shot.result.content.find((item) => item.type === "text") as {
        text: string;
      }
    ).text,
  ) as { data?: unknown };
  const shotMeta = (shotText.data ?? shotText) as {
    windowId: number;
    windowChoice?: string;
    otherWindows?: { windowId: number }[];
  };
  assert.ok(
    ["focused", "main"].includes(shotMeta.windowChoice ?? ""),
    JSON.stringify(shotMeta),
  );
  assert.equal(shotMeta.otherWindows?.length, 1);
  assert.notEqual(shotMeta.otherWindows?.[0]?.windowId, shotMeta.windowId);
  assert.ok(
    suiteContext.state.windows.some(
      (window) => window.windowId === shotMeta.otherWindows?.[0]?.windowId,
    ),
  );
  const secondary = suiteContext.state.windows.find(
    (window) => window.windowId !== primaryWindow,
  );
  assert.ok(secondary, JSON.stringify(suiteContext.state.windows));
  const secondaryPair = await pair(
    "secondary-pair",
    secondary.windowId,
    "Secondary Window 73",
  );
  assert.equal(secondaryPair.screenshot.windowId, secondary.windowId);
  await command("closesecond");
  await until(fixtureState, (value) => !value.secondaryWindow);
  await stableWindows((value) => value.windows.length === 1);
  suiteContext.state = await pair("primary-pair", primaryWindow);

  await call("js", {
    code: `var coherentApp = await cua.getApp(${JSON.stringify(app)});`,
  });
  const jsPair = await call("js", {
    code: "var paired = await coherentApp.getAXStateAndScreenshot({disableDiffing:true});",
  });
  assert.equal(
    jsPair.result.content.filter((item) => item.type === "image").length,
    1,
  );
  assert.ok(
    jsPair.result.content.some(
      (item) =>
        item.type === "text" && item.text.includes("Coherence ready 42"),
    ),
  );
  suiteContext.state = (await call("macos_observe", { app }))
    .data as unknown as State;
  // Only a status text value changes (100 times a second): the pair is accepted on its layout,
  // and the result names the element whose value moved (docs/features/tool-loop.md, section 11q).
  await command("animate on");
  await until(fixtureState, (value) => value.animating);
  const volatilePair = await call("macos_observe", {
    app,
    includeScreenshot: true,
  });
  const volatileCoherence = volatilePair.data.coherence as
    | { mode?: string; volatile?: string[] }
    | undefined;
  assert.equal(volatileCoherence?.mode, "validated_layout");
  assert.ok((volatileCoherence?.volatile ?? []).length >= 1);
  assert.equal(
    volatilePair.result.content.filter((item) => item.type === "image").length,
    1,
  );
  await command("animate off");
  await until(fixtureState, (value) => !value.animating);
  // A UI that settles during the read (the title animates for 0.6 s, then stops): the paired
  // read waits for accessibility to go quiet and reads again (section 11ad).
  await command("animate title");
  await until(fixtureState, (value) => value.animating);
  const stopping = Bun.sleep(600).then(() => command("animate off"));
  const settledPair = await call("macos_observe", {
    app,
    includeScreenshot: true,
  });
  await stopping;
  await until(fixtureState, (value) => !value.animating);
  assert.equal(
    settledPair.result.content.filter((item) => item.type === "image").length,
    1,
    JSON.stringify(settledPair.data.screenshotSkipped),
  );
  assert.ok(
    Number(settledPair.data.captureAttempts ?? 1) >= 2,
    `captureAttempts ${settledPair.data.captureAttempts}`,
  );
  // A sheet that keeps filling in (an open panel populating; Notes' Attach File…, round 3,
  // 3a7c8361): the paired read waits for it to settle and retries (docs/features/tool-loop.md,
  // section 12e). The fill stops once the read's first attempt has read the sheet before and
  // after its capture (the fixture counts the reads), so no clock decides.
  await command("sheet");
  const filling = await until(
    fixtureState,
    (value) => value.sheetFilling === true,
  );
  const pendingPair = call("macos_observe", {
    app,
    includeScreenshot: true,
  });
  await until(
    fixtureState,
    (value) => (value.sheetReads ?? 0) >= (filling.sheetReads ?? 0) + 2,
  );
  await command("stopfill");
  const sheetPair = await pendingPair;
  assert.equal(
    sheetPair.result.content.filter((item) => item.type === "image").length,
    1,
    JSON.stringify(sheetPair.data.screenshotSkipped),
  );
  return { pair, primaryWindow, button, sheetPair };
}
