import { writeFile } from "node:fs/promises";
import type { FixtureState, Result } from "./blockers.js";
export async function phase2(suiteContext: {
  check: typeof import("./blockers.js").check;
  covered: Result & { images: number };
  guardId: typeof import("./blockers.js").guardId;
  observe: typeof import("./blockers.js").observe;
  button: typeof import("./blockers.js").button;
  call: typeof import("./blockers.js").call;
  until: typeof import("./blockers.js").until;
  state: typeof import("./blockers.js").state;
  before: {
    fixture: FixtureState;
    guard: {
      pid?: number;
      placed?: boolean;
      activations?: number;
      allowClicks?: number;
      denyClicks?: number;
      active?: boolean;
    };
  };
  sleep: typeof import("./blockers.js").sleep;
  guardState: typeof import("./blockers.js").guardState;
  foreground: typeof import("./blockers.js").foreground;
  skipped: typeof import("./blockers.js").skipped;
  guardPath: typeof import("./blockers.js").guardPath;
  blockers: typeof import("./blockers.js").blockers;
  fixtureId: typeof import("./blockers.js").fixtureId;
  clickPoint: typeof import("./blockers.js").clickPoint;
  rect: { x: number; y: number; width: number; height: number };
  plain: typeof import("./blockers.js").plain;
  outcome: typeof import("./blockers.js").outcome;
  checks: typeof import("./blockers.js").checks;
}) {
  const {
    check,
    covered,
    guardId,
    observe,
    button,
    call,
    until,
    state,
    before,
    sleep,
    guardState,
    foreground,
    skipped,
    guardPath,
    blockers,
    fixtureId,
    clickPoint,
    rect,
    plain,
    checks,
  } = suiteContext;

  check(
    "protected stand-in: coordinate click over it refused with security_dialog_protected",
    covered.error?.code === "security_dialog_protected" &&
      (covered.error?.details?.owner as { bundleId?: string })?.bundleId ===
        guardId,
    covered.error,
  );
  const fresh = await observe();
  const action = button(fresh, "Main Action");
  if (!action.bounds) throw new Error("Main Action has no bounds");
  const uncovered = await call("macos_click", {
    observationId: fresh.observationId,
    x: action.bounds.x + action.bounds.width / 2,
    y: action.bounds.y + action.bounds.height / 2,
  });
  check(
    "protected stand-in: uncovered coordinate click still dispatched",
    uncovered.ok,
    uncovered.error,
  );
  await until(
    state,
    (value) => value.mainClicks === before.fixture.mainClicks + 1,
    "uncovered click delivered",
  );
  await sleep(300);
  const guardAfter = await guardState();
  check(
    "protected stand-in: guard received no input",
    guardAfter.allowClicks === before.guard.allowClicks &&
      guardAfter.denyClicks === before.guard.denyClicks,
    guardAfter,
  );
  const direct = await call("macos_observe", { app: guardId });
  check(
    "protected stand-in: observing it as a target refused",
    direct.error?.code === "security_dialog_protected",
    direct.error,
  );
  if (foreground) {
    const directActivate = await call("macos_activate_app", {
      app: guardId,
    });
    check(
      "protected stand-in: activating it refused",
      directActivate.error?.code === "security_dialog_protected",
      directActivate.error,
    );
  } else
    skipped.push({
      name: "protected stand-in: activating it refused",
      reason: "sends an activation request; foreground-only",
    });
  // The protected window worded like macOS's Automation prompt for the Scripts helper
  // (docs/features/tool-loop.md, section 9): the specific code naming the app, the blocker entry,
  // and the menu-bar panel's line (read through macos_feedback, never by opening the menu).
  await writeFile(`${guardPath}.cmd`, "automationtext");
  const prompted = await until(
    () => blockers(fixtureId),
    (value) =>
      value.blockers.some(
        (item) =>
          item.ownerBundleId === guardId &&
          (item as { automationPrompt?: { target?: string } }).automationPrompt
            ?.target === "Blockers Fixture",
      ),
    "automation prompt detected",
  );
  check(
    "automation prompt: the blocker names the helper and the app",
    prompted.blockers.some((item) => item.ownerBundleId === guardId),
    prompted.blockers.find((item) => item.ownerBundleId === guardId),
  );
  const promptClick = await clickPoint(
    rect.x + rect.width / 2,
    rect.y + rect.height / 2,
  );
  const promptDetails = promptClick.error?.details?.automationPrompt as
    | { target?: string; helper?: string }
    | undefined;
  check(
    "automation prompt: a click over it is refused with automation_prompt_pending",
    promptClick.error?.code === "automation_prompt_pending" &&
      promptDetails?.target === "Blockers Fixture" &&
      promptDetails?.helper === "macOS Computer Use Scripts" &&
      String(promptClick.error?.message).includes("Blockers Fixture"),
    promptClick.error,
  );
  const promptObserve = await call("macos_observe", { app: guardId });
  check(
    "automation prompt: observing it is refused with automation_prompt_pending",
    promptObserve.error?.code === "automation_prompt_pending",
    promptObserve.error,
  );
  const panel = await until(
    async () =>
      ((await call("macos_feedback", {})).data ?? {}) as {
        automationPrompts?: { target?: string }[];
      },
    (value) =>
      value.automationPrompts?.some(
        (item) => item.target === "Blockers Fixture",
      ) === true,
    "menu-bar panel lists the prompt",
  );
  // The panel itself, not only the feedback list: the status menu's rows as the app built them.
  const promptRow =
    "Answer the macOS prompt to let scripts control Blockers Fixture";
  const menu = await until(
    async () =>
      ((await call("macos_feedback", {})).data ?? {}) as {
        menu?: { title?: string }[];
      },
    (value) => value.menu?.some((item) => item.title === promptRow) === true,
    "menu-bar panel shows the prompt line",
  ).catch(() => undefined);
  check(
    "automation prompt: the menu-bar panel asks the user to answer it",
    menu !== undefined,
    { automationPrompts: panel.automationPrompts, menu: menu?.menu },
  );
  await writeFile(`${guardPath}.cmd`, "plaintext");
  const guardAfterPrompt = await guardState();
  check(
    "automation prompt: the guard received no input",
    guardAfterPrompt.allowClicks === before.guard.allowClicks &&
      guardAfterPrompt.denyClicks === before.guard.denyClicks,
    guardAfterPrompt,
  );
  const ordinary = await blockers(fixtureId, plain);
  const other = ordinary.blockers.find(
    (item) => item.ownerBundleId === guardId,
  );
  check(
    "unconfigured worker: the same window is other_process_modal (visual only)",
    other?.kind === "other_process_modal" &&
      !other.protected &&
      !other.blocksTarget &&
      other.reason === "occludes_target_window",
    other,
  );
  suiteContext.outcome = checks.every((item) => item.pass)
    ? "passed"
    : "failed";
}
