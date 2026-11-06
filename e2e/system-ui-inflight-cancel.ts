import { writeFile } from "node:fs/promises";
import { engineWire, type Reply } from "./rust-recording-wire.js";
import type { FixtureState } from "./system-ui.js";

type DesktopList = {
  items?: { hasAttachedMenu?: boolean | null }[];
  errors?: { code?: string }[];
  truncated?: boolean;
  actionable?: boolean;
};

// Codes and counts only. Menu text and error messages stay out of the failure message.
function readEvidence(
  result:
    | { kind: "reply"; reply: Reply }
    | { kind: "error"; error: string }
    | undefined,
) {
  if (!result) return { kind: "pending" };
  if (result.kind === "error")
    return { kind: "error", error: result.error.slice(0, 200) };
  const list = result.reply.data?.data as unknown as DesktopList | undefined;
  return {
    kind: "reply",
    ok: result.reply.ok,
    code: result.reply.error?.code ?? null,
    outcome: result.reply.error?.outcome ?? null,
    items: list?.items?.length ?? null,
    attachedMenus:
      list?.items?.filter((item) => item.hasAttachedMenu === true).length ??
      null,
    errorCodes: list?.errors?.map((entry) => entry.code ?? "") ?? [],
    truncated: list?.truncated ?? null,
    actionable: list?.actionable ?? null,
  };
}

export async function verifyInflightDesktopReadCancellation({
  fixtureState,
  statePath,
  until,
  fixturePid,
  expect,
  fixtureItems,
  fixtureId,
  unchangedFixture,
  records,
}: {
  fixtureState: typeof import("./system-ui.js").fixtureState;
  statePath: typeof import("./system-ui.js").statePath;
  until: typeof import("./system-ui.js").until;
  fixturePid: () => typeof import("./system-ui.js").fixturePid;
  expect: typeof import("./system-ui.js").expect;
  fixtureItems: typeof import("./system-ui.js").fixtureItems;
  fixtureId: typeof import("./system-ui.js").fixtureId;
  unchangedFixture: (before: FixtureState, after: FixtureState) => boolean;
  records: typeof import("./system-ui.js").records;
}): Promise<FixtureState> {
  if (process.env.MACOS_COMPUTER_USE_E2E_VM !== "1") {
    throw new Error("The in-flight menu read cancellation case is VM-only");
  }
  // Arm the fixture's existing slow callback, then wait for its independent pre-sleep marker.
  // The explicit read is sent once; cancellation never replays it or selects a menu item.
  const beforeCancel = await fixtureState();
  await writeFile(`${statePath}.cmd`, "slow");
  const armed = await until(
    fixtureState,
    (value) => value.slowPending === true,
    3000,
  );
  if (armed.slowPending !== true)
    throw new Error("slow menu fixture did not arm");
  const engineSocket =
    process.env.MACOS_COMPUTER_USE_ENGINE_SOCKET ??
    `${process.env.MACOS_COMPUTER_USE_SOCKET_PATH}.engine`;
  const wire = engineWire(engineSocket);
  const requestedAt = performance.now();
  const request = wire.call(
    "system-ui-readcancel",
    {
      method: "desktop_read",
      kind: "menu_extras",
      target: { kind: "pid", pid: fixturePid() },
      includeMenus: true,
      limit: 200,
    },
    10_000,
  );
  let settled = false;
  let settledMs: number | undefined;
  const settle = () => {
    settled = true;
    settledMs = performance.now() - requestedAt;
  };
  const pending = request.reply.then(
    (reply) => {
      settle();
      return { kind: "reply" as const, reply };
    },
    (error) => {
      settle();
      return { kind: "error" as const, error: String(error) };
    },
  );
  const entered = await until(
    fixtureState,
    (value) => value.slowPending === false,
    3000,
  );
  if (entered.slowPending !== false || settled) {
    if (!settled) await wire.cancel(request.id);
    const late = await Promise.race([
      pending,
      Bun.sleep(1500).then(() => undefined),
    ]);
    throw new Error(
      `menu AX wait was not independently observed: ${JSON.stringify({ armed, entered, settled, settledMs, reply: readEvidence(late) })}`,
    );
  }
  const cancelledAt = performance.now();
  const cancelAck = await Promise.race([
    wire.cancel(request.id).then(() => true),
    Bun.sleep(1000).then(() => false),
  ]);
  if (!cancelAck)
    throw new Error(
      "desktop cancellation was not acknowledged; no new read sent",
    );
  const cancelled = await Promise.race([
    pending,
    Bun.sleep(1200).then(() => ({ kind: "timeout" as const })),
  ]);
  const cancelMs = performance.now() - cancelledAt;
  const wasCancelled =
    cancelled.kind === "reply" &&
    !cancelled.reply.ok &&
    cancelled.reply.error?.code === "cancelled_after_dispatch" &&
    cancelled.reply.error?.outcome === "unknown";
  expect(
    "in-flight attached-menu read cancellation is bounded",
    wasCancelled && cancelMs < 1000,
    { entered, cancelAck, cancelled, cancelMs },
  );
  if (!wasCancelled)
    throw new Error("desktop cancellation was not confirmed; no new read sent");
  const afterCancel = await until(
    fixtureState,
    (value) =>
      value.menuOpens === beforeCancel.menuOpens + 1 &&
      value.menuCloses === value.menuOpens &&
      !value.menuOpen,
    4000,
  );
  expect(
    "cancelled read settles its menu without selection or activation",
    afterCancel.menuOpens === beforeCancel.menuOpens + 1 &&
      afterCancel.menuCloses === afterCancel.menuOpens &&
      !afterCancel.menuOpen &&
      afterCancel.buttonPresses === beforeCancel.buttonPresses &&
      afterCancel.activations === beforeCancel.activations &&
      JSON.stringify(afterCancel.selections) ===
        JSON.stringify(beforeCancel.selections),
    { before: beforeCancel, after: afterCancel },
  );
  if (
    afterCancel.menuOpen ||
    afterCancel.menuOpens !== beforeCancel.menuOpens + 1 ||
    afterCancel.menuOpens !== afterCancel.menuCloses
  ) {
    throw new Error("cancelled menu update did not settle; no new read sent");
  }
  const afterFresh = await fixtureItems(fixtureId);
  await Bun.sleep(250);
  const finalState = await fixtureState();
  expect(
    "fresh passive read after cancellation has no fixture effect and usable authority",
    afterFresh.data.actionable === true &&
      afterFresh.data.truncated === false &&
      unchangedFixture(afterCancel, finalState),
    { afterCancel, finalState, data: afterFresh.data },
  );
  records.push({
    inflightDesktopReadCancel: {
      armed,
      entered,
      cancelAck,
      cancelled,
      cancelMs,
      beforeCancel,
      afterCancel,
      afterFresh: afterFresh.data,
      finalState,
      scope:
        "cancelled during an independently marked AX callback, not a policy-refresh wait",
    },
  });
  return finalState;
}
