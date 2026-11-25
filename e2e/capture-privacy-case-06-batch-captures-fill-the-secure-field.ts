export async function scenario6(suiteContext: {
  secretBox: typeof import("./capture-privacy.js").secretBox;
  windowBox: typeof import("./capture-privacy.js").windowBox;
  call: typeof import("./capture-privacy.js").call;
  roles: typeof import("./capture-privacy.js").roles;
  check: typeof import("./capture-privacy.js").check;
  saveImage: typeof import("./capture-privacy.js").saveImage;
  probe: typeof import("./capture-privacy.js").probe;
  inset: typeof import("./capture-privacy.js").inset;
  toPixels: typeof import("./capture-privacy.js").toPixels;
  fraction: typeof import("./capture-privacy.js").fraction;
}) {
  const { call, roles, check, saveImage, probe, inset, toPixels, fraction } =
    suiteContext;

  if (!suiteContext.secretBox || !suiteContext.windowBox) return;
  const app = roles.granted.id;
  const look = await call("macos_observe", { app, format: "json" });
  check(
    "batch has a fresh fixture observation",
    look.ok && !!look.data.observationId,
    look.error,
  );
  if (!look.ok || !look.data.observationId) return;
  const batch = await call("macos_batch", {
    app,
    observationId: look.data.observationId,
    steps: [{ type: "capture" }],
    finalCapture: true,
  });
  check(
    "batch returns the step and final images",
    batch.ok && batch.images.length === 2,
    { error: batch.error, images: batch.images.length },
  );
  if (batch.images.length !== 2) return;
  for (const [index, image] of batch.images.entries()) {
    const label = index === 0 ? "batch-step" : "batch-final";
    const path = await saveImage(label, image);
    const size = await probe(path, []);
    const perPoint = size.width / suiteContext.windowBox.width;
    const pixels = await probe(path, [
      {
        name: "secret",
        ...inset(
          toPixels(suiteContext.secretBox, suiteContext.windowBox, perPoint),
          3,
        ),
      },
    ]);
    check(
      `${label} image fills the secure field`,
      fraction(pixels.regions[0], "fill") > 0.98,
      pixels.regions[0],
    );
  }
}
