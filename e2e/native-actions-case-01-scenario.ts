import assert from "node:assert/strict";
export async function scenario1(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  field: string;
  until: typeof import("./native-actions.js").until;
  state: typeof import("./native-actions.js").state;
  observe: typeof import("./native-actions.js").observe;
  call: typeof import("./native-actions.js").call;
  probeText: string;
  route: string;
  protect: boolean;
  requireDifference?: boolean;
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
    requireDifference,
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
  if (requireDifference) {
    assert.equal(reply.ok, false, "the fixture must produce a real mismatch");
    assert.equal(reply.error?.code, "substitutions_applied");
    assert.ok(typeof value === "string" && value !== probeText);
  }
  // With disableSubstitutions the tool never claims text it did not produce.
  if (reply.ok) assert.equal(value, probeText, JSON.stringify(row));
  else if (value === undefined || value === "")
    assert.ok(reply.error, JSON.stringify(row));
  else if (changed) {
    assert.equal(reply.error?.code, "substitutions_applied");
    assert.equal(reply.error?.details?.outcome, "unknown");
    assert.equal(reply.error?.details?.replay, false);
    assert.equal(reply.error?.details?.dispatched, true);
    const difference = reply.error?.details?.difference as
      | {
          offset: number;
          expected: string;
          actual: string;
          expectedLength: number;
          actualLength: number;
        }
      | undefined;
    assert.ok(
      difference,
      "a changed non-secure field supplies a bounded difference",
    );
    assert.ok(
      typeof value === "string",
      "fixture exposes its non-secure value",
    );
    const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
    const graphemes = (text: string) =>
      Array.from(segmenter.segment(text), (part) => part.segment);
    const expected = graphemes(probeText);
    const actual = graphemes(value);
    const expectedPart = graphemes(difference.expected);
    const actualPart = graphemes(difference.actual);
    assert.ok(
      Number.isSafeInteger(difference.offset) && difference.offset >= 0,
    );
    assert.ok(expectedPart.length <= 200 && actualPart.length <= 200);
    assert.equal(difference.expectedLength, expected.length);
    assert.equal(difference.actualLength, actual.length);
    const canonical = (parts: string[]) =>
      parts.map((part) => part.normalize("NFC"));
    assert.deepEqual(
      canonical(expected.slice(0, difference.offset)),
      canonical(actual.slice(0, difference.offset)),
    );
    assert.deepEqual(
      expected.slice(
        difference.offset,
        difference.offset + expectedPart.length,
      ),
      expectedPart,
    );
    assert.deepEqual(
      actual.slice(difference.offset, difference.offset + actualPart.length),
      actualPart,
    );
    assert.deepEqual(
      canonical(expected.slice(difference.offset + expectedPart.length)),
      canonical(actual.slice(difference.offset + actualPart.length)),
    );
  }
  return row;
}
