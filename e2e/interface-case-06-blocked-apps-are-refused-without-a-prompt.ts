export async function scenario6(suiteContext: {
  fixtureState: typeof import("./interface.js").fixtureState;
  writeSettings: typeof import("./interface.js").writeSettings;
  roles: typeof import("./interface.js").roles;
  call: typeof import("./interface.js").call;
  records: typeof import("./interface.js").records;
  check: typeof import("./interface.js").check;
}) {
  const { fixtureState, writeSettings, roles, call, records, check } =
    suiteContext;

  const before = await fixtureState("blocked");
  await writeSettings({
    blockedApps: [{ key: roles.blocked.id, name: roles.blocked.name }],
  });
  const started = Date.now();
  const refused = await call("macos_observe", { app: roles.blocked.id });
  const elapsed = Date.now() - started;
  records.blockedRefusal = { error: refused.error, elapsed };
  check(
    "blocked app: consent_denied / blocked_by_user",
    !refused.ok &&
      refused.error?.code === "consent_denied" &&
      refused.error?.details?.reason === "blocked_by_user",
    refused.error,
  );
  check(
    "refusal returns at once (no prompt to wait on)",
    elapsed < 3000,
    elapsed,
  );
  const listed = await call("macos_list_apps");
  check(
    "app lists still include the blocked app",
    JSON.stringify(listed.data).includes(roles.blocked.id) ||
      JSON.stringify(listed.data).includes(roles.blocked.name),
  );
  check(
    "nothing reached the blocked app",
    (await fixtureState("blocked")).presses === before.presses,
  );
  const other = await call("macos_observe", { app: roles.target.id });
  check("other apps keep working", other.ok, other.error);
  await writeSettings({ blockedApps: [], blockFinance: true });
  const finance = await call("macos_observe", { app: roles.finance.id });
  check(
    "finance category blocked when chosen",
    !finance.ok && finance.error?.details?.reason === "blocked_by_user",
    finance.error,
  );
  await writeSettings({ blockFinance: false });
  const allowed = await call("macos_observe", { app: roles.blocked.id });
  check("unblocked app works again", allowed.ok, allowed.error);
}
