import assert from "node:assert/strict";
import { until } from "./native-actions-support.js";

export async function scenario43(
  context: Pick<
    typeof import("./native-actions.js"),
    | "fixtureCommand"
    | "observe"
    | "ok"
    | "refused"
    | "probeText"
    | "center"
    | "find"
    | "state"
  >,
) {
  const {
    fixtureCommand,
    observe,
    ok,
    refused,
    probeText,
    center,
    find,
    state,
  } = context;
  await fixtureCommand("clear");
  await fixtureCommand("focus follow");
  const typed = await ok("macos_type_text", {
    observationId: (await observe()).observationId,
    text: probeText,
    disableSubstitutions: true,
  });
  await until(
    state,
    (value) => value.follow === probeText,
    "fixture read back protected text",
  );
  const replacement = await refused(
    "macos_type_text",
    {
      observationId: (await observe()).observationId,
      text: "x",
      mode: "replace",
    },
    "would_replace_content",
  );
  assert.equal(replacement?.details?.previousText, probeText);
  const observed = await observe();
  const point = center(find(observed, "Tool tip button"));
  const hover = await refused(
    "macos_move",
    { observationId: observed.observationId, ...point, durationMs: 100 },
    "hover_requires_foreground",
  );
  assert.equal((await state()).follow, probeText);
  return {
    typing: typed.typing,
    replacement: replacement?.code,
    hover: hover?.code,
  };
}
