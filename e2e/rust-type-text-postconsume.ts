// Deterministic read-side failures after the one-use observation has been consumed.
import { existsSync } from "node:fs";
import type { FixtureState, Observation, ToolReply } from "./rust-type-text.js";

type Context = {
  check: (name: string, body: () => Promise<void>) => Promise<void>;
  command: (text: string) => Promise<FixtureState>;
  observe: () => Promise<Observation>;
  type: (
    observationId: string,
    text: string,
    options?: Record<string, unknown>,
  ) => Promise<ToolReply>;
  refusal: (reply: ToolReply, code: string) => Promise<void>;
  readState: () => Promise<FixtureState>;
  fixtureState: string;
};

function requireTrue(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}
async function eventually(
  readState: () => Promise<FixtureState>,
  predicate: (value: FixtureState) => boolean,
  label: string,
): Promise<FixtureState> {
  const deadline = Date.now() + 12_000;
  do {
    const value = await readState();
    if (predicate(value)) return value;
    await Bun.sleep(25);
  } while (Date.now() < deadline);
  throw new Error(label);
}

export async function runPostconsumeScenarios(h: Context) {
  const { check, command, observe, type, refusal, readState, fixtureState } = h;
  await check("postconsume_value_race_refuses_dispatch", async () => {
    await command("clear");
    await command("focus follow");
    const observation = await observe();
    await command("post-consume-value-race 4");
    const before = await readState();
    await refusal(
      await type(observation.observationId, "NoStaleWrite", {
        text_route: "accessibility",
      }),
      "type_text_outcome_unknown",
    );
    const after = await readState();
    requireTrue(
      after.valueRaceTriggers === before.valueRaceTriggers + 1 &&
        after.follow === "Race changed after consumption",
      "post-consume fixture mutation did not occur",
    );
    requireTrue(
      after.selectedTextSetterCalls === before.selectedTextSetterCalls,
      "text was written after post-consume value changed",
    );
    await refusal(
      await type(observation.observationId, "Replay"),
      "stale_observation",
    );
  });

  await check("postconsume_stalled_validation_is_bounded", async () => {
    await command("clear");
    await command("focus follow");
    const observation = await observe();
    await command("post-consume-value-stall 4 7000");
    const before = await readState();
    const started = performance.now();
    await refusal(
      await type(observation.observationId, "NoWriteOnSlowRead", {
        text_route: "accessibility",
      }),
      "type_text_outcome_unknown",
    );
    requireTrue(
      performance.now() - started < 6_000,
      "post-consume validation waited for the 7s getter",
    );
    requireTrue(
      existsSync(`${fixtureState}.post-consume-getter-stall-started`),
      "post-consume getter stall did not start",
    );
    await refusal(
      await type(observation.observationId, "Replay"),
      "stale_observation",
    );
    const after = await eventually(
      readState,
      (state) =>
        state.valueGetterStallFinishedCount ===
        before.valueGetterStallFinishedCount + 1,
      "stalled getter never finished",
    );
    requireTrue(
      after.selectedTextSetterCalls === before.selectedTextSetterCalls &&
        after.follow === "",
      "text was written after stalled validation returned",
    );
    const fresh = await observe();
    requireTrue(
      fresh.elements.find(
        (element) => element.description === "AppKit text view",
      )?.value === "",
      "fresh observation saw a late text write",
    );
    requireTrue(
      (await readState()).selectedTextSetterCalls ===
        before.selectedTextSetterCalls,
      "setter ran while observing after stalled validation",
    );
  });
}
