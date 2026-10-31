// Ordered structured-actions scenario phase 2; the entry owns cleanup and artifacts.

import type { Client } from "@modelcontextprotocol/client";
import { assertUserFocusKept } from "./focus-guard.js";
import { scenario17 } from "./structured-actions-case-17-static-refusals-other-apps-and-escape-hatches-never-run.js";
import { scenario18 } from "./structured-actions-case-18-read-only-standard-additions-and-class-names-that-start-with-app.js";
import { scenario19 } from "./structured-actions-case-19-runtime-refusals-commands-in-the-runner-itself.js";
import { scenario20 } from "./structured-actions-case-20-errors-bounds-timeout-and-cancellation.js";
import { scenario21 } from "./structured-actions-case-21-js-cua-runscript.js";
import { scenario22 } from "./structured-actions-case-22-activity-timeline-records-script-runs-without-content.js";
import { scenario23 } from "./structured-actions-case-23-scripts-follow-host-approval-without-per-app-tiers.js";
import type { CallResult } from "./structured-actions-support.js";
import {
  helperProcesses,
  noHelpers,
  scriptValue,
  sleep,
} from "./structured-actions-support.js";

export async function phase2(suiteContext: {
  step: typeof import("./structured-actions.js").step;
  scripted: typeof import("./structured-actions.js").scripted;
  b: {
    client: Client;
    call: (
      tool: string,
      args?: Record<string, unknown>,
      signal?: AbortSignal,
    ) => Promise<CallResult>;
    name: string;
  };
  check: typeof import("./structured-actions.js").check;
  records: typeof import("./structured-actions.js").records;
  appsViewOpenedAt: typeof import("./structured-actions.js").appsViewOpenedAt;
  socketB: typeof import("./structured-actions.js").socketB;
  roles: typeof import("./structured-actions.js").roles;
  consentPrompts: typeof import("./structured-actions.js").consentPrompts;
  workerPidB: typeof import("./structured-actions.js").workerPidB;
  userFront: typeof import("./structured-actions.js").userFront;
  outcome: typeof import("./structured-actions.js").outcome;
  checks: typeof import("./structured-actions.js").checks;
}) {
  const {
    step,
    scripted,
    b,
    check,
    records,
    socketB,
    roles,
    consentPrompts,
    userFront,
    checks,
  } = suiteContext;

  await step(
    "static refusals: other apps and escape hatches never run",
    async () => scenario17({ scripted, b, check, records, helperProcesses }),
  );

  await step(
    "read-only Standard Additions and class names that start with application",
    async () => scenario18({ scripted, b, scriptValue, check, records }),
  );

  await step("runtime refusals: commands in the runner itself", async () =>
    scenario19({ b, scripted, check, scriptValue }),
  );

  await step("errors, bounds, timeout and cancellation", async () =>
    scenario20({
      b,
      scripted,
      check,
      noHelpers,
      scriptValue,
      records,
      helperProcesses,
      sleep,
    }),
  );

  await step("js: cua.runScript", async () =>
    scenario21({ b, scripted, check }),
  );

  await step(
    "activity timeline records script runs without content",
    async () => scenario22({ b, records, check, scripted }),
  );

  await step("scripts follow host approval without per-app tiers", async () =>
    scenario23({
      get appsViewOpenedAt() {
        return suiteContext.appsViewOpenedAt;
      },
      set appsViewOpenedAt(value) {
        suiteContext.appsViewOpenedAt = value;
      },
      socketB,
      sleep,
      b,
      check,
      roles,
      scripted,
      scriptValue,
      consentPrompts,
      get workerPidB() {
        return suiteContext.workerPidB;
      },
      set workerPidB(value) {
        suiteContext.workerPidB = value;
      },
    }),
  );

  check("no Scripts helper is left running", await noHelpers());
  const focus = assertUserFocusKept(userFront, "structured actions suite");
  records.focus = focus;
  check("the user's frontmost app was kept", true, focus);
  suiteContext.outcome = checks.every((entry) => entry.ok)
    ? "passed"
    : "failed";
}
