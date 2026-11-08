// Agent Desk crash mode: the worker dies with a window on the desk; the next worker restores it.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { Rect } from "./agent-desk.js";
import type { AgentDeskContext } from "./agent-desk-context.js";

export async function crashRecovery(
  suiteContext: AgentDeskContext,
  originalFrame: Rect | undefined,
  wNumber: number,
) {
  const {
    desk,
    check,
    same,
    probe,
    eventually,
    deskDisplays,
    steps,
    windowById,
    call,
    reconnect,
    collect,
  } = suiteContext;
  // Crash: the worker dies with a window on the desk; the next worker restores it.
  const status = await desk("status");
  const journal = String(status.data.journalPath);
  const entries = JSON.parse(await readFile(journal, "utf8")).entries;
  check(
    "crash journal records the original frame before the move",
    entries.length === 1 &&
      same(
        {
          x: entries[0].original.X,
          y: entries[0].original.Y,
          width: entries[0].original.Width,
          height: entries[0].original.Height,
        },
        originalFrame,
      ),
    entries,
  );
  process.kill(suiteContext.workerPid, "SIGKILL");
  const gone = await eventually(
    probe,
    (p) => deskDisplays(p).length === 0,
    6000,
  );
  check("virtual display disappears with the crashed worker", gone.ok, {
    ms: gone.ms,
  });
  steps.push({
    relocatedBySystem: windowById(gone.value, wNumber)?.bounds,
  });
  const killed = suiteContext.workerPid;
  // An app-owned engine's sessions are never moved to another engine by themselves
  // (docs/features/rust-session-runtime.md): the old session reports the lost engine.
  const stale = await call("macos_permissions");
  check(
    "the crashed worker's session reports the lost engine",
    !stale.ok && stale.error?.code === "engine_transport_failed",
    stale,
  );
  // The next session starts a new worker, the way a client restarts its MCP server.
  await reconnect();
  const next = await call("macos_permissions");
  check(
    "a new worker started",
    next.ok && Number(next.data.pid) > 0 && Number(next.data.pid) !== killed,
    { old: killed, new: next.data.pid, error: next.error },
  );
  if (next.ok) suiteContext.workerPid = Number(next.data.pid);
  const restored = await eventually(
    probe,
    (p) => same(windowById(p, wNumber)?.bounds, originalFrame),
    8000,
  );
  check("window restored from the crash journal", restored.ok, {
    now: windowById(restored.value, wNumber)?.bounds,
    originalFrame,
  });
  const after = await desk("status");
  collect(after);
  const recovery = after.data.lastRecovery as
    | {
        completed?: boolean;
        windows?: { windowId?: number; restored?: boolean }[];
      }
    | null
    | undefined;
  check(
    "recovery recorded and journal cleared",
    recovery?.completed === true &&
      (recovery.windows ?? []).filter(
        (row) => row.windowId === wNumber && row.restored === true,
      ).length === 1 &&
      !existsSync(journal),
    recovery,
  );
}
