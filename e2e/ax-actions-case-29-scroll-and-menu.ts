import assert from "node:assert/strict";
import type { ScrollReport } from "./ax-actions.js";

export async function scenario29(
  context: Pick<
    typeof import("./ax-actions.js"),
    "observe" | "ok" | "app" | "state" | "until" | "find"
  >,
) {
  const { observe, ok, app, state, until, find } = context;
  const nested = async () =>
    (await state()).invocations.filter((entry) => entry.name === "nested");
  const before = (await nested()).length;
  const scroll = async (
    mode: "position" | "reveal" | "page",
    options: Record<string, unknown>,
  ) => {
    const observation = await observe();
    const target = find(
      observation,
      (item) =>
        mode === "reveal"
          ? item.role === "AXStaticText" && item.value === "Row 7"
          : item.role === "AXScrollArea" &&
            item.description === "Rows scroll area",
      mode,
    );
    const result = await ok("macos_scroll_to", {
      observationId: observation.observationId,
      elementId: target.elementId,
      mode,
      ...options,
    });
    return result.scroll as ScrollReport;
  };
  const position = await scroll("position", { vertical: 0.6 });
  assert.equal(position.withinTolerance, true);
  const reveal = await scroll("reveal", {});
  assert.equal(reveal.strategy, "scroll_to_visible");
  assert.equal(reveal.revealed, true);
  const page = await scroll("page", { direction: "down" });
  assert.equal(page.strategy, "scroll_bar");
  assert.equal(page.directionMatched, true);
  const menu = await ok("macos_menu", {
    app: app(),
    action: "list",
    menu: "Actions",
  });
  const rows = menu.items as { path: string[]; enabled: boolean }[];
  assert.equal(
    rows.find((row) => row.path.join(" > ") === "Actions > Delegate Command")
      ?.enabled,
    true,
  );
  assert.equal(
    rows.find((row) => row.path.join(" > ") === "Actions > Disabled Command")
      ?.enabled,
    false,
  );
  await observe();
  const invoked = await ok("macos_menu", {
    app: app(),
    action: "invoke",
    path: ["Actions", "More", "Nested Command"],
  });
  assert.equal(invoked.dispatched, true);
  await until(
    nested,
    (rows) => rows.length >= before + 1,
    "nested command reached the fixture",
  );
  await Bun.sleep(250);
  const ran = await nested();
  assert.equal(ran.length, before + 1, "the command ran exactly once");
  assert.equal(
    ran.at(-1)?.active,
    false,
    "the fixture stayed in the background",
  );
  return {
    position: position.achieved,
    reveal: reveal.strategy,
    page: page.strategy,
    command: ran.at(-1),
  };
}
