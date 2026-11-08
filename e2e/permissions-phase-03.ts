import type { WorkerReply } from "./permissions.js";
export async function phase3(suiteContext: {
  session: {
    request(
      method: string,
      args?: Record<string, unknown>,
    ): Promise<WorkerReply>;
    close(): void;
  };
  check: typeof import("./permissions.js").check;
  evidence: typeof import("./permissions.js").evidence;
  blocked: typeof import("./permissions.js").blocked;
  workerRequest: typeof import("./permissions.js").workerRequest;
}) {
  const { session, check, evidence, blocked, workerRequest } = suiteContext;

  try {
    const before = (await session.request("feedback")).result ?? {};
    check(
      "passive calls leave the menu-bar item hidden",
      before.statusItemVisible === false,
      {
        statusItemVisible: before.statusItemVisible,
        activeSessions: before.activeSessions,
      },
    );
    const used = await session.request("clipboard", { operation: "readText" });
    // The app shows the item from its presentation loop, a moment after the row begins; wait
    // a bounded 3 s for the menu-bar state rather than reading it once.
    let during: Record<string, unknown> = {};
    for (const until = Date.now() + 3000; ; ) {
      during = (await session.request("feedback")).result ?? {};
      const rows = (during.targets ?? []) as { operation?: string }[];
      if (
        (during.statusItemVisible === true &&
          rows.some((row) => row.operation === "clipboard")) ||
        Date.now() > until
      )
        break;
      await new Promise((done) => setTimeout(done, 100));
    }
    const targets = (during.targets ?? []) as {
      name: string;
      operation: string;
      sessions: string[];
    }[];
    evidence.statusItem = during.statusItem;
    check(
      "a clipboard call shows the menu-bar item with its row",
      used.ok === true &&
        during.statusItemVisible === true &&
        targets.some((target) => target.operation === "clipboard"),
      {
        statusItemVisible: during.statusItemVisible,
        targets,
        error: used.error,
      },
    );
    const placement = during.statusItem as
      | {
          likelyHidden?: boolean;
          notchedDisplays?: {
            display: string;
            hiddenBehindCameraHousing: boolean;
          }[];
        }
      | undefined;
    check(
      "status item placement is reported",
      typeof placement?.likelyHidden === "boolean",
      placement,
    );
    if (placement?.likelyHidden)
      blocked.push({
        check: "status item can be seen",
        reason: `Finding: the menu-bar item is likely hidden (${JSON.stringify(placement)}); the agent cursor on the target window is the fallback cue.`,
      });
    await session.request("turn_ended");
    const after = (await session.request("feedback")).result ?? {};
    check(
      "ending the turn hides the menu-bar item again",
      after.statusItemVisible === false,
      {
        statusItemVisible: after.statusItemVisible,
        activeSessions: after.activeSessions,
      },
    );
  } finally {
    session.close();
  }

  // Clipboard through the worker: identity, typed round trip, large line, limits, restore.
  const saved = await workerRequest("clipboard", { operation: "read" });
  return { saved };
}
