import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  assertUserFocusKept,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { runOcclusion } from "./marks-occlusion.js";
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
  intersects,
  launched,
  type Observation,
  observeMarks,
  quitFixtures,
  readBoard,
  readJSON,
  readWindowOrder,
  state,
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
};
export async function runElectronScenario() {
  // ---- I. Electron ----------------------------------------------------------------------------
  const electronSummary: Record<string, unknown> = {};
  summary.electron = electronSummary;
  if ("blocked" in electron) {
    electronSummary.blocked = electron.blocked;
    unverified.push({ step: "electron", reason: electron.blocked });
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
    // A screen area free of the frontmost app's windows, and a place in the window order directly
    // behind that app's front window: there the fixture is visible without covering the user's app.
    const layout = readWindowOrder();
    const userWindows = layout.windows.filter(
      (window) => window.pid === layout.frontmostPid,
    );
    const size = { width: 900, height: 620 };
    const freeArea = layout.screens
      .map((screen) => ({
        x: screen.visible.x + 40,
        y: screen.visible.y + 40,
        ...size,
      }))
      .find(
        (area, index) =>
          area.x + area.width <=
            layout.screens[index].visible.x +
              layout.screens[index].visible.width &&
          area.y + area.height <=
            layout.screens[index].visible.y +
              layout.screens[index].visible.height &&
          !userWindows.some((window) => intersects(window.bounds, area)),
      );
    const firstUser = layout.windows.findIndex(
      (window) => window.pid === layout.frontmostPid,
    );
    const anchor =
      freeArea && firstUser >= 0
        ? layout.windows[firstUser + 1]?.id
        : (await readBoard()).windowId;
    electronSummary.placement = {
      freeArea: freeArea ?? null,
      anchor,
      frontmost: layout.frontmostBundleId,
      screens: layout.screens.length,
    };
    const focusBefore = frontmostApp();
    const electronApp = await launchInBackground(
      electron.app,
      // Electron is Chromium: keep it off the login keychain ("Chromium Safe Storage" prompts).
      [
        electronStatePath,
        "--use-mock-keychain",
        "--password-store=basic",
        ...(anchor ? [`--above=${anchor}`] : []),
        ...(freeArea ? [`--at=${freeArea.x},${freeArea.y}`] : []),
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
    await Bun.sleep(500);
    // Invisible until its place in the window order is checked; then it is revealed.
    if (ready) {
      if (state.vmDesk) {
        electronSummary.initialDeskPlacement = (
          await call("macos_agent_desk", {
            action: "move",
            app: String(ready.pid),
          })
        ).data;
      }
      assertBehindUser("electron ordered in (invisible)", [ready.pid]);
      await command(electronStatePath, "reveal");
      await until(readElectron, (value) => value.revealed === true, 3000);
      const revealed = assertBehindUser("electron revealed", [ready.pid]);
      const electronWindow = revealed.windows.find(
        (window) => window.pid === ready.pid,
      );
      electronSummary.coveredAfterReveal = electronWindow
        ? coverage(revealed, electronWindow.id)
        : null;
    }
    // Chromium treats a fully covered window as hidden. The fixture may not be shown in front of the
    // user's frontmost app, so when that app covers every display the plain case cannot be
    // reached; its input and pixel checks are then recorded as covered-window findings instead.
    const covered =
      ((electronSummary.coveredAfterReveal as number | null) ?? 0) >= 0.9;
    const findings: Record<string, unknown>[] = [];
    const occludedFindings: Record<string, unknown>[] = [];
    // Under a cover window the behaviour is Chromium's, not a contract of this tool: measured.
    const measureOccluded = (name: string, passed: boolean, detail?: unknown) =>
      occludedFindings.push({ name, worked: passed, detail });
    electronSummary.coveredFindings = findings;
    const expectVisible = (name: string, passed: boolean, detail?: unknown) =>
      covered
        ? findings.push({ name, worked: passed, detail })
        : check(name, passed, detail);
    if (covered)
      unverified.push({
        step: "electron, window visible (click, type, marks pixels)",
        reason: `The user's frontmost app (${layout.frontmostBundleId}) covered every display, and fixtures may never be shown in front of it, so the Electron window was ${Math.round(((electronSummary.coveredAfterReveal as number) ?? 1) * 100)} % covered; Chromium treats such a window as hidden. Its results are recorded under electron.coveredFindings.`,
      });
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
        launchState?.focused !== true &&
        launchState?.becameActive !== true,
      {
        ready: Boolean(ready),
        focused: launchState?.focused,
        becameActive: launchState?.becameActive,
        frontmost: frontmostApp(),
      },
    );
    if (focusTaken || !ready) {
      unverified.push({
        step: "electron",
        reason: focusTaken
          ? "The Electron fixture took the user's focus; its checks were stopped."
          : "The Electron fixture did not report ready.",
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
      expectVisible(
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
      expectVisible(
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
        current = (await call("macos_observe", { app: electronPid }))
          .data as unknown as Observation;
        await call("macos_type_text", {
          observationId: current.observationId,
          text: "hello marks",
        });
      }
      const typed = await until(
        readElectron,
        (value) => value.value === "hello marks",
        3000,
      );
      expectVisible(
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
      const canvasControls = (await readElectron()).canvasControls ?? [];
      const canvasMarked = canvasControls.filter(
        (control) =>
          eMarks.filter((mark) => inside(control.rect, centre(mark.bounds)))
            .length === 1,
      );
      check(
        "electron marks: AX buttons are AX marks and canvas controls are marked",
        eMarks.some(
          (mark) => mark.label === "Increment" && mark.sources.includes("ax"),
        ) && canvasMarked.length === canvasControls.length,
        {
          canvasMarked: canvasMarked.map((control) => control.key),
          count: eMarks.length,
        },
      );
      const green = canvasControls.find(
        (control) => control.key === "canvas-green",
      );
      const greenMark = eMarks.find(
        (mark) => green && inside(green.rect, centre(mark.bounds)),
      );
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
      expectVisible(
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
