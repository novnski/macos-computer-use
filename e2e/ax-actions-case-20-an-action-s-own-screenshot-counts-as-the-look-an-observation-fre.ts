import assert from "node:assert/strict";
export async function scenario20(suiteContext: {
  clickFieldByCapture: (
    extra?: Record<string, unknown>,
    right?: number,
  ) => Promise<Record<string, unknown>>;
  state: typeof import("./ax-actions.js").state;
  ok: typeof import("./ax-actions.js").ok;
  app: typeof import("./ax-actions.js").app;
  ranAfter: (
    count: number,
    name: string,
  ) => Promise<{ name: string; active: boolean; keyWindow: boolean }[]>;
}) {
  const { clickFieldByCapture, state, ok, app, ranAfter } = suiteContext;

  // On the blank area: without its screenshot this click would leave a look gate.
  const data = await clickFieldByCapture({ includeScreenshot: true }, 450);
  assert.equal(String(data.observationId).length, 36, JSON.stringify(data));
  const count = (await state()).invocations.length;
  await ok("macos_menu", {
    action: "invoke",
    app: app(),
    path: ["Actions", "Delegate Command"],
  });
  await ranAfter(count, "delegate");
  return { screenshot: data.screenshot };
}
