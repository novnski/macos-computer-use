import assert from "node:assert/strict";
export async function scenario43(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  app: typeof import("./native-actions.js").app;
  probeText: typeof import("./native-actions.js").probeText;
  client: typeof import("./native-actions.js").client;
}) {
  const { fixtureCommand, app, probeText, client } = suiteContext;

  await fixtureCommand("clear");
  await fixtureCommand("focus follow");
  const code = `
      var na = await cua.getApp(${JSON.stringify(app())});
      var typed = await na.typeText(${JSON.stringify(probeText)}, {disableSubstitutions: true});
      var guarded; try { await na.typeText("x", {mode: "replace"}); } catch (e) { guarded = String(e); }
      var hover; try { await na.hover([30, 300], {durationMs: 100}); } catch (e) { hover = String(e); }
      nodeRepl.write(JSON.stringify({typed, guarded, hover}));
    `;
  const result = await client.callTool({ name: "js", arguments: { code } });
  const text = (result.content as { type: string; text?: string }[])
    .map((item) => item.text ?? "")
    .join("\n");
  assert.equal(result.isError ?? false, false, text);
  assert.ok(text.includes("would_replace_content"), text);
  assert.ok(text.includes("hover_requires_foreground"), text);
  return text.slice(-1500);
}
