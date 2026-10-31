export async function scenario8(suiteContext: {
  call: typeof import("./capture-privacy.js").call;
  roles: typeof import("./capture-privacy.js").roles;
  check: typeof import("./capture-privacy.js").check;
}) {
  const { call, roles, check } = suiteContext;

  const denied = await call("macos_screenshot", { app: roles.denied.id });
  check(
    "blocked fixture screenshot: consent_denied / blocked_by_user",
    !denied.ok &&
      denied.error?.code === "consent_denied" &&
      denied.error?.details?.reason === "blocked_by_user",
    denied.error,
  );
}
