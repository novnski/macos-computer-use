// VM-only real-engine race: a held batch OCR read loses to an actual competing capture.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { eventually } from "./batch-support.js";
import { startBatchWithProgress } from "./batch-visual-progress-wire.js";
import { engineWire } from "./rust-recording-wire.js";

type State = { sentinel: number; events: { name: string }[] };
type Observation = {
  observationId: string;
  truncated: boolean;
  elements: { id: string; role?: string; title?: string }[];
};
type Raw = {
  ok: boolean;
  data?: {
    method?: string;
    data?: {
      observation?: Observation;
      ocr?: { lines: { id: string; text: string }[] };
      screenshot?: { captureId?: string; windowId?: number; data?: number[] };
      captureId?: string;
      data?: number[];
      status?: string;
      observationId?: string | null;
      error?: { code?: string; outcome?: string };
      steps?: { status?: string; dispatched?: boolean }[];
    };
  };
  error?: { code?: string; outcome?: string };
};

export async function batchVisualSourceRace(context: {
  engineSocket: string;
  pid: number;
  dir: string;
  command: (value: string) => Promise<unknown>;
  readState: () => Promise<State>;
}) {
  const { engineSocket, pid, dir, command, readState } = context;
  const wire = engineWire(engineSocket);
  const evidence: Record<string, unknown> = {
    scope:
      "A real AX role callback is held after batch admission; the exact private snapshot stage is inferred from source.",
    cases: [],
  };
  const cases = evidence.cases as Record<string, unknown>[];
  const inputCount = (state: State, from: number) =>
    state.events
      .slice(from)
      .filter((event) =>
        ["target_pressed", "target_clicked", "sentinel_pressed"].includes(
          event.name,
        ),
      ).length;
  let failure: unknown;
  let failed = false;
  let artifactFailure: unknown;
  let artifactFailed = false;
  try {
    for (const sameOwner of [false, true]) {
      const owner = `batch-visual-owner-${randomUUID()}`;
      const peer = sameOwner ? owner : `batch-visual-peer-${randomUUID()}`;
      const transcript: Record<string, unknown> = { sameOwner, owner, peer };
      cases.push(transcript);
      let pending: Promise<Raw> | undefined;
      let request: ReturnType<typeof startBatchWithProgress> | undefined;
      let settled = false;
      let armed = false;
      let caseFailure: unknown;
      let caseFailed = false;
      let cleanupFailure: Error | undefined;
      const call = async (session: string, request: Record<string, unknown>) =>
        (await wire.call(session, request).reply) as unknown as Raw;
      const perceive = async (session: string, screenshot: boolean) => {
        const reply = await call(session, {
          method: "perceive",
          observe: {
            target: { kind: "pid", pid },
            limit: 500,
            maxDepth: 30,
            includeBlockers: false,
            requestWebAccessibility: false,
          },
          image: {
            maxLongEdge: 128,
            maxPixels: 16384,
            format: "jpeg",
            quality: 60,
          },
          ...(screenshot
            ? { includeScreenshot: true }
            : { text: { level: "fast" }, includeScreenshot: false }),
          captureAuthority: false,
        });
        assert.equal(reply.ok, true, JSON.stringify(reply.error));
        assert.equal(reply.data?.method, "perception");
        const value = reply.data?.data;
        assert.ok(
          value?.observation?.observationId &&
            value.observation.truncated === false,
        );
        return value;
      };
      try {
        assert.equal(
          (await call(owner, { method: "session_connected" })).ok,
          true,
        );
        if (!sameOwner)
          assert.equal(
            (await call(peer, { method: "session_connected" })).ok,
            true,
          );
        await command("reset");
        const before = await readState();
        const original = await perceive(owner, false);
        const source = original.observation;
        assert.ok(source);
        const line = original.ocr?.lines.find(
          (item) => item.text === "Sentinel",
        );
        const target = source.elements.find(
          (item) => item.role === "AXButton" && item.title === "Resize target",
        );
        assert.ok(
          line?.id && target?.id,
          "the real OCR line and later fixture control must be present",
        );
        assert.equal(
          (
            await call(owner, {
              method: "observation_published",
              observationId: source.observationId,
            })
          ).ok,
          true,
        );
        // The source's OCR privacy preflight reads AX roles before begin_sequence. Enter a
        // real wait step first, then arm the fixture only after admission is proven.
        request = startBatchWithProgress(engineSocket, owner, {
          method: "native_batch",
          app: String(pid),
          observationId: source.observationId,
          steps: [
            { type: "wait", ms: 3_000 },
            { type: "click", textId: line.id },
            { type: "click", elementId: target.id },
          ],
          finalCapture: false,
        });
        pending = request.reply.then(
          (reply) => {
            settled = true;
            return reply as unknown as Raw;
          },
          (error: unknown) => {
            settled = true;
            throw error;
          },
        );
        void pending.catch(() => {});
        const waitProgress = await request.entered;
        transcript.waitProgress = waitProgress;
        assert.equal(settled, false, "the real batch must be waiting");
        const oldAck = await call(owner, {
          method: "observation_published",
          observationId: source.observationId,
        });
        transcript.oldAck = oldAck;
        assert.equal(
          oldAck.ok,
          false,
          "the admitted batch must have consumed the public source",
        );
        assert.equal(oldAck.error?.code, "stale_observation");
        assert.equal(
          settled,
          false,
          "no later batch step may complete before the gate is armed",
        );
        armed = true; // release even when the arm command result is uncertain
        await command("arm-long-read");
        const armedState = await readState();
        assert.equal(
          armedState.events
            .slice(before.events.length)
            .some((event) => event.name === "role_gate_entered"),
          false,
          "the fixture gate must not fire before its arm is acknowledged",
        );
        const entered = await eventually(
          readState,
          (state) =>
            state.events
              .slice(armedState.events.length)
              .some((event) => event.name === "role_gate_entered"),
          "admitted batch reached the actual fixture AX gate",
          8_000,
        );
        transcript.entered = entered;
        assert.equal(
          settled,
          false,
          "the batch must still be in flight at the fixture gate",
        );
        const winner = await perceive(peer, true);
        const winnerId = winner.observation?.observationId;
        const captureId = winner.screenshot?.captureId;
        assert.ok(winnerId && captureId && winner.screenshot?.data?.length);
        const winnerAck = await call(peer, {
          method: "observation_published",
          observationId: winnerId,
        });
        const imageAck = await call(peer, {
          method: "observation_published",
          observationId: captureId,
        });
        assert.equal(winnerAck.ok, true, JSON.stringify(winnerAck.error));
        assert.equal(imageAck.ok, true, JSON.stringify(imageAck.error));
        assert.equal(
          settled,
          false,
          "the competing capture must win before the held read is released",
        );
        await command("release-read");
        armed = false;
        const result = await pending;
        transcript.result = result;
        assert.equal(result.ok, true, JSON.stringify(result.error));
        const batch = result.data?.data;
        assert.equal(batch?.status, "stopped");
        assert.equal(batch?.error?.code, "stale_observation");
        assert.equal(batch?.steps?.[0]?.status, "waited");
        assert.equal(batch?.steps?.[1]?.dispatched, false);
        assert.equal(batch?.steps?.[2]?.status, "not_executed");
        assert.equal(batch?.observationId, null);
        const stillLive = await call(peer, {
          method: "observation_published",
          observationId: winnerId,
        });
        const imageStillLive = await call(peer, {
          method: "observation_published",
          observationId: captureId,
        });
        assert.equal(
          stillLive.ok,
          true,
          "the losing OCR transaction must preserve the winning look",
        );
        assert.equal(
          imageStillLive.ok,
          true,
          "the losing OCR transaction must preserve its capture alias",
        );
        const zoom = await call(peer, {
          method: "zoom",
          imageRegion: { x: 0, y: 0, width: 1, height: 1 },
          image: {
            maxLongEdge: 128,
            maxPixels: 16384,
            format: "jpeg",
            quality: 60,
          },
        });
        assert.equal(zoom.ok, true, JSON.stringify(zoom.error));
        assert.equal(
          zoom.data?.data?.captureId,
          captureId,
          "the retained pixels must be the winner's",
        );
        const after = await readState();
        assert.equal(
          after.events
            .slice(entered.events.length)
            .some((event) => event.name === "role_gate_timed_out"),
          false,
        );
        assert.equal(
          inputCount(after, before.events.length),
          0,
          "neither the OCR target nor later target received input",
        );
        assert.equal(after.sentinel, before.sentinel);
        Object.assign(transcript, {
          oldAck,
          winnerId,
          captureId,
          winnerAck,
          imageAck,
          stillLive,
          imageStillLive,
          before,
          entered,
          after,
          outcome: "passed",
        });
      } catch (error) {
        transcript.outcome = "failed";
        transcript.caseFailure = String(error);
        caseFailure = error;
        caseFailed = true;
      } finally {
        const cleanup: Record<string, unknown> = {};
        const failures: string[] = [];
        if (request && !settled) {
          try {
            await wire.cancel(request.id);
            cleanup.cancel = "sent";
          } catch (error) {
            cleanup.cancel = String(error);
            failures.push("cancel failed");
          }
        }
        if (armed) {
          try {
            await command("release-read");
            cleanup.release = "confirmed";
          } catch (error) {
            cleanup.release = String(error);
            failures.push("fixture gate release failed");
          }
        }
        if (pending) {
          cleanup.terminal = await Promise.race([
            pending.then(
              (reply) => ({ kind: "reply", reply }),
              (error: unknown) => ({ kind: "error", error: String(error) }),
            ),
            Bun.sleep(5_000).then(() => ({ kind: "timeout" })),
          ]);
        }
        cleanup.pendingSettled = !pending || settled;
        if (pending && !settled)
          failures.push("batch request did not settle after cancellation");
        for (const [label, session] of sameOwner
          ? [["owner", owner]]
          : [
              ["owner", owner],
              ["peer", peer],
            ]) {
          try {
            const reply = await call(session, {
              method: "session_disconnected",
            });
            cleanup[label] = reply;
            if (!reply.ok) failures.push(`${label} session disconnect failed`);
          } catch (error) {
            cleanup[label] = String(error);
            failures.push(`${label} session disconnect failed`);
          }
        }
        transcript.cleanup = cleanup;
        if (failures.length) {
          transcript.outcome = "failed";
          transcript.cleanupFailures = failures;
          cleanupFailure = new Error(
            `batch visual race cleanup incomplete: ${failures.join(", ")}`,
          );
        }
      }
      if (caseFailed && cleanupFailure) {
        throw new AggregateError(
          [caseFailure, cleanupFailure],
          "batch visual race and cleanup both failed",
        );
      }
      if (caseFailed) throw caseFailure;
      if (cleanupFailure) throw cleanupFailure;
    }
    evidence.outcome = "passed";
  } catch (error) {
    evidence.outcome = "failed";
    evidence.failure = String(error);
    failure = error;
    failed = true;
  } finally {
    evidence.finalFixture = await readState().catch(() => undefined);
    try {
      await writeFile(
        resolve(dir, "batch-visual-source-race.json"),
        JSON.stringify(evidence, null, 2),
        { mode: 0o600 },
      );
    } catch (error) {
      artifactFailure = error;
      artifactFailed = true;
    }
  }
  if (failed && artifactFailed) {
    throw new AggregateError(
      [failure, artifactFailure],
      "batch visual race and artifact write both failed",
    );
  }
  if (failed) throw failure;
  if (artifactFailed) throw artifactFailure;
  return evidence;
}
