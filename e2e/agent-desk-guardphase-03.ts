export async function guardphase3(suiteContext: {
  note: typeof import("./agent-desk.js").note;
  call: typeof import("./agent-desk.js").call;
  guardStatus: typeof import("./agent-desk.js").guardStatus;
  check: typeof import("./agent-desk.js").check;
}) {
  const { note, call, guardStatus, check } = suiteContext;

  note(
    "Space switch revert",
    "skip",
    "not automated: needs a full-screen Space owned by a user stand-in app",
  );
  await call("turn_ended");
  const off = await guardStatus();
  check(
    "focus guard turns off when the session ends",
    off.active === false && off.sessions === 0,
    off,
  );
}
