import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { launchInBackground } from "./focus-guard.js";
import type { ElectronState } from "./marks-electron-scenario.js";
import {
  assertBehindUser,
  call,
  centre,
  check,
  dir,
  type Element,
  launched,
  type Observation,
  observeMarks,
  placed,
  popupApp,
  readJSON,
  state,
  stopFixture,
  until,
  unverified,
} from "./marks-runtime.js";
export async function runOcclusion({
  electronPid,
  readElectron,
  ready,
  electronSummary,
  hasWebTree,
  find,
  measureOccluded,
  occludedFindings,
}: {
  electronPid: string;
  readElectron: () => Promise<ElectronState>;
  ready: ElectronState;
  electronSummary: Record<string, unknown>;
  hasWebTree: (value: Observation) => boolean;
  find: (
    value: Observation,
    role: string,
    title: string,
  ) => Element | undefined;
  measureOccluded: (name: string, passed: boolean, detail?: unknown) => unknown;
  occludedFindings: Record<string, unknown>[];
}) {
  let current: Observation;
  // Occluded: another window covers the Electron window.
  const content = (await readElectron()).content;
  const coverStatePath = resolve(dir, "cover.json");
  const cover = await launchInBackground(
    popupApp,
    [
      "--cover",
      coverStatePath,
      String(
        (
          (await call("macos_observe", { app: electronPid })).data.windows as {
            windowId: number;
          }[]
        )[0]?.windowId ?? 0,
      ),
      String(content.x - 10),
      String(content.y - 10),
      String(content.width + 20),
      String(content.height + 20),
    ],
    async () => (await readJSON<{ pid: number }>(coverStatePath)).pid,
  );
  launched.push(cover);
  await placed(coverStatePath, "cover");
  assertBehindUser("cover shown", [cover.pid, ready.pid]);
  // Chromium reports the covered window as hidden once it notices; wait for the page's own
  // visibilityState, 4 s at most (some systems never report it).
  await until(readElectron, (value) => value.visibility === "hidden", 4000);
  const occluded: Record<string, unknown> = {
    visibility: (await readElectron()).visibility,
  };
  current = (await call("macos_observe", { app: electronPid }))
    .data as unknown as Observation;
  occluded.webTree = hasWebTree(current);
  occluded.axQuality = current.axQuality;
  check(
    "electron occluded: web tree still present",
    hasWebTree(current),
    occluded,
  );
  const occludedIncrement = find(current, "AXButton", "Increment");
  const counterBefore = (await readElectron()).counter;
  if (occludedIncrement)
    await call("macos_click", {
      observationId: current.observationId,
      elementId: occludedIncrement.elementId,
    });
  const occludedCount = await until(
    readElectron,
    (value) => value.counter > counterBefore,
    3000,
  );
  measureOccluded("electron occluded: AX click", Boolean(occludedCount), {
    before: counterBefore,
    after: (await readElectron()).counter,
  });
  current = (await call("macos_observe", { app: electronPid }))
    .data as unknown as Observation;
  const occludedField = (current.elements ?? []).find(
    (element) => element.role === "AXTextField",
  );
  if (occludedField?.bounds) {
    await call("macos_click", {
      observationId: current.observationId,
      ...centre(occludedField.bounds),
    });
    current = (await call("macos_observe", { app: electronPid }))
      .data as unknown as Observation;
    await call("macos_type_text", {
      observationId: current.observationId,
      text: " more",
    });
  }
  const occludedTyped = await until(
    readElectron,
    (value) => value.value === "hello marks more",
    3000,
  );
  measureOccluded(
    "electron occluded: typing",
    Boolean(occludedTyped),
    (await readElectron()).value,
  );
  const occludedMarks = await observeMarks(electronPid);
  await writeFile(
    resolve(dir, "marks-electron-occluded.png"),
    Buffer.from(occludedMarks.image?.data ?? "", "base64"),
  );
  const counterNow = (await readElectron()).counter;
  const counterLabel = (occludedMarks.observation.marks?.items ?? []).find(
    (mark) => mark.label?.startsWith("Count:"),
  );
  occluded.marks = {
    count: occludedMarks.observation.marks?.count,
    counterLabel: counterLabel?.label,
    counter: counterNow,
  };
  measureOccluded(
    "electron occluded: marks capture shows current pixels (counter label up to date)",
    counterLabel?.label === `Count: ${counterNow}`,
    occluded.marks,
  );
  const coverState = await readJSON<{ clicks: unknown[] }>(coverStatePath);
  check(
    "electron occluded: the cover window received no input",
    coverState.clicks.length === 0,
  );
  electronSummary.occluded = { ...occluded, findings: occludedFindings };
  await stopFixture(cover, popupApp);
  if (state.vmDesk) {
    const moved = await call("macos_agent_desk", {
      action: "move",
      app: electronPid,
    });
    const deskMarks = await observeMarks(electronPid);
    const button = deskMarks.observation.marks?.items.find(
      (mark) => mark.label === "Increment",
    );
    const beforeDesk = (await readElectron()).counter;
    assert.ok(button, "Electron Increment mark on the Agent Desk");
    await call("macos_click", {
      observationId: deskMarks.observation.observationId,
      markId: button.id,
    });
    const afterDesk = await until(
      readElectron,
      (value) => value.counter === beforeDesk + 1,
      4000,
    );
    check(
      "electron on Agent Desk: captures and mark clicks reach the app",
      !!deskMarks.image && !!afterDesk,
      { moved: moved.data, before: beforeDesk, after: afterDesk?.counter },
    );
    electronSummary.agentDesk = {
      moved: moved.data,
      marks: deskMarks.observation.marks?.count,
      before: beforeDesk,
      after: afterDesk?.counter,
    };
    await call("macos_agent_desk", { action: "release", app: electronPid });
  } else {
    unverified.push({
      step: "electron on the Agent Desk",
      reason:
        "Virtual-display attachment is exercised only in explicit VM foreground runs; it can rearrange a physical user's windows.",
    });
  }
}
