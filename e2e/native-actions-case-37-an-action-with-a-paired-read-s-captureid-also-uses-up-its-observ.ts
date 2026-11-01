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

export async function scenario37(context: AliasContext) {
  const captured = await pair(context);
  const since = await marker(context);
  const selected = await guarded(context, "AX screen-point action", () =>
    context.call("macos_click", screenClick(captured)),
  );
  await dispatched(context, selected, "selected alias action");
  await effects(context, since, 1, "AX screen-point action");
  await refusal(
    context,
    "AX consumed capture alias",
    () => context.call("macos_click", pixelClick(captured)),
    "stale_observation",
  );
  await refusal(
    context,
    "AX consumed itself",
    () => context.call("macos_click", screenClick(captured)),
    "stale_observation",
  );
  await effects(context, since, 1, "AX family after consumption");
  return { distinctIds: true, fixtureEffects: 1 };
}
