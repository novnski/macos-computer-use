// Independent OCR replay ambiguity check, using the fixture and WindowServer as oracles.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { fixtureBundle, type Json, type setup } from "./workflow-harness.js";

export async function workflowAmbiguousWindows(context: {
  h: Awaited<ReturnType<typeof setup>>;
  main: Client;
  stamp: string;
  fixturePid: number;
}) {
  const { h, main, stamp, fixturePid } = context;
  await h.run(
    "OCR replay refuses same-title windows before dispatch",
    async () => {
      const workflowName = `ocr-window-ambiguity-${stamp}`;
      let recordingMayBeActive = false;
      let duplicateId: number | undefined;

      const fixtureCommand = async (command: string, ...args: string[]) => {
        const before = (await h.readState()).events.length;
        await h.command(command, ...args);
        const expected =
          command === "open_duplicate_window"
            ? "duplicate_opened"
            : command === "close_duplicate_window"
              ? "duplicate_closed"
              : "snapshot";
        const state = await h.until(h.readState, (value) =>
          value.events
            .slice(before)
            .some(
              (event: Json) =>
                event.name === expected &&
                (command !== "snapshot" || event.token === args[0]),
            ),
        );
        assert.ok(
          state.events
            .slice(before)
            .some(
              (event: Json) =>
                event.name === expected &&
                (command !== "snapshot" || event.token === args[0]),
            ),
          `fixture did not acknowledge ${command}`,
        );
        return state;
      };

      const onScreenWindows = async (expected: number) => {
        const evidence = await h.until(
          async () => {
            const state = await h.readState();
            const owned = (state.fixtureWindows as Json[]).filter(
              (window) =>
                window.title === "Workflow Fixture" &&
                window.visible &&
                window.windowId > 0,
            );
            const onScreen = (
              h.input("windows", fixturePid).windows ?? []
            ).filter(
              (window: Json) =>
                owned.some((item) => item.windowId === window.windowId) &&
                window.layer === 0 &&
                window.bounds.width > 0 &&
                window.bounds.height > 0,
            );
            return { owned, onScreen };
          },
          (value) =>
            value.owned.length === expected &&
            value.onScreen.length === expected,
        );
        assert.equal(evidence.owned.length, expected, JSON.stringify(evidence));
        assert.equal(
          evidence.onScreen.length,
          expected,
          JSON.stringify(evidence),
        );
        assert.equal(
          new Set(evidence.owned.map((window: Json) => window.windowId)).size,
          expected,
        );
        return evidence.onScreen;
      };

      // WindowServer bounds keep moving for a moment after a window opens (macOS 27: 298x230,
      // then 300x232). This case proves refusal for two stable windows; a moving window fails
      // closed with observation_incomplete instead.
      const settledWindows = async (expected: number) => {
        let previous = "";
        let stableSince = Date.now();
        const settled = await h.until(
          async () => {
            const windows = await onScreenWindows(expected);
            const bounds = JSON.stringify(
              windows
                .map((window: Json) => [window.windowId, window.bounds])
                .sort((a: Json, b: Json) => a[0] - b[0]),
            );
            if (bounds !== previous) {
              previous = bounds;
              stableSince = Date.now();
            }
            return { windows, stableMs: Date.now() - stableSince };
          },
          (value) => value.stableMs >= 500,
          5000,
        );
        assert.ok(settled.stableMs >= 500, `bounds never settled: ${previous}`);
        return settled.windows;
      };

      try {
        await fixtureCommand("close_duplicate_window");
        await h.layout("normal");
        await h.reset();
        await onScreenWindows(1);
        const beforeRecording = await h.readState();
        assert.equal(beforeRecording.values.status, "Idle");
        recordingMayBeActive = true;
        const { value: saved } = await h.js(
          main,
          `await cua.workflows.record(${JSON.stringify(workflowName)});
var ambiguityApp = await cua.getApp(${JSON.stringify(fixtureBundle)});
var ambiguityRead = await ambiguityApp.readText({emit: false});
var ambiguityLines = ambiguityRead.lines.filter((line) => line.text === "Archive");
if (ambiguityLines.length !== 1) throw new Error("expected one Archive OCR line, got " + ambiguityLines.length);
await ambiguityApp.click(ambiguityLines[0].id);
await ambiguityApp.getAXState({emit: false, disableDiffing: true});
var ambiguitySaved = await cua.workflows.stop();
nodeRepl.write(JSON.stringify({result: ambiguitySaved}));`,
        );
        recordingMayBeActive = false;
        const recordedState = await h.until(
          h.readState,
          (state) =>
            state.archiveCounts.primary ===
            beforeRecording.archiveCounts.primary + 1,
        );
        assert.equal(
          recordedState.archiveCounts.primary,
          beforeRecording.archiveCounts.primary + 1,
        );
        assert.equal(
          recordedState.archiveCounts.duplicate,
          beforeRecording.archiveCounts.duplicate,
        );
        assert.equal(recordedState.values.status, "Archived");
        assert.equal(
          recordedState.events
            .slice(beforeRecording.events.length)
            .filter(
              (event: Json) =>
                event.name === "archived" && event.window === "primary",
            ).length,
          1,
        );
        const source = await readFile(saved.path, "utf8");
        const workflow = JSON.parse(
          source
            .slice(source.indexOf("\nexport default ") + 16)
            .trim()
            .replace(/;$/, ""),
        );
        assert.equal(workflow.steps.length, 1, source);
        const step = workflow.steps[0];
        assert.equal(step.id, 1);
        assert.equal(step.do, "click");
        assert.equal(step.target.text, "Archive");
        assert.equal(step.target.window.title, "Workflow Fixture");
        assert.equal(step.target.role, undefined);
        assert.equal(step.target.point, undefined);
        assert.notEqual(step.target.fragile, true);

        await h.reset();
        const opened = await fixtureCommand("open_duplicate_window");
        const openEvent = [...opened.events]
          .reverse()
          .find((event: Json) => event.name === "duplicate_opened");
        assert.equal(openEvent?.title, "Workflow Fixture");
        assert.equal(openEvent?.visible, true);
        duplicateId = openEvent.windowId;
        const windowsBefore = await settledWindows(2);
        assert.ok(
          windowsBefore.some(
            (window: Json) => window.windowId === openEvent.windowId,
          ),
        );
        const beforeReplay = await h.readState();
        assert.equal(beforeReplay.values.status, "Idle");
        assert.equal(beforeReplay.duplicateStatus, "Idle");
        assert.deepEqual(
          beforeReplay.archiveCounts,
          recordedState.archiveCounts,
        );
        const { value: report } = await h.js(
          main,
          `nodeRepl.write(JSON.stringify({result: await cua.workflows.run(${JSON.stringify(workflowName)}, {}, {emit: false, useCache: false, stepTimeoutMs: 1500})}));`,
        );
        await Bun.sleep(600);
        const afterReplay = await fixtureCommand("snapshot", workflowName);
        const windowsAfter = await onScreenWindows(2);
        await writeFile(
          resolve(h.dir, "ocr-window-ambiguity.json"),
          JSON.stringify(
            {
              step,
              report,
              windowsBefore,
              windowsAfter,
              beforeReplay,
              afterReplay,
            },
            null,
            2,
          ),
        );
        assert.equal(report.status, "diverged", JSON.stringify(report));
        assert.equal(report.code, "target_ambiguous", JSON.stringify(report));
        assert.match(
          report.message,
          /Several windows match the recorded OCR window title/,
        );
        assert.equal(report.stoppedAt.id, 1);
        assert.equal(report.completedSteps, 0);
        assert.deepEqual(afterReplay.archiveCounts, beforeReplay.archiveCounts);
        assert.equal(afterReplay.values.status, "Idle");
        assert.equal(afterReplay.duplicateStatus, "Idle");
        assert.equal(
          afterReplay.events
            .slice(beforeReplay.events.length)
            .filter((event: Json) => event.name === "archived").length,
          0,
          "neither window received an archive action",
        );
        assert.deepEqual(
          windowsAfter.map((window: Json) => window.windowId).sort(),
          windowsBefore.map((window: Json) => window.windowId).sort(),
        );
        return {
          workflow: workflowName,
          code: report.code,
          windowIds: windowsAfter.map((window: Json) => window.windowId),
          archiveCounts: afterReplay.archiveCounts,
        };
      } finally {
        if (recordingMayBeActive) {
          try {
            const cleanup = await h.call(main, "macos_workflow", {
              action: "cancel",
            });
            if (
              !cleanup.ok &&
              cleanup.error?.code !== "workflow_not_recording"
            ) {
              console.error(
                "OCR ambiguity recording cleanup refused",
                cleanup.error,
              );
            }
          } catch (cleanup) {
            console.error("OCR ambiguity recording cleanup failed", cleanup);
          }
        }
        await fixtureCommand("close_duplicate_window");
        await onScreenWindows(1);
        if (duplicateId !== undefined) {
          const windows = await h.until(
            async () => h.input("windows", fixturePid).windows ?? [],
            (items: Json[]) =>
              !items.some((item) => item.windowId === duplicateId),
          );
          assert.ok(
            !(windows as Json[]).some((item) => item.windowId === duplicateId),
            "duplicate window was removed",
          );
        }
      }
    },
  );
}
