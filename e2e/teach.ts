// Teach mode E2E (docs/features/teach.md): a batch of steps anchored to fixture controls and a
// window region; Next and Exit are pressed by an external process posting clicks to the worker's
// panel (like e2e/intervention.ts posts input), never by a test bypass. Checks anchor geometry
// through AX, that the user's frontmost app never changes, and the lease, timeout, busy, invalid
// anchor and foreground-policy paths.
// Repeat: bun run build && "$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun e2e/teach.ts
import assert from "node:assert/strict";
import { assertUserFocusKept, frontmostApp } from "./focus-guard.js";
import { teachCaptureOutput } from "./teach-capture-output.js";
import { fixtureBundle, type Json, setup } from "./workflow-harness.js";

const h = await setup("teach");
const userFront = frontmostApp();
const main = await h.connect("teach-e2e");
const permissions = await h.call(main, "macos_permissions");
const workerPid = Number(permissions.data.pid);
const fixturePid = await h.launchFixture();
const geometry: Record<string, unknown> = {};
const panelTitle = "macOS Computer Use Teach";
const highlightTitle = "macOS Computer Use Teach Highlight";

type Rect = { x: number; y: number; width: number; height: number };
const near = (a: Rect, b: Rect, tolerance = 1.5) =>
  Math.abs(a.x - b.x) <= tolerance &&
  Math.abs(a.y - b.y) <= tolerance &&
  Math.abs(a.width - b.width) <= tolerance &&
  Math.abs(a.height - b.height) <= tolerance;
const inset = (rect: Rect, by: number): Rect => ({
  x: rect.x - by,
  y: rect.y - by,
  width: rect.width + 2 * by,
  height: rect.height + 2 * by,
});
const workerWindows = () =>
  (h.input("axwindows", workerPid).windows ?? []) as {
    title: string;
    frame: Rect;
  }[];
/** Waits until the worker shows a teach panel whose highlight is at `expected` (or any, if omitted). */
async function panelAt(expected?: Rect) {
  const rows = await h.until(
    async () => workerWindows(),
    (list) =>
      list.some((row) => row.title === panelTitle) &&
      (!expected ||
        list.some(
          (row) =>
            row.title === highlightTitle && near(row.frame, inset(expected, 4)),
        )),
    10000,
  );
  const panel = rows.find((row) => row.title === panelTitle);
  const highlight = rows.find((row) => row.title === highlightTitle);
  assert.ok(panel, `no teach panel: ${JSON.stringify(rows)}`);
  return { panel: panel.frame, highlight: highlight?.frame, rows };
}
async function noPanels(timeoutMs = 3000) {
  const rows = await h.until(
    async () => workerWindows(),
    (list) => !list.some((row) => row.title.startsWith(panelTitle)),
    timeoutMs,
  );
  return !rows.some((row) => row.title.startsWith(panelTitle));
}
/** The tooltip sits beside the anchor (12 pt gap) on one side, without covering it. */
function beside(panel: Rect, anchor: Rect) {
  const gaps = {
    below: panel.y - (anchor.y + anchor.height),
    above: anchor.y - (panel.y + panel.height),
    right: panel.x - (anchor.x + anchor.width),
    left: anchor.x - (panel.x + panel.width),
  };
  return Object.entries(gaps).find(([, gap]) => Math.abs(gap - 12) <= 2)?.[0];
}
async function element(identifier: string): Promise<Rect> {
  const found = h.input("frame", fixturePid, identifier);
  assert.ok(found.found, `fixture element ${identifier} not found`);
  return found.frame;
}

/** After a failed case: answer any overlay it left, so the next case starts clean. */
async function closeLeftovers() {
  for (
    let i = 0;
    i < 25 && workerWindows().some((row) => row.title === panelTitle);
    i++
  ) {
    h.input("press", workerPid, "macos-computer-use.teach.exit");
    await Bun.sleep(300);
  }
}
const run = async (name: string, body: () => Promise<unknown>) => {
  await h.run(name, body);
  if (h.cases.at(-1)?.status === "failed") await closeLeftovers();
};

try {
  if (process.env.MACOS_COMPUTER_USE_E2E_RUNTIME !== "legacy-baseline") {
    await run(
      "Teach captured output uses negotiated bytes and preserves one Save effect",
      () => teachCaptureOutput({ h, workerPid, panelAt, noPanels }),
    );
  }
  await run(
    "teach batch: element and region anchors, Next and Exit by external click",
    async () => {
      await h.reset();
      const before = frontmostApp();
      const nameFrame = await element("workflow.name");
      const saveFrame = await element("workflow.save");
      const observed = (
        await h.call(main, "macos_observe", { app: fixtureBundle })
      ).data;
      const window = observed.windows.find(
        (row: Json) => row.title === "Workflow Fixture",
      );
      const statusFrame = await element("workflow.status");
      const region = {
        x: Math.round(statusFrame.x - window.bounds.X),
        y: Math.round(statusFrame.y - window.bounds.Y),
        width: 200,
        height: Math.round(statusFrame.height),
      };
      const pending = h.call(
        main,
        "macos_teach",
        {
          app: fixtureBundle,
          steps: [
            {
              title: "Your name",
              explanation: "Type your full name in this field.",
              nextPreview: "Save the form",
              anchor: {
                target: {
                  role: "AXTextField",
                  identifier: "workflow.name",
                  window: "Workflow Fixture",
                },
              },
              actions: [
                {
                  do: "set_value",
                  target: { role: "AXTextField", identifier: "workflow.name" },
                  value: "Taught",
                },
              ],
            },
            {
              explanation: "Press Save to store the form.",
              anchor: { target: { role: "AXButton", name: "Save" } },
              actions: [
                {
                  do: "click",
                  target: { role: "AXButton", identifier: "workflow.save" },
                },
              ],
            },
            { explanation: "The result appears here.", anchor: { region } },
          ],
        },
        300000,
      );
      const first = await panelAt(nameFrame);
      const firstPress = h.input(
        "press",
        workerPid,
        "macos-computer-use.teach.next",
      );
      assert.equal(firstPress.clicked, true, JSON.stringify(firstPress));
      // The fixture writes its state on events, not on an AX value change; the saved status
      // below proves the first step's action set the name.
      const second = await panelAt(saveFrame);
      const secondPress = h.input(
        "press",
        workerPid,
        "macos-computer-use.teach.next",
      );
      assert.equal(secondPress.clicked, true, JSON.stringify(secondPress));
      await h.until(
        h.readState,
        (value) => value.values.status === "Saved: Taught from ",
      );
      const regionFrame = {
        x: window.bounds.X + region.x,
        y: window.bounds.Y + region.y,
        width: region.width,
        height: region.height,
      };
      const third = await panelAt(regionFrame);
      const middleFront = frontmostApp();
      const exit = h.input("press", workerPid, "macos-computer-use.teach.exit");
      assert.equal(exit.clicked, true, JSON.stringify(exit));
      const result = await pending;
      assert.equal(result.ok, true, JSON.stringify(result.error));
      const data = result.data;
      assert.equal(data.status, "exited");
      assert.equal(data.exitedAtStep, 3);
      assert.deepEqual(
        data.steps.map((step: Json) => step.pressed),
        ["next", "next", "exit"],
      );
      assert.equal(data.steps[0].actions.status, "completed");
      assert.equal(data.steps[1].actions.status, "completed");
      assert.deepEqual(data.focus, {
        frontmostChanged: false,
        workerBecameActive: false,
        panelBecameKey: false,
      });
      for (const [index, shown] of data.steps.entries()) {
        const anchor = [nameFrame, saveFrame, regionFrame][index];
        assert.ok(
          near(shown.shown.anchor, anchor),
          `step ${index + 1} anchor ${JSON.stringify(shown.shown.anchor)} vs ${JSON.stringify(anchor)}`,
        );
        assert.equal(shown.shown.workerIsActive, false);
        assert.equal(shown.shown.panelIsKey, false);
      }
      for (const [index, seen] of [first, second, third].entries()) {
        const anchor = [nameFrame, saveFrame, regionFrame][index];
        assert.ok(
          seen.highlight && near(seen.highlight, inset(anchor, 4)),
          `highlight ${index + 1}`,
        );
        assert.ok(
          beside(seen.panel, anchor),
          `tooltip ${index + 1} is not beside its anchor: ${JSON.stringify({ panel: seen.panel, anchor })}`,
        );
      }
      assert.equal(
        middleFront.pid,
        before.pid,
        "the frontmost app did not change while the panel was shown",
      );
      assert.ok(await noPanels(), "the panel closed on Exit");
      assert.equal((await h.readState()).active, false);
      geometry.batch = {
        nameFrame,
        saveFrame,
        regionFrame,
        first,
        second,
        third,
        presses: [firstPress, secondPress, exit],
      };
      return {
        steps: data.steps.map((step: Json) => ({
          pressed: step.pressed,
          placement: step.shown.placement,
          answeredAfterMs: step.answeredAfterMs,
        })),
        focus: assertUserFocusKept(userFront, "teach batch"),
      };
    },
  );

  await run("cua.teach returns the fresh state after Next", async () => {
    await h.reset();
    const pending = h.js(
      main,
      `var result = await cua.teach(${JSON.stringify(fixtureBundle)}, [{explanation: "Tick to subscribe.", anchor: {target: {role: "AXCheckBox", name: "Subscribe"}}, actions: [{do: "click", target: {role: "AXCheckBox", name: "Subscribe"}, expect: {conditions: [], target: {value: "1"}}}]}], {emit: false});
nodeRepl.write(JSON.stringify({result}));`,
      120000,
    );
    await panelAt(await element("workflow.subscribe"));
    h.input("press", workerPid, "macos-computer-use.teach.next");
    const { value } = await pending;
    assert.equal(
      value.status,
      "completed",
      JSON.stringify(value).slice(0, 1500),
    );
    assert.equal(value.steps[0].actions.steps[0].verified, true);
    assert.match(value.state.text, /AXCheckBox "Subscribe" value="1"/);
    assert.equal((await h.readState()).values.subscribed, true);
    return { state: value.state.text.split("\n").slice(0, 4) };
  });

  await run(
    "a second overlay in the same session is refused while one is shown",
    async () => {
      const pending = h.call(
        main,
        "macos_teach",
        { app: fixtureBundle, steps: [{ explanation: "First overlay." }] },
        120000,
      );
      await panelAt();
      const second = await h.call(main, "macos_teach", {
        app: fixtureBundle,
        steps: [{ explanation: "Second overlay." }],
      });
      assert.equal(second.error?.code, "teach_busy");
      h.input("press", workerPid, "macos-computer-use.teach.exit");
      const first = await pending;
      assert.equal(first.data.status, "exited");
      assert.ok(await noPanels());
      return { refused: second.error };
    },
  );

  await run(
    "invalid anchors are refused before anything is shown",
    async () => {
      const missing = await h.call(main, "macos_teach", {
        app: fixtureBundle,
        steps: [
          {
            explanation: "Nowhere.",
            anchor: { target: { role: "AXButton", identifier: "not.there" } },
          },
        ],
      });
      assert.equal(missing.error?.code, "teach_anchor_not_found");
      const outside = await h.call(main, "macos_teach", {
        app: fixtureBundle,
        steps: [
          {
            explanation: "Too big.",
            anchor: { region: { x: 0, y: 0, width: 5000, height: 20 } },
          },
        ],
      });
      assert.equal(outside.error?.code, "teach_region_invalid");
      let empty = "";
      try {
        await h.js(
          main,
          `nodeRepl.write(JSON.stringify({result: await cua.teach(${JSON.stringify(fixtureBundle)}, [{explanation: "  "}])}));`,
        );
      } catch (error) {
        empty = String(error);
      }
      assert.match(empty, /invalid_teach_step/);
      assert.ok(await noPanels(500));
      return {
        codes: [missing.error?.code, outside.error?.code, "invalid_teach_step"],
      };
    },
  );

  await run("an unanswered step times out and closes", async () => {
    const result = await h.call(main, "macos_teach", {
      app: fixtureBundle,
      steps: [{ explanation: "Nobody answers.", timeoutMs: 1500 }],
    });
    assert.equal(result.data.status, "timeout", JSON.stringify(result));
    assert.ok(await noPanels());
    return { status: result.data.status };
  });

  await run(
    "an overlay whose driver went away closes itself (lease)",
    async () => {
      let timedOut = "";
      try {
        await h.js(
          main,
          `await cua.teach(${JSON.stringify(fixtureBundle)}, [{explanation: "The cell will time out."}]); nodeRepl.write(JSON.stringify({result: 1}));`,
          2500,
        );
      } catch (error) {
        timedOut = String(error).slice(0, 300);
      }
      const shownAfterTimeout = workerWindows().some(
        (row) => row.title === panelTitle,
      );
      const closed = await noPanels(9000);
      assert.ok(closed, "the abandoned panel closed within the lease");
      return { timedOut, shownAfterTimeout };
    },
  );

  await run(
    "foreground actions follow the user's foreground policy",
    async () => {
      // The engine owns the policy and reports it; the retired worker's defaults domain is not
      // read by the Rust product, so it cannot decide whether this case would take focus.
      const policy = String(
        (await h.call(main, "macos_permissions")).data.foregroundPolicy?.mode,
      );
      if (policy !== "never")
        return {
          skipped: `foreground policy is ${policy}; this case would take the user's focus`,
        };
      const before = frontmostApp();
      const pending = h.call(
        main,
        "macos_teach",
        {
          app: fixtureBundle,
          steps: [
            {
              explanation: "Bring it to the front.",
              actions: [{ do: "activate" }],
            },
          ],
        },
        120000,
      );
      await panelAt();
      h.input("press", workerPid, "macos-computer-use.teach.next");
      const result = await pending;
      assert.equal(
        result.data.status,
        "action_failed",
        JSON.stringify(result).slice(0, 1500),
      );
      assert.equal(
        result.data.steps[0].actions.code,
        "foreground_blocked_by_policy",
      );
      assert.equal(frontmostApp().pid, before.pid);
      assert.equal((await h.readState()).active, false);
      return { code: result.data.steps[0].actions.code };
    },
  );

  await run("the user's focus never moved", async () =>
    assertUserFocusKept(userFront, "teach"),
  );
} catch (error) {
  h.cases.push({
    name: "suite",
    status: "failed",
    ms: 0,
    error:
      error instanceof Error ? (error.stack ?? error.message) : String(error),
  });
} finally {
  await h.finish({
    evidence:
      "Real MCP server, private signed worker daemon, own AppKit fixture. Next and Exit are clicks posted to the worker process by a separate helper process (OS-delivered external input), not physical hardware.",
    geometry,
  });
}
