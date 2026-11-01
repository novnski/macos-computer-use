import assert from "node:assert/strict";
import { resolve } from "node:path";
import type { Json, setup } from "./workflow-harness.js";

export async function workflowInterruption(context: {
  h: Awaited<ReturnType<typeof setup>>;
  fixturePid: number;
  stamp: string;
  eventsSince: (count: number) => Promise<Json[]>;
  replay: (label: string, params: Record<string, string>) => Promise<Json>;
}) {
  const { h, fixturePid, stamp, eventsSince, replay } = context;
  await h.run("stops safely when the user is using the app", async () => {
    await h.reset();
    const before = (await h.readState()).events.length;
    const user = Bun.spawn(
      [resolve(h.dir, "input"), "flags", String(fixturePid), "4000"],
      { stdout: "pipe" },
    );
    await Bun.sleep(400);
    const result = await replay("interrupted", {
      name: "Too Early",
      city: "Busy",
    }).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    const exitCode = await user.exited;
    assert.equal(exitCode, 0, "input injector failed");
    const injected = JSON.parse(await new Response(user.stdout).text());
    assert.ok(injected.posted > 0, "no intervention event was injected");
    if ("error" in result) throw result.error;
    const report = result.value;
    const snapshotToken = `interrupted-${stamp}`;
    const snapshotBefore = (await h.readState()).events.length;
    await h.command("snapshot", snapshotToken);
    const after = await h.until(h.readState, (state) =>
      state.events
        .slice(snapshotBefore)
        .some(
          (event: Json) =>
            event.name === "snapshot" && event.token === snapshotToken,
        ),
    );
    assert.ok(
      after.events
        .slice(snapshotBefore)
        .some(
          (event: Json) =>
            event.name === "snapshot" && event.token === snapshotToken,
        ),
      "the post-interruption fixture snapshot was not acknowledged",
    );
    if (report.status === "interrupted") {
      assert.match(
        report.code,
        /user_interaction_active|user_intervention_requires_observation/,
      );
      assert.equal(after.values.name, "", "pre-dispatch refusal sent no text");
    } else {
      assert.equal(
        report.status,
        "uncertain",
        JSON.stringify(report).slice(0, 1500),
      );
      assert.equal(report.code, "successor_interrupted");
      assert.equal(
        report.observed,
        null,
        "uncertain delivery has no inferred successor",
      );
      assert.match(report.handoff, /do not replay/i);
    }
    assert.equal(report.stoppedAt.id, 1);
    assert.equal(report.completedSteps, 0);
    assert.ok(
      !(await eventsSince(before)).some(
        (event) => event.name === "saved" || event.name === "archived",
      ),
      "no later workflow action ran",
    );
    await Bun.sleep(900);
    return {
      status: report.status,
      code: report.code,
      handoff: report.handoff,
      injected,
      fixture: after.values,
    };
  });
}
