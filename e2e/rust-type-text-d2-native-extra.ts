// Guarded replacement and the 20-cell Tab path in the native VM fixture.
import { assertUserFocusKept } from "./focus-guard.js";
import {
  type D2Context,
  eventually,
  type Observation,
  requireRefusal,
  requireSuccess,
  requireTrue,
  type ToolReply,
} from "./rust-type-text-d2-core.js";

type State = {
  field: string;
  row?: string[];
  focus: string;
  tabs: number;
  keyEvents: { kind: string; keyCode: number; flags: number }[];
};
type Extra = {
  h: D2Context;
  command: (text: string) => Promise<State>;
  reset: (focus: string) => Promise<void>;
  observed: (label: string) => Promise<Observation>;
  type: (
    observation: Observation,
    text: string,
    options?: Record<string, unknown>,
  ) => Promise<ToolReply>;
  readState: () => Promise<State>;
};

export async function runNativeExtra(x: Extra) {
  const { h, command, reset, observed, type, readState } = x;
  await h.check("native_replace_keys_is_guarded_without_cmd_a", async () => {
    await reset("field");
    await command("seed-field Before🙂");
    const before = await eventually(
      readState,
      (state) => state.field === "Before🙂",
      "replace seed missing",
    );
    const o = await observed("Primary one-line field");
    requireRefusal(
      await type(o, "AfterΩ", { text_route: "keys", mode: "replace" }),
      "would_replace_content",
      "refused",
    );
    requireTrue(
      (await readState()).field === before.field &&
        (await readState()).keyEvents.length === 0,
      "replace guard posted keys",
    );
    const result = requireSuccess(
      await type(o, "AfterΩ", {
        text_route: "keys",
        mode: "replace",
        overwrite: true,
      }),
      "guarded key replacement",
    );
    requireTrue(
      result.typing?.verified === true && result.typing.route === "keys",
      "key replacement unverified",
    );
    requireTrue(
      result.typing.replaced?.previousLength === before.field.length,
      "key replacement prior length missing",
    );
    const after = await eventually(
      readState,
      (state) => state.field === "AfterΩ",
      "key replacement did not land",
    );
    requireTrue(
      !after.keyEvents.some(
        (event) => event.keyCode === 0 && (event.flags & 0x0010_0000) !== 0,
      ),
      "key replacement used Cmd+A",
    );
  });

  try {
    await h.check("native_twenty_field_row_under_six_seconds", async () => {
      await reset("field");
      await command("row");
      await eventually(
        readState,
        (state) => state.row?.length === 20 && state.focus === "row1",
        "20-cell row not ready",
      );
      const o = await observed("Row cell 1");
      const cells = Array.from({ length: 20 }, (_, index) => `c${index + 1}`);
      const text = cells.join("\t");
      const started = performance.now();
      const result = requireSuccess(
        await type(o, text, { text_route: "keys" }),
        "20-cell Tab row",
      );
      const elapsedMs = performance.now() - started;
      requireTrue(elapsedMs < 6_000, "20-cell Tab row exceeded speed gate");
      requireTrue(
        result.typing?.route === "keys_fields" &&
          result.typing.verified === true,
        "row was not verified",
      );
      requireTrue(
        result.typing.totalUtf16Units === text.length &&
          result.typing.confirmedUtf16Units === text.length &&
          (result.typing.focusTransitions ?? 0) >= 19,
        "row progress omitted a field transition",
      );
      const state = await eventually(
        readState,
        (value) => value.row?.[19] === "c20",
        "row did not fill last cell",
      );
      requireTrue(
        JSON.stringify(state.row) === JSON.stringify(cells),
        "row contents differ",
      );
      requireTrue(
        state.tabs === 19 &&
          state.keyEvents.filter(
            (event) => event.kind === "down" && event.keyCode === 48,
          ).length === 19,
        "row Tab count differs",
      );
      assertUserFocusKept(h.userFront, "20-cell row typing");
    });
  } finally {
    await command("closerow");
  }
}
