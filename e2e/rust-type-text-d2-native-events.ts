// Physical-key proof: exact UTF-16 event partition and no replay after dispatched cancellation.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { assertUserFocusKept, type FrontmostApp } from "./focus-guard.js";
import {
  element,
  eventually,
  type Observation,
  requireRefusal,
  requireSuccess,
  requireTrue,
  type ToolReply,
} from "./rust-type-text-d2-core.js";

type Event = {
  kind: "down" | "up";
  keyCode: number;
  active: boolean;
  units: number;
};
type State = { field: string; keyEvents: Event[] };
type Context = {
  check: (name: string, body: () => Promise<void>) => Promise<void>;
  reset: (focus: string) => Promise<void>;
  command: (text: string) => Promise<State>;
  observed: (label: string) => Promise<Observation>;
  type: (
    o: Observation,
    text: string,
    options?: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<ToolReply>;
  readState: () => Promise<State>;
  statePath: string;
  unicode: string;
  userFront: FrontmostApp;
};

function scalarChunks(text: string): number[] {
  const chunks: number[] = [];
  let units = 0;
  for (const scalar of text) {
    const width = scalar.length; // for..of yields complete Unicode scalars; length counts UTF-16 units.
    if (units + width > 20) {
      chunks.push(units);
      units = 0;
    }
    units += width;
  }
  if (units > 0) chunks.push(units);
  return chunks;
}

export async function runNativeUnicodeEvents(x: Context) {
  await x.check("native_keys_unicode_chunks_background", async () => {
    await x.reset("field");
    const o = await x.observed("Primary one-line field");
    const result = requireSuccess(
      await x.type(o, x.unicode, {
        text_route: "keys",
        expected_element_id: element(o, "Primary one-line field").id,
      }),
      "Unicode key chunks",
    );
    requireTrue(
      result.typing?.route === "keys" && result.typing.verified === true,
      "Unicode keys unverified",
    );
    requireTrue(
      result.keyRoute?.route === "background_event" &&
        result.keyRoute.syntheticFocus === false,
      "Unicode did not use native background keys without synthetic focus",
    );
    requireTrue(
      result.typing.totalUtf16Units === x.unicode.length &&
        result.typing.postedUtf16Units === x.unicode.length &&
        result.typing.confirmedUtf16Units === x.unicode.length &&
        result.typing.segmentsPosted === 1,
      "Unicode source progress was incomplete",
    );
    const state = await eventually(
      x.readState,
      (value) => value.field === x.unicode,
      "Unicode did not land once",
    );
    const expected = scalarChunks(x.unicode);
    requireTrue(
      expected.length >= 2,
      "Unicode fixture did not cross a chunk boundary",
    );
    const down = state.keyEvents.filter(
      (event) => event.kind === "down" && event.keyCode === 0,
    );
    const up = state.keyEvents.filter(
      (event) => event.kind === "up" && event.keyCode === 0,
    );
    assert.deepEqual(
      down.map((event) => event.units),
      expected,
      "down chunks crossed scalar boundary or exceeded 20 units",
    );
    requireTrue(
      up.length === expected.length,
      "Unicode key-up count differs from chunks",
    );
    assert.deepEqual(
      state.keyEvents.map((event) => `${event.kind}:${event.keyCode}`),
      expected.flatMap(() => ["down:0", "up:0"]),
      "Unicode down/up order or keycode differs from chunks",
    );
    requireTrue(
      down.every((event) => event.units > 0 && event.units <= 20) &&
        state.keyEvents.every((event) => !event.active),
      "oversized or foreground Unicode event",
    );
    requireTrue(
      state.keyEvents.length === expected.length * 2,
      "Unicode delivery had extra key events",
    );
    assertUserFocusKept(x.userFront, "background Unicode typing");
  });
}

export async function runNativeCancelledKeys(x: Context) {
  await x.check("native_key_cancellation_has_no_replay", async () => {
    await x.reset("field");
    await x.command("stall-key 7000");
    // The preceding case injected external input. An observation made during
    // its quiet window cannot authorize this action, even with a fresh ID.
    const o = await eventually(
      () => x.observed("Primary one-line field"),
      (value) => value.intervention?.requiresRequery === false,
      "intervention did not settle before key cancellation",
    );
    const controller = new AbortController();
    let settled = false;
    const pending = x
      .type(o, "CancelD2", { text_route: "keys" }, controller.signal)
      .then(
        () => "unexpected_success",
        (error: unknown) => String(error),
      )
      .finally(() => {
        settled = true;
      });
    const dispatch = await eventually(
      async () => ({
        stalled: existsSync(`${x.statePath}.key-stall-started`),
        settled,
      }),
      (value) => value.stalled || value.settled,
      "key stall did not begin",
    );
    requireTrue(dispatch.stalled, "key call settled before its stall began");
    controller.abort();
    requireTrue(
      /abort|cancel/i.test(await pending),
      "cancellation was not reported",
    );
    const drained = await eventually(
      x.readState,
      (value) => {
        const downs = value.keyEvents.filter(
          (event) => event.kind === "down",
        ).length;
        const ups = value.keyEvents.filter(
          (event) => event.kind === "up",
        ).length;
        return downs >= 1 && downs === ups;
      },
      "cancelled key was not released",
      12_000,
    );
    requireTrue(
      drained.keyEvents.length <= 2,
      "cancelled text posted extra keys",
    );
    const before = drained.keyEvents.length;
    requireRefusal(
      await x.type(o, "ReplayCancelD2", { text_route: "keys" }),
      "stale_observation",
      "refused",
    );
    await x.observed("Primary one-line field");
    requireTrue(
      (await x.readState()).keyEvents.length === before,
      "spent canceled observation replayed keys",
    );
  });
}
