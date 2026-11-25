// Ordered capture-privacy scenario phase 1; the entry owns cleanup and artifacts.

import { scenario1 } from "./capture-privacy-case-01-observe-the-granted-fixture.js";
import { scenario2 } from "./capture-privacy-case-02-window-screenshot-fills-the-secure-field.js";
import { scenario3 } from "./capture-privacy-case-03-paired-capture-fills-from-its-validated-observation.js";
import { scenario4 } from "./capture-privacy-case-04-zoom-into-the-filled-field.js";
import { scenario5 } from "./capture-privacy-case-05-ocr-never-reads-the-secure-field.js";
import { scenario6 } from "./capture-privacy-case-06-batch-captures-fill-the-secure-field.js";
import { scenario7 } from "./capture-privacy-case-07-never-capture-app-is-refused-on-every-capture-path.js";
import { scenario8 } from "./capture-privacy-case-08-an-explicitly-blocked-app-is-refused.js";
import { scenario9 } from "./capture-privacy-case-09-display-capture-omits-explicitly-blocked-and-excluded-windows.js";
import {
  fixturePrefix,
  fraction,
  inset,
  intersect,
  near,
  toPixels,
} from "./capture-privacy-support.js";

export async function capturephase1(suiteContext: {
  step: typeof import("./capture-privacy.js").step;
  call: typeof import("./capture-privacy.js").call;
  roles: typeof import("./capture-privacy.js").roles;
  check: typeof import("./capture-privacy.js").check;
  secretBox: typeof import("./capture-privacy.js").secretBox;
  plainBox: typeof import("./capture-privacy.js").plainBox;
  windowId: typeof import("./capture-privacy.js").windowId;
  windowBox: typeof import("./capture-privacy.js").windowBox;
  records: typeof import("./capture-privacy.js").records;
  saveImage: typeof import("./capture-privacy.js").saveImage;
  probe: typeof import("./capture-privacy.js").probe;
  measurements: typeof import("./capture-privacy.js").measurements;
  dir: typeof import("./capture-privacy.js").dir;
  fixtureApps: typeof import("./capture-privacy.js").fixtureApps;
  fixtureState: typeof import("./capture-privacy.js").fixtureState;
}) {
  const {
    step,
    call,
    roles,
    check,
    records,
    saveImage,
    probe,
    measurements,
    dir,
    fixtureApps,
    fixtureState,
  } = suiteContext;

  await step("observe the granted fixture", async () =>
    scenario1({
      call,
      roles,
      check,
      get secretBox() {
        return suiteContext.secretBox;
      },
      set secretBox(value) {
        suiteContext.secretBox = value;
      },
      get plainBox() {
        return suiteContext.plainBox;
      },
      set plainBox(value) {
        suiteContext.plainBox = value;
      },
      get windowId() {
        return suiteContext.windowId;
      },
      set windowId(value) {
        suiteContext.windowId = value;
      },
      get windowBox() {
        return suiteContext.windowBox;
      },
      set windowBox(value) {
        suiteContext.windowBox = value;
      },
      records,
    }),
  );

  await step("window screenshot fills the secure field", async () =>
    scenario2({
      call,
      roles,
      check,
      records,
      get secretBox() {
        return suiteContext.secretBox;
      },
      set secretBox(value) {
        suiteContext.secretBox = value;
      },
      near,
      get plainBox() {
        return suiteContext.plainBox;
      },
      set plainBox(value) {
        suiteContext.plainBox = value;
      },
      saveImage,
      probe,
      inset,
      toPixels,
      fraction,
      measurements,
    }),
  );

  await step("paired capture fills from its validated observation", async () =>
    scenario3({
      call,
      roles,
      check,
      get secretBox() {
        return suiteContext.secretBox;
      },
      set secretBox(value) {
        suiteContext.secretBox = value;
      },
      saveImage,
      probe,
      inset,
      toPixels,
      fraction,
    }),
  );

  await step("zoom into the filled field", async () =>
    scenario4({
      get secretBox() {
        return suiteContext.secretBox;
      },
      set secretBox(value) {
        suiteContext.secretBox = value;
      },
      get plainBox() {
        return suiteContext.plainBox;
      },
      set plainBox(value) {
        suiteContext.plainBox = value;
      },
      call,
      inset,
      check,
      saveImage,
      probe,
      toPixels,
      fraction,
    }),
  );

  await step("OCR never reads the secure field", async () =>
    scenario5({ call, roles, check, records }),
  );

  await step("batch step and final captures fill the secure field", async () =>
    scenario6({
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
      check,
      saveImage,
      probe,
      inset,
      toPixels,
      fraction,
    }),
  );

  await step("never-capture app is refused on every capture path", async () =>
    scenario7({ call, roles, check, dir }),
  );

  await step("an explicitly blocked app is refused", async () =>
    scenario8({ call, roles, check }),
  );

  let displayId: number | undefined;
  await step(
    "display capture omits explicitly blocked and excluded windows",
    async () =>
      scenario9({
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
        call,
        check,
        get displayId() {
          return displayId;
        },
        set displayId(value) {
          displayId = value;
        },
        fixtureApps,
        fixturePrefix,
        records,
        measurements,
        roles,
        near,
        saveImage,
        fixtureState,
        intersect,
        inset,
        toPixels,
        probe,
        fraction,
      }),
  );
  return { displayId };
}
