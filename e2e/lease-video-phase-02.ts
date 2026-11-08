import { execFileSync, spawn } from "node:child_process";
import { foregroundTests } from "./focus-guard.js";
export async function phase2(suiteContext: {
  skipped: typeof import("./lease-video.js").skipped;
  setPolicy: typeof import("./lease-video.js").setPolicy;
  apps: typeof import("./lease-video.js").apps;
  statePath: typeof import("./lease-video.js").statePath;
  pids: typeof import("./lease-video.js").pids;
  until: typeof import("./lease-video.js").until;
  state: typeof import("./lease-video.js").state;
  call: typeof import("./lease-video.js").call;
  js: typeof import("./lease-video.js").js;
  check: typeof import("./lease-video.js").check;
  observeTarget: typeof import("./lease-video.js").observeTarget;
  quietUser: typeof import("./lease-video.js").quietUser;
  pointer: typeof import("./lease-video.js").pointer;
  steps: typeof import("./lease-video.js").steps;
  hidIdle: typeof import("./lease-video.js").hidIdle;
  userRestored: typeof import("./lease-video.js").userRestored;
  pointerCheck: typeof import("./lease-video.js").pointerCheck;
  samePoint: typeof import("./lease-video.js").samePoint;
  clipboard: typeof import("./lease-video.js").clipboard;
  owned: typeof import("./lease-video.js").owned;
  injector: typeof import("./lease-video.js").injector;
  shiftReleased: typeof import("./lease-video.js").shiftReleased;
  permissions: typeof import("./lease-video.js").permissions;
  tools: typeof import("./lease-video.js").tools;
  originalFrontmost: typeof import("./lease-video.js").originalFrontmost;
  originalPolicy: typeof import("./lease-video.js").originalPolicy;
}) {
  const {
    skipped,
    setPolicy,
    apps,
    statePath,
    pids,
    until,
    state,
    call,
    js,
    check,
    observeTarget,
    quietUser,
    pointer,
    steps,
    hidIdle,
    userRestored,
    pointerCheck,
    samePoint,
    clipboard,
    owned,
    injector,
    shiftReleased,
    permissions,
    tools,
  } = suiteContext;

  // A–F. Foreground leases: they take the user's focus, so they need explicit opt-in.
  if (!foregroundTests) skipped("foreground lease steps A-F");
  else {
    await setPolicy("always");
    execFileSync("open", ["-g", "-n", apps.user, "--args", statePath("user")]);
    pids.user = (
      await until(
        () => state("user"),
        (row) => row.pid > 0,
        "user",
      )
    ).pid;
    await call("macos_activate_app", { app: String(pids.user) });
    const userBefore = await until(
      () => state("user"),
      (row) => row.active && row.firstResponder === "lease-user-field",
      "user app frontmost with focused field",
    );
    const refusal = await js(
      `globalThis.target = await cua.getApp(${JSON.stringify(String(pids.target))}); try { await target.paste("**base**", {format:"md"}); nodeRepl.write("RESULT:pasted"); } catch (error) { nodeRepl.write("RESULT:" + error.message); }`,
    );
    check(
      "background formatted paste is refused without a lease",
      refusal.includes("rich_paste_requires_foreground"),
    );
    const shortcut = await call("macos_press_key", {
      observationId: (await observeTarget()).observationId,
      key: "cmd+k",
    });
    check(
      "background key equivalent without a menu item is refused without a lease",
      shortcut.error?.code === "shortcut_requires_foreground",
      shortcut.error,
    );

    // B. Lease: formatted paste through cua with the default 2 s idle threshold.
    await quietUser("B");
    const startedB = Date.now();
    const pointerB = await pointer();
    const targetB = await state("target");
    const pasted = await js(
      `for (let i = 0; i < 12; i++) { const s = await target.getAXState({emit:false, disableDiffing:true}); if (!s.includes("External input interrupted")) break; await new Promise((r) => setTimeout(r, 800)); } try { await target.paste("**Lease bold** plain tail", {format:"md", foreground:"lease"}); nodeRepl.write("RESULT:" + JSON.stringify(await target.getLastLease())); } catch (error) { nodeRepl.write("ERROR:" + error.message); }`,
    );
    const leaseText = pasted.match(/RESULT:(\{.*\})/s)?.[1];
    check(
      "lease paste returned a lease report",
      Boolean(leaseText),
      pasted.slice(-600),
    );
    const lease = leaseText ? JSON.parse(leaseText) : {};
    // Diagnostics: input monitor sources and the user's idle time when the lease failed.
    if (!leaseText)
      steps.push({ idle: hidIdle(), ...(await call("macos_feedback")).data });
    const targetAfterB = await until(
      () => state("target"),
      (row) => row.richText.includes("plain tail"),
      "pasted text in target",
    ).catch(() => state("target"));
    check(
      "bold survived the leased formatted paste",
      targetAfterB.boldText.includes("Lease bold") &&
        !targetAfterB.boldText.includes("plain tail"),
      { richText: targetAfterB.richText, boldText: targetAfterB.boldText },
    );
    check(
      "target was activated exactly once for the lease",
      targetAfterB.activations === targetB.activations + 1,
      { before: targetB.activations, after: targetAfterB.activations },
    );
    await userRestored("lease paste", userBefore);
    const pointerAfterB = await pointer();
    pointerCheck(
      "pointer unchanged after lease paste",
      samePoint(pointerAfterB, pointerB),
      startedB,
      { before: pointerB, after: pointerAfterB },
    );
    check(
      "lease paste reports restoration and timings",
      lease.activated === true &&
        lease.restored?.app === "restored" &&
        ["same", "refocused"].includes(lease.restored?.element) &&
        ["same", "refocused"].includes(lease.restored?.window) &&
        lease.restored?.pointer === "unchanged" &&
        lease.timings?.foregroundMs > 0,
      lease,
    );
    // Restoration completes right after the paste returns; types only in evidence, never contents.
    const restoredClipboard = await until(
      async () => clipboard("read") as typeof owned,
      (value) => JSON.stringify(value) === JSON.stringify(owned),
      "clipboard restored",
      2000,
    ).catch(() => clipboard("read") as typeof owned);
    check(
      "clipboard restored after leased paste",
      JSON.stringify(restoredClipboard) === JSON.stringify(owned),
      (restoredClipboard?.items ?? []).map((item) =>
        item.entries.map((entry) => entry.mimeType),
      ),
    );

    // C. Lease: key equivalent without a menu item (direct tool); the target warps the pointer
    // like a game capturing the cursor, and the lease warps it back.
    await quietUser("C");
    const observationC = await observeTarget();
    const startedC = Date.now();
    const pointerC = await pointer();
    const keyLease = await call("macos_press_key", {
      observationId: observationC.observationId,
      key: "cmd+k",
      foreground: "lease",
      leaseIdleMs: 1000,
    });
    const reportC = keyLease.data.lease as {
      restored?: Record<string, string>;
      timings?: Record<string, number>;
    };
    const targetC = await until(
      () => state("target"),
      (row) => row.shortcutCount > 0,
      "target handled the leased key equivalent",
      3000,
    ).catch(() => state("target"));
    check("leased key equivalent was dispatched", keyLease.ok, keyLease.error);
    check(
      "target handled the key equivalent once and moved the pointer",
      targetC.shortcutCount === 1 &&
        targetC.warps.length === 1 &&
        Math.abs((targetC.warps[0]?.toX ?? 0) - pointerC.x - 60) < 1,
      { shortcutCount: targetC.shortcutCount, warps: targetC.warps, pointerC },
    );
    const pointerAfterC = await pointer();
    pointerCheck(
      "lease warped the pointer back to where it was",
      // A warped cursor lands on whole points; the worker allows 1.5 pt the same way.
      samePoint(pointerAfterC, pointerC, 1.5) &&
        reportC?.restored?.pointer === "restored",
      startedC,
      { report: reportC, before: pointerC, after: pointerAfterC },
    );
    await userRestored("lease shortcut", userBefore);

    // C2. delivery "foreground" on the background target runs as a lease under "always"
    // (docs/features/tool-loop.md, section 6): one activation, the user's app back afterwards.
    await quietUser("C2");
    const beforeC2 = await state("target");
    const upgraded = await call("macos_press_key", {
      observationId: (await observeTarget()).observationId,
      key: "cmd+k",
      delivery: "foreground",
      leaseIdleMs: 1000,
    });
    const targetC2 = await until(
      () => state("target"),
      (row) => row.shortcutCount > beforeC2.shortcutCount,
      "target handled the key sent with delivery foreground",
      3000,
    ).catch(() => state("target"));
    check(
      'delivery "foreground" ran as a foreground lease',
      upgraded.ok &&
        upgraded.data.deliveryUpgrade === "foreground_lease" &&
        (upgraded.data.lease as { activated?: boolean } | undefined)
          ?.activated === true &&
        targetC2.shortcutCount === beforeC2.shortcutCount + 1 &&
        targetC2.activations === beforeC2.activations + 1,
      { result: upgraded.data, error: upgraded.error },
    );
    await userRestored("delivery foreground", userBefore);

    // D. Abort: external-process input to the leased target (intervention monitor).
    await quietUser("D");
    const observationD = await observeTarget();
    const eventsBeforeD = (await state("target")).events.length;
    const pendingD = call("macos_press_key", {
      observationId: observationD.observationId,
      key: "shift",
      durationMs: 5000,
      foreground: "lease",
      leaseIdleMs: 1000,
    });
    await until(
      () => state("target"),
      (row) =>
        row.events
          .slice(eventsBeforeD > 50 ? 0 : eventsBeforeD)
          .some(
            (event) =>
              event.type === 12 &&
              (event.flags & 0x20000) !== 0 &&
              event.active,
          ),
      "held shift reached the leased target",
    );
    const injectedAt = Date.now();
    execFileSync(injector, [String(pids.target)]);
    const abortD = await pendingD;
    const targetD = await until(
      () => state("target"),
      (row) => shiftReleased(row.events),
      "held shift released after external input",
      3000,
    ).catch(() => state("target"));
    check(
      "external input to the target aborts the leased action",
      !abortD.ok &&
        [
          "user_interaction_active",
          "user_intervention_requires_observation",
        ].includes(abortD.error?.code ?? ""),
      { error: abortD.error, abortedAfterMs: Date.now() - injectedAt },
    );
    check(
      "held shift was released after the abort",
      shiftReleased(targetD.events),
    );
    await userRestored("external-input abort", userBefore);
    check(
      "no modifier latched after external-input abort",
      Number((await permissions()).modifierFlags) === 0,
    );

    // E. Abort: OS-delivered pointer input at the HID tap during the lease (lease input guard).
    await quietUser("E");
    const observationE = await observeTarget();
    const eventsBeforeE = (await state("target")).events.length;
    const pendingE = call("macos_press_key", {
      observationId: observationE.observationId,
      key: "shift",
      durationMs: 5000,
      foreground: "lease",
      leaseIdleMs: 1000,
    });
    await until(
      () => state("target"),
      (row) =>
        row.events
          .slice(eventsBeforeE > 50 ? 0 : eventsBeforeE)
          .some(
            (event) =>
              event.type === 12 &&
              (event.flags & 0x20000) !== 0 &&
              event.active,
          ),
      "held shift reached the leased target (E)",
    );
    execFileSync(tools, ["hid-move", "250", "50"]);
    const abortE = await pendingE;
    const targetE = await until(
      () => state("target"),
      (row) => shiftReleased(row.events.slice(-10)),
      "held shift released after pointer input",
      3000,
    ).catch(() => state("target"));
    check(
      "pointer input during the lease aborts the leased action",
      !abortE.ok &&
        ["user_input_during_lease", "user_interaction_active"].includes(
          abortE.error?.code ?? "",
        ),
      abortE.error,
    );
    // The lease's input guard and the per-app intervention monitor both watch for the user;
    // whichever sees the pointer first stops the action (the monitor won on a macOS 27 VM).
    steps.push({
      pointerAbortSource:
        abortE.error?.code === "user_input_during_lease"
          ? "lease input guard"
          : "intervention monitor",
    });
    check(
      "held shift was released after the pointer abort",
      shiftReleased(targetE.events.slice(-10)),
    );
    await userRestored("pointer abort", userBefore);

    // F. A busy user: no idle window within the timeout, nothing activated or sent.
    await Bun.sleep(1200);
    const targetF = await state("target");
    const observationF = await observeTarget();
    const mover = spawn(tools, ["hid-move", "3000", "100"], {
      stdio: "ignore",
    });
    await Bun.sleep(150);
    const busy = await call("macos_press_key", {
      observationId: observationF.observationId,
      key: "cmd+k",
      foreground: "lease",
      leaseIdleMs: 1000,
      leaseTimeoutMs: 1500,
    });
    await new Promise((done) => mover.once("exit", done));
    const targetAfterF = await state("target");
    check(
      // Rust reports a busy user with the target monitor's single code (coordinator decision).
      "busy user fails user_interaction_active",
      busy.error?.code === "user_interaction_active",
      busy.error,
    );
    check(
      "nothing activated or sent while the user was busy",
      targetAfterF.activations === targetF.activations &&
        targetAfterF.shortcutCount === targetF.shortcutCount,
    );
    check(
      "user app stayed frontmost while busy",
      Number((await permissions()).frontmostPid) === pids.user,
    );
    if (suiteContext.originalFrontmost)
      await call("macos_activate_app", {
        app: String(suiteContext.originalFrontmost),
      });
    await setPolicy(suiteContext.originalPolicy?.mode ?? "never");
  }
}
