import assert from "node:assert/strict";
import { captureMetadata } from "./ax-actions-capture-metadata.js";
import { scenario8 } from "./ax-actions-case-08-scenario.js";
import { scenario9 } from "./ax-actions-case-09-a-menu-command-runs-with-app-and-no-observation-and-returns-the-.js";
import { scenario10 } from "./ax-actions-case-10-a-placeholder-observationid-with-app-counts-as-none.js";
import { scenario11 } from "./ax-actions-case-11-a-menu-command-s-shortcut-runs-with-app-and-no-observation.js";
import { scenario12 } from "./ax-actions-case-12-a-plain-key-in-a-session-that-never-looked-at-the-app-is-refused.js";
import { scenario13 } from "./ax-actions-case-13-a-refused-observation-free-command-s-own-read-is-no-look-for-a-p.js";
import { scenario14 } from "./ax-actions-case-14-a-plain-key-waits-for-a-look-when-the-focused-window-moved-since.js";
import { scenario15 } from "./ax-actions-case-15-a-plain-key-after-an-earlier-look-and-a-confirmed-action-runs-on.js";
import { scenario16 } from "./ax-actions-case-16-a-plain-key-with-only-the-app-runs-on-the-screenshot-just-taken.js";
import { scenario17 } from "./ax-actions-case-17-after-an-action-without-a-next-observation-an-observation-free-c.js";
import { scenario18 } from "./ax-actions-case-18-a-screenshot-id-click-with-a-confirmed-effect-leaves-no-look-gat.js";
import { scenario19 } from "./ax-actions-case-19-the-look-gate-s-refusal-names-why-the-app-needs-a-look.js";
import { scenario20 } from "./ax-actions-case-20-an-action-s-own-screenshot-counts-as-the-look-an-observation-fre.js";
import { scenario21 } from "./ax-actions-case-21-a-wrong-menu-path-leaves-the-look-gate-as-it-was.js";
import { scenario22 } from "./ax-actions-case-22-a-chord-in-a-menu-title-runs-as-that-item-s-shortcut-without-an-.js";
import { scenario23 } from "./ax-actions-case-23-an-observation-free-shortcut-presses-its-menu-command-also-with-.js";
import { scenario24 } from "./ax-actions-case-24-an-observation-free-shortcut-of-an-option-alternate-presses-the-.js";
export async function phase2(suiteContext: {
  check: typeof import("./ax-actions.js").check;
  state: typeof import("./ax-actions.js").state;
  observe: typeof import("./ax-actions.js").observe;
  refused: typeof import("./ax-actions.js").refused;
  ok: typeof import("./ax-actions.js").ok;
  upperKeyShortcut: string | undefined;
  menuTable: typeof import("./ax-actions.js").menuTable;
  focusKept: typeof import("./ax-actions.js").focusKept;
  until: typeof import("./ax-actions.js").until;
  invocationsSince: typeof import("./ax-actions.js").invocationsSince;
  app: typeof import("./ax-actions.js").app;
  connectSession: typeof import("./ax-actions.js").connectSession;
  callOn: typeof import("./ax-actions.js").callOn;
  fixtureCommand: typeof import("./ax-actions.js").fixtureCommand;
  call: typeof import("./ax-actions.js").call;
  find: typeof import("./ax-actions.js").find;
}) {
  const {
    check,
    state,
    observe,
    refused,
    ok,
    upperKeyShortcut,
    menuTable,
    focusKept,
    until,
    invocationsSince,
    app,
    connectSession,
    callOn,
    fixtureCommand,
    call,
    find,
  } = suiteContext;

  const keyCases: { key: string; ran?: string; error?: string }[] = [
    { key: "cmd+j", ran: "delegate" },
    { key: "ctrl+cmd+right", ran: "arrow" },
    { key: "cmd+alt+n", ran: "nested" },
    { key: "cmd+shift+k", ran: "upperKey" },
    { key: "cmd+k", error: "shortcut_requires_foreground" },
    { key: "cmd+u", error: "shortcut_disabled" },
    { key: "cmd+shift+u", error: "shortcut_disabled" },
    { key: "cmd+alt+d", error: "shortcut_disabled" },
  ];
  for (const item of keyCases)
    await check(`press_key ${item.key} in the background`, async () =>
      scenario8({
        state,
        observe,
        item,
        refused,
        ok,
        upperKeyShortcut,
        menuTable,
      }),
    );

  await focusKept("press_key");
  // ---- Menu commands and shortcuts without an observation (docs/features/tool-loop.md, 14) ----
  const ranAfter = async (count: number, name: string) =>
    until(
      () => invocationsSince(count),
      (value) => value.some((entry) => entry.name === name),
      `${name} ran`,
    );
  await check(
    "a menu command runs with app and no observation, and returns the next one",
    async () => scenario9({ state, ok, app, ranAfter }),
  );
  await check(
    "a stale placeholder observationId refuses before a valid menu call",
    async () => scenario10({ state, ok, refused, app, ranAfter }),
  );
  await check(
    "a menu command's shortcut runs with app and no observation",
    async () => scenario11({ state, ok, app, ranAfter }),
  );
  // The public app-only route accepts menu shortcuts; a plain key needs explicit authority.
  await check(
    "an app-only plain key refuses; a fresh explicit observation allows one key",
    async () =>
      scenario12({ connectSession, state, fixtureCommand, callOn, app }),
  );
  // A refused menu lookup does not grant authority for an app-only plain key.
  await check(
    "a refused menu read does not authorize an app-only plain key",
    async () =>
      scenario13({ connectSession, callOn, fixtureCommand, state, app }),
  );
  // Observe the moved window explicitly before sending a focused key.
  await check(
    "a moved window still requires an explicit observation for a plain key",
    async () =>
      scenario14({ observe, state, fixtureCommand, refused, call, app }),
  );
  // A confirmed prior click does not turn an app-only plain key into an explicit observation.
  await check(
    "a plain key after a confirmed click uses a fresh explicit observation",
    async () =>
      scenario15({
        fixtureCommand,
        clickFieldByCapture,
        refused,
        call,
        app,
        state,
      }),
  );
  // A screenshot has a capture ID; it does not silently authorize an app-only plain key.
  await check(
    "a screenshot alone does not authorize an app-only plain key",
    async () =>
      scenario16({ fixtureCommand, observe, call, refused, app, state }),
  );
  // A screenshot's captureId authorizes one action and brings back no next observation. A click
  // on the field moves keyboard focus to it (a confirmed change), so the field gives up focus
  // first. `right` moves the click that many points right of the field's centre (450: the blank
  // area right of the checkbox, inside the 760-point window, where a click changes nothing).
  async function clickFieldByCapture(
    extra: Record<string, unknown> = {},
    right = 0,
  ) {
    if (right === 0) {
      await fixtureCommand("blur");
      assert.equal(
        (await state()).fieldFocused,
        false,
        "fixture field was blurred before capture",
      );
    }
    const o = await observe();
    const field = find(o, (item) => item.role === "AXTextField", "field");
    const windowId = (o as unknown as { windows: { windowId: number }[] })
      .windows[0].windowId;
    const reply = await call("macos_screenshot", { app: app(), windowId });
    const shot = captureMetadata(reply);
    const bounds = field.bounds as NonNullable<typeof field.bounds>;
    return ok("macos_click", {
      observationId: shot.captureId,
      ...extra,
      x:
        ((bounds.x + bounds.width / 2 + right - shot.bounds.x) *
          shot.pixelWidth) /
        shot.bounds.width,
      y:
        ((bounds.y + bounds.height / 2 - shot.bounds.y) * shot.pixelHeight) /
        shot.bounds.height,
    });
  }
  await check(
    "after an action without a next observation, an observation-free command waits for a look",
    async () =>
      scenario17({
        clickFieldByCapture,
        state,
        refused,
        app,
        observe,
        ok,
        ranAfter,
      }),
  );
  // A dispatched action whose effect was read from the app (focus moved to the field) has a known
  // outcome: no look is needed, and nothing calls it a failure (smoke-2 258922d0).
  await check(
    "a screenshot-ID click with a confirmed effect leaves no look gate",
    async () => scenario18({ clickFieldByCapture, state, ok, app, ranAfter }),
  );
  await check(
    "the look gate's refusal names why the app needs a look",
    async () =>
      scenario19({ clickFieldByCapture, refused, app, observe, state }),
  );
  // includeScreenshot's paired read is that look (docs/features/tool-loop.md, section 15).
  await check(
    "an action's own screenshot counts as the look an observation-free command waits for",
    async () => scenario20({ clickFieldByCapture, state, ok, app, ranAfter }),
  );
  // Looking for a menu item sends nothing to the app (BENCHMARK item 104: VS Code 982d12a5).
  await check("a wrong menu path leaves the look gate as it was", async () =>
    scenario21({ observe, state, refused, app, ok, ranAfter }),
  );
  // Electron writes a chord an NSMenu cannot hold into the title (BENCHMARK item 105: VS Code's
  // "Color Theme [⌘K ⌘T]"): the path names the item without it, and the chord is its shortcut.
  await check(
    "a menu path requires the full exact title including its chord",
    async () => {
      const count = (await state()).invocations.length;
      const error = await refused(
        "macos_menu",
        {
          action: "invoke",
          app: app(),
          path: ["Actions", "Chord Command"],
        },
        "menu_item_not_found",
      );
      await Bun.sleep(300);
      assert.equal(
        (await state()).invocations.length,
        count,
        "inexact title sent no command",
      );
      const data = await ok("macos_menu", {
        action: "invoke",
        app: app(),
        path: ["Actions", "Chord Command [⌘K ⌘J]"],
      });
      const ran = await ranAfter(count, "chord");
      assert.deepEqual(
        ran.map((item) => item.name),
        ["chord"],
      );
      assert.equal(data.dispatched, true);
      return { error, data, ran };
    },
  );
  await check(
    "a chord in a menu title runs as that item's shortcut without an observation",
    async () => scenario22({ state, ok, app, ranAfter }),
  );
  // The menu command itself, never key events: foreground delivery does not apply, so the app
  // is not activated and the command runs as an AX press (review of f6158fc).
  await check(
    "an observation-free shortcut presses its menu command, also with delivery foreground",
    async () => scenario23({ state, ok, refused, app, ranAfter }),
  );
  // The item the chord matched, not its title: an Option alternate shares its primary's title
  // (Keynote's two "New…"; review of e51d009).
  await check(
    "an observation-free shortcut of an Option alternate presses the alternate",
    async () => scenario24({ state, ok, app, ranAfter }),
  );
  return { ranAfter };
}
