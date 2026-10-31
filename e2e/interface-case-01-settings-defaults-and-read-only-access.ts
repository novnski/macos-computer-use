export async function scenario1(suiteContext: {
  call: typeof import("./interface.js").call;
  feedback: typeof import("./interface.js").feedback;
  records: typeof import("./interface.js").records;
  check: typeof import("./interface.js").check;
  native: typeof import("./interface.js").native;
}) {
  const { call, feedback, records, check, native } = suiteContext;

  await call("macos_permissions");
  const state = await feedback();
  records.defaults = state.settings;
  check(
    "settings live in the test domain",
    String(state.settings.domain).endsWith(".e2e"),
    state.settings.domain,
  );
  check(
    "defaults: icon only while active, sounds off, shadow on, no blocks",
    state.settings.menuBarAlways === false &&
      state.settings.soundsEnabled === false &&
      state.settings.windowShadow === true &&
      (state.settings.blockedApps as unknown[]).length === 0 &&
      (state.settings.blockedSites as unknown[]).length === 0,
    state.settings,
  );
  check("status item hidden while idle", state.statusItemVisible === false);
  const write = await native
    .request("activity", { operation: "set_settings", menuBarAlways: true })
    .then(
      () => ({ ok: true }),
      (error: Error) => ({ ok: false, error: String(error) }),
    );
  check("no worker method writes settings", !write.ok, write);
  check(
    "settings unchanged after the attempt",
    (await feedback()).settings.menuBarAlways === false,
  );
}
