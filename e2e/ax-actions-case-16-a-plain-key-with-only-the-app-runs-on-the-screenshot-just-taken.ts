import assert from "node:assert/strict";
export async function scenario16(suiteContext: {
  fixtureCommand: typeof import("./ax-actions.js").fixtureCommand;
  observe: typeof import("./ax-actions.js").observe;
  call: typeof import("./ax-actions.js").call;
  app: typeof import("./ax-actions.js").app;
  ok: typeof import("./ax-actions.js").ok;
  until: typeof import("./ax-actions.js").until;
  state: typeof import("./ax-actions.js").state;
}) {
  const { fixtureCommand, observe, call, app, ok, until, state } = suiteContext;

  await fixtureCommand("field ");
  const o = await observe();
  const windowId = (o as unknown as { windows: { windowId: number }[] })
    .windows[0].windowId;
  const shot = await call("macos_screenshot", { app: app(), windowId });
  const text = (
    (shot.data?.content as { type: string; text?: string }[] | undefined) ?? []
  ).find((item) => item.type === "text")?.text;
  const captureId = (
    shot.data?.captureId ? shot.data : JSON.parse(text ?? "{}")
  ).captureId as string;
  const data = await ok("macos_press_key", { app: app(), key: "x" });
  assert.equal(data.usedObservation, captureId, JSON.stringify(data));
  const after = await until(state, (value) => value.field === "x", "x typed");
  return { usedObservation: data.usedObservation, field: after.field };
}
