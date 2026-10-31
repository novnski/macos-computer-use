export async function scenario28(suiteContext: {
  observe: typeof import("./ax-actions.js").observe;
  ok: typeof import("./ax-actions.js").ok;
  app: typeof import("./ax-actions.js").app;
  refused: typeof import("./ax-actions.js").refused;
  state: typeof import("./ax-actions.js").state;
  ranAfter: (
    count: number,
    name: string,
  ) => Promise<{ name: string; active: boolean; keyWindow: boolean }[]>;
}) {
  const { observe, ok, app, refused, state, ranAfter } = suiteContext;

  const o = await observe();
  const windowId = (o as unknown as { windows: { windowId: number }[] })
    .windows[0].windowId;
  await ok("macos_window", { app: app(), operation: "raise", windowId });
  const error = await refused(
    "macos_menu",
    { action: "invoke", app: app(), path: ["Actions", "Delegate Command"] },
    "observation_required",
  );
  await observe();
  const count = (await state()).invocations.length;
  await ok("macos_menu", {
    action: "invoke",
    app: app(),
    path: ["Actions", "Delegate Command"],
  });
  await ranAfter(count, "delegate");
  return error;
}
