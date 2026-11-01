import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  foregroundSkipReason,
  foregroundTests,
  launchInBackground,
} from "./focus-guard.js";
import type { FixtureState } from "./native-actions.js";
import {
  concurrentAliases,
  missingVisualMapping,
} from "./native-actions-capture-alias-extra.js";
import { scenario28 } from "./native-actions-case-28-a-background-click-in-an-app-that-reads-the-real-pointer-is-refu.js";
import { scenario29 } from "./native-actions-case-29-a-click-on-its-text-field-focuses-the-field-through-accessibilit.js";
import { scenario30 } from "./native-actions-case-30-a-foreground-click-there-moves-the-real-pointer-to-the-point-and.js";
import { scenario31 } from "./native-actions-case-31-a-screenshot-click-reaches-the-screenshot-s-window-under-another.js";
import { scenario32 } from "./native-actions-case-32-scenario.js";
import { scenario33 } from "./native-actions-case-33-quit-a-clean-app.js";
import { scenario34 } from "./native-actions-case-34-an-action-with-includescreenshot-returns-the-window-image-and-a-.js";
import { scenario35 } from "./native-actions-case-35-an-action-that-opens-a-sheet-lists-the-sheet-s-controls-with-its.js";
import { scenario36 } from "./native-actions-case-36-an-action-screenshot-s-captureid-authorizes-a-click-in-that-imag.js";
import { scenario37 } from "./native-actions-case-37-an-action-with-a-paired-read-s-captureid-also-uses-up-its-observ.js";
import { scenario38 } from "./native-actions-case-38-a-paired-read-leaves-out-a-control-that-vanished-during-it.js";
import {
  pairedMarks,
  pairedSource,
} from "./native-actions-paired-capture-sources.js";
import { signForTests } from "./sign.js";
export async function phase4(suiteContext: {
  root: typeof import("./native-actions.js").root;
  domain: typeof import("./native-actions.js").domain;
  fixtureApp: typeof import("./native-actions.js").fixtureApp;
  dir: typeof import("./native-actions.js").dir;
  statePaths: typeof import("./native-actions.js").statePaths;
  extraApps: typeof import("./native-actions.js").extraApps;
  until: typeof import("./native-actions.js").until;
  call: typeof import("./native-actions.js").call;
  check: typeof import("./native-actions.js").check;
  observe: typeof import("./native-actions.js").observe;
  refused: typeof import("./native-actions.js").refused;
  center: typeof import("./native-actions.js").center;
  find: typeof import("./native-actions.js").find;
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  ok: typeof import("./native-actions.js").ok;
  unverified: typeof import("./native-actions.js").unverified;
  state: typeof import("./native-actions.js").state;
  app: typeof import("./native-actions.js").app;
  fixtureTime: typeof import("./native-actions.js").fixtureTime;
  eventsSince: typeof import("./native-actions.js").eventsSince;
  focusKept: typeof import("./native-actions.js").focusKept;
  client: typeof import("./native-actions.js").client;
  connectIndependent: typeof import("./native-actions.js").connectIndependent;
  stopAfterRecoveryFailure: typeof import("./native-actions.js").stopAfterRecoveryFailure;
}) {
  const {
    root,
    domain,
    fixtureApp,
    dir,
    statePaths,
    extraApps,
    until,
    call,
    check,
    observe,
    refused,
    center,
    find,
    fixtureCommand,
    ok,
    unverified,
    state,
    app,
    fixtureTime,
    eventsSince,
    focusKept,
    client,
    connectIndependent,
    stopAfterRecoveryFailure,
  } = suiteContext;

  // ---- 7b. Pointer input by app toolkit (docs/features/native-actions.md, section 11) ----
  // Stand-ins: this fixture's binary in bundles that carry the library the worker detects.
  const standIn = async (name: string, marker: string) => {
    const bundle = resolve(root, `build/${name}.app`);
    await rm(bundle, { recursive: true, force: true });
    await mkdir(`${bundle}/Contents/MacOS`, { recursive: true });
    await mkdir(dirname(`${bundle}/Contents/${marker}`), { recursive: true });
    await writeFile(
      `${bundle}/Contents/Info.plist`,
      `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${domain}.${name.toLowerCase().replace(/[^a-z]+/g, "-")}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>native-actions-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
    );
    await copyFile(
      `${fixtureApp}/Contents/MacOS/native-actions-fixture`,
      `${bundle}/Contents/MacOS/native-actions-fixture`,
    );
    // An empty, signed library under the name the worker looks for.
    execFileSync(
      "xcrun",
      [
        "clang",
        "-dynamiclib",
        "-x",
        "c",
        "/dev/null",
        "-o",
        `${bundle}/Contents/${marker}`,
      ],
      { stdio: "pipe" },
    );
    signForTests(`${bundle}/Contents/${marker}`);
    signForTests(bundle);
    const path = resolve(dir, `${name.replace(/\W+/g, "-")}-state.json`);
    statePaths.set(name, path);
    const read = async () =>
      JSON.parse(await readFile(path, "utf8")) as FixtureState;
    const instance = await launchInBackground(
      bundle,
      [path, "main"],
      async () => {
        const pid = (await read().catch(() => ({ pid: 0 }))).pid;
        return pid > 0 ? pid : undefined;
      },
    );
    extraApps.push(instance);
    await until(
      read,
      (value) => Number(value.mainWindowNumber) > 0,
      `${name} window`,
      10000,
    );
    return { id: String(instance.pid), read };
  };
  /** A window screenshot of the app, as the model takes one, and the pixel of a screen point. */
  const shot = async (identity: string, windowId: number) => {
    const reply = await call("macos_screenshot", { app: identity, windowId });
    const text = (
      (reply.data?.content as { type: string; text?: string }[] | undefined) ??
      []
    ).find((item) => item.type === "text")?.text;
    assert.equal(
      reply.ok,
      true,
      `screenshot refused for app ${identity}, window ${windowId}: ${JSON.stringify(reply.error ?? text)}`,
    );
    // Screenshot image results carry metadata in the text success envelope when there is no
    // structuredContent. Unwrap the envelope before interpreting its image coordinates.
    const decoded = reply.data?.captureId
      ? reply
      : (JSON.parse(text ?? "{}") as typeof reply);
    assert.equal(decoded.ok, true, JSON.stringify(decoded.error));
    const meta = decoded.data as {
      captureId: string;
      pixelWidth: number;
      pixelHeight: number;
      bounds: { x: number; y: number; width: number; height: number };
    };
    assert.ok(
      meta &&
        typeof meta.captureId === "string" &&
        meta.captureId.length > 0 &&
        Number.isFinite(meta.pixelWidth) &&
        meta.pixelWidth > 0 &&
        Number.isFinite(meta.pixelHeight) &&
        meta.pixelHeight > 0 &&
        meta.bounds &&
        Number.isFinite(meta.bounds.x) &&
        Number.isFinite(meta.bounds.y) &&
        Number.isFinite(meta.bounds.width) &&
        meta.bounds.width > 0 &&
        Number.isFinite(meta.bounds.height) &&
        meta.bounds.height > 0,
      `screenshot metadata missing or invalid: ${JSON.stringify({ captureId: meta?.captureId, bounds: meta?.bounds, pixelWidth: meta?.pixelWidth, pixelHeight: meta?.pixelHeight })}`,
    );
    const pixel = (point: { x: number; y: number }) => ({
      x: ((point.x - meta.bounds.x) * meta.pixelWidth) / meta.bounds.width,
      y: ((point.y - meta.bounds.y) * meta.pixelHeight) / meta.bounds.height,
    });
    return { ...meta, pixel };
  };
  const vcl = await standIn(
    "VCL Stand-in",
    "Frameworks/libvclplug_osxlo.dylib",
  );
  await check(
    "a background click in an app that reads the real pointer is refused before sending",
    async () => scenario28({ observe, vcl, refused, center, find }),
  );
  await check(
    "a background scroll in an app that reads the real pointer is refused before sending",
    async () => {
      const o = await observe(vcl.id);
      return refused(
        "macos_scroll",
        {
          observationId: o.observationId,
          ...center(find(o, "Pointer probe")),
          direction: "down",
        },
        "pointer_requires_foreground",
      );
    },
  );
  await check(
    "a click on its text field focuses the field through Accessibility",
    async () => scenario29({ fixtureCommand, observe, vcl, ok, find, until }),
  );
  if (foregroundTests)
    await check(
      "a foreground click there moves the real pointer to the point and puts it back",
      async () => scenario30({ ok, observe, vcl, center, find, until }),
    );
  else
    unverified.push(
      `a foreground click in an app that reads the real pointer: ${foregroundSkipReason}`,
    );

  // A click at a point of a window screenshot goes to that window, also when another window of
  // the app covers the point (docs/features/native-actions.md, section 11).
  await check(
    "a screenshot click reaches the screenshot's window under another window of the app",
    async () =>
      scenario31({
        fixtureCommand,
        until,
        state,
        observe,
        center,
        find,
        shot,
        app,
        fixtureTime,
        ok,
        eventsSince,
      }),
  );
  // GTK 3 (GIMP 3) and GTK 2 (GIMP 2.10's libgtk-quartz) bundles (review of 90cee1b).
  for (const [name, library] of [
    ["GTK Stand-in", "Resources/lib/libgtk-3.0.dylib"],
    ["GTK Two Stand-in", "Resources/lib/libgtk-quartz-2.0.0.dylib"],
  ] as const) {
    const gtk = await standIn(name, library);
    await check(
      `a GTK app's covered window is refused, never clicked through the window above (${name})`,
      async () =>
        scenario32({
          fixtureCommand,
          name,
          until,
          gtk,
          dir,
          client,
          center,
          shot,
          refused,
        }),
    );
  }
  await focusKept("toolkit stand-ins");

  // ---- 8. Quit ----
  const quitInstance = async (which: "quit-clean" | "quit-dirty") => {
    const path = resolve(dir, `${which}-state.json`);
    statePaths.set(which, path);
    // A second instance must not read the pid an earlier one left in the same state file.
    await rm(path, { force: true });
    const instance = await launchInBackground(
      fixtureApp,
      [path, which],
      async () => {
        const pid = (JSON.parse(await readFile(path, "utf8")) as FixtureState)
          .pid;
        return pid > 0 ? pid : undefined;
      },
    );
    extraApps.push(instance);
    await Bun.sleep(600);
    return instance;
  };
  await check("quit a clean app", async () => scenario33({ quitInstance, ok }));
  // An action's own screenshot (docs/features/tool-loop.md, section 15).
  await check(
    "an action with includeScreenshot returns the window image and a usable next observation",
    async () => scenario34({ observe, find, client, ok, state, until, dir }),
  );
  // A sheet the action opened comes last in tree order, after the window's 45 rows: its controls
  // are listed first, and a cut list says so (tool-loop.md, section 15).
  await check(
    "an action that opens a sheet lists the sheet's controls with its screenshot",
    async () =>
      scenario35({
        fixtureCommand,
        until,
        state,
        client,
        dir,
        stopAfterRecoveryFailure,
      }),
  );
  const aliasContext = {
    observe,
    find,
    center,
    call,
    fixtureCommand,
    fixtureTime,
    eventsSince,
    until,
    state,
    app,
    connectIndependent,
    stopAfterRecoveryFailure,
  };
  // The action screenshot's captureId works as a macos_screenshot captureId: x/y are that image's
  // pixels (smoke-2 3c1ab04a: the model got stale_observation with it).
  await check(
    "an action screenshot's captureId authorizes a click in that image's pixels",
    async () => scenario36(aliasContext),
  );
  // One paired read hands out two tokens (its observationId and its captureId); an action with
  // either uses up both (review of 354cadd, finding 4).
  await check(
    "an action with a paired read's captureId also uses up its observationId",
    async () => scenario37(aliasContext),
  );
  await check(
    "concurrent AX and screenshot aliases dispatch at most one fixture action",
    async () => concurrentAliases(aliasContext),
  );
  await check(
    "a capture alias without visual mapping cannot fall back to screen coordinates",
    async () => missingVisualMapping(aliasContext),
  );
  for (const source of ["observe", "batch-capture", "batch-final"] as const) {
    for (const direction of ["pixel", "screen"] as const) {
      await check(
        `${source} paired ${direction} action invalidates its sibling`,
        async () => pairedSource(aliasContext, source, direction),
      );
    }
  }
  await check(
    "paired observe keeps mark targets on its AX observation",
    async () => pairedMarks(aliasContext),
  );
  // A control destroyed during the paired read is left out of it, not an incomplete read
  // (smoke-2 5649b5ef: Obsidian replaced the button it clicked).
  await check(
    "a paired read leaves out a control that vanished during it",
    async () =>
      scenario38({ fixtureCommand, until, state, observe, find, client }),
  );
  return { quitInstance };
}
