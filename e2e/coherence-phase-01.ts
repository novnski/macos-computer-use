import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { State } from "./coherence.js";
export async function phase1(suiteContext: {
  fixtureApp: typeof import("./coherence.js").fixtureApp;
  fixtureStatePath: typeof import("./coherence.js").fixtureStatePath;
  pid: typeof import("./coherence.js").pid;
  until: typeof import("./coherence.js").until;
  fixtureState: typeof import("./coherence.js").fixtureState;
  call: typeof import("./coherence.js").call;
  aliasApp: typeof import("./coherence.js").aliasApp;
  dir: typeof import("./coherence.js").dir;
  aliasPid: typeof import("./coherence.js").aliasPid;
  records: typeof import("./coherence.js").records;
  stopAlias: typeof import("./coherence.js").stopAlias;
}) {
  const {
    fixtureApp,
    fixtureStatePath,
    until,
    fixtureState,
    call,
    aliasApp,
    dir,
    records,
    stopAlias,
  } = suiteContext;

  execFileSync("open", ["-g", "-n", fixtureApp, "--args", fixtureStatePath]);
  suiteContext.pid = (
    await until(
      () =>
        fixtureState().catch(() => ({
          pid: 0,
          clicks: 0,
          text: "",
          animating: false,
          secondaryWindow: false,
        })),
      (value) => value.pid > 0,
    )
  ).pid;
  const app = String(suiteContext.pid);
  async function stableWindows(matches: (state: State) => boolean) {
    let previous = "";
    let consecutive = 0;
    return until(
      async () =>
        (await call("macos_observe", { app })).data as unknown as State,
      (value) => {
        const signature = JSON.stringify(value.windows);
        consecutive =
          matches(value) && signature === previous ? consecutive + 1 : 0;
        previous = signature;
        return consecutive >= 2;
      },
    );
  }
  const permission = (await call("macos_permissions", {})).data;
  assert.equal(permission.accessibility, true);
  assert.equal(permission.screenRecording, true);
  // Every tool resolves the names macos_start_app accepts: a copy of the fixture whose bundle file
  // name, CFBundleName and CFBundleDisplayName all differ (docs/features/tool-loop.md, section 4).
  await mkdir(resolve(aliasApp, "Contents/MacOS"), { recursive: true });
  await writeFile(
    resolve(aliasApp, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture-alias</string><key>CFBundleName</key><string>MCU Alias Name</string><key>CFBundleDisplayName</key><string>MCU Alias Display</string><key>CFBundleExecutable</key><string>macos-computer-use-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  await writeFile(
    resolve(aliasApp, "Contents/MacOS/macos-computer-use-fixture"),
    await readFile(
      resolve(fixtureApp, "Contents/MacOS/macos-computer-use-fixture"),
    ),
    { mode: 0o755 },
  );
  const aliasStatePath = resolve(dir, "alias-fixture.json");
  execFileSync("open", ["-g", "-n", aliasApp, "--args", aliasStatePath]);
  suiteContext.aliasPid = (
    await until(
      async () =>
        JSON.parse(await readFile(aliasStatePath, "utf8").catch(() => "{}")),
      (value) => value.pid > 0,
    )
  ).pid;
  const aliases: Record<string, unknown> = {};
  for (const name of [
    "MCU Alias Fixture",
    "mcu alias name",
    "MCU Alias Display",
  ]) {
    const reply = await call("macos_observe", { app: name, limit: 5 });
    const observed = reply.data.app as { pid: number; name: string };
    assert.equal(
      observed.pid,
      suiteContext.aliasPid,
      `${name} resolves to the alias copy`,
    );
    aliases[name] = observed.name;
  }
  const aliasCell = await call("js", {
    code: 'var aliasApp = await cua.getApp("MCU Alias Fixture"); nodeRepl.write("alias-ok");',
  });
  assert.ok(JSON.stringify(aliasCell.result.content).includes("alias-ok"));
  records.push({ check: "app names", aliases });
  stopAlias();
  // Safari lives in the App cryptex on macOS 13+, and /Applications/Safari.app links there: listed
  // once, found by name, and an app that is installed but not running says how to start it.
  const listed = (await call("macos_list_apps", {})).data.apps as {
    bundleId: string;
    isRunning: boolean;
  }[];
  const safari = listed.filter((item) => item.bundleId === "com.apple.Safari");
  assert.ok(safari.length <= 1, JSON.stringify(safari));
  if (safari.length === 1 && !safari[0].isRunning) {
    const notRunning = await call(
      "macos_observe",
      { app: "Safari" },
      "app_not_running",
    );
    const message = (
      notRunning.result.structuredContent as {
        error?: { message?: string };
      }
    )?.error?.message;
    assert.ok(
      message?.includes("is installed") && message.includes("macos_start_app"),
      String(message),
    );
  }
  // macos_start_app open: the running fixture receives the file as from Finder, without being
  // activated; a missing file opens nothing (docs/features/tool-loop.md, section 11f).
  const document = resolve(dir, "opened-document.txt");
  await writeFile(document, "opened by macos_start_app");
  const launched = await call("macos_start_app", {
    app: fixtureApp,
    open: [document],
  });
  assert.deepEqual(launched.data.opened, [document]);
  const openedState = await until(
    fixtureState,
    (value) => value.opened?.includes(document) === true,
  );
  assert.equal(openedState.frontmost, false);
  await call(
    "macos_start_app",
    { app: fixtureApp, open: [resolve(dir, "missing.txt")] },
    "file_not_found",
  );
  // A file:// URL opens like its path; other URLs and relative paths are refused by entry.
  const byURL = await call("macos_start_app", {
    app: fixtureApp,
    open: [pathToFileURL(document).href],
  });
  assert.deepEqual(byURL.data.opened, [document]);
  for (const [entry, pattern] of [
    // A web page opens only in an app that opens web pages (the fixture does not).
    [
      "https://example.com/",
      /open\[1\] is a web page and .* does not open web pages/,
    ],
    ["ftp://example.com/", /open\[1\] is a ftp: URL/],
    ["notes/relative.txt", /open\[1\] is a relative path/],
    // System Settings links open only in System Settings (not run here: it would open a window).
    [
      "x-apple.systempreferences:com.apple.LoginItems-Settings.extension",
      /open\[1\] is a x-apple\.systempreferences: link, which opens in com\.apple\.systempreferences/,
    ],
  ] as const) {
    const refused = await call(
      "macos_start_app",
      { app: fixtureApp, open: [document, entry] },
      "invalid_input",
    );
    const text = (
      refused.result.structuredContent as { error?: { message?: string } }
    )?.error?.message;
    assert.match(String(text), pattern);
  }
  const state = (await call("macos_observe", { app })).data as unknown as State;
  const field = state.elements.find(
    (element) => element.description === "Fixture text",
  );
  assert.ok(field);
  await call("macos_set_value", {
    observationId: state.observationId,
    elementId: field.elementId,
    text: "Coherence ready 42",
  });
  await until(fixtureState, (value) => value.text === "Coherence ready 42");
  return { app, stableWindows, state };
}
