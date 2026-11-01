import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Element } from "./cli.js";
export async function phase2(suiteContext: {
  accessible: boolean;
  fixture: typeof import("./cli.js").fixture;
  eventually: typeof import("./cli.js").eventually;
  mcu: typeof import("./cli.js").mcu;
  pid: string;
  data: typeof import("./cli.js").data;
  check: typeof import("./cli.js").check;
  fixtureState: typeof import("./cli.js").fixtureState;
  code: typeof import("./cli.js").code;
  directory: typeof import("./cli.js").directory;
  activityDirectory: typeof import("./cli.js").activityDirectory;
  capturable: boolean;
  blocked: typeof import("./cli.js").blocked;
}) {
  const {
    accessible,
    eventually,
    mcu,
    pid,
    data,
    check,
    fixtureState,
    code,
    directory,
    activityDirectory,
    capturable,
    blocked,
  } = suiteContext;

  if (accessible && suiteContext.fixture) {
    const ready = await eventually(
      () => mcu(["observe", pid]),
      (run) =>
        ((data(run).elements as Element[] | undefined) ?? []).some(
          (item) => item.role === "AXButton" && item.title === "Increment",
        ),
      10000,
    );
    const elements = (data(ready).elements as Element[]) ?? [];
    check(
      "observe --json returns the fixture's tree",
      ready.exit === 0 && elements.length > 5,
      { count: elements.length },
    );
    const human = await mcu(["observe", pid], { json: false });
    check(
      "observe prints a readable tree without element IDs",
      human.exit === 0 &&
        human.stdout.includes('AXButton "Increment"') &&
        !human.stdout.includes("elementId"),
      human.stdout.split("\n").slice(0, 6),
    );

    // ----------------------------------------------------------- click, refusals
    const summary = `  CLI click ${process.pid}\nfixture  `;
    const expectedSummary = summary.replaceAll("\n", " ").trim();
    const click = await mcu([
      "click",
      pid,
      "--role",
      "button",
      "--title",
      "Increment",
      "--summary",
      summary,
    ]);
    const afterClick = await eventually(
      fixtureState,
      (state) => state.clicks === 1,
    );
    check(
      "click by role and title presses the button in the background",
      click.exit === 0 &&
        afterClick.clicks === 1 &&
        afterClick.frontmost === false,
      data(click),
    );
    const rows = await eventually(
      async () => {
        const text = await readFile(
          resolve(activityDirectory, "timeline.jsonl"),
          "utf8",
        ).catch(() => "");
        return text
          .split("\n")
          .filter(Boolean)
          .flatMap((line) => {
            try {
              return [JSON.parse(line) as Record<string, unknown>];
            } catch {
              return [];
            }
          });
      },
      (entries) =>
        entries.some(
          (entry) =>
            entry.summary === expectedSummary && entry.outcome === "success",
        ),
      10000,
    );
    const matching = rows.filter((entry) => entry.summary === expectedSummary);
    await Bun.sleep(400);
    const afterTimeline = await fixtureState();
    check(
      "one CLI click records its sanitized summary and exactly one fixture effect",
      click.exit === 0 &&
        afterClick.clicks === 1 &&
        afterTimeline.clicks === 1 &&
        matching.length === 1 &&
        matching[0]?.client === "mcu" &&
        matching[0]?.operation === "click" &&
        matching[0]?.outcome === "success" &&
        matching[0]?.pid === Number(pid),
      {
        expectedSummary,
        entries: matching,
        fixtureClicks: afterTimeline.clicks,
      },
    );
    const clickText = await mcu(
      ["click", pid, "--role", "AXButton", "--title", "Increment"],
      { json: false },
    );
    check(
      "action output says dispatched, not verified",
      clickText.exit === 0 &&
        /Dispatched .*not verified/.test(clickText.stdout),
      clickText.stdout,
    );
    await eventually(fixtureState, (state) => state.clicks === 2);
    const ambiguous = await mcu(["click", pid, "--role", "staticText"]);
    const candidates = (
      (ambiguous.json.error as { details?: { candidates?: unknown[] } })
        ?.details?.candidates ?? []
    ).length;
    check(
      "an ambiguous selector is refused with candidates and dispatches nothing",
      ambiguous.exit === 1 &&
        code(ambiguous) === "ambiguous_element" &&
        candidates >= 2 &&
        (await fixtureState()).clicks === 2,
      ambiguous.json.error,
    );
    const absent = await mcu(["click", pid, "--title", "No such control"]);
    check(
      "a selector that matches nothing is refused",
      absent.exit === 1 && code(absent) === "element_not_found",
    );
    const byId = await mcu(["click", pid, "--element", "3"]);
    check(
      "--element is refused: IDs do not carry between commands",
      byId.exit === 64 &&
        /do not carry/.test(
          String((byId.json.error as { message?: string })?.message),
        ),
    );

    // ----------------------------------------------------------- set, type, key
    const set = await mcu([
      "set",
      pid,
      "CLI set value",
      "--label",
      "Fixture text",
    ]);
    const afterSet = await eventually(
      fixtureState,
      (state) => state.text === "CLI set value",
    );
    check(
      "set replaces the field's value through Accessibility",
      set.exit === 0 && afterSet.text === "CLI set value",
      data(set),
    );
    const secret = await mcu(["set", pid, "x", "--label", "Fixture secret"]);
    check(
      "a secure field is refused by the worker",
      secret.exit === 1 &&
        code(secret) === "secure_field" &&
        (await fixtureState()).secureLength === 0,
      secret.json.error,
    );
    const focus = await mcu(["click", pid, "--label", "Fixture text"]);
    await Bun.sleep(300);
    const selectAll = await mcu(["key", pid, "cmd+a"]);
    await Bun.sleep(200);
    const selection = await mcu(["observe", pid]);
    const selected = (
      (data(selection).elements as Element[] | undefined) ?? []
    ).find((element) => element.description === "Fixture text");
    check(
      "select-all exposes the whole field selection before typing",
      selection.exit === 0 &&
        selected?.selectedTextRange?.location === 0 &&
        selected.selectedTextRange.length === "CLI set value".length,
      selected?.selectedTextRange,
    );
    const typed = await mcu(["type", pid, "Typed by mcu ✓"]);
    const afterType = await eventually(
      fixtureState,
      (state) => state.text === "Typed by mcu ✓",
    );
    check(
      "click focuses the field, key cmd+a selects, type inserts Unicode text in the background",
      focus.exit === 0 &&
        selectAll.exit === 0 &&
        typed.exit === 0 &&
        afterType.text === "Typed by mcu ✓" &&
        afterType.frontmost === false,
      {
        focus: focus.json.error,
        key: selectAll.json.error,
        type: typed.json.error,
        text: afterType.text,
      },
    );

    // ----------------------------------------------------------- scroll
    const areas = elements.filter((item) => item.role === "AXScrollArea");
    const nth =
      areas.findIndex((item) => item.description !== "Fixture rich text area") +
      1;
    const scroll = await mcu([
      "scroll",
      pid,
      "--role",
      "scrollArea",
      "--nth",
      String(nth),
      "--direction",
      "down",
      "--amount",
      "600",
    ]);
    const afterScroll = await eventually(
      fixtureState,
      (state) => Number(state.scrollY) > 0,
    );
    check(
      "scroll at the selected scroll area moves the document",
      scroll.exit === 0 && Number(afterScroll.scrollY) > 0,
      { nth, scrollY: afterScroll.scrollY, error: scroll.json.error },
    );

    // ----------------------------------------------------------- waits
    const waitTimeout = await mcu([
      "wait",
      pid,
      "--appears",
      "--value",
      "never shown",
      "--timeout",
      "500",
    ]);
    check(
      "wait times out with wait_timeout",
      waitTimeout.exit === 1 && code(waitTimeout) === "wait_timeout",
      waitTimeout.json.error,
    );
    const beforeWaitClick = Number((await fixtureState()).clicks);
    const expectedClicks = beforeWaitClick + 1;
    const waiting = mcu([
      "wait",
      pid,
      "--appears",
      "--role",
      "staticText",
      "--value",
      `Clicks: ${expectedClicks}`,
      "--timeout",
      "8000",
    ]);
    await Bun.sleep(1200);
    const waitedClick = await mcu([
      "click",
      pid,
      "--role",
      "button",
      "--title",
      "Increment",
    ]);
    const waited = await waiting;
    const afterWaitClick = await fixtureState();
    check(
      "wait returns while another session's single click changes the label",
      waitedClick.exit === 0 &&
        afterWaitClick.clicks === expectedClicks &&
        waited.exit === 0 &&
        Array.isArray(data(waited).matchedConditions),
      {
        wait: waited.json,
        click: waitedClick.json,
        clicks: afterWaitClick.clicks,
      },
    );

    // ----------------------------------------------------------- menus
    const menus = await mcu(["menu", pid]);
    const items =
      (data(menus).items as {
        path: string[];
        title: string;
        depth: number;
      }[]) ?? [];
    check(
      "menu lists the menu bar with paths",
      menus.exit === 0 &&
        items.some((item) => item.path.join(" > ") === "Edit > Copy"),
      items.slice(0, 8),
    );

    // ----------------------------------------------------------- screenshot
    const shot = resolve(directory, "fixture.png");
    if (!capturable)
      blocked.push({
        check: "screenshot",
        reason: "the staged test worker has no Screen Recording grant",
      });
    else {
      const screenshot = await mcu(["screenshot", pid, "--out", shot]);
      const bytes = existsSync(shot) ? await readFile(shot) : Buffer.alloc(0);
      const png = bytes.subarray(1, 4).toString() === "PNG";
      check(
        "screenshot writes a PNG of the window",
        screenshot.exit === 0 &&
          png &&
          Number(data(screenshot).width) > 100 &&
          data(screenshot).path === shot,
        { ...data(screenshot), error: screenshot.json.error },
      );
      const again = await mcu(["screenshot", pid, "--out", shot]);
      check(
        "screenshot never overwrites without --force",
        again.exit === 1 && code(again) === "output_exists",
      );
    }
    const noOut = await mcu(["screenshot", pid]);
    check("screenshot without --out is a usage error", noOut.exit === 64);

    // ----------------------------------------------------------- menu invoke ends the fixture
    const appMenu = items.find((item) => item.depth === 0)?.title;
    // The target PID, not the bundle ID: another suite's fixture may share it.
    const terminated = mcu(["wait", pid, "--terminated", "--timeout", "8000"]);
    await Bun.sleep(800);
    const quit = await mcu(["menu", pid, `${appMenu} > Quit`]);
    const exited = await Promise.race([
      suiteContext.fixture.exited.then(() => true),
      Bun.sleep(8000).then(() => false),
    ]);
    const waitedQuit = await terminated;
    check(
      "menu invokes Quit in the background; the fixture exits",
      quit.exit === 0 && exited,
      { appMenu, quit: quit.json.error ?? data(quit) },
    );
    check(
      "wait --terminated observes the fixture quitting",
      waitedQuit.exit === 0,
      waitedQuit.json.error ?? data(waitedQuit),
    );
    if (exited) suiteContext.fixture = undefined;
  }
}
