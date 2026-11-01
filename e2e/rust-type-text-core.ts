// Core RM-040D scenarios. The caller owns the fixture, server and one public verdict.
import type { Client } from "@modelcontextprotocol/client";
import type {
  ActionResult,
  Element,
  FixtureState,
  Observation,
  ToolReply,
} from "./rust-type-text.js";

type CoreHarness = {
  client: Client;
  check: (name: string, body: () => Promise<void>) => Promise<void>;
  command: (text: string) => Promise<FixtureState>;
  observe: () => Promise<Observation>;
  type: (
    observationId: string,
    text: string,
    options?: Record<string, unknown>,
  ) => Promise<ToolReply>;
  success: (reply: ToolReply, label: string) => Promise<ActionResult>;
  refusal: (reply: ToolReply, code: string) => Promise<void>;
  readState: () => Promise<FixtureState>;
  sentinel: string;
  rejectedSecret: string;
};

function requireTrue(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}
const resultText = (reply: ToolReply) =>
  reply.content.find((item) => item.type === "text")?.text ?? "";
const findElement = (
  observation: { elements?: Element[] },
  description: string,
) => {
  const element = observation.elements?.find(
    (item) => item.description === description,
  );
  requireTrue(element?.id, `missing observed ${description}`);
  return element;
};
async function eventually<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  label: string,
  timeoutMs = 8_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await read();
    if (predicate(value)) return value;
    await Bun.sleep(25);
  } while (Date.now() < deadline);
  throw new Error(label);
}

export async function runCoreScenarios(h: CoreHarness) {
  const {
    client,
    check,
    command,
    observe,
    type,
    success,
    refusal,
    readState,
    sentinel,
    rejectedSecret,
  } = h;
  const selectCursorAfter = async (
    observation: Observation,
    description: string,
    text: string,
  ) => {
    const reply = await client.callTool(
      {
        name: "mcu_rust_select_text",
        arguments: {
          observation_id: observation.observationId,
          element_id: findElement(observation, description).id,
          text,
          selection: "cursor_after",
        },
      },
      { timeout: 30_000 },
    );
    requireTrue(reply.isError !== true, "cursor selection failed");
    return JSON.parse(resultText(reply)) as ActionResult;
  };

  await command("focus prefilled");
  await check("invalid_inputs", async () => {
    const observation = await observe();
    for (const invalid of ["", "has\0NUL", "X".repeat(100_001)]) {
      await refusal(
        await type(observation.observationId, invalid),
        "invalid_input",
      );
    }
    await refusal(
      await type(observation.observationId, "has\u0001control"),
      "unsupported_text_character",
    );
    requireTrue(
      (await readState()).prefilled === "Keep this text",
      "invalid input changed field",
    );
  });

  await check("utf16_cursor_and_stale_replay", async () => {
    await command("seed-utf16");
    const observation = await observe();
    const selection = await selectCursorAfter(
      observation,
      "Prefilled field",
      "A🙂",
    );
    const selected = findElement(
      selection,
      "Prefilled field",
    ).selectedTextRange;
    requireTrue(
      selected?.location === 3 && selected.length === 0,
      "UTF-16 cursor was not at offset three",
    );
    const result = await success(
      await type(selection.observationId ?? "", sentinel, {
        text_route: "accessibility",
        expected_element_id: findElement(selection, "Prefilled field").id,
      }),
      "UTF-16 insertion",
    );
    requireTrue(
      result.typing?.route === "accessibility" &&
        result.typing.verified === true,
      "accessibility route was not verified",
    );
    const expected = `A🙂${sentinel}e\u0301B`;
    await eventually(
      readState,
      (state) => state.prefilled === expected,
      "UTF-16 insertion did not land at cursor",
    );
    await refusal(
      await type(selection.observationId ?? "", sentinel),
      "stale_observation",
    );
    requireTrue(
      (await readState()).prefilled === expected,
      "stale replay wrote twice",
    );
  });

  await check("replace_guard_and_overwrite", async () => {
    const observation = await observe();
    const before = (await readState()).prefilled;
    const refused = await type(observation.observationId, "replacement", {
      mode: "replace",
    });
    await refusal(refused, "would_replace_content");
    requireTrue(
      !JSON.stringify(refused).includes(before),
      "direct probe refusal leaked prior text",
    );
    requireTrue(
      (await readState()).prefilled === before,
      "replace guard changed nonempty field",
    );
    const result = await success(
      await type(observation.observationId, "replacement", {
        mode: "replace",
        overwrite: true,
      }),
      "overwrite",
    );
    requireTrue(
      result.typing?.mode === "replace" && result.typing.verified === true,
      "overwrite not verified",
    );
    requireTrue(
      result.typing.replaced?.previousLength === before.length,
      "bounded prior-length metadata missing",
    );
    requireTrue(
      !JSON.stringify(result.typing).includes(before),
      "direct probe typing metadata leaked prior text",
    );
    await eventually(
      readState,
      (state) => state.prefilled === "replacement",
      "overwrite did not replace whole value",
    );
  });

  await check("replace_empty_and_value_route", async () => {
    await command("clear");
    await command("focus field");
    const empty = await observe();
    const replacement = await success(
      await type(empty.observationId, "first", { mode: "replace" }),
      "empty replacement",
    );
    requireTrue(
      replacement.typing?.verified === true,
      "empty replacement not verified",
    );
    await eventually(
      readState,
      (state) => state.field === "first",
      "empty replacement did not land",
    );
    await command("seed-utf16");
    const observation = await observe();
    const selection = await selectCursorAfter(
      observation,
      "Prefilled field",
      "A🙂",
    );
    const result = await success(
      await type(selection.observationId ?? "", "V", {
        text_route: "value",
        expected_element_id: findElement(selection, "Prefilled field").id,
      }),
      "value route",
    );
    requireTrue(
      result.typing?.route === "value" && result.typing.verified === true,
      "value route not verified",
    );
    await eventually(
      readState,
      (state) => state.prefilled === "A🙂Ve\u0301B",
      "value route inserted at wrong cursor",
    );
  });

  await check("expected_element_pin", async () => {
    const observation = await observe();
    const prior = (await readState()).prefilled;
    await refusal(
      await type(observation.observationId, "bad pin", {
        expected_element_id: findElement(observation, "AppKit text field").id,
      }),
      "element_changed",
    );
    requireTrue(
      (await readState()).prefilled === prior,
      "mismatched pin wrote text",
    );
    const good = await success(
      await type(observation.observationId, "!", {
        text_route: "value",
        expected_element_id: findElement(observation, "Prefilled field").id,
      }),
      "matching pin",
    );
    requireTrue(
      good.typing?.verified === true,
      "matching pin was not verified",
    );
  });

  await check("focus_and_secure_refusals", async () => {
    for (const [focus, code, options] of [
      ["none", "no_focused_element", {}],
      // D2 auto-selects physical keys for a focused canvas. Keep this D1 refusal scoped to
      // its explicit whole-value route instead of contradicting the newer auto contract.
      ["canvas", "unsupported_value_target", { text_route: "value" }],
      ["checkbox", "unsupported_value_target", {}],
      ["secure", "secure_field", {}],
    ] as const) {
      await command(`focus ${focus}`);
      const state = await eventually(
        readState,
        (value) => value.focusTag === focus,
        `fixture did not focus ${focus}`,
      );
      requireTrue(!state.active, "fixture activated during focus check");
      const observation = await observe();
      await refusal(
        await type(observation.observationId, rejectedSecret, options),
        code,
      );
      requireTrue((await readState()).secureUnchanged, "secure field changed");
    }
  });

  await check("predispatch_value_and_selection_races", async () => {
    await command("clear");
    await command("focus follow");
    const before = await observe();
    const setterCount = (await readState()).selectedTextSetterCalls;
    await command("race-value");
    await refusal(
      await type(before.observationId, "R", { text_route: "accessibility" }),
      "element_changed",
    );
    requireTrue(
      (await readState()).selectedTextSetterCalls === setterCount,
      "value race dispatched AXSelectedText",
    );
    const selectedObservation = await observe();
    const selection = await selectCursorAfter(
      selectedObservation,
      "AppKit text view",
      "Race",
    );
    await command("race-selection");
    await refusal(
      await type(selection.observationId ?? "", "S", {
        text_route: "accessibility",
      }),
      "element_changed",
    );
    requireTrue(
      (await readState()).selectedTextSetterCalls === setterCount,
      "selection race dispatched AXSelectedText",
    );
  });
}
