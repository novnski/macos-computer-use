import type { Blocker, Observation } from "./blockers.js";
export async function scenario4(suiteContext: {
  present: typeof import("./blockers.js").present;
  check: typeof import("./blockers.js").check;
  clickElement: typeof import("./blockers.js").clickElement;
  call: typeof import("./blockers.js").call;
  fixtureId: typeof import("./blockers.js").fixtureId;
  own: typeof import("./blockers.js").own;
  until: typeof import("./blockers.js").until;
  state: typeof import("./blockers.js").state;
}) {
  const { present, check, clickElement, call, fixtureId, own, until, state } =
    suiteContext;

  // The panel's buttons and file browser come from its service process, after the window.
  const { blocker } = await present(
    "open",
    "app_dialog",
    (item) => Boolean(item.remoteService) && item.buttons.length > 0,
  );
  check(
    "open panel: app-modal panel",
    blocker.scope === "app" &&
      blocker.style === "panel" &&
      blocker.blocksTarget &&
      blocker.title === "Open",
    blocker,
  );
  check(
    "open panel: message and buttons",
    blocker.message.includes("Fixture open panel") &&
      ["Cancel", "Open"].every((item) => blocker.buttons.includes(item)),
    blocker,
  );
  check(
    "open panel: out-of-process remote view detected",
    blocker.remoteService?.bundleId ===
      "com.apple.appkit.xpc.openAndSavePanelService",
    blocker.remoteService,
  );
  check(
    "open panel: file list is not read into the message",
    !blocker.message.includes("fixture.json") &&
      !blocker.message.includes("guard.json"),
    blocker.message,
  );
  const blocked = await clickElement("Second Action", "blocked_by_modal");
  check("open panel: other windows refused", blocked.ok, blocked.result.error);
  // The panel's buttons come from the blocker report: walking the whole app crossed into the
  // panel service's file browser for 15 s and could stop before reaching Cancel.
  const withBlockers = (
    await call("macos_observe", {
      app: fixtureId,
      includeBlockers: true,
      limit: 50,
    })
  ).data as unknown as Observation & { blockers?: Blocker[] };
  const panel = own(withBlockers.blockers ?? []).find(
    (item) => item.kind === "app_dialog",
  );
  const cancelId =
    panel?.buttonElementIds?.[panel.buttons.indexOf("Cancel")] ?? undefined;
  const cancel = await call("macos_click", {
    observationId: withBlockers.observationId,
    elementId: cancelId,
  });
  check("open panel: panel Cancel works", cancel.ok, cancel.error ?? panel);
  await until(
    state,
    (value) => value.responses.includes("open:cancel"),
    "open panel cancelled",
  );
}
