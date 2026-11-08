import assert from "node:assert/strict";
import { resolve } from "node:path";
import type { AppType, Case, Observation } from "./chromium-input.js";
import { assertUserFocusKept, foregroundTests } from "./focus-guard.js";
export async function phase6(suiteContext: {
  cases: Case[];
  rows: typeof import("./chromium-input.js").rows;
  key: typeof import("./chromium-input.js").key;
  runOnce: (c: Case) => Promise<Record<string, unknown>>;
  interference: typeof import("./chromium-input.js").interference;
  permissions: Record<string, unknown>;
  observeApp: (app: AppType, ready?: string) => Promise<Observation>;
  call: typeof import("./chromium-input.js").call;
  ids: { chromium: string; appkit: string };
  dir: typeof import("./chromium-input.js").dir;
  screenshots: typeof import("./chromium-input.js").screenshots;
  records: typeof import("./chromium-input.js").records;
  originalFront: typeof import("./chromium-input.js").originalFront;
  activate: (app: string) => Promise<void>;
  filter: typeof import("./chromium-input.js").filter;
  suiteFront: typeof import("./chromium-input.js").suiteFront;
  outcome: typeof import("./chromium-input.js").outcome;
}) {
  const {
    cases,
    rows,
    key,
    runOnce,
    interference,
    permissions,
    observeApp,
    call,
    ids,
    dir,
    screenshots,
    records,
    originalFront,
    activate,
    filter,
    suiteFront,
  } = suiteContext;

  for (const c of cases) {
    if (c.skip) {
      rows.push({ key: key(c), ...c, skipped: c.skip });
      continue;
    }
    let row = await runOnce(c);
    // Physical user activity during a case (pointer moved, another app brought to the front, or
    // input in a controlled app reported by the intervention monitor) makes that attempt
    // inconclusive: record it and run the case once more from a fresh observation. A clean
    // failure is never retried, and a test app taking the foreground is a failure.
    const interfered =
      row.pass !== true &&
      row.frontTakenByTest !== true &&
      (row.pointerMoved === "user-moved" ||
        (row.frontChanged === true && c.placement !== "foreground") ||
        /intervention/.test(
          `${row.harnessError ?? ""} ${JSON.stringify(row.error ?? "")}`,
        ));
    if (interfered) {
      interference.push({ key: row.key, firstAttempt: row });
      await Bun.sleep(1000);
      row = { ...(await runOnce(c)), retriedAfterInterference: true };
    }
    rows.push(row);
    // A row that raised a test app already failed (or is a measured raise). Restore the user's
    // app so the next background row starts from a real background placement instead of failing
    // its precondition: on 2026-11-07 one ⌘-link row left Chrome in front and every later
    // background row, including all seven adopted-policy rows, never ran.
    if (
      row.frontTakenByTest === true &&
      foregroundTests &&
      originalFront.bundleId
    ) {
      await activate(originalFront.bundleId);
      let restored = false;
      for (let attempt = 0; attempt < 50 && !restored; attempt++) {
        const front = await call("macos_permissions");
        restored = Number(front.data.frontmostPid) === originalFront.pid;
        if (!restored) await Bun.sleep(100);
      }
      records.push({ restoredFrontAfter: row.key, restored });
    }
    console.error(
      `${row.pass ? "PASS" : "----"} ${row.key} received=${row.received} meaning=${row.meaningOk} front=${row.frontChanged} ptr=${row.pointerMoved}${row.harnessError ? ` harness=${row.harnessError}` : ""}${row.error ? ` error=${JSON.stringify(row.error)}` : ""}`,
    );
    if (
      permissions.screenRecording === true &&
      c.app === "chromium" &&
      c.route === "auto" &&
      c.action === "list_select"
    ) {
      const observation = await observeApp("chromium");
      const shot = await call("macos_screenshot", {
        app: ids.chromium,
        windowId: observation.windows[0].windowId,
      });
      const image = shot.content.find((item) => item.type === "image");
      if (image && image.type === "image") {
        const file = resolve(dir, `chromium-${c.placement}.png`);
        await Bun.write(file, Buffer.from(image.data, "base64"));
        screenshots.push(file);
      } else records.push({ screenshot: c.placement, error: shot.error });
    }
  }
  if (foregroundTests && originalFront.bundleId)
    await activate(originalFront.bundleId);
  const asserted = rows.filter((row) => row.asserted === true && !row.skipped);
  const failedAsserted = asserted.filter((row) => row.pass !== true);
  records.push({
    asserted: asserted.length,
    assertedPassed: asserted.length - failedAsserted.length,
  });
  assert.ok(asserted.length > 0 || filter, "adopted-policy rows ran");
  assert.equal(
    failedAsserted.length,
    0,
    `adopted policy failed: ${failedAsserted.map((row) => row.key).join(", ")}`,
  );
  // A measured raise (a ⌘-click on a Chrome link, run only with foreground tests) is recorded,
  // not asserted; without foreground tests that row is skipped. Every other raise fails.
  records.push({
    measuredRaises: rows
      .filter((row) => row.frontTakenByTest === true && row.expectedRaise)
      .map((row) => row.key),
  });
  const raised = rows.filter(
    (row) => row.frontTakenByTest === true && row.expectedRaise !== true,
  );
  assert.ok(
    raised.length === 0,
    `a pointer action brought a test app to the front: ${raised
      .map((row) => row.key)
      .join(", ")}`,
  );
  // Throws when a test app holds the foreground; the user switching apps is reported.
  suiteFront.after = assertUserFocusKept(originalFront, "suite end");
  suiteContext.outcome = "passed";
}
