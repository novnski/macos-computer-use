import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { foregroundTests } from "./focus-guard.js";
export async function phase1(suiteContext: {
  permissions: typeof import("./lease-video.js").permissions;
  screenRecording: typeof import("./lease-video.js").screenRecording;
  originalFrontmost: typeof import("./lease-video.js").originalFrontmost;
  originalPolicy: typeof import("./lease-video.js").originalPolicy;
  originalClipboard: typeof import("./lease-video.js").originalClipboard;
  clipboard: typeof import("./lease-video.js").clipboard;
  owned: typeof import("./lease-video.js").owned;
  steps: typeof import("./lease-video.js").steps;
  apps: typeof import("./lease-video.js").apps;
  statePath: typeof import("./lease-video.js").statePath;
  pids: typeof import("./lease-video.js").pids;
  until: typeof import("./lease-video.js").until;
  state: typeof import("./lease-video.js").state;
  call: typeof import("./lease-video.js").call;
  targetWindow: typeof import("./lease-video.js").targetWindow;
  pointer: typeof import("./lease-video.js").pointer;
  check: typeof import("./lease-video.js").check;
  focusChanged: typeof import("./lease-video.js").focusChanged;
  skipped: typeof import("./lease-video.js").skipped;
  observeTarget: typeof import("./lease-video.js").observeTarget;
  js: typeof import("./lease-video.js").js;
}) {
  const {
    permissions,
    clipboard,
    owned,
    steps,
    apps,
    statePath,
    pids,
    until,
    state,
    call,
    pointer,
    check,
    focusChanged,
    skipped,
    observeTarget,
    js,
  } = suiteContext;

  const initial = await permissions();
  assert.equal(
    initial.accessibility,
    true,
    "Accessibility permission required; UI verification blocked",
  );
  suiteContext.screenRecording = initial.screenRecording === true;
  suiteContext.originalFrontmost = Number(initial.frontmostPid);
  suiteContext.originalPolicy =
    initial.foregroundPolicy as typeof suiteContext.originalPolicy;
  // Only the foreground lease paste touches the clipboard.
  if (foregroundTests) {
    suiteContext.originalClipboard = clipboard("read"); // memory only, never written to evidence
    clipboard("write", owned);
  }
  steps.push({ worker: { pid: initial.pid, buildId: initial.buildId } });

  execFileSync("open", [
    "-g",
    "-n",
    apps.target,
    "--args",
    statePath("target"),
  ]);
  pids.target = (
    await until(
      () => state("target"),
      (row) => row.pid > 0,
      "target",
    )
  ).pid;
  await until(
    async () =>
      (await call("macos_observe", { app: String(pids.target) })).data as {
        elements?: { role: string }[];
      },
    (row) => Boolean(row.elements?.some((item) => item.role === "AXTextArea")),
    "target editor in the accessibility tree",
  );
  suiteContext.targetWindow = Number(
    (
      (await call("macos_observe", { app: String(pids.target) })).data
        .windows as { windowId: number }[]
    )[0]?.windowId,
  );
  steps.push({
    fixtures: pids,
    targetWindow: suiteContext.targetWindow,
    pointer: await pointer(),
  });
  check(
    "launching the background target kept the user's foreground",
    !focusChanged("target launch"),
  );

  // P. The user's foreground policy, readable but never settable by callers.
  check(
    "macos_permissions reports the foreground policy",
    ["never", "when_idle", "always"].includes(
      suiteContext.originalPolicy?.mode ?? "",
    ),
    suiteContext.originalPolicy,
  );
  if (suiteContext.originalPolicy?.mode !== "never")
    skipped(
      "policy refusals",
      `the user's policy is ${suiteContext.originalPolicy?.mode}; refusal checks need the default "never"`,
    );
  else {
    const targetP = await state("target");
    const leaseRefused = await call("macos_press_key", {
      observationId: (await observeTarget()).observationId,
      key: "cmd+k",
      foreground: "lease",
    });
    check(
      "policy never refuses a direct-tool lease",
      leaseRefused.error?.code === "foreground_blocked_by_policy",
      leaseRefused.error,
    );
    // delivery "foreground" on a background app (docs/features/tool-loop.md, section 6): refused
    // with the exact alternative, and a background shortcut refusal names the route the policy allows.
    const deliveryRefused = await call("macos_press_key", {
      observationId: (await observeTarget()).observationId,
      key: "cmd+k",
      delivery: "foreground",
    });
    check(
      'policy never refuses delivery "foreground" and names delivery "background"',
      deliveryRefused.error?.code === "foreground_blocked_by_policy" &&
        deliveryRefused.error.message.includes('delivery "background"'),
      deliveryRefused.error,
    );
    const shortcutRefused = await call("macos_press_key", {
      observationId: (await observeTarget()).observationId,
      key: "cmd+k",
    });
    check(
      "a background shortcut refusal says the policy keeps the app in the background",
      shortcutRefused.error?.code === "shortcut_requires_foreground" &&
        shortcutRefused.error.message.includes('"never"') &&
        !shortcutRefused.error.message.includes("activate the app"),
      shortcutRefused.error,
    );
    const activateRefused = await call("macos_activate_app", {
      app: String(pids.target),
    });
    check(
      "policy never refuses macos_activate_app",
      activateRefused.error?.code === "foreground_blocked_by_policy",
      activateRefused.error,
    );
    const cuaRefused = await js(
      `globalThis.target = await cua.getApp(${JSON.stringify(String(pids.target))}); const out = []; for (const run of [() => target.paste("**x**", {format:"md", foreground:"lease"}), () => target.activate()]) { try { await run(); out.push("ran"); } catch (error) { out.push(String(error?.message ?? error).includes("foreground_blocked_by_policy") ? "foreground_blocked_by_policy" : String(error?.message ?? error).slice(0, 120)); } } nodeRepl.write("RESULT:" + JSON.stringify(out));`,
    );
    check(
      "policy never refuses cua leases and app.activate()",
      cuaRefused.includes(
        'RESULT:["foreground_blocked_by_policy","foreground_blocked_by_policy"]',
      ),
      cuaRefused.slice(-300),
    );
    const policyAgain = (await permissions()).foregroundPolicy as {
      mode?: string;
    };
    const targetAfterP = await state("target");
    check(
      "refusals activated and sent nothing",
      targetAfterP.activations === targetP.activations &&
        targetAfterP.shortcutCount === targetP.shortcutCount &&
        policyAgain?.mode === "never",
      { before: targetP.activations, after: targetAfterP.activations },
    );
    check(
      "policy refusals kept the user's foreground",
      !focusChanged("policy refusals"),
    );
  }
}
