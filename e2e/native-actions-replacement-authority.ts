import assert from "node:assert/strict";

// A replacement refusal may expose a bounded prior preview only to its observation owner.
// Foreign/stale attempts must not disclose it or consume the owner's authority.
export async function replacementAuthority(context: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  observe: typeof import("./native-actions.js").observe;
  call: typeof import("./native-actions.js").call;
  state: typeof import("./native-actions.js").state;
  connectIndependent: typeof import("./native-actions.js").connectIndependent;
}) {
  const { fixtureCommand, observe, call, state, connectIndependent } = context;
  await fixtureCommand("clear");
  await fixtureCommand("focus prefilled");
  const prior = (await state()).prefilled;
  assert.equal(prior, "Keep this text");
  const stale = await observe();
  const current = await observe();
  const args = {
    observationId: current.observationId,
    text: "New",
    mode: "replace",
  };
  const foreign = await connectIndependent();
  try {
    const result = await foreign.callTool({
      name: "macos_type_text",
      arguments: args,
    });
    const reply = result.structuredContent as {
      ok?: boolean;
      error?: { code?: string };
    };
    assert.equal(reply?.ok, false);
    assert.equal(reply.error?.code, "stale_observation");
    assert.equal(
      JSON.stringify(result).includes(prior),
      false,
      "foreign response hides prior text",
    );
  } finally {
    await foreign.close();
  }
  const owner = await call("macos_type_text", args);
  assert.equal(owner.ok, false);
  assert.equal(
    owner.error?.code,
    "would_replace_content",
    `owner refused with ${owner.error?.code}; input holder: ${JSON.stringify(
      owner.error?.code === "action_busy" ? owner.error.details : null,
    )}`,
  );
  assert.equal(owner.error?.details?.previousText, prior);
  const expired = await call("macos_type_text", {
    ...args,
    observationId: stale.observationId,
  });
  assert.equal(expired.ok, false);
  assert.equal(expired.error?.code, "stale_observation");
  assert.equal(
    JSON.stringify(expired).includes(prior),
    false,
    "stale response hides prior text",
  );
  assert.equal(
    (await state()).prefilled,
    prior,
    "all three refusals leave the fixture unchanged",
  );
  return {
    foreign: "stale_observation",
    owner: "would_replace_content",
    stale: "stale_observation",
  };
}
