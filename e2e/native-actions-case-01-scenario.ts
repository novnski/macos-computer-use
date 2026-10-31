import assert from "node:assert/strict";
export async function scenario1(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  field: string;
  until: typeof import("./native-actions.js").until;
  state: typeof import("./native-actions.js").state;
  observe: typeof import("./native-actions.js").observe;
  call: typeof import("./native-actions.js").call;
  probeText: typeof import("./native-actions.js").probeText;
  route: string;
  protect: boolean;
  fieldValue: typeof import("./native-actions.js").fieldValue;
  classify: typeof import("./native-actions.js").classify;
  domainState: typeof import("./native-actions.js").domainState;
  userPrior: Record<string, unknown>;
  substitutionTable: typeof import("./native-actions.js").substitutionTable;
  journals: typeof import("./native-actions.js").journals;
}) {
  const {
    fixtureCommand,
    field,
    until,
    state,
    observe,
    call,
    probeText,
    route,
    protect,
    fieldValue,
    classify,
    domainState,
    userPrior,
    substitutionTable,
    journals,
  } = suiteContext;

  await fixtureCommand("clear");
  await fixtureCommand(`focus ${field}`);
  // The page clears and focuses by script after the command: wait for the page.
  if (field.startsWith("web-"))
    await until(
      state,
      (s) =>
        field === "web-ta"
          ? s.web.focused === "ta" && s.web.ta === ""
          : s.web.focused === "ce" && (s.web.ce ?? "") === "",
      "web field cleared and focused",
    );
  const o = await observe();
  const reply = await call("macos_type_text", {
    observationId: o.observationId,
    text: probeText,
    textRoute: route,
    disableSubstitutions: protect,
  });
  await Bun.sleep(700);
  const s = await state();
  const value = fieldValue(s, field);
  const found = classify(value);
  const changed = value !== probeText;
  const after = domainState();
  const context = s.events.find((event) => event.kind === "insert_context");
  const row = {
    field,
    route,
    disableSubstitutions: protect,
    ok: reply.ok,
    error: reply.error?.code,
    value,
    ...(field.startsWith("web-") ? { web: s.web } : {}),
    ...found,
    typing: reply.data?.typing ?? reply.error?.details?.typing,
    difference: reply.error?.details?.difference,
    appSawDuringInsert: context && {
      viewFlags: context.viewFlags,
      freshViewFlags: context.freshViewFlags,
      spellChecker: context.spellChecker,
    },
    suspension:
      reply.data?.substitutions ?? reply.error?.details?.substitutions,
    restoredExactly: JSON.stringify(after) === JSON.stringify(userPrior),
  };
  substitutionTable.push(row);
  // The domain is back exactly as the user had it after every call.
  assert.deepEqual(after, userPrior);
  assert.equal(journals().length, 0, "journal left behind");
  if (!protect) return row;
  // With disableSubstitutions the tool never claims text it did not produce.
  if (reply.ok) assert.equal(value, probeText, JSON.stringify(row));
  else if (value === undefined || value === "")
    assert.ok(reply.error, JSON.stringify(row));
  else if (changed) assert.equal(reply.error?.code, "substitutions_applied");
  return row;
}
