// Fault cases use the same VM fixture and Rust MCP connection as the normal D3 cases.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { BackgroundApp } from "./focus-guard.js";
import {
  eventually,
  requireTrue,
  type ToolReply,
} from "./rust-type-text-d2-core.js";

type FixtureState = { selectedTextSetterCalls: number };
type Journal = { ownerPid: number };
type Context = {
  check: (
    name: string,
    body: () => Promise<Record<string, unknown>>,
  ) => Promise<void>;
  focusFollow: () => Promise<void>;
  command: (text: string) => Promise<unknown>;
  observed: () => Promise<{ observationId: string }>;
  call: (
    observationId: string,
    text: string,
    signal?: AbortSignal,
  ) => Promise<ToolReply>;
  state: () => Promise<FixtureState>;
  armGate: () => Promise<unknown>;
  enteredGate: () => Promise<unknown>;
  releaseGate: () => Promise<unknown>;
  suspended: () => Promise<unknown>;
  oneJournal: () => Promise<Journal>;
  noJournal: () => Promise<unknown>;
  restore: () => Promise<unknown>;
  journalFiles: () => Promise<string[]>;
  quoteIsFalse: () => boolean;
  alive: (pid: number) => boolean;
  killExact: (pid: number, expected: string) => void;
  hostPid: () => number | undefined;
  collectStderr: () => void;
  stopRuntime: () => Promise<void>;
  startRuntime: (generation: number) => Promise<unknown>;
  parse: (reply: ToolReply) => {
    typing?: { verified?: boolean };
    observationId?: string;
    elements?: unknown[];
    effect?: unknown;
  };
  fixture: BackgroundApp;
  fixtureState: string;
};

export async function runD3Faults(h: Context) {
  await h.check("cancelled_insert_restores_without_replay", async () => {
    await h.focusFollow();
    await h.armGate();
    const before = await h.state();
    const observation = await h.observed();
    const controller = new AbortController();
    const pending = h
      .call(
        observation.observationId,
        "D3-CANCEL-" + Date.now(),
        controller.signal,
      )
      .then((reply) => ({ reply }))
      .catch(() => ({ reply: undefined }));
    await h.suspended();
    await h.enteredGate();
    await h.oneJournal();
    controller.abort();
    await pending;
    await h.restore();
    await h.noJournal();
    await h.releaseGate();
    const after = await eventually(
      h.state,
      (state) =>
        state.selectedTextSetterCalls === before.selectedTextSetterCalls + 1,
      "cancelled fixture state",
    );
    requireTrue(
      after.selectedTextSetterCalls <= before.selectedTextSetterCalls + 1,
      "cancelled insert replayed",
    );
    await h.observed();
    requireTrue(
      (await h.state()).selectedTextSetterCalls <=
        before.selectedTextSetterCalls + 1,
      "cancelled insert replayed after observation",
    );
    return {
      setterDelta:
        (await h.state()).selectedTextSetterCalls -
        before.selectedTextSetterCalls,
    };
  });

  await h.check("independent_owner_survives_host_crash", async () => {
    await h.focusFollow();
    await h.armGate();
    const before = await h.state();
    const observation = await h.observed();
    const pending = h
      .call(observation.observationId, "D3-HOST-CRASH-" + Date.now())
      .catch(() => undefined);
    await h.suspended();
    await h.enteredGate();
    const journal = await h.oneJournal();
    requireTrue(
      h.alive(journal.ownerPid),
      "D3 owner was not alive during suspension",
    );
    const hostPid = h.hostPid();
    requireTrue(typeof hostPid === "number", "D3 host PID missing");
    requireTrue(journal.ownerPid !== hostPid, "D3 owner was not independent");
    h.killExact(hostPid, "Contents/MacOS/macos-computer-use-worker");
    h.collectStderr();
    await h.stopRuntime();
    await h.restore();
    await h.noJournal();
    await h.releaseGate();
    await pending;
    await h.startRuntime(2);
    await h.observed();
    const after = await h.state();
    requireTrue(
      after.selectedTextSetterCalls <= before.selectedTextSetterCalls + 1,
      "host crash replayed insertion",
    );
    return {
      ownerIndependent: true,
      restoredWithoutHost: true,
      setterDelta:
        after.selectedTextSetterCalls - before.selectedTextSetterCalls,
    };
  });

  await h.check("owner_and_host_crash_recover_on_restart", async () => {
    await h.focusFollow();
    await h.armGate();
    const before = await h.state();
    const observation = await h.observed();
    const pending = h
      .call(observation.observationId, "D3-OWNER-CRASH-" + Date.now())
      .catch(() => undefined);
    await h.suspended();
    await h.enteredGate();
    const journal = await h.oneJournal();
    const hostPid = h.hostPid();
    requireTrue(typeof hostPid === "number", "D3 host PID missing");
    h.killExact(journal.ownerPid, "mcu-substitution-guard");
    h.killExact(hostPid, "Contents/MacOS/macos-computer-use-worker");
    requireTrue(
      h.quoteIsFalse(),
      "crashed owner did not strand the suspension",
    );
    requireTrue(
      (await h.journalFiles()).length === 1,
      "crash journal was not retained",
    );
    h.collectStderr();
    await h.stopRuntime();
    await pending;
    await h.startRuntime(3);
    await h.restore();
    await h.noJournal();
    await h.releaseGate();
    await h.observed();
    const after = await h.state();
    requireTrue(
      after.selectedTextSetterCalls === before.selectedTextSetterCalls + 1,
      "owner crash replayed insertion after restart",
    );
    return {
      strandedBeforeRestart: true,
      recoveredOnRestart: true,
      setterDelta: 1,
    };
  });

  await h.check("target_exit_restores_and_does_not_replay", async () => {
    await h.focusFollow();
    await h.command("selected-text-fault exit");
    const before = await h.state();
    const observation = await h.observed();
    const reply = await h
      .call(observation.observationId, "D3-TARGET-EXIT-" + Date.now())
      .catch(() => undefined);
    await eventually(
      async () => existsSync(h.fixtureState + ".selected-text-exit"),
      Boolean,
      "D3 target exit marker absent",
    );
    await eventually(
      async () => !h.alive(h.fixture.pid),
      Boolean,
      "D3 target did not exit",
      5_000,
    );
    const marker = JSON.parse(
      await readFile(h.fixtureState + ".selected-text-exit", "utf8"),
    ) as { setterCalls: number };
    requireTrue(
      marker.setterCalls === before.selectedTextSetterCalls + 1,
      "target exit did not dispatch exactly once",
    );
    await h.restore();
    await h.noJournal();
    if (reply?.isError === true) {
      const error = reply.structuredContent as
        | Record<string, unknown>
        | undefined;
      requireTrue(
        error?.ok === false &&
          !error.observationId &&
          !error.elements &&
          !error.effect,
        "target exit error returned replay authority",
      );
    } else if (reply) {
      const result = h.parse(reply);
      requireTrue(
        result.typing?.verified === false,
        "target exit falsely verified text",
      );
      requireTrue(
        !result.observationId && !result.elements && !result.effect,
        "target exit returned replay authority",
      );
    }
    return {
      targetExited: true,
      setterDelta: 1,
      replyReceived: Boolean(reply),
      noReplayAuthority: true,
    };
  });
}
