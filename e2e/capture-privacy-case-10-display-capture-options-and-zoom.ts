export async function scenario10(suiteContext: {
  displayId: number | undefined;
  secretBox: typeof import("./capture-privacy.js").secretBox;
  call: typeof import("./capture-privacy.js").call;
  fixtureApps: typeof import("./capture-privacy.js").fixtureApps;
  check: typeof import("./capture-privacy.js").check;
  inset: typeof import("./capture-privacy.js").inset;
  saveImage: typeof import("./capture-privacy.js").saveImage;
  probe: typeof import("./capture-privacy.js").probe;
  toPixels: typeof import("./capture-privacy.js").toPixels;
  fraction: typeof import("./capture-privacy.js").fraction;
  windowId: typeof import("./capture-privacy.js").windowId;
  roles: typeof import("./capture-privacy.js").roles;
}) {
  const {
    call,
    fixtureApps,
    check,
    inset,
    saveImage,
    probe,
    toPixels,
    fraction,
    roles,
  } = suiteContext;

  if (!suiteContext.displayId || !suiteContext.secretBox) return;
  const jpeg = await call("macos_screenshot", {
    displayId: suiteContext.displayId,
    apps: fixtureApps,
    format: "jpeg",
    maxLongEdge: 900,
  });
  check(
    "jpeg and maxLongEdge apply",
    jpeg.ok &&
      jpeg.images[0]?.mimeType === "image/jpeg" &&
      Math.max(jpeg.meta.pixelWidth, jpeg.meta.pixelHeight) <= 900,
    {
      mimeType: jpeg.images[0]?.mimeType,
      w: jpeg.meta.pixelWidth,
      h: jpeg.meta.pixelHeight,
    },
  );
  const zoom = await call("macos_zoom", {
    region: inset(suiteContext.secretBox, -6),
  });
  check(
    "zoom on a display capture finds the filled field",
    zoom.ok &&
      zoom.meta.redactions === 1 &&
      zoom.meta.displayId === suiteContext.displayId,
    {
      redactions: zoom.meta.redactions,
      displayId: zoom.meta.displayId,
      error: zoom.error,
    },
  );
  if (zoom.images[0]) {
    const path = await saveImage("display-zoom", zoom.images[0]);
    const pixels = await probe(path, [
      {
        name: "inner",
        ...inset(
          toPixels(
            suiteContext.secretBox,
            zoom.meta.region,
            zoom.meta.pixelsPerPoint,
          ),
          4,
        ),
      },
    ]);
    check(
      "display zoom pixels are the fill",
      fraction(pixels.regions[0], "fill") > 0.98,
      pixels.regions[0],
    );
  }
  const mismatch = await call("macos_zoom", {
    region: suiteContext.secretBox,
    windowId: suiteContext.windowId ?? 1,
  });
  check(
    "zoom naming a window after a display capture: capture_mismatch",
    !mismatch.ok && mismatch.error?.code === "capture_mismatch",
    mismatch.error,
  );
  const both = await call("macos_screenshot", {
    app: roles.granted.id,
    displayId: suiteContext.displayId,
  });
  check("app and displayId together are refused", !both.ok, both.error);
  const unknown = await call("macos_screenshot", { displayId: 987654 });
  check(
    "an unknown display: display_not_found",
    !unknown.ok && unknown.error?.code === "display_not_found",
    unknown.error,
  );
}
