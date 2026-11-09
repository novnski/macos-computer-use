import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Probe } from "./agent-desk.js";
import type { AgentDeskContext } from "./agent-desk-context.js";
import { withGeometryWatcher } from "./agent-desk-geometry-watch.js";

export async function verifyEmptyDeskCycle(
  suiteContext: AgentDeskContext,
  persistStage: (stage: string, snapshot?: Probe) => Promise<void>,
) {
  const {
    fixtures,
    dir,
    probe,
    desk,
    check,
    eventually,
    deskDisplays,
    moved,
    same,
  } = suiteContext;
  await withGeometryWatcher(
    resolve(fixtures.windows.path, "Contents/MacOS/agent-desk-fixture"),
    dir,
    async () => {
      const emptyBefore = probe();
      await persistStage("empty-before-enable", emptyBefore);
      const emptyEnabled = await desk("enable");
      const emptyAttached = probe();
      await persistStage("empty-after-enable", emptyAttached);
      if (
        !check(
          "empty desk enabled with no adopted targets",
          emptyEnabled.ok &&
            Array.isArray(emptyEnabled.data.targets) &&
            emptyEnabled.data.targets.length === 0,
          emptyEnabled,
        )
      )
        throw new Error("empty desk enable failed");
      const emptyDisabled = await desk("disable");
      const emptyDetached = probe();
      await persistStage("empty-after-disable", emptyDetached);
      const emptyOffline = await eventually(
        probe,
        (p) => deskDisplays(p).length === 0,
        5000,
      );
      await persistStage("empty-display-offline", emptyOffline.value);
      await sleep(1500);
      const emptyAfter = probe();
      await persistStage("empty-after-settle", emptyAfter);
      const samples: [string, Probe][] = [
        ["attached", emptyAttached],
        ["disabled", emptyDetached],
        ["offline", emptyOffline.value],
        ["settled", emptyAfter],
      ];
      const emptyMoves = samples.flatMap(([stage, snapshot]) =>
        moved(emptyBefore, snapshot, new Set<number>())
          .filter((window) => window.layer === 0)
          .map((window) => ({ stage, ...window })),
      );
      const emptyChecks = [
        check(
          "empty desk disabled and offline",
          emptyDisabled.ok &&
            emptyDisabled.data.destroyed === true &&
            emptyOffline.ok,
          emptyDisabled,
        ),
        check(
          "empty desk preserves physical display geometry",
          samples.every(([, snapshot]) =>
            emptyBefore.displays.every((display) =>
              same(
                display.bounds,
                snapshot.displays.find((row) => row.id === display.id)?.bounds,
                0,
              ),
            ),
          ) && emptyAfter.displays.length === emptyBefore.displays.length,
        ),
        check(
          "empty desk preserves focus and pointer",
          samples.every(
            ([, snapshot]) =>
              emptyBefore.frontmost.pid === snapshot.frontmost.pid &&
              emptyBefore.pointer.x === snapshot.pointer.x &&
              emptyBefore.pointer.y === snapshot.pointer.y,
          ),
        ),
        check(
          "no user window moved over the empty desk cycle",
          emptyMoves.length === 0,
          emptyMoves,
        ),
      ];
      if (emptyChecks.some((passed) => !passed))
        throw new Error("empty desk cycle changed unrelated state");
    },
  );
}
