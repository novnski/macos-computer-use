import type { Box, Json } from "./capture-privacy.js";
export async function scenario9(suiteContext: {
  windowBox: typeof import("./capture-privacy.js").windowBox;
  secretBox: typeof import("./capture-privacy.js").secretBox;
  call: typeof import("./capture-privacy.js").call;
  check: typeof import("./capture-privacy.js").check;
  displayId: number | undefined;
  fixtureApps: typeof import("./capture-privacy.js").fixtureApps;
  fixturePrefix: typeof import("./capture-privacy.js").fixturePrefix;
  records: typeof import("./capture-privacy.js").records;
  measurements: typeof import("./capture-privacy.js").measurements;
  roles: typeof import("./capture-privacy.js").roles;
  near: typeof import("./capture-privacy.js").near;
  saveImage: typeof import("./capture-privacy.js").saveImage;
  fixtureState: typeof import("./capture-privacy.js").fixtureState;
  intersect: typeof import("./capture-privacy.js").intersect;
  inset: typeof import("./capture-privacy.js").inset;
  toPixels: typeof import("./capture-privacy.js").toPixels;
  probe: typeof import("./capture-privacy.js").probe;
  fraction: typeof import("./capture-privacy.js").fraction;
}) {
  const {
    call,
    check,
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
  } = suiteContext;

  if (!suiteContext.windowBox || !suiteContext.secretBox) return;
  const layout = await call("macos_layout");
  const displays = (layout.data.displays ?? []) as Json[];
  const center = {
    x: suiteContext.windowBox.x + suiteContext.windowBox.width / 2,
    y: suiteContext.windowBox.y + suiteContext.windowBox.height / 2,
  };
  const display = displays.find(
    (row) =>
      center.x >= row.bounds.x &&
      center.x < row.bounds.x + row.bounds.width &&
      center.y >= row.bounds.y &&
      center.y < row.bounds.y + row.bounds.height,
  );
  check("the fixture's display is in macos_layout", !!display, displays);
  if (!display) return;
  suiteContext.displayId = display.displayId;
  const shot = await call("macos_screenshot", {
    displayId: suiteContext.displayId,
    apps: fixtureApps,
  });
  check(
    "there is no app-approval layer for this step",
    shot.meta.appRules === "off",
    shot.meta.appRules,
  );
  check(
    "display capture succeeds",
    shot.ok && shot.images.length === 1,
    shot.error,
  );
  const meta = shot.meta;
  const windows = (meta.windows ?? []) as Json[];
  const foreign = windows.filter(
    (window) => !String(window.bundleId).startsWith(fixturePrefix),
  );
  records.display = {
    displayId: suiteContext.displayId,
    windows,
    excluded: meta.excluded,
    redactions: meta.redactions,
    redaction: meta.redaction,
    bounds: meta.bounds,
    pixelWidth: meta.pixelWidth,
    pixelHeight: meta.pixelHeight,
    pixelsPerPoint: meta.pixelsPerPoint,
    ms: shot.ms,
  };
  measurements.displayCaptureMs = shot.ms;
  // Never save an image that could show the user's own apps.
  check(
    "only fixture windows were drawn (image saved only then)",
    foreign.length === 0,
    foreign,
  );
  if (foreign.length > 0 || !shot.images[0]) return;
  const drawnBundles = new Set(windows.map((window) => window.bundleId));
  check(
    "the granted fixture is drawn; denied and never-capture fixtures are not",
    drawnBundles.has(roles.granted.id) &&
      !drawnBundles.has(roles.denied.id) &&
      !drawnBundles.has(roles.sensitive.id),
    [...drawnBundles],
  );
  check(
    "left-out windows are counted, never-capture separately",
    meta.excluded?.apps >= 2 && meta.excluded?.neverCapture >= 1,
    meta.excluded,
  );
  check(
    "bounds are the display's frame in points",
    near(meta.bounds.x, display.bounds.x, 0.5) &&
      near(meta.bounds.width, display.bounds.width, 0.5) &&
      near(meta.pixelsPerPoint, meta.pixelWidth / meta.bounds.width, 0.01),
    { bounds: meta.bounds, display: display.bounds },
  );
  const granted = windows.find(
    (window) => window.bundleId === roles.granted.id,
  );
  check(
    "the drawn window's bounds match the observed window",
    !!granted &&
      near(granted.bounds.x, suiteContext.windowBox.x, 1) &&
      near(granted.bounds.y, suiteContext.windowBox.y, 1),
    { granted: granted?.bounds, windowBox: suiteContext.windowBox },
  );
  check("the secure field was filled", meta.redactions >= 1, meta.redactions);
  const path = await saveImage("display", shot.images[0]);
  const origin = { x: meta.bounds.x, y: meta.bounds.y };
  const perPoint = meta.pixelsPerPoint;
  const denied = await fixtureState("denied");
  // AppKit frames have a bottom-left origin on the main display.
  const mainHeight =
    displays.find((row) => row.isMain)?.bounds.height ?? display.bounds.height;
  const deniedBox: Box = {
    x: denied.frame[0] ?? 0,
    y: mainHeight - (denied.frame[1] ?? 0) - (denied.frame[3] ?? 0),
    width: denied.frame[2] ?? 0,
    height: denied.frame[3] ?? 0,
  };
  const content: Box = {
    ...suiteContext.windowBox,
    y: suiteContext.windowBox.y + 32,
    height: suiteContext.windowBox.height - 32,
  };
  const overlap = intersect(content, deniedBox);
  const drawnBoxes = windows.map((window) => window.bounds as Box);
  const candidates: Box[] = [];
  for (const [fx, fy] of [
    [0.05, 0.1],
    [0.85, 0.1],
    [0.05, 0.85],
    [0.85, 0.85],
    [0.5, 0.5],
    [0.85, 0.5],
  ] as const)
    candidates.push({
      x: display.bounds.x + display.bounds.width * fx,
      y: display.bounds.y + display.bounds.height * fy,
      width: 60,
      height: 60,
    });
  const backgroundBox = candidates.find((box) =>
    drawnBoxes.every((drawn) => !intersect(inset(box, -8), drawn)),
  );
  const regions = [
    {
      name: "secret",
      ...inset(toPixels(suiteContext.secretBox, origin, perPoint), 3),
    },
    ...(overlap
      ? [
          {
            name: "under-denied",
            ...inset(toPixels(overlap, origin, perPoint), 6),
          },
        ]
      : []),
    ...(backgroundBox
      ? [
          {
            name: "background",
            ...toPixels(backgroundBox, origin, perPoint),
          },
        ]
      : []),
    {
      name: "menu-bar",
      ...toPixels(
        {
          x: display.bounds.x + 200,
          y: display.bounds.y + 2,
          width: display.bounds.width - 400,
          height: 18,
        },
        origin,
        perPoint,
      ),
    },
  ];
  const pixels = await probe(path, regions);
  const named = (name: string) =>
    pixels.regions.find((row) => row.name === name);
  records.displayPixels = pixels;
  check(
    "no pixel of the denied (magenta) window",
    (pixels.whole.counts.magenta ?? 0) === 0,
    pixels.whole.counts,
  );
  check(
    "no pixel of the never-capture (blue) window",
    (pixels.whole.counts.blue ?? 0) < 20,
    pixels.whole.counts,
  );
  check(
    "the secure field is filled in the display image",
    fraction(named("secret"), "fill") > 0.98,
    named("secret"),
  );
  check(
    "the granted window shows through where the denied window covers it",
    !!overlap && fraction(named("under-denied"), "green") > 0.95,
    { overlap, measure: named("under-denied") },
  );
  check(
    "desktop areas are the neutral fill, not the wallpaper",
    !!backgroundBox && fraction(named("background"), "background") > 0.98,
    { backgroundBox, measure: named("background") },
  );
  check(
    "the menu bar and its extras are not drawn",
    fraction(named("menu-bar"), "background") > 0.97,
    named("menu-bar"),
  );
}
