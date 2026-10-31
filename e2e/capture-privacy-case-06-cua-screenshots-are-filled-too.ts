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
  const cell = await call("js", {
    code: `let app = await cua.getApp(${JSON.stringify(roles.granted.id)}); const shot = await app.getScreenshot(); await nodeRepl.emitImage(shot);`,
    timeout_ms: 30000,
  });
  check(
    "cua getScreenshot succeeds",
    cell.ok && cell.images.length >= 1,
    cell.texts,
  );
  const image = cell.images[cell.images.length - 1];
  if (!image) return;
  const path = await saveImage("cua", image);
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
    "cua image: secure field is filled",
    fraction(pixels.regions[0], "fill") > 0.98,
    pixels.regions[0],
  );
}
