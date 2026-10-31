export async function scenario21(suiteContext: {
  observe: typeof import("./ax-actions.js").observe;
  state: typeof import("./ax-actions.js").state;
  refused: typeof import("./ax-actions.js").refused;
  app: typeof import("./ax-actions.js").app;
  ok: typeof import("./ax-actions.js").ok;
  ranAfter: (
    count: number,
    name: string,
  ) => Promise<{ name: string; active: boolean; keyWindow: boolean }[]>;
}) {
  const { observe, state, refused, app, ok, ranAfter } = suiteContext;

  await observe();
  const count = (await state()).invocations.length;
  const error = await refused(
    "macos_menu",
    { action: "invoke", app: app(), path: ["Actions", "No Such Command"] },
    "menu_item_not_found",
  );
  await ok("macos_menu", {
    action: "invoke",
    app: app(),
    path: ["Actions", "Delegate Command"],
  });
  await ranAfter(count, "delegate");
  return error;
}
