import { readdir } from "node:fs/promises";
export async function phase5(suiteContext: {
  connect: typeof import("./activity.js").connect;
  reduceMotionStore: typeof import("./activity.js").reduceMotionStore;
  clients: typeof import("./activity.js").clients;
  press: typeof import("./activity.js").press;
  feedback: typeof import("./activity.js").feedback;
  evidence: typeof import("./activity.js").evidence;
  check: typeof import("./activity.js").check;
  linkTarget: string;
  call: typeof import("./activity.js").call;
}) {
  const {
    connect,
    reduceMotionStore,
    clients,
    press,
    feedback,
    evidence,
    check,
    linkTarget,
    call,
  } = suiteContext;

  const reduced = await connect("Activity Agent C", {
    MACOS_COMPUTER_USE_WORKER_MODE: "stdio",
    MACOS_COMPUTER_USE_ACTIVITY_DIR: reduceMotionStore,
    MACOS_COMPUTER_USE_E2E_REDUCE_MOTION: "1",
  });
  clients.push(reduced);
  const reducedClick = await press(
    reduced,
    "Press B",
    "Presses B with Reduce Motion",
  );
  const calm = await feedback(reduced);
  const calmCursor = calm.cursors[0];
  evidence.reduceMotion = { feedback: calm.reduceMotion, cursor: calmCursor };
  check(
    "Reduce Motion: the cursor jumps and thinks without motion",
    reducedClick.ok &&
      calm.reduceMotion.enabled === true &&
      calm.reduceMotion.source === "test_override" &&
      calmCursor?.lastMove === "jump" &&
      calmCursor?.motion === "thinking_static",
    { reduceMotion: calm.reduceMotion, cursor: calmCursor },
  );
  // This worker's store has default settings: notices are off and nothing is shown or kept.
  const presence = calm.presence as unknown as {
    enabled: boolean;
    visible: unknown[];
    recent: unknown[];
    announced: Record<string, unknown>;
  };
  check(
    "notices are off by default: no notice, no bookkeeping",
    presence.enabled === false &&
      presence.visible.length === 0 &&
      presence.recent.length === 0 &&
      Object.keys(presence.announced).length === 0,
    presence,
  );
  const refusedStore = calm.activity;
  check(
    "a symbolic link at the store path is refused and reported; the action still succeeds",
    reducedClick.ok &&
      /activity_storage_refused/.test(refusedStore.storageError ?? "") &&
      (await readdir(linkTarget)).length === 0,
    {
      storageError: refusedStore.storageError,
      target: await readdir(linkTarget),
    },
  );
  await call(reduced, "turn_ended", { hook_event_name: "Stop" });
}
