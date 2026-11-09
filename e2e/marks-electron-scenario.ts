import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  assertUserFocusKept,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { runOcclusion } from "./marks-occlusion.js";
import {
  physicalMarksArgs,
  planPhysicalMarksPlacement,
  requirePhysicalMarksPlacement,
} from "./marks-physical-placement.js";
import {
  assertBehindUser,
  type Box,
  type Control,
  call,
  centre,
  check,
  command,
  coverage,
  type Distraction,
  dir,
  electron,
  inside,
  launched,
  type Observation,
  observeMarks,
  quitFixtures,
  readJSON,
  readWindowOrder,
  records,
  stopFixture,
  summary,
  until,
  unverified,
} from "./marks-runtime.js";
export type ElectronState = {
  pid: number;
  ready: boolean;
  counter: number;
  value: string;
  clicks: string[];
  canvasClicks: string[];
  fakeVisible: boolean;
  revealed?: boolean;
  becameActive?: boolean;
  visibility: string;
  focused: boolean;
  content: Box;
  canvasControls?: Control[];
  window?: Box;
};
export async function runElectronScenario() {
  // ---- I. Electron ----------------------------------------------------------------------------
  const electronSummary: Record<string, unknown> = {};
  summary.electron = electronSummary;
  if ("blocked" in electron) {
    electronSummary.blocked = electron.blocked;
    check("electron fixture is available", false, electron.blocked);
  } else {
    electronSummary.version = electron.version;
    electronSummary.source = electron.source;
    const electronStatePath = resolve(dir, "electron.json");
    // Refuse to go on if the fixture ever became the active app: quit everything at once.
    const readElectron = async () => {
      const value = await readJSON<ElectronState>(electronStatePath);
      if (value.becameActive) {
        quitFixtures();
        throw new Error(
          "The Electron fixture became the active app; all fixtures were quit and the suite stopped.",
        );
      }
      return value;
    };
    const placement = planPhysicalMarksPlacement(readWindowOrder(), {
      width: 900,
      height: 620,
    });
    electronSummary.placement = placement;
    const focusBefore = frontmostApp();
    const electronApp = await launchInBackground(
      electron.app,
      // Electron is Chromium: keep it off the login keychain ("Chromium Safe Storage" prompts).
      [
        electronStatePath,
        "--use-mock-keychain",
        "--password-store=basic",
        ...physicalMarksArgs(placement),
      ],
      async () => (await readElectron()).pid,
      30000,
    );
    launched.push(electronApp);
    const ready = await until(
      readElectron,
      (value) => value.ready && (value.canvasControls?.length ?? 0) === 3,
      20000,
    );
    if (!ready)
      throw new Error("Electron fixture did not publish ready canvas geometry");
    await Bun.sleep(500);
    const hidden = assertBehindUser("electron ordered in (invisible)", [
      ready.pid,
    ]);
    const hiddenWindow = requirePhysicalMarksPlacement(
      hidden,
      placement,
      ready.pid,
      false,
    );
    await command(electronStatePath, "reveal");
    if (!(await until(readElectron, (value) => value.revealed === true, 3000)))
      throw new Error("Electron fixture did not acknowledge reveal");
    await until(
      async () => readWindowOrder(),
      (value) =>
        value.windows.some(
          (window) => window.id === hiddenWindow.id && window.alpha > 0.99,
        ),
      3000,
    );
    const revealed = assertBehindUser("electron revealed", [ready.pid]);
    const visibleWindow = requirePhysicalMarksPlacement(
      revealed,
      placement,
      ready.pid,
      true,
    );
    electronSummary.placementReadback = { hiddenWindow, visibleWindow };
    electronSummary.coveredAfterReveal = coverage(revealed, visibleWindow.id);
    const occludedFindings: Record<string, unknown>[] = [];
    // Under a cover window, measure Chromium behavior separately from strict visible input.
    const measureOccluded = (name: string, passed: boolean, detail?: unknown) =>
      occludedFindings.push({ name, worked: passed, detail });
    let focusTaken = false;
    try {
      assertUserFocusKept(focusBefore, "electron launch");
    } catch (error) {
      focusTaken = true;
      electronSummary.focusTaken = String(error);
    }
    const launchState = await readElectron().catch(() => undefined);
    check(
      "electron: launched in the background without taking focus",
      !focusTaken &&
        Boolean(launchState) &&
        launchState?.focused !== true &&
        launchState?.becameActive !== true,
      {
        ready: Boolean(ready),
        focused: launchState?.focused,
        becameActive: launchState?.becameActive,
        frontmost: frontmostApp(),
      },
    );
    if (focusTaken) {
      unverified.push({
        step: "electron",
        reason:
          "The Electron fixture took the user's focus; its checks were stopped.",
      });
      electronApp.kill();
    } else {
      const electronPid = String(ready.pid);
      // AXManualAccessibility: how long the web tree takes to appear.
      const firstRead = (await call("macos_observe", { app: electronPid }))
        .data as unknown as Observation;
      const hasWebTree = (observation: Observation) =>
        (observation.elements ?? []).some(
          (element) => element.role === "AXWebArea",
        ) &&
        (observation.elements ?? []).some(
          (element) =>
            element.role === "AXButton" && element.title === "Increment",
        );
      const started = Date.now();
      let webObservation = firstRead;
      while (!hasWebTree(webObservation) && Date.now() - started < 10000) {
        await Bun.sleep(250);
        webObservation = (await call("macos_observe", { app: electronPid }))
          .data as unknown as Observation;
      }
      electronSummary.webTree = {
        firstObservationHadIt: hasWebTree(firstRead),
        appearedAfterMs: hasWebTree(webObservation)
          ? Date.now() - started
          : null,
        webAccessibility: webObservation.webAccessibility,
        elements: webObservation.elements?.length,
      };
      check(
        "electron: AXManualAccessibility accepted and the web tree appears",
        hasWebTree(webObservation) &&
          webObservation.webAccessibility?.manualAccessibility === "accepted",
        electronSummary.webTree,
      );
      check(
        "electron: axQuality rich",
        webObservation.axQuality?.level === "rich",
        webObservation.axQuality,
      );
      electronSummary.axQuality = webObservation.axQuality;
      const find = (observation: Observation, role: string, title: string) =>
        (observation.elements ?? []).find(
          (element) =>
            element.role === role &&
            (element.title === title || element.description === title),
        );
      // AX click.
      let current = (await call("macos_observe", { app: electronPid }))
        .data as unknown as Observation;
      const increment = find(current, "AXButton", "Increment");
      if (increment)
        await call("macos_click", {
          observationId: current.observationId,
          elementId: increment.elementId,
        });
      const counted = await until(
        readElectron,
        (value) => value.counter >= 1,
        3000,
      );
      check(
        "electron: AX click on a web button",
        counted?.counter === 1,
        counted?.counter,
      );
      // Coordinate click in the background.
      current = (await call("macos_observe", { app: electronPid }))
        .data as unknown as Observation;
      const second = find(current, "AXButton", "Second Button");
      if (second?.bounds)
        await call("macos_click", {
          observationId: current.observationId,
          ...centre(second.bounds),
        });
      const secondClicked = await until(
        readElectron,
        (value) => value.clicks.includes("second"),
        3000,
      );
      check(
        "electron: background coordinate click",
        Boolean(secondClicked),
        (await readElectron()).clicks,
      );
      // Typing into the web text field.
      current = (await call("macos_observe", { app: electronPid }))
        .data as unknown as Observation;
      const field = (current.elements ?? []).find(
        (element) => element.role === "AXTextField",
      );
      if (field?.bounds) {
        await call("macos_click", {
          observationId: current.observationId,
          ...centre(field.bounds),
        });
        const focusedObservation = await until(
          async () =>
            (await call("macos_observe", { app: electronPid }))
              .data as unknown as Observation,
          (value) =>
            (value.elements ?? []).some(
              (element) =>
                element.elementId === field.elementId &&
                element.focused === true,
            ),
          3000,
        );
        records.push({
          name: "electron field focus before typing",
          observation: focusedObservation,
          fixture: await readElectron(),
        });
        const focusProven = (focusedObservation?.elements ?? []).some(
          (element) =>
            element.elementId === field.elementId && element.focused === true,
        );
        check(
          "electron: clicked input settles as the exact focused editor",
          focusProven,
          focusedObservation,
        );
        if (focusProven && focusedObservation) {
          await call("macos_type_text", {
            observationId: focusedObservation.observationId,
            text: "hello marks",
          });
        }
      }
      const typed = await until(
        readElectron,
        (value) => value.value === "hello marks",
        3000,
      );
      check(
        "electron: type into the web field",
        Boolean(typed),
        (await readElectron()).value,
      );
      assertBehindUser("electron after click and type", [ready.pid]);
      await readElectron();
      // Marks: AX buttons plus controls drawn in a <canvas>.
      const electronMarks = await observeMarks(electronPid);
      await writeFile(
        resolve(dir, "marks-electron.png"),
        Buffer.from(electronMarks.image?.data ?? "", "base64"),
      );
      await writeFile(resolve(dir, "marks-electron.txt"), electronMarks.text);
      const eMarks = electronMarks.observation.marks?.items ?? [];
      const canvasState = await readElectron();
      const canvasControls = canvasState.canvasControls ?? [];
      await writeFile(
        resolve(dir, "marks-electron-geometry.json"),
        JSON.stringify(
          {
            window: canvasState.window,
            content: canvasState.content,
            controls: canvasControls,
            marks: electronMarks.observation.marks,
          },
          null,
          2,
        ),
      );
      const canvasMarked = canvasControls.filter(
        (control) =>
          eMarks.filter((mark) => inside(control.rect, centre(mark.bounds)))
            .length === 1,
      );
      check(
        "electron marks: AX buttons are AX marks and canvas controls are marked",
        eMarks.some(
          (mark) => mark.label === "Increment" && mark.sources.includes("ax"),
        ) &&
          canvasControls.length === 3 &&
          canvasMarked.length === canvasControls.length,
        {
          canvasMarked: canvasMarked.map((control) => control.key),
          count: eMarks.length,
        },
      );
      const green = canvasControls.find(
        (control) => control.key === "canvas-green",
      );
      const greenMarks = eMarks.filter(
        (mark) => green && inside(green.rect, centre(mark.bounds)),
      );
      const greenMark = greenMarks.length === 1 ? greenMarks[0] : undefined;
      if (greenMark)
        await call("macos_click", {
          observationId: electronMarks.observation.observationId,
          markId: greenMark.id,
        });
      const canvasHit = await until(
        readElectron,
        (value) => value.canvasClicks.includes("canvas-green"),
        3000,
      );
      check(
        "electron marks: clicking a canvas mark hits the drawn control",
        Boolean(canvasHit),
        (await readElectron()).canvasClicks,
      );
      electronSummary.marks = {
        count: eMarks.length,
        sources: electronMarks.observation.marks?.sources,
        timings: electronMarks.observation.marks?.timings,
        bytes: electronMarks.bytes,
      };
      // In-page fake system dialog.
      await command(electronStatePath, "show-fake");
      await until(readElectron, (value) => value.fakeVisible, 3000);
      await Bun.sleep(400);
      let overlayList: Distraction[] = [];
      for (let attempt = 0; attempt < 6; attempt++) {
        overlayList = ((await call("macos_observe", { app: electronPid })).data
          .distractions ?? []) as Distraction[];
        if (overlayList.some((item) => item.kind === "in_content_overlay"))
          break;
        await Bun.sleep(300);
      }
      const overlay = overlayList.find(
        (item) => item.kind === "in_content_overlay",
      );
      check(
        "electron: an in-page fake system dialog is flagged with its button ids",
        Boolean(overlay) &&
          (overlay?.buttons ?? []).includes("Allow") &&
          (overlay?.buttonElementIds ?? []).length >= 2,
        overlayList,
      );
      await command(electronStatePath, "hide-fake");
      await until(readElectron, (value) => !value.fakeVisible, 3000);
      await runOcclusion({
        electronPid,
        readElectron,
        ready,
        electronSummary,
        hasWebTree,
        find,
        measureOccluded,
        occludedFindings,
      });
      await stopFixture(electronApp, electron.app);
    }
  }
}
