import assert from "node:assert/strict";
import type { Reply } from "./native-actions.js";
export async function scenario38(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  until: typeof import("./native-actions.js").until;
  state: typeof import("./native-actions.js").state;
  observe: typeof import("./native-actions.js").observe;
  find: typeof import("./native-actions.js").find;
  client: typeof import("./native-actions.js").client;
}) {
  const { fixtureCommand, until, state, observe, find, client } = suiteContext;

  await fixtureCommand("replacer");
  await until(
    () => state(),
    (value) => value.replacer === true,
    "replacer",
  );
  try {
    const o = await observe();
    const install = find(o, "Install", "AXButton");
    const raw = await client.callTool({
      name: "macos_click",
      arguments: {
        observationId: o.observationId,
        elementId: install.elementId,
        includeScreenshot: true,
      },
    });
    const reply = raw.structuredContent as Reply;
    assert.equal(reply.ok, true, JSON.stringify(reply.error));
    assert.equal((await state()).replaced, true);
    const shot = reply.data?.screenshot as { error?: unknown } | undefined;
    assert.equal(shot?.error, undefined, JSON.stringify(shot?.error));
    assert.equal(
      String(reply.data?.observationId).length,
      36,
      JSON.stringify(reply.data),
    );
    return { observationId: reply.data?.observationId };
  } finally {
    await fixtureCommand("closereplacer");
  }
}
