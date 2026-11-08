// The unshipped adversarial owner example replaces only the guest's staged sibling binary.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { appBinary } from "./rust-environment.js";
import {
  eventually,
  requireTrue,
  resultText,
  type ToolReply,
} from "./rust-type-text-d2-core.js";
import { useStagedHost } from "./rust-type-text-d3-runtime.js";

export type Substitutions = {
  suspension: string;
  domain?: string;
  suspended?: string[];
  alreadyOff?: string[];
  restoration?: string;
  keys?: Record<string, string>;
  reason?: string;
};
export type Result = {
  typing?: { verified?: boolean; route?: string };
  substitutions?: Substitutions;
  dispatched?: boolean;
  postReadError?: string;
  requiresObservation?: boolean;
  observationId?: string;
  elements?: unknown[];
  effect?: unknown;
};
export const repeatCommand =
  'cargo build -p mcu-substitution-guard --release --example owner_protocol_fixture && install -m 755 target/release/examples/owner_protocol_fixture dist/mcu-owner-protocol-fixture && "$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun scripts/vm-e2e.ts run mcu-macos-27 rust-type-text-d3';
type Context = {
  root: string;
  privateDirectory: string;
  fixtureState: string;
  check: (
    name: string,
    body: () => Promise<Record<string, unknown>>,
  ) => Promise<void>;
  focusFollow: () => Promise<void>;
  observed: () => Promise<{ observationId: string }>;
  call: (observationId: string, text: string) => Promise<ToolReply>;
  state: () => Promise<{ selectedTextSetterCalls: number }>;
  armGate: () => Promise<unknown>;
  enteredGate: () => Promise<unknown>;
  releaseGate: () => Promise<unknown>;
  parse: (reply: ToolReply) => Result;
  stopRuntime: () => Promise<void>;
  startRuntime: (generation: number, fixtureMode?: string) => Promise<unknown>;
  collectStderr: () => void;
  unchanged: () => Promise<unknown>;
  noJournal: () => Promise<unknown>;
};
const noAuthority = (result: Result) =>
  requireTrue(
    !result.observationId && !result.elements && !result.effect,
    "owner protocol uncertainty returned replay authority",
  );

export async function runD3Protocol(h: Context) {
  const fixture = resolve(h.root, "dist/mcu-owner-protocol-fixture");
  requireTrue(
    existsSync(fixture),
    "build/stage the owner_protocol_fixture example before VM sync",
  );
  // The engine host spawns the guard beside its own executable, which is now the bundle-sealed
  // main. Verify the real bundle, then stage a private APFS clone outside artifacts whose sibling
  // guard is the unshipped fixture. Its seal is deliberately broken, so only these adversarial
  // rows launch its main directly; the verified bundle serves every other row.
  const verifiedHost = appBinary(h.root);
  // Canonical path: the ps-based exit check below compares the guard command line exactly.
  const stage = await realpath(await mkdtemp(join(tmpdir(), "mcu-d3-owner-")));
  const bundle = resolve(stage, "macOS Computer Use Worker.app");
  execFileSync("/bin/cp", [
    "-cR",
    dirname(dirname(dirname(verifiedHost))),
    bundle,
  ]);
  const host = resolve(bundle, "Contents/MacOS/macos-computer-use-worker");
  const helper = resolve(bundle, "Contents/MacOS/mcu-substitution-guard");
  h.collectStderr();
  await h.stopRuntime();
  let running = false;
  let generation = 20;
  const stop = async () => {
    if (!running) return;
    h.collectStderr();
    await h.stopRuntime();
    running = false;
  };
  const setterDelta = async (before: number) =>
    (await h.state()).selectedTextSetterCalls - before;
  try {
    await copyFile(fixture, helper);
    useStagedHost(host);
    const start = (next: number, mode: string) => h.startRuntime(next, mode);
    for (const [mode, code, outcome] of [
      ["setup_refused", "substitution_journal_failed", "refused"],
      ["setup_rollback_unknown", "substitution_restore_unconfirmed", "unknown"],
      [
        "malformed_ready_unknown",
        "substitution_restore_unconfirmed",
        "unknown",
      ],
      ["defer_ready_until_eof", "substitution_guard_timeout", "refused"],
      [
        "defer_ready_until_eof_unknown",
        "substitution_restore_unconfirmed",
        "unknown",
      ],
    ] as const) {
      await h.check("owner_protocol_" + mode + "_no_dispatch", async () => {
        await start(++generation, mode);
        running = true;
        await h.focusFollow();
        const before = (await h.state()).selectedTextSetterCalls;
        const observation = await h.observed();
        const reply = await h.call(
          observation.observationId,
          "D3-PROTOCOL-" + mode + "-" + Date.now(),
        );
        requireTrue(
          reply.isError === true,
          "owner setup failure did not return an error",
        );
        const error = reply.structuredContent as {
          ok?: boolean;
          code?: string;
          outcome?: string;
        } & Result;
        requireTrue(
          error.ok === false &&
            error.code === code &&
            error.outcome === outcome,
          "owner setup failure has wrong code/outcome for " + mode,
        );
        noAuthority(error);
        if (outcome === "unknown")
          requireTrue(
            /observe.*do not replay/.test(resultText(reply)),
            "owner unknown lacks no-replay guidance",
          );
        requireTrue(
          (await setterDelta(before)) === 0,
          "owner setup failure dispatched text",
        );
        await h.unchanged();
        await h.noJournal();
        await h.observed();
        requireTrue(
          (await setterDelta(before)) === 0,
          "owner setup failure replayed after observation",
        );
        await stop();
        await start(++generation, "finish_on_eof");
        running = true;
        await h.observed();
        requireTrue(
          (await setterDelta(before)) === 0,
          "owner setup failure replayed after restart",
        );
        await stop();
        return {
          code,
          outcome,
          setterDelta: 0,
          noReplayAuthority: true,
          preferencesUnchanged: true,
        };
      });
    }

    await h.check("owner_buffered_final_output_after_exit", async () => {
      // Covers buffered final output only; no barrier forces the empty-read/try_wait race.
      await start(++generation, "exit_with_final");
      running = true;
      await h.focusFollow();
      await h.armGate();
      const before = (await h.state()).selectedTextSetterCalls;
      const observation = await h.observed();
      let settled = false;
      const pending = h
        .call(observation.observationId, "D3-EXIT-FINAL-" + Date.now())
        .then((reply) => ({ reply }))
        .catch(() => ({ reply: undefined }))
        .finally(() => {
          settled = true;
        });
      await eventually(
        async () =>
          settled || existsSync(h.fixtureState + ".insert-gate-entered"),
        Boolean,
        "immediate-final helper neither returned nor dispatched",
      );
      if (!settled) {
        await h.enteredGate();
        await eventually(
          async () =>
            !execFileSync("ps", ["-ww", "-axo", "command="], {
              encoding: "utf8",
            })
              .split("\n")
              .some((line) => line.trim() === helper),
          Boolean,
          "adversarial owner did not exit",
        );
        await h.releaseGate();
      }
      // If setup refused before dispatch, leave a release for the still-armed fixture gate.
      await h.releaseGate();
      const { reply } = await pending;
      requireTrue(reply, "immediate-final helper returned no result");
      if (reply.isError !== true)
        await eventually(
          h.state,
          (state) => state.selectedTextSetterCalls === before + 1,
          "immediate-final setter count was not published",
        );
      const delta = await setterDelta(before);
      if (reply.isError === true) {
        const error = reply.structuredContent as {
          code?: string;
          outcome?: string;
        } & Result;
        requireTrue(
          error.code === "substitution_guard_failed" &&
            error.outcome === "refused" &&
            delta === 0,
          "buffered final output did not produce the expected safe refusal",
        );
        noAuthority(error);
      } else {
        const result = h.parse(reply);
        requireTrue(
          result.substitutions?.restoration === "restored" &&
            result.typing?.verified === true &&
            delta === 1,
          "buffered final restoration output was not accepted",
        );
      }
      await h.unchanged();
      await h.noJournal();
      await h.observed();
      requireTrue(
        (await setterDelta(before)) === delta,
        "immediate-final helper replayed text",
      );
      await stop();
      return {
        bufferedFinalOutputAccepted: true,
        drainOrderingRaceReproduced: false,
        setterDelta: delta,
        noReplay: true,
      };
    });

    await h.check(
      "owner_restore_failed_is_unverified_without_replay",
      async () => {
        await start(++generation, "restore_failed");
        running = true;
        await h.focusFollow();
        const before = (await h.state()).selectedTextSetterCalls;
        const observation = await h.observed();
        const result = h.parse(
          await h.call(
            observation.observationId,
            "D3-RESTORE-FAILED-" + Date.now(),
          ),
        );
        requireTrue(
          result.typing?.verified === false &&
            result.requiresObservation === true &&
            result.postReadError === "substitution_restore_unconfirmed" &&
            result.substitutions?.restoration === "restore_failed",
          "failed restoration was verified",
        );
        noAuthority(result);
        await eventually(
          h.state,
          (state) => state.selectedTextSetterCalls === before + 1,
          "restore-failed setter count was not published",
        );
        requireTrue(
          (await setterDelta(before)) === 1,
          "restore-failed dispatch count mismatch",
        );
        await h.observed();
        requireTrue(
          (await setterDelta(before)) === 1,
          "restore-failed result replayed text",
        );
        await h.unchanged();
        await h.noJournal();
        await stop();
        return {
          setterDelta: 1,
          verified: false,
          noReplayAuthority: true,
          preferencesUnchanged: true,
        };
      },
    );
  } finally {
    await h.releaseGate();
    await stop();
    useStagedHost(undefined);
    await rm(stage, { recursive: true, force: true });
    await h.startRuntime(++generation);
  }
}
