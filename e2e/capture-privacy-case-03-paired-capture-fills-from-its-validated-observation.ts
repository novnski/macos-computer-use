export async function scenario3(suiteContext: {
  call: typeof import("./capture-privacy.js").call;
  roles: typeof import("./capture-privacy.js").roles;
  check: typeof import("./capture-privacy.js").check;
  secretBox: typeof import("./capture-privacy.js").secretBox;
  saveImage: typeof import("./capture-privacy.js").saveImage;
  probe: typeof import("./capture-privacy.js").probe;
  inset: typeof import("./capture-privacy.js").inset;
  toPixels: typeof import("./capture-privacy.js").toPixels;
  fraction: typeof import("./capture-privacy.js").fraction;
}) {
  const { call, roles, check, saveImage, probe, inset, toPixels, fraction } =
    suiteContext;

  const paired = await call("macos_observe", {
    app: roles.granted.id,
    includeScreenshot: true,
    format: "json",
  });
  check("paired capture succeeds", paired.ok, paired.error);
  const shot = paired.data.screenshot;
  // The Rust engine fills paired captures from the same complete secure-field scans before and
  // after the pixels as every other capture (not from the observation's element frames).
  check(
    "paired capture reports redactions 1 from a complete scan",
    shot?.redactions === 1 &&
      shot?.redaction?.source === "scan" &&
      shot?.redaction?.complete === true,
    shot && { redactions: shot.redactions, redaction: shot.redaction },
  );
  if (!paired.images[0] || !suiteContext.secretBox) return;
  const path = await saveImage("paired", paired.images[0]);
  const pixels = await probe(path, [
    {
      name: "secret",
      ...inset(
        toPixels(
          suiteContext.secretBox,
          { x: shot.bounds.x, y: shot.bounds.y },
          shot.pixelsPerPoint,
        ),
        3,
      ),
    },
  ]);
  check(
    "paired image: secure field is filled",
    fraction(pixels.regions[0], "fill") > 0.98,
    pixels.regions[0],
  );
}
