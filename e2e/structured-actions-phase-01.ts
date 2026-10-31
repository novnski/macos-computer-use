// Ordered structured-actions scenario phase 1; the entry owns cleanup and artifacts.

import { scenario1 } from "./structured-actions-case-01-real-cli-list-matches-shortcuts-list.js";
import { scenario2 } from "./structured-actions-case-02-real-cli-an-unknown-name-is-refused-nothing-runs.js";
import { scenario3 } from "./structured-actions-case-03-app-intents-discovery-read-only.js";
import { scenario4 } from "./structured-actions-case-04-fixture-cli-list-folders-names-with-parentheses.js";
import { scenario5 } from "./structured-actions-case-05-ambiguous-and-unknown-names-never-pick-a-shortcut.js";
import { scenario6 } from "./structured-actions-case-06-text-json-and-file-inputs-with-captured-output.js";
import { scenario7 } from "./structured-actions-case-07-after-a-shortcut-an-observation-free-command-waits-for-a-look.js";
import { scenario8 } from "./structured-actions-case-08-output-bounds-binary-output-and-outputpath.js";
import { scenario9 } from "./structured-actions-case-09-a-failing-shortcut-reports-its-error-outcome-unknown.js";
import { scenario10 } from "./structured-actions-case-10-timeout-stops-the-cli-and-reports-an-unknown-outcome.js";
import { scenario11 } from "./structured-actions-case-11-mcp-cancellation-ends-the-run-the-session-keeps-its-connection.js";
import { scenario12 } from "./structured-actions-case-12-activity-timeline-records-shortcut-runs-without-content.js";
import { scenario13 } from "./structured-actions-case-13-js-cua-shortcuts-and-a-cell-timeout-ending-a-run.js";
import { scenario14 } from "./structured-actions-case-14-scripts-run-in-the-helper-without-the-worker-s-grants.js";
import { scenario15 } from "./structured-actions-case-15-a-script-that-ran-makes-the-last-look-stale-for-a-plain-key.js";
import { scenario16 } from "./structured-actions-case-16-apple-events-reach-the-target-only-as-macos-allows-never-with-a-.js";
import {
  alive,
  firstKey,
  gone,
  helperProcesses,
  noHelpers,
  outputOf,
  scriptValue,
  sleep,
  waitForPid,
} from "./structured-actions-support.js";

export async function phase1(suiteContext: {
  makeClient: typeof import("./structured-actions.js").makeClient;
  envA: typeof import("./structured-actions.js").envA;
  check: typeof import("./structured-actions.js").check;
  step: typeof import("./structured-actions.js").step;
  records: typeof import("./structured-actions.js").records;
  scripted: typeof import("./structured-actions.js").scripted;
  envB: typeof import("./structured-actions.js").envB;
  workerPidB: typeof import("./structured-actions.js").workerPidB;
  ids: typeof import("./structured-actions.js").ids;
  fakeRuns: typeof import("./structured-actions.js").fakeRuns;
  consentPrompts: typeof import("./structured-actions.js").consentPrompts;
  directory: typeof import("./structured-actions.js").directory;
  apps: typeof import("./structured-actions.js").apps;
  roles: typeof import("./structured-actions.js").roles;
}) {
  const {
    makeClient,
    envA,
    check,
    step,
    records,
    scripted,
    envB,
    ids,
    fakeRuns,
    consentPrompts,
    directory,
    apps,
    roles,
  } = suiteContext;

  // ============================================================ worker A: the real shortcuts CLI
  const a = await makeClient("structured-e2e-real", envA);
  const permissionsA = await a.call("macos_permissions");
  check(
    "worker A (real CLI) answers on a private socket",
    Number(permissionsA.data.pid) > 0,
    permissionsA.data.bundlePath,
  );

  await step("real CLI: list matches shortcuts list", async () =>
    scenario1({ a, records, check, firstKey }),
  );

  await step("real CLI: an unknown name is refused, nothing runs", async () =>
    scenario2({ a, check }),
  );

  await step("App Intents discovery (read-only)", async () =>
    scenario3({ a, records, check, firstKey, scripted }),
  );

  // ============================================================ worker B: fixture CLI and scripts
  const b = await makeClient("structured-e2e", envB);
  const permissionsB = await b.call("macos_permissions");
  suiteContext.workerPidB = Number(permissionsB.data.pid);
  records.workerPermissions = {
    accessibility: permissionsB.data.accessibility,
    screenRecording: permissionsB.data.screenRecording,
  };
  check("worker B (fixture CLI) answers", suiteContext.workerPidB > 0);
  const consent = await b.call("macos_consent");
  check(
    "app rules are off by default",
    (consent.data.settings as { enforced?: boolean })?.enforced === false,
    consent.data.settings,
  );

  await step("fixture CLI: list, folders, names with parentheses", async () =>
    scenario4({ b, check, ids }),
  );

  await step("ambiguous and unknown names never pick a shortcut", async () =>
    scenario5({ b, check, fakeRuns, ids }),
  );

  await step("text, JSON and file inputs with captured output", async () =>
    scenario6({
      b,
      check,
      fakeRuns,
      ids,
      outputOf,
      consentPrompts,
      get workerPidB() {
        return suiteContext.workerPidB;
      },
      set workerPidB(value) {
        suiteContext.workerPidB = value;
      },
      firstKey,
      directory,
    }),
  );

  // A shortcut can change any app and returns no observation: every app waits for a look before
  // an observation-free command (tool-loop.md, section 14; review of e51d009).
  await step(
    "after a shortcut, an observation-free command waits for a look",
    async () => scenario7({ apps, b, check }),
  );

  await step("output bounds, binary output and outputPath", async () =>
    scenario8({ b, outputOf, check, directory }),
  );

  await step(
    "a failing shortcut reports its error, outcome unknown",
    async () => scenario9({ b, check }),
  );

  await step("timeout stops the CLI and reports an unknown outcome", async () =>
    scenario10({ b, waitForPid, directory, ids, check, alive }),
  );

  await step(
    "MCP cancellation ends the run; the session keeps its connection",
    async () =>
      scenario11({
        directory,
        ids,
        b,
        waitForPid,
        check,
        alive,
        gone,
        records,
        outputOf,
      }),
  );

  await step(
    "activity timeline records shortcut runs without content",
    async () => scenario12({ b, records, check }),
  );

  await step("js: cua.shortcuts and a cell timeout ending a run", async () =>
    scenario13({ directory, ids, b, check, waitForPid, gone, records }),
  );

  // ------------------------------------------------------------ scripts
  const helperBefore = helperProcesses();
  check(
    "no Scripts helper is running before the script steps",
    helperBefore.length === 0,
    helperBefore,
  );

  await step(
    "scripts run in the helper without the worker's grants",
    async () =>
      scenario14({
        b,
        scripted,
        records,
        check,
        scriptValue,
        consentPrompts,
        get workerPidB() {
          return suiteContext.workerPidB;
        },
        set workerPidB(value) {
          suiteContext.workerPidB = value;
        },
        permissionsB,
        sleep,
        firstKey,
        noHelpers,
        roles,
      }),
  );
  // A script changes its app where no look showed it: an observation-free plain key waits for the
  // next look (review of 354cadd).
  await step(
    "a script that ran makes the last look stale for a plain key",
    async () => scenario15({ b, scripted, check }),
  );

  await step(
    "Apple Events reach the target only as macOS allows, never with a prompt",
    async () => scenario16({ b, scripted, records, check, scriptValue }),
  );
  return { b };
}
