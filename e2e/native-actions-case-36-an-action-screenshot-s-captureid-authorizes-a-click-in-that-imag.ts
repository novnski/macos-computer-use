import type { Reply } from "./native-actions.js";
import {
  type AliasContext,
  dispatched,
  effects,
  guarded,
  marker,
  pair,
  pixelClick,
  refusal,
  screenClick,
} from "./native-actions-capture-alias-support.js";

export async function scenario36(context: AliasContext) {
  const captured = await pair(context);
  const since = await marker(context);
  const failures: string[] = [];
  for (const [label, name, args, expected] of [
    [
      "capture as element",
      "macos_click",
      { observationId: captured.captureId, elementId: captured.elementId },
      undefined,
    ],
    [
      "capture as focused target",
      "macos_click",
      { observationId: captured.captureId, target: "focused" },
      undefined,
    ],
    [
      "capture as batch",
      "macos_batch",
      {
        app: context.app(),
        observationId: captured.captureId,
        steps: [{ type: "click", ...captured.pixel }],
      },
      "invalid_batch",
    ],
  ] as const) {
    failures.push(
      await refusal(context, label, () => context.call(name, args), expected),
    );
    await effects(context, since, 0, label);
  }
  const foreign = await context.connectIndependent();
  try {
    for (const [label, args] of [
      ["foreign capture", pixelClick(captured)],
      ["foreign AX", screenClick(captured)],
    ] as const) {
      failures.push(
        await refusal(
          context,
          label,
          async () => {
            const result = await foreign.callTool({
              name: "macos_click",
              arguments: args,
            });
            return result.structuredContent as Reply;
          },
          "stale_observation",
        ),
      );
      await effects(context, since, 0, label);
    }
  } finally {
    await foreign.close();
  }
  const selected = await guarded(context, "capture pixel action", () =>
    context.call("macos_click", pixelClick(captured)),
  );
  await dispatched(context, selected, "selected alias action");
  await effects(context, since, 1, "capture pixel action");
  await refusal(
    context,
    "capture consumed AX alias",
    () => context.call("macos_click", screenClick(captured)),
    "stale_observation",
  );
  await refusal(
    context,
    "capture consumed itself",
    () => context.call("macos_click", pixelClick(captured)),
    "stale_observation",
  );
  await effects(context, since, 1, "capture family after consumption");
  return { distinctIds: true, refusals: failures, fixtureEffects: 1 };
}
