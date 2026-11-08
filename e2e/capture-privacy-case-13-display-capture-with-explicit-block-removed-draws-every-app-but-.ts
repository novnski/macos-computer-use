import type { Json } from "./capture-privacy.js";
export async function scenario13(suiteContext: {
  displayId: number | undefined;
  windowBox: typeof import("./capture-privacy.js").windowBox;
  secretBox: typeof import("./capture-privacy.js").secretBox;
  writeTestDomain: typeof import("./capture-privacy.js").writeTestDomain;
  roles: typeof import("./capture-privacy.js").roles;
  call: typeof import("./capture-privacy.js").call;
  sleep: typeof import("./capture-privacy.js").sleep;
  check: typeof import("./capture-privacy.js").check;
  fixtureApps: typeof import("./capture-privacy.js").fixtureApps;
  fixturePrefix: typeof import("./capture-privacy.js").fixturePrefix;
  records: typeof import("./capture-privacy.js").records;
  saveImage: typeof import("./capture-privacy.js").saveImage;
  probe: typeof import("./capture-privacy.js").probe;
  inset: typeof import("./capture-privacy.js").inset;
  toPixels: typeof import("./capture-privacy.js").toPixels;
  fraction: typeof import("./capture-privacy.js").fraction;
}) {
  const {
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
  } = suiteContext;

  if (
    !suiteContext.displayId ||
    !suiteContext.windowBox ||
    !suiteContext.secretBox
  )
    return;
  await writeTestDomain([roles.sensitive.id], false);
  let rules: unknown;
  for (let attempt = 0; attempt < 10; attempt++) {
    rules = (await call("macos_consent")).data.settings?.enforced;
    if (rules === false) break;
    await sleep(300);
  }
  check("app rules are off", rules === false, rules);
  // The removed block reaches the engine's policy cache within about a second; a refusal is
  // certain and read-only, so asking again is not a replay.
  let denied = await call("macos_screenshot", { app: roles.denied.id });
  for (
    let attempt = 0;
    attempt < 12 && denied.error?.code === "consent_denied";
    attempt++
  ) {
    await sleep(250);
    denied = await call("macos_screenshot", { app: roles.denied.id });
  }
  check(
    "with rules off the finance fixture can be captured",
    denied.ok,
    denied.error,
  );
  const shot = await call("macos_screenshot", {
    displayId: suiteContext.displayId,
    apps: fixtureApps,
  });
  const meta = shot.meta;
  const windows = (meta.windows ?? []) as Json[];
  const bundles = new Set(windows.map((window) => window.bundleId));
  const foreign = windows.filter(
    (window) =>
      !String(window.bundleId).startsWith(fixturePrefix) &&
      window.bundleId !== roles.denied.id,
  );
  records.displayRulesOff = {
    windows,
    excluded: meta.excluded,
    appRules: meta.appRules,
    redactions: meta.redactions,
  };
  check(
    "only fixture windows were drawn (image saved only then)",
    shot.ok && foreign.length === 0,
    foreign,
  );
  check(
    "granted and denied fixtures drawn; never-capture fixture and the worker are not",
    meta.appRules === "off" &&
      bundles.has(roles.granted.id) &&
      bundles.has(roles.denied.id) &&
      !bundles.has(roles.sensitive.id) &&
      !bundles.has("dev.novnski.macos-computer-use.worker") &&
      meta.excluded?.neverCapture >= 1,
    {
      bundles: [...bundles],
      excluded: meta.excluded,
      appRules: meta.appRules,
    },
  );
  if (foreign.length > 0 || !shot.images[0]) return;
  const path = await saveImage("display-rules-off", shot.images[0]);
  const origin = { x: meta.bounds.x, y: meta.bounds.y };
  const perPoint = meta.pixelsPerPoint;
  const pixels = await probe(path, [
    {
      name: "secret",
      ...inset(toPixels(suiteContext.secretBox, origin, perPoint), 3),
    },
    {
      name: "granted-left",
      ...toPixels(
        {
          x: suiteContext.windowBox.x + 8,
          y: suiteContext.windowBox.y + 40,
          width: 20,
          height: suiteContext.windowBox.height - 60,
        },
        origin,
        perPoint,
      ),
    },
  ]);
  const named = (name: string) =>
    pixels.regions.find((row) => row.name === name);
  check(
    "the denied fixture's magenta window is drawn",
    (pixels.whole.counts.magenta ?? 0) > 1000,
    pixels.whole.counts,
  );
  check(
    "no pixel of the never-capture (blue) window",
    (pixels.whole.counts.blue ?? 0) < 20,
    pixels.whole.counts,
  );
  check(
    "the granted window is drawn",
    fraction(named("granted-left"), "green") > 0.9,
    named("granted-left"),
  );
  check(
    "the secure field is still filled",
    fraction(named("secret"), "fill") > 0.98,
    named("secret"),
  );
  await writeTestDomain([roles.sensitive.id], true);
}
