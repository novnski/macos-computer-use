// Real native fixture + clipboard + production engine socket. setup() verifies the VM first.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { appBinary } from "./rust-environment.js";
import { fixtureSessions } from "./rust-fixture-sessions.js";
import {
  verifyClipboardNewOwner,
  verifyNativeRichPaste,
} from "./rust-native-rich-paste.js";
import { verifyNativeWindowPanels } from "./rust-native-window-panels.js";
import {
  data,
  eventually,
  type Snapshot,
  setup,
} from "./rust-system-lifecycle-helpers.js";

type ClipboardItem = {
  entries: { mimeType: string; text?: string; base64?: string }[];
};
type Observation = {
  observationId: string;
  elements: {
    id: string;
    role?: string;
    title?: string;
    identifier?: string;
    focused?: boolean;
    frame?: { x: number; y: number; width: number; height: number };
  }[];
  windows: {
    windowId: number;
    title: string;
    bounds: Snapshot["windows"][number]["bounds"];
  }[];
};
type Fixture = {
  compatibilityClicks: number;
  compatibilityText: string;
};
const expected = 24;
const lab = await setup({ suite: "rust-native-compatibility", expected });
const sessions = fixtureSessions(lab);
const passed: string[] = [];
const evidence: Record<string, unknown>[] = [];
const unsettledReads: Record<string, unknown>[] = [];
const secret = "native-input-private-892743";
let failure: unknown;
let cleanupFailure: unknown;
let original: ClipboardItem[] | undefined;
const pass = (name: string, result?: unknown) => {
  passed.push(name);
  evidence.push({ name, result });
};
const clipboard = async (operation: Record<string, unknown>) =>
  data<{ items?: ClipboardItem[]; text?: string }>(
    await lab.call({ method: "clipboard", operation }),
  );
const fixture = async () => (await lab.readFixture()) as unknown as Fixture;
try {
  await sessions.open(["system-a"]);
  original = (await clipboard({ kind: "read" })).items ?? [];
  const items: ClipboardItem[] = [
    {
      entries: [
        { mimeType: "text/plain", text: secret },
        { mimeType: "text/html", text: `<b>${secret}</b>` },
        {
          mimeType:
            "application/x-macos-computer-use-uti-6465762e6e6f766e736b692e6d63752e70726976617465",
          base64: "AAH+/w==",
        },
      ],
    },
    { entries: [{ mimeType: "text/plain", text: "second item" }] },
  ];
  await clipboard({ kind: "write", items });
  assert.deepEqual((await clipboard({ kind: "read" })).items, items);
  pass("multiple clipboard items and native binary representations round trip");
  const duplicate = await lab.call({
    method: "clipboard",
    operation: {
      kind: "write",
      items: [
        {
          entries: [
            { mimeType: "text/plain", text: "first" },
            {
              mimeType:
                "application/x-macos-computer-use-uti-7075626c69632e757466382d706c61696e2d74657874",
              text: "duplicate native type",
            },
          ],
        },
      ],
    },
  });
  assert.equal(duplicate.ok, false);
  assert.deepEqual((await clipboard({ kind: "read" })).items, items);
  pass("duplicate native representations refuse before clearing", duplicate);
  const invalid = await lab.call({
    method: "clipboard",
    operation: {
      kind: "write",
      items: [{ entries: [{ mimeType: "image/png", base64: "invalid!" }] }],
    },
  });
  assert.equal(invalid.ok, false);
  assert.deepEqual((await clipboard({ kind: "read" })).items, items);
  pass("invalid base64 preserves clipboard", invalid);

  // A distinct owner process re-execs the signed app. Killing that parent closes stdin;
  // the clipboard child must restore without the E2E process asking it to do so.
  const owner = spawn(
    process.execPath,
    [
      "-e",
      `const {spawn}=require('node:child_process');const child=spawn(${JSON.stringify(appBinary(lab.root))},['--pasteboard-lease-child'],{stdio:['pipe','pipe','ignore']});child.stdout.pipe(process.stdout);child.stdin.write(JSON.stringify({items:[{entries:[{mimeType:'text/plain',text:'temporary-owner'}]}]})+'\\n');setInterval(()=>{},1000);`,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let childEvents = "";
  owner.stdout.on("data", (chunk) => {
    childEvents += chunk;
  });
  try {
    await eventually(
      async () => childEvents,
      (value) => value.includes('"event":"ready"'),
      "clipboard child is ready",
    );
    assert.equal(
      (await clipboard({ kind: "read_text" })).text,
      "temporary-owner",
    );
    owner.kill("SIGKILL");
    await eventually(
      async () => (await clipboard({ kind: "read" })).items,
      (value) => JSON.stringify(value) === JSON.stringify(items),
      "clipboard restored after parent death",
    );
    pass(
      "clipboard ownership survives parent death and restores exact original formats",
    );
  } finally {
    if (owner.exitCode === null && owner.signalCode === null)
      owner.kill("SIGKILL");
  }
  await verifyClipboardNewOwner(lab, clipboard, pass);

  const plan = data<Snapshot>(
    await lab.call({
      method: "system_read",
      kind: "launch",
      bundlePath: lab.bundlePath,
    }),
  );
  const started = data<{ confirmed: boolean; app: { pid: number } }>(
    await lab.call({
      method: "system_action",
      observationId: plan.observationId,
      action: "start",
    }),
  );
  assert(started.confirmed);
  const pid = started.app.pid;
  const launchedAt = Date.now();
  const observe = async () =>
    data<Observation>(
      await lab.call({
        method: "observe",
        target: { kind: "pid", pid },
        limit: 2000,
        maxDepth: 32,
        includeBlockers: false,
        requestWebAccessibility: false,
      }),
    );
  const quartzRows = (
    observation: Observation,
    axWindow: Observation["elements"][number],
  ) =>
    observation.windows.filter(
      (row) =>
        axWindow.frame &&
        row.title === axWindow.title &&
        Math.abs(row.bounds.Width - axWindow.frame.width) < 1 &&
        Math.abs(row.bounds.Height - axWindow.frame.height) < 1,
    );
  // macOS 27 animates a window as it is ordered in. A read a few hundred ms after launch can see
  // its CoreGraphics row up to 2 pt off the frame Accessibility already reports, and the row then
  // settles. The engine refuses a point action on such an observation, with nothing sent. Reading
  // again is passive and replays nothing, and a window that never agrees still fails here. Every
  // unsettled read stays in the artifacts: IDs and geometry only, never window titles.
  const settledObserve = async () => {
    const deadline = Date.now() + 3_000;
    let agreedAt: number | undefined;
    for (;;) {
      const observation = await observe();
      const axWindows = observation.elements.filter(
        (row) => row.role === "AXWindow" && row.frame,
      );
      if (
        axWindows.length > 0 &&
        axWindows.every((row) => quartzRows(observation, row).length === 1)
      ) {
        agreedAt ??= Date.now();
        if (Date.now() - agreedAt >= 150) return observation;
      } else {
        agreedAt = undefined;
        unsettledReads.push({
          atMs: Date.now() - launchedAt,
          axFrames: axWindows.map(({ id, frame }) => ({ id, frame })),
          quartz: observation.windows.map(({ windowId, bounds }) => ({
            windowId,
            bounds,
          })),
        });
      }
      assert(Date.now() < deadline, "AX and Quartz windows settle within 3 s");
      await Bun.sleep(100);
    }
  };
  const click = (observation: Observation, target: Record<string, unknown>) =>
    lab.call({
      method: "compatibility_action",
      observationId: observation.observationId,
      target: Object.fromEntries(
        Object.entries(target).filter(([key]) => key !== "expectedQuartz"),
      ),
      operation: { kind: "click", button: "left", count: 1, durationMs: 0 },
    });
  const point = (observation: Observation, identifier: string) => {
    const element = observation.elements.find(
      (row) => row.identifier === identifier,
    );
    assert(element?.frame);
    const axX = element.frame.x + element.frame.width / 2;
    const axY = element.frame.y + element.frame.height / 2;
    const axWindow = observation.elements.find(
      (row) =>
        row.role === "AXWindow" &&
        row.frame &&
        axX >= row.frame.x &&
        axX < row.frame.x + row.frame.width &&
        axY >= row.frame.y &&
        axY < row.frame.y + row.frame.height,
    );
    assert(axWindow?.frame);
    const candidates = quartzRows(observation, axWindow);
    assert.equal(
      candidates.length,
      1,
      "native AX window and Quartz window identity is unique",
    );
    const window = candidates[0];
    assert(window);
    assert.equal(
      window.windowId,
      windowNumbers.get(axWindow.title ?? ""),
      "the paired Quartz row is the app's own NSWindow",
    );
    return {
      kind: "point",
      x: axX,
      y: axY,
      windowId: window.windowId,
      expectedQuartz: {
        x: window.bounds.X + axX - axWindow.frame.x,
        y: window.bounds.Y + axY - axWindow.frame.y,
      },
    };
  };
  let observation = await settledObserve();
  // AppKit's own window numbers, independent of the engine's pairing. Titles are unique here.
  const windowNumbers = new Map(
    (await lab.readFixture()).windows.map((row) => [row.title, row.windowId]),
  );
  const before = (await fixture()).compatibilityClicks;
  const target = point(observation, "compat.increment");
  const clicked = data<{ pointerRoute: { point: { x: number; y: number } } }>(
    await click(observation, target),
  );
  assert.deepEqual(clicked.pointerRoute.point, target.expectedQuartz);
  await eventually(
    fixture,
    (state) => state.compatibilityClicks === before + 1,
    "native exact-coordinate button effect",
  );
  pass(
    "screen coordinates dispatch one native click at the exact requested point",
    clicked,
  );
  assert.equal((await click(observation, target)).ok, false);
  assert.equal((await fixture()).compatibilityClicks, before + 1);
  pass("coordinate authority cannot replay");
  observation = await settledObserve();
  assert.equal(
    (await click(observation, { kind: "point", x: -99999, y: -99999 })).ok,
    false,
  );
  // Twin A and Twin B share one frame, so a bare point there names two real windows.
  const twin = observation.elements.find(
    (row) => row.role === "AXWindow" && row.title === "Twin A",
  )?.frame;
  const fixedWindow = observation.windows.find((row) => row.title === "Fixed");
  assert(twin && fixedWindow);
  const overlap = {
    kind: "point",
    x: twin.x + twin.width / 2,
    y: twin.y + twin.height / 2,
  };
  for (const ambiguous of [
    await click(observation, overlap),
    await click(observation, { ...overlap, windowId: fixedWindow.windowId }),
  ]) {
    assert.equal(ambiguous.ok, false);
    assert.equal(ambiguous.error?.code, "invalid_input");
    assert.equal(ambiguous.error?.outcome, "refused");
  }
  assert.equal((await fixture()).compatibilityClicks, before + 1);
  data(await click(observation, point(observation, "compat.increment")));
  await eventually(
    fixture,
    (state) => state.compatibilityClicks === before + 2,
    "valid action after rejected coordinates",
  );
  pass("off-window points refuse without consuming valid authority");
  observation = await settledObserve();
  data(await click(observation, point(observation, "compat.text")));
  observation = await observe();
  const typed = await lab.call({
    method: "compatibility_action",
    observationId: observation.observationId,
    target: { kind: "focused" },
    operation: { kind: "type_text", text: secret },
  });
  data(typed);
  await eventually(
    fixture,
    (state) => state.compatibilityText === secret,
    "focused native text effect",
  );
  pass("focused target text inserts into the exact native editor", typed);
  await verifyNativeRichPaste(lab, observe, clipboard, pass);
  const waited = data<{ matched: boolean; observation?: Observation }>(
    await lab.call({
      method: "compatibility_wait",
      target: { kind: "pid", pid },
      conditions: [
        {
          kind: "element",
          state: "appears",
          match: { identifier: "compat.text", value: secret, exact: true },
        },
      ],
      timeoutMs: 2000,
    }),
  );
  assert(waited.matched && waited.observation?.observationId);
  pass("full element wait returns fresh native observation", waited);
  const file = resolve(lab.privateDirectory, "stable-file.txt");
  await writeFile(file, "first");
  const changing = setTimeout(() => {
    void writeFile(file, "second");
  }, 100);
  try {
    const stable = data<{ matched: boolean; elapsedMs: number }>(
      await lab.call({
        method: "compatibility_wait",
        conditions: [
          { kind: "file", path: file, state: "stable", stableMs: 250 },
        ],
        observe: false,
        timeoutMs: 2000,
      }),
    );
    assert(stable.matched && stable.elapsedMs >= 250);
    pass("file metadata stability restarts after a real write", stable);
  } finally {
    clearTimeout(changing);
  }
  const all = data<{ matched: boolean }>(
    await lab.call({
      method: "compatibility_wait",
      target: { kind: "pid", pid },
      mode: "all",
      timeoutMs: 100,
      observe: false,
      conditions: [
        { kind: "file", path: file, state: "exists" },
        {
          kind: "element",
          state: "appears",
          match: { identifier: "compat.never", exact: true },
        },
      ],
    }),
  );
  assert.equal(all.matched, false);
  pass("all mode cannot pass from only one satisfied condition", all);
  await lab.command("pulse-on-increment");
  observation = await settledObserve();
  const transient = data<{ expectation: { result: string } }>(
    await lab.call({
      method: "action_contract",
      request: {
        method: "compatibility_action",
        observationId: observation.observationId,
        target: (() => {
          const { expectedQuartz: _, ...target } = point(
            observation,
            "compat.increment",
          );
          return target;
        })(),
        operation: { kind: "click", button: "left", count: 1, durationMs: 0 },
      },
      options: {
        settleMs: 500,
        expect: {
          wait: {
            kind: "window",
            event: "created",
            title: "Compatibility Transient",
            exact: true,
          },
          timeoutMs: 1000,
        },
      },
    }),
  );
  assert.equal(transient.expectation.result, "met");
  assert(
    !(await lab.readFixture()).windows.some(
      (row) => row.title === "Compatibility Transient",
    ),
  );
  await lab.command("no-pulse");
  pass(
    "prearmed native window notifications survive a transient window closing before action settle",
    transient,
  );

  const system = async () =>
    data<
      Omit<Snapshot, "windows"> & {
        windows: (Snapshot["windows"][number] & {
          minimized: boolean;
          minimizable: boolean;
        })[];
      }
    >(
      await lab.call({
        method: "system_read",
        kind: "app",
        target: { kind: "pid", pid },
      }),
    );
  let snapshot = await system();
  let window = snapshot.windows.find((row) =>
    row.title.startsWith("lifecycle-private-title"),
  );
  assert(window?.actionable && window.minimizable);
  const minimized = data<{ confirmed: boolean }>(
    await lab.call({
      method: "system_action",
      observationId: snapshot.observationId,
      action: "minimize",
      windowId: window.id,
    }),
  );
  assert(minimized.confirmed);
  snapshot = await system();
  window = snapshot.windows.find((row) => row.id === window?.id);
  assert(window?.actionable && window.minimized);
  const unminimized = data<{ confirmed: boolean }>(
    await lab.call({
      method: "system_action",
      observationId: snapshot.observationId,
      action: "unminimize",
      windowId: window.id,
    }),
  );
  assert(unminimized.confirmed);
  pass("minimized windows retain exact authority for confirmed unminimize");
  snapshot = await system();
  window = snapshot.windows.find((row) =>
    row.title.startsWith("lifecycle-private-title"),
  );
  assert(window?.actionable);
  const noConsent = await lab.call({
    method: "system_action",
    observationId: snapshot.observationId,
    action: "fullscreen",
    windowId: window.id,
    enabled: true,
    allowSpaceSwitch: false,
  });
  assert.equal(noConsent.ok, false);
  data(
    await lab.call({
      method: "system_action",
      observationId: snapshot.observationId,
      action: "raise",
      windowId: window.id,
    }),
  );
  pass(
    "full screen refuses without Space-switch consent and preserves authority",
    noConsent,
  );
  snapshot = await system();
  const fixed = snapshot.windows.find((row) => row.title === "Fixed");
  assert(fixed?.actionable);
  const closed = data<{ confirmed: boolean; requiresObservation: boolean }>(
    await lab.call({
      method: "system_action",
      observationId: snapshot.observationId,
      action: "close",
      windowId: fixed.id,
    }),
  );
  assert(closed.confirmed && closed.requiresObservation);
  assert(!(await system()).windows.some((row) => row.id === fixed.id));
  pass(
    "close presses the native close button once and confirms disappearance",
    closed,
  );
  await verifyNativeWindowPanels(lab, pid, pass);
  const trace = await readFile(lab.trace, "utf8");
  assert(!trace.includes(secret) && !trace.includes("temporary-owner"));
} catch (error) {
  failure = error;
} finally {
  if (original) {
    try {
      await clipboard({ kind: "write", items: original });
    } catch (error) {
      cleanupFailure = error;
    }
  }
  try {
    await sessions.close();
  } catch (error) {
    cleanupFailure ??= error;
  }
  try {
    await lab.close();
  } catch (error) {
    cleanupFailure = error;
  }
  await writeFile(
    resolve(lab.privateDirectory, "native-compatibility.json"),
    JSON.stringify({ passed, evidence, unsettledReads }, null, 2),
  );
  await writeFile(
    resolve(lab.artifact, "summary.json"),
    JSON.stringify(
      {
        suite: "rust-native-compatibility",
        ok:
          failure === undefined &&
          cleanupFailure === undefined &&
          passed.length === expected,
        expected,
        count: passed.length,
        passed,
        windowSettle: {
          unsettledReads: unsettledReads.length,
          first: unsettledReads[0] ?? null,
        },
        error: failure === undefined ? null : String(failure),
        cleanupError:
          cleanupFailure === undefined ? null : String(cleanupFailure),
        privateEvidence: "private/native-compatibility.json",
        nativeFixture: true,
        transport: "production engine socket",
      },
      null,
      2,
    ),
  );
}
if (failure) throw failure;
if (cleanupFailure) throw cleanupFailure;
assert.equal(passed.length, expected);
console.log(
  `PASS rust-native-compatibility ${passed.length} scenarios; artifact ${lab.artifact}`,
);
