// Preserve a demo failure and report any independent cleanup failure without replaying input.
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import type { Json, setup } from "./workflow-harness.js";

type Harness = Awaited<ReturnType<typeof setup>>;
type DemoOutcome =
  | { ok: true; value: Awaited<ReturnType<Harness["js"]>> }
  | { ok: false; error: unknown };

export async function cleanupDemonstration(context: {
  h: Harness;
  main: Client;
  workerPid: number;
  panelTitle: string;
  terminal: { ok: boolean; detail?: string } | undefined;
  settled: Promise<DemoOutcome>;
  evidence: Record<string, unknown>;
}): Promise<unknown[]> {
  const { h, main, workerPid, panelTitle, terminal, settled, evidence } =
    context;
  const failures: unknown[] = [];
  const cleanupRequired = !terminal || !terminal.ok;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (cleanupRequired) {
      try {
        const reset = await h.call(main, "js_reset", {}, 8000);
        evidence.reset = { ok: reset.ok, error: reset.error };
        if (!reset.ok)
          failures.push(
            new Error(`demo reset refused: ${JSON.stringify(reset.error)}`),
          );
      } catch (error) {
        evidence.reset = { ok: false, error: String(error) };
        failures.push(error);
      }
    }
    const drained = await Promise.race([
      settled.then((result) => ({
        completed: true,
        ok: result.ok,
        detail: result.ok ? undefined : String(result.error),
      })),
      new Promise<{ completed: false }>((done) => {
        timer = setTimeout(() => done({ completed: false }), 8000);
      }),
    ]);
    evidence.cleanup = drained;
    if (!drained.completed)
      failures.push(new Error("demonstration request did not drain"));
    try {
      const finalAx = h.input("axwindows", workerPid);
      evidence.finalAx = finalAx;
      if (
        cleanupRequired &&
        (finalAx.axStatus !== 0 ||
          (finalAx.windows ?? []).some((row: Json) => row.title === panelTitle))
      ) {
        failures.push(
          new Error("demonstration panel closure was not confirmed by AX"),
        );
      }
    } catch (error) {
      evidence.finalWindowError = String(error);
      if (cleanupRequired) failures.push(error);
    }
  } catch (error) {
    failures.push(error);
    evidence.cleanupError = String(error);
  } finally {
    if (timer) clearTimeout(timer);
  }
  evidence.cleanupFailures = failures.map(String);
  try {
    await writeFile(
      resolve(h.dir, "demonstration-panel-diagnostics.json"),
      `${JSON.stringify(evidence, null, 2)}\n`,
    );
  } catch (error) {
    failures.push(error);
  }
  return failures;
}
