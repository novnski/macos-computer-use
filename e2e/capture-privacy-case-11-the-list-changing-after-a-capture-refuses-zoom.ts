import type { Result } from "./capture-privacy.js";
export async function scenario11(suiteContext: {
  secretBox: typeof import("./capture-privacy.js").secretBox;
  call: typeof import("./capture-privacy.js").call;
  roles: typeof import("./capture-privacy.js").roles;
  check: typeof import("./capture-privacy.js").check;
  writeTestDomain: typeof import("./capture-privacy.js").writeTestDomain;
  sleep: typeof import("./capture-privacy.js").sleep;
}) {
  const { call, roles, check, writeTestDomain, sleep } = suiteContext;

  if (!suiteContext.secretBox) return;
  const shot = await call("macos_screenshot", { app: roles.granted.id });
  check("granted screenshot before the change", shot.ok, shot.error);
  await writeTestDomain([roles.sensitive.id, roles.granted.id], true);
  let zoom: Result | undefined;
  for (let attempt = 0; attempt < 10; attempt++) {
    zoom = await call("macos_zoom", { region: suiteContext.secretBox });
    if (!zoom.ok) break;
    await sleep(300);
  }
  check(
    "zoom of an app added to the list: capture_excluded",
    !zoom?.ok && zoom?.error?.code === "capture_excluded",
    zoom?.error ?? zoom?.meta,
  );
  await writeTestDomain([roles.sensitive.id], true);
  let back: Result | undefined;
  for (let attempt = 0; attempt < 10; attempt++) {
    back = await call("macos_screenshot", { app: roles.granted.id });
    if (back.ok) break;
    await sleep(300);
  }
  check("captures resume once the user removes it", !!back?.ok, back?.error);
}
