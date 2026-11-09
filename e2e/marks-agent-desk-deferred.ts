// Agent Desk is excluded from the release gate. Retain this strict scenario for a future enabled gate.
import assert from "node:assert/strict";
import type { ElectronState } from "./marks-electron-scenario.js";
import { call, check, observeMarks, until } from "./marks-runtime.js";

export async function runDeferredAgentDeskMarks(
  electronPid: string,
  readElectron: () => Promise<ElectronState>,
  electronSummary: Record<string, unknown>,
) {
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
}
