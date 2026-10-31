export async function scenario2(suiteContext: {
  call: typeof import("./capture-privacy.js").call;
  roles: typeof import("./capture-privacy.js").roles;
  check: typeof import("./capture-privacy.js").check;
  records: typeof import("./capture-privacy.js").records;
  secretBox: typeof import("./capture-privacy.js").secretBox;
  near: typeof import("./capture-privacy.js").near;
  plainBox: typeof import("./capture-privacy.js").plainBox;
  saveImage: typeof import("./capture-privacy.js").saveImage;
  probe: typeof import("./capture-privacy.js").probe;
  inset: typeof import("./capture-privacy.js").inset;
  toPixels: typeof import("./capture-privacy.js").toPixels;
  fraction: typeof import("./capture-privacy.js").fraction;
  measurements: typeof import("./capture-privacy.js").measurements;
}) {
  const {
    call,
    roles,
    check,
    records,
    near,
    saveImage,
    probe,
    inset,
    toPixels,
    fraction,
    measurements,
  } = suiteContext;

  const shot = await call("macos_screenshot", { app: roles.granted.id });
  check(
    "window screenshot succeeds",
    shot.ok && shot.images.length === 1,
    shot.error,
  );
  const meta = shot.meta;
  records.windowScreenshot = { ...meta, ms: shot.ms };
  check("redactions is 1", meta.redactions === 1, meta.redactions);
  check(
    "the scan was complete",
    meta.redaction?.complete === true && meta.redaction?.source === "scan",
    meta.redaction,
  );
  const region = meta.redactedRegions?.[0];
  check(
    "the redacted region is the field plus 2 pt",
    !!region &&
      !!suiteContext.secretBox &&
      near(region.x, suiteContext.secretBox.x - 2, 1.5) &&
      near(region.width, suiteContext.secretBox.width + 4, 1.5),
    { region, secretBox: suiteContext.secretBox },
  );
  if (!shot.images[0] || !suiteContext.secretBox || !suiteContext.plainBox)
    return;
  const path = await saveImage("window", shot.images[0]);
  const origin = { x: meta.bounds.x, y: meta.bounds.y };
  const perPoint = meta.pixelsPerPoint;
  const pixels = await probe(path, [
    {
      name: "secret",
      ...inset(toPixels(suiteContext.secretBox, origin, perPoint), 3),
    },
    {
      name: "plain",
      ...inset(toPixels(suiteContext.plainBox, origin, perPoint), 3),
    },
  ]);
  check(
    "secure field pixels are the fill colour",
    fraction(pixels.regions[0], "fill") > 0.98,
    pixels.regions[0],
  );
  check(
    "the plain field still shows its text",
    fraction(pixels.regions[1], "fill") < 0.2 &&
      (pixels.regions[1]?.max[0] ?? 0) - (pixels.regions[1]?.min[0] ?? 0) > 80,
    pixels.regions[1],
  );
  measurements.windowScreenshotMs = shot.ms;
  measurements.windowScanMs = meta.redaction?.ms;
}
