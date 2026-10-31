export async function scenario4(suiteContext: {
  secretBox: typeof import("./capture-privacy.js").secretBox;
  plainBox: typeof import("./capture-privacy.js").plainBox;
  call: typeof import("./capture-privacy.js").call;
  inset: typeof import("./capture-privacy.js").inset;
  check: typeof import("./capture-privacy.js").check;
  saveImage: typeof import("./capture-privacy.js").saveImage;
  probe: typeof import("./capture-privacy.js").probe;
  toPixels: typeof import("./capture-privacy.js").toPixels;
  fraction: typeof import("./capture-privacy.js").fraction;
}) {
  const { call, inset, check, saveImage, probe, toPixels, fraction } =
    suiteContext;

  if (!suiteContext.secretBox || !suiteContext.plainBox) return;
  const zoom = await call("macos_zoom", {
    region: inset(suiteContext.secretBox, -6),
  });
  check("zoom succeeds", zoom.ok && zoom.images.length === 1, zoom.error);
  check(
    "zoom reports the field",
    zoom.meta.redactions === 1,
    zoom.meta.redactions,
  );
  if (zoom.images[0]) {
    const path = await saveImage("zoom-secret", zoom.images[0]);
    const perPoint = zoom.meta.pixelsPerPoint;
    const pixels = await probe(path, [
      {
        name: "inner",
        ...inset(
          toPixels(suiteContext.secretBox, zoom.meta.region, perPoint),
          4,
        ),
      },
    ]);
    check(
      "zoomed pixels are the fill, never the field",
      fraction(pixels.regions[0], "fill") > 0.98,
      pixels.regions[0],
    );
  }
  const other = await call("macos_zoom", { region: suiteContext.plainBox });
  check(
    "zoom elsewhere reports no redaction",
    other.ok && other.meta.redactions === 0,
    other.meta.redactions,
  );
}
