import assert from "node:assert/strict";
import type { Reply } from "./native-actions.js";
export async function scenario35(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  until: typeof import("./native-actions.js").until;
  state: typeof import("./native-actions.js").state;
  observe: typeof import("./native-actions.js").observe;
  find: typeof import("./native-actions.js").find;
  client: typeof import("./native-actions.js").client;
}) {
  const { fixtureCommand, until, state, observe, find, client } = suiteContext;

  await fixtureCommand("form");
  await until(
    () => state(),
    (value) => value.formWindow === true,
    "form",
  );
  try {
    const o = await observe();
    const open = find(o, "Open Details", "AXButton");
    const raw = await client.callTool({
      name: "macos_click",
      arguments: {
        observationId: o.observationId,
        elementId: open.elementId,
        includeScreenshot: true,
      },
    });
    const reply = raw.structuredContent as Reply;
    assert.equal(reply.ok, true, JSON.stringify(reply.error));
    const listed = (reply.data?.elements as string[] | undefined) ?? [];
    assert.ok(
      listed.some((line) => line.includes("Details OK")),
      listed.join("\n"),
    );
    assert.ok(
      Number(reply.data?.elementsTotal) > listed.length,
      JSON.stringify(reply.data),
    );
    assert.match(String(reply.data?.message), /observe for the rest/);
    return {
      shown: reply.data?.elementsShown,
      total: reply.data?.elementsTotal,
    };
  } finally {
    await fixtureCommand("closeform");
  }
}
