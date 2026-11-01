import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { FixtureState } from "./native-actions.js";
import {
  type GtkReadinessAttempt,
  waitForGtkReadiness,
} from "./native-actions-case-32-readiness.js";
export async function scenario32(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  name: "GTK Stand-in" | "GTK Two Stand-in";
  until: typeof import("./native-actions.js").until;
  gtk: { id: string; read: () => Promise<FixtureState> };
  dir: typeof import("./native-actions.js").dir;
  client: typeof import("./native-actions.js").client;
  center: typeof import("./native-actions.js").center;
  shot: (
    identity: string,
    windowId: number,
  ) => Promise<{
    pixel: (point: { x: number; y: number }) => { x: number; y: number };
    captureId: string;
    pixelWidth: number;
    pixelHeight: number;
    bounds: { x: number; y: number; width: number; height: number };
  }>;
  refused: typeof import("./native-actions.js").refused;
}) {
  const {
    fixtureCommand,
    name,
    until,
    gtk,
    dir,
    client,
    center,
    shot,
    refused,
  } = suiteContext;

  const evidencePath = resolve(
    dir,
    `gtk-covered-${name.toLowerCase().replace(/[^a-z]+/g, "-")}.json`,
  );
  let stage = "cover_setup";
  const readinessAttempts: GtkReadinessAttempt[] = [];
  let actionAttempted = false;
  let cleanupSafe = false;
  let firstError: unknown;
  let readbackError: unknown;
  let evidenceError: unknown;
  let cleanupError: unknown;
  let result: Awaited<ReturnType<typeof refused>> | undefined;
  try {
    await fixtureCommand("cover on", name);
    const covered = await until(
      gtk.read,
      (value) => Number(value.coverWindowNumber) > 0,
      "cover window",
    );
    stage = "readiness";
    const ready = await waitForGtkReadiness(
      { client, dir, gtk, center },
      readinessAttempts,
      covered,
    );
    stage = "capture";
    const image = await shot(gtk.id, ready.mainWindowNumber);
    stage = "click";
    actionAttempted = true;
    result = await refused(
      "macos_click",
      { observationId: image.captureId, ...image.pixel(ready.target) },
      "window_covered",
    );
    assert.ok(
      result?.details?.outcome === "refused" ||
        result?.details?.delivery === "not_delivered",
      `covered-window refusal must prove no dispatch: ${JSON.stringify(result)}`,
    );
    const after = await gtk.read();
    assert.equal(
      after.events.filter((event) =>
        ["canvas_click", "cover_click"].includes(event.kind),
      ).length,
      0,
    );
    stage = "confirmed_refusal";
    cleanupSafe = true;
  } catch (error) {
    firstError = error;
    // Observe/capture are read-only; cleanup after independent fixture readback is safe.
    if (!actionAttempted) cleanupSafe = true;
  } finally {
    let after: FixtureState | undefined;
    try {
      after = await gtk.read();
    } catch (error) {
      readbackError = error;
    }
    const evidence = {
      name,
      pid: gtk.id,
      stage,
      actionAttempted,
      readinessAttempts,
      firstError: firstError === undefined ? null : String(firstError),
      readbackError: readbackError === undefined ? null : String(readbackError),
      fixtureReadback: after
        ? {
            pid: after.pid,
            active: after.active,
            mainWindowNumber: after.mainWindowNumber,
            coverWindowNumber: after.coverWindowNumber,
            clicks: after.events.filter((event) =>
              ["canvas_click", "cover_click"].includes(event.kind),
            ),
          }
        : null,
    };
    try {
      await writeFile(evidencePath, JSON.stringify(evidence, null, 2));
    } catch (error) {
      evidenceError = error;
    }
    if (cleanupSafe && after) {
      try {
        await fixtureCommand("cover off", name);
      } catch (error) {
        cleanupError = error;
      }
    }
  }
  const failures = [
    firstError,
    readbackError,
    evidenceError,
    cleanupError,
  ].filter((error) => error !== undefined);
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(
      failures,
      `GTK covered-window failure: ${String(firstError ?? failures[0])}; readback/evidence/cleanup also failed`,
    );
  assert.ok(result, "covered-window refusal result is available");
  return result;
}
