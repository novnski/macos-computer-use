import { proveCaptureChange } from "./ax-actions-capture-proof.js";
export async function scenario18(suiteContext: {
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

  const { click, evidence } = await proveCaptureChange({
    clickFieldByCapture,
    state,
  });
  const count = (await state()).invocations.length;
  await ok("macos_menu", {
    action: "invoke",
    app: app(),
    path: ["Actions", "Delegate Command"],
  });
  await ranAfter(count, "delegate");
  return { effect: click.effect, evidence };
}
