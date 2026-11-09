import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Probe, Rect } from "./agent-desk.js";
import type { AgentDeskContext } from "./agent-desk-context.js";
import { crashRecovery } from "./agent-desk-crash-recovery.js";
import { verifyEmptyDeskCycle } from "./agent-desk-empty-cycle.js";
import { pointerReport } from "./agent-desk-pointer.js";
export async function phase2(suiteContext: AgentDeskContext) {
  const {
    mode,
    guardMode,
    desk,
    collect,
    note,
    check,
    deskDisplays,
    probe,
    fixtures,
    eventually,
    fixtureState,
    fixturePids,
    call,
    windowById,
    steps,
    same,
    moved,
    resizedInPlace,
    inside,
    screenRecording,
    client,
    dir,
    pngStats,
    command,
    events,
    nowhere,
    systemAlert,
    foreground,
    pressButton,
    lockHolders,
  } = suiteContext;

  const persistStage = async (stage: string, snapshot: Probe = probe()) => {
    await writeFile(
      resolve(dir, `stage-${stage}.json`),
      JSON.stringify(
        {
          stage,
          observedAt: new Date().toISOString(),
          monotonicMs: performance.now(),
          probe: snapshot,
        },
        null,
        2,
      ),
    );
  };

  if (mode === "guard") await guardMode();
  else {
    const before = await desk("status");
    collect(before);
    const capability = before.data.capability as {
      available: boolean;
      classes: Record<string, boolean>;
      missingSelectors: string[];
    };
    note("capability reported", "info", capability);
    check(
      "no Agent Desk before enable",
      before.data.enabled === false &&
        (before.data.virtualDisplaysOnline as number[]).length === 0 &&
        deskDisplays(probe()).length === 0,
    );

    if (mode === "normal")
      await verifyEmptyDeskCycle(suiteContext, persistStage);

    const startFront = probe().frontmost;
    suiteContext.restoreApp = startFront.bundleId || undefined;
    execFileSync("/usr/bin/open", ["-g", "-n", fixtures.windows.path]);
    const firstState = await eventually(
      () => fixtureState(fixtures.windows.id),
      (s) => (s?.windows.length ?? 0) >= 1,
    );
    if (!firstState.value) throw new Error("window fixture never started");
    const wPid = firstState.value.pid;
    const wNumber = firstState.value.windows[0].number;
    fixturePids.add(wPid);
    await eventually(
      () => call("macos_observe", { app: fixtures.windows.id, limit: 50 }),
      (r) => r.ok,
    );
    const baseline = probe();
    await persistStage("before-enable", baseline);
    const originalFrame = windowById(baseline, wNumber)?.bounds;
    steps.push({ baseline: { displays: baseline.displays, originalFrame } });

    const enabled = await desk("enable");
    collect(enabled);
    if (!enabled.ok) {
      note(
        "Agent Desk creation",
        "capability-unavailable",
        enabled.error?.code === "agent_desk_owned_by_another_engine"
          ? {
              error: enabled.error,
              holders: lockHolders(String(before.data.journalPath)),
            }
          : enabled.error,
      );
      suiteContext.outcome = "capability_unavailable";
      throw new Error(`enable failed: ${enabled.error?.code}`);
    }
    const display = enabled.data.display as {
      displayId: number;
      bounds: Rect;
      scale: number;
      inScreenList: boolean;
      pixelWidth: number;
    };
    const placement = enabled.data.placement as {
      contact: { kind: string };
      sckListsDisplay: boolean | null;
      sckError?: string;
      userDisplaysMoved: unknown[];
    };
    const deskBounds = display.bounds;
    const attached = probe();
    await persistStage("after-enable", attached);
    check(
      "desk is listed by CGGetOnlineDisplayList",
      attached.displays.some((d) => d.id === display.displayId) &&
        deskDisplays(attached).length === 1,
      display,
    );
    check("desk is listed by NSScreen", display.inScreenList === true);
    check(
      "user displays did not move",
      placement.userDisplaysMoved.length === 0 &&
        baseline.displays.every((d) =>
          same(
            d.bounds,
            attached.displays.find((a) => a.id === d.id)?.bounds,
            0,
          ),
        ),
      placement,
    );
    const attachMoves = moved(baseline, attached, fixturePids);
    const attachResized = resizedInPlace(baseline, attached, fixturePids);
    if (attachResized.length)
      note(
        "windows resized in place by under 2 % when the desk attached",
        "warn",
        attachResized,
      );
    check(
      "no user window moved when the desk attached",
      attachMoves.filter((w) => w.layer === 0).length === 0,
      attachMoves,
    );
    if (attachMoves.some((w) => w.layer !== 0))
      note(
        "overlay windows (layer > 0) repositioned by their own apps on attach",
        "warn",
        attachMoves.filter((w) => w.layer !== 0),
      );
    check(
      "desk touches the user's displays only at a corner",
      placement.contact.kind === "corner",
      placement.contact,
    );
    if (placement.sckListsDisplay === null)
      note(
        "ScreenCaptureKit lists the desk",
        placement.sckError ? "blocked" : "skip",
        placement.sckError ?? "no Screen Recording grant",
      );
    else
      check(
        "ScreenCaptureKit lists the desk",
        placement.sckListsDisplay === true,
      );

    const movedResult = await desk("move", { app: fixtures.windows.id });
    collect(movedResult);
    check("move reports the window moved", movedResult.ok, movedResult);
    const onDesk = await eventually(
      () => fixtureState(fixtures.windows.id),
      (s) => s?.windows[0]?.screen === display.displayId,
    );
    const afterMove = probe();
    await persistStage("after-target-move", afterMove);
    const deskFrame = windowById(afterMove, wNumber)?.bounds;
    check(
      "moved window is on the desk (CGWindowList and NSWindow.screen)",
      onDesk.ok && !!deskFrame && inside(deskFrame, deskBounds),
      { deskFrame, deskBounds },
    );
    const visible = await eventually(
      () => fixtureState(fixtures.windows.id),
      (s) =>
        s?.windows[0]?.screen === display.displayId &&
        s?.windows[0]?.occlusionVisible === true,
      3000,
    );
    check("window on the desk reports a visible occlusion state", visible.ok, {
      msAfterLanding: visible.ms,
      onUserDisplayBeforeMove: firstState.value.windows[0].occlusionVisible
        ? "visible"
        : "occluded",
    });

    if (mode === "normal") {
      if (screenRecording) {
        await command(fixtures.windows.id, "freeze-label");
        await sleep(300);
        const shot = await client.callTool({
          name: "macos_screenshot",
          arguments: {
            app: fixtures.windows.id,
            maxLongEdge: 8192,
            maxPixels: 40000000,
          },
        });
        await command(fixtures.windows.id, "thaw-label");
        const image = (
          shot.content as { type: string; data?: string; mimeType?: string }[]
        ).find((part) => part.type === "image");
        const shotError = (
          shot.structuredContent as { error?: { code: string } } | undefined
        )?.error;
        if (shotError?.code === "screen_recording_consent_required")
          note(
            "ScreenCaptureKit captures the desk window with its content",
            "blocked",
            "macOS is waiting for the user's Screen Recording re-confirmation",
          );
        else if (image?.data) {
          const file = resolve(dir, "desk-window.png");
          await writeFile(file, Buffer.from(image.data, "base64"));
          const stats = pngStats(file, [26, 140, 77]);
          const scale = display.scale || 1;
          check(
            "ScreenCaptureKit captures the desk window with its content",
            !!deskFrame &&
              Math.abs(stats.width - deskFrame.width * scale) <= 2 &&
              stats.fractionNear > 0.4,
            { stats, deskFrame, scale },
          );
        } else
          check(
            "ScreenCaptureKit captures the desk window",
            false,
            shot.content,
          );
      } else note("ScreenCaptureKit window capture", "skip", "no permission");

      await command(fixtures.windows.id, "window 700");
      const guarded = await eventually(
        () => fixtureState(fixtures.windows.id),
        (s) =>
          (s?.windows.length ?? 0) >= 2 &&
          s?.windows[1]?.screen === display.displayId,
      );
      const escaped = guarded.value?.windows[1];
      const escapeTimeline =
        guarded.value?.timeline.filter(
          (row) => row.number === escaped?.number,
        ) ?? [];
      const appeared = guarded.value?.created.find(
        (row) => row.number === escaped?.number,
      );
      const landed = escapeTimeline.find(
        (row) => row.screen === display.displayId,
      );
      const visibleMs = appeared && landed ? landed.t - appeared.t : null;
      check(
        "new window is guarded onto the desk",
        guarded.ok &&
          !!escaped &&
          inside(
            probe().windows.find((w) => w.id === escaped.number)?.bounds ??
              escaped.frame,
            deskBounds,
          ),
        { escapeTimeline },
      );
      note("new window time on a user display (upper bound)", "info", {
        visibleMs,
        sampleIntervalMs: 50,
        firstSampleOnUserDisplay:
          escapeTimeline[0]?.screen !== display.displayId,
      });
      const afterGuard = await eventually(
        async () => {
          collect(await desk("status"));
          return events;
        },
        (list) => list.some((e) => e.type === "window_guarded"),
        3000,
      );
      check(
        "window_guarded event reported in a result",
        afterGuard.ok,
        events.filter((e) => e.type === "window_guarded"),
      );

      const frontBefore = probe().frontmost;
      const started = await call("macos_start_app", {
        app: fixtures.activator.path,
        onAgentDesk: true,
      });
      collect(started);
      check(
        "start_app onAgentDesk guards the app",
        started.ok &&
          (started.data.agentDesk as { guarded?: boolean })?.guarded === true,
        started.data.agentDesk,
      );
      const activatorOnDesk = await eventually(
        () => fixtureState(fixtures.activator.id),
        (s) => s?.windows[0]?.screen === display.displayId,
      );
      const aPid = activatorOnDesk.value?.pid ?? 0;
      const aNumber = activatorOnDesk.value?.windows[0]?.number ?? 0;
      fixturePids.add(aPid);
      const activatorOriginal = activatorOnDesk.value?.created.find(
        (row) => row.number === activatorOnDesk.value?.windows[0]?.number,
      );
      check(
        "launched app's window landed on the desk",
        activatorOnDesk.ok &&
          inside(windowById(probe(), aNumber)?.bounds ?? nowhere, deskBounds),
        { activatorOriginal },
      );
      const frontAfter = probe().frontmost;
      if (frontAfter.pid !== frontBefore.pid && systemAlert(frontAfter))
        note("launch onto the desk kept the user's app in front", "skip", {
          reason: "a system alert took focus",
          before: frontBefore,
          after: frontAfter,
        });
      else
        check(
          "launch onto the desk kept the user's app in front",
          frontAfter.pid === frontBefore.pid,
          { before: frontBefore, after: frontAfter },
        );

      if (!foreground)
        note(
          "self-activation guard",
          "skip",
          "foreground-only step (the fixture steals focus); set MACOS_COMPUTER_USE_E2E_FOREGROUND=1 to run it",
        );
      else {
        const userFront = probe().frontmost;
        const fixtureFront = fixturePids.has(userFront.pid);
        // The guard reports in the session's next result, usually this very click.
        collect(await pressButton(fixtures.activator.id, "Activate Later"));
        const activated = await eventually(
          () => fixtureState(fixtures.activator.id),
          (s) => (s?.activations.length ?? 0) >= 1,
          6000,
        );
        if (!activated.ok)
          note("self-activation guard", "capability-unavailable", {
            reason:
              "macOS ignored every self-activation request; nothing to revert",
            attempts: activated.value?.activationAttempts,
          });
        else {
          const back = await eventually(
            probe,
            (p) => p.frontmost.pid === userFront.pid,
            4000,
          );
          const aState = await fixtureState(fixtures.activator.id);
          const alertTookFocus = !back.ok && systemAlert(back.value.frontmost);
          (alertTookFocus
            ? (name: string, _ok: boolean, detail: unknown) =>
                note(name, "skip", {
                  reason: "a system alert took focus",
                  detail,
                })
            : check)(
            "self-activation reverted to the user's previous app",
            back.ok && !fixtureFront,
            {
              userFront,
              now: back.value.frontmost,
              attempts: aState?.activationAttempts,
              activatedAt: aState?.activations,
              activeForMs: aState?.resignations.length
                ? aState.resignations[aState.resignations.length - 1] -
                  aState.activations[0]
                : null,
            },
          );
          const reported = await eventually(
            async () => {
              collect(await desk("status"));
              return events;
            },
            (list) =>
              list.some(
                (e) =>
                  e.type === "target_self_activated" && e.targetPid === aPid,
              ),
            3000,
          );
          const event = reported.value.find(
            (e) => e.type === "target_self_activated" && e.targetPid === aPid,
          );
          check(
            "target_self_activated reported with the restored app",
            reported.ok &&
              event?.restored === true &&
              event?.previousPid === userFront.pid,
            event,
          );
        }
      }

      const pointerNow = probe().pointer;
      const userMoved = await call("macos_permissions");
      const idle = Number(userMoved.data.secondsSinceUserPointerMove);
      if (
        pointerNow.x === baseline.pointer.x &&
        pointerNow.y === baseline.pointer.y
      )
        check("hardware pointer unchanged", true, pointerNow);
      else if (idle < 120)
        note("hardware pointer unchanged", "skip", {
          reason: "the user moved the pointer during the run",
          baseline: baseline.pointer,
          now: pointerNow,
          secondsSinceUserPointerMove: idle,
        });
      else
        check("hardware pointer unchanged", false, {
          baseline: baseline.pointer,
          now: pointerNow,
        });
      check(
        "pointer never reported on the desk",
        !events.some((e) => e.type === "pointer_on_agent_desk"),
      );
      await pointerReport(suiteContext, baseline.pointer, deskBounds);

      await persistStage("before-release");
      const released = await desk("release", { app: fixtures.windows.id });
      await persistStage("after-release-response");
      collect(released);
      const afterRelease = (
        await eventually(
          async () => probe(),
          (p) =>
            same(windowById(p, wNumber)?.bounds, originalFrame) &&
            (!appeared ||
              same(
                p.windows.find((w) => w.id === escaped?.number)?.bounds,
                appeared.frame,
              )),
          2000,
        )
      ).value;
      await persistStage("after-target-return", afterRelease);
      check(
        "released window is back at its original frame",
        same(windowById(afterRelease, wNumber)?.bounds, originalFrame),
        { now: windowById(afterRelease, wNumber)?.bounds, originalFrame },
      );
      check(
        "guarded window is back where it appeared",
        !!appeared &&
          same(
            afterRelease.windows.find((w) => w.id === escaped?.number)?.bounds,
            appeared.frame,
          ),
        {
          now: afterRelease.windows.find((w) => w.id === escaped?.number)
            ?.bounds,
          appeared: appeared?.frame,
        },
      );

      await persistStage("before-disable");
      const disabled = await desk("disable");
      await persistStage("after-disable-response");
      collect(disabled);
      check(
        "disable removed the desk",
        disabled.data.destroyed === true,
        disabled,
      );
      const afterDisable = (
        await eventually(
          async () => probe(),
          (p) =>
            !!activatorOriginal &&
            same(windowById(p, aNumber)?.bounds, activatorOriginal.frame),
          2000,
        )
      ).value;
      await persistStage("after-disable-target-return", afterDisable);
      check(
        "launched app's window restored to where it opened",
        !!activatorOriginal &&
          same(
            windowById(afterDisable, aNumber)?.bounds,
            activatorOriginal.frame,
          ),
        {
          now: windowById(afterDisable, aNumber)?.bounds,
          opened: activatorOriginal?.frame,
        },
      );
    } else {
      await crashRecovery(suiteContext, originalFrame, wNumber);
    }

    const final = await eventually(
      probe,
      (p) => deskDisplays(p).length === 0,
      5000,
    );
    await persistStage("display-offline", final.value);
    check("no virtual display remains (CGGetOnlineDisplayList)", final.ok, {
      displays: final.value.displays,
    });
    check(
      "user displays unchanged after the cycle",
      baseline.displays.every((d) =>
        same(
          d.bounds,
          final.value.displays.find((f) => f.id === d.id)?.bounds,
          0,
        ),
      ),
    );
    // Apps re-lay out overlays asynchronously after a display change; let them settle.
    await sleep(1500);
    const cycleProbe = probe();
    await persistStage("after-cycle-settle", cycleProbe);
    const cycleMoves = moved(baseline, cycleProbe, fixturePids);
    const cycleResized = resizedInPlace(baseline, cycleProbe, fixturePids);
    if (cycleResized.length)
      note(
        "windows resized in place by under 2 % over the full cycle",
        "warn",
        cycleResized,
      );
    check(
      "no user window (layer 0) moved over the full cycle",
      cycleMoves.filter((w) => w.layer === 0).length === 0,
      cycleMoves.filter((w) => w.layer === 0),
    );
    const overlays = cycleMoves.filter((w) => w.layer !== 0);
    if (overlays.length)
      note(
        "overlay windows (layer > 0) repositioned by their own apps after the display change",
        "warn",
        overlays,
      );
    else check("no overlay window moved over the full cycle", true);
    await call("turn_ended");
  }
}
