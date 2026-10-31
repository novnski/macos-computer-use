// Ordered capture-privacy scenario phase 2; the entry owns cleanup and artifacts.

import { scenario10 } from "./capture-privacy-case-10-display-capture-options-and-zoom.js";
import { scenario11 } from "./capture-privacy-case-11-the-list-changing-after-a-capture-refuses-zoom.js";
import { scenario12 } from "./capture-privacy-case-12-recordings-fill-the-secure-field-in-every-frame.js";
import { scenario13 } from "./capture-privacy-case-13-display-capture-with-explicit-block-removed-draws-every-app-but-.js";
import {
  fixturePrefix,
  fraction,
  inset,
  sleep,
  toPixels,
} from "./capture-privacy-support.js";
import { assertUserFocusKept } from "./focus-guard.js";

export async function capturephase2(suiteContext: {
  step: typeof import("./capture-privacy.js").step;
  displayId: number | undefined;
  secretBox: typeof import("./capture-privacy.js").secretBox;
  call: typeof import("./capture-privacy.js").call;
  fixtureApps: typeof import("./capture-privacy.js").fixtureApps;
  check: typeof import("./capture-privacy.js").check;
  saveImage: typeof import("./capture-privacy.js").saveImage;
  probe: typeof import("./capture-privacy.js").probe;
  windowId: typeof import("./capture-privacy.js").windowId;
  roles: typeof import("./capture-privacy.js").roles;
  writeTestDomain: typeof import("./capture-privacy.js").writeTestDomain;
  windowBox: typeof import("./capture-privacy.js").windowBox;
  dir: typeof import("./capture-privacy.js").dir;
  records: typeof import("./capture-privacy.js").records;
  userFront: typeof import("./capture-privacy.js").userFront;
}) {
  const {
    step,
    call,
    fixtureApps,
    check,
    saveImage,
    probe,
    roles,
    writeTestDomain,
    dir,
    records,
    userFront,
  } = suiteContext;

  await step("display capture options and zoom", async () =>
    scenario10({
      get displayId() {
        return suiteContext.displayId;
      },
      set displayId(value) {
        suiteContext.displayId = value;
      },
      get secretBox() {
        return suiteContext.secretBox;
      },
      set secretBox(value) {
        suiteContext.secretBox = value;
      },
      call,
      fixtureApps,
      check,
      inset,
      saveImage,
      probe,
      toPixels,
      fraction,
      get windowId() {
        return suiteContext.windowId;
      },
      set windowId(value) {
        suiteContext.windowId = value;
      },
      roles,
    }),
  );

  await step("the list changing after a capture refuses zoom", async () =>
    scenario11({
      get secretBox() {
        return suiteContext.secretBox;
      },
      set secretBox(value) {
        suiteContext.secretBox = value;
      },
      call,
      roles,
      check,
      writeTestDomain,
      sleep,
    }),
  );

  await step("recordings fill the secure field in every frame", async () =>
    scenario12({
      get secretBox() {
        return suiteContext.secretBox;
      },
      set secretBox(value) {
        suiteContext.secretBox = value;
      },
      get windowBox() {
        return suiteContext.windowBox;
      },
      set windowBox(value) {
        suiteContext.windowBox = value;
      },
      call,
      roles,
      dir,
      check,
      sleep,
      records,
      probe,
      inset,
      toPixels,
      fraction,
    }),
  );

  await step(
    "display capture with explicit block removed draws every app but the worker and never-capture apps",
    async () =>
      scenario13({
        get displayId() {
          return suiteContext.displayId;
        },
        set displayId(value) {
          suiteContext.displayId = value;
        },
        get windowBox() {
          return suiteContext.windowBox;
        },
        set windowBox(value) {
          suiteContext.windowBox = value;
        },
        get secretBox() {
          return suiteContext.secretBox;
        },
        set secretBox(value) {
          suiteContext.secretBox = value;
        },
        writeTestDomain,
        roles,
        call,
        sleep,
        check,
        fixtureApps,
        fixturePrefix,
        records,
        saveImage,
        probe,
        inset,
        toPixels,
        fraction,
      }),
  );

  await step("the user's focus was kept", async () => {
    const kept = assertUserFocusKept(userFront, "capture-privacy");
    check("frontmost app unchanged (or changed by the user)", true, kept);
  });
}
