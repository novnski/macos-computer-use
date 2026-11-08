// Agent Desk pointer report: "pointer never reported on the desk" would pass vacuously if the
// engine never emitted pointer_on_agent_desk, so the hardware pointer visits the desk once.
import type { Rect } from "./agent-desk.js";
import type { AgentDeskContext } from "./agent-desk-context.js";

export async function pointerReport(
  suiteContext: AgentDeskContext,
  baselinePointer: { x: number; y: number },
  deskBounds: Rect,
) {
  const { warp, inside, note, eventually, collect, desk, events, check } =
    suiteContext;
  const baseline = { pointer: baselinePointer };
  // The check above is only meaningful if the report exists: put the pointer on the desk
  // once (no input event is posted), require the report, then put it back.
  const deskCenter = {
    x: Math.round(deskBounds.x + deskBounds.width / 2),
    y: Math.round(deskBounds.y + deskBounds.height / 2),
  };
  const placed = warp(deskCenter.x, deskCenter.y);
  if (
    placed.status !== 0 ||
    !inside({ ...placed.pointer, width: 0, height: 0 }, deskBounds)
  )
    note("pointer on the desk is reported", "blocked", {
      reason: "the fixture could not place the pointer on the desk",
      placed,
      deskBounds,
    });
  else {
    const seen = await eventually(
      async () => {
        collect(await desk("status"));
        return events;
      },
      (list) => list.some((e) => e.type === "pointer_on_agent_desk"),
      3000,
    );
    check(
      "pointer on the desk is reported",
      seen.ok,
      events.filter((e) => e.type === "pointer_on_agent_desk"),
    );
  }
  const pointerBack = warp(baseline.pointer.x, baseline.pointer.y);
  check(
    "pointer is back at its baseline after the probe",
    Math.abs(pointerBack.pointer.x - baseline.pointer.x) <= 1 &&
      Math.abs(pointerBack.pointer.y - baseline.pointer.y) <= 1,
    { pointerBack, baseline: baseline.pointer },
  );
}
