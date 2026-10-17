// Setup window, status menu and Chrome page checks.
//   bun e2e/setup-ui.ts preview   PREVIEW: injected states in the shipped AppKit classes.
//   bun e2e/setup-ui.ts live      LIVE: a signed build on its own daemon socket, the fixture app,
//                                 Accessibility readback and the real status menu.
//   bun e2e/setup-ui.ts chrome    Chrome page: stubbed states (PREVIEW) and an isolated Chrome for
//                                 Testing profile with the real native host (LIVE).
// Results land in artifacts/setup-ui-<time>/. A preview never claims a macOS permission changed.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { foregroundSkipReason, foregroundTests } from "./focus-guard.js";
import { signForTests } from "./sign.js";
import { socketPath } from "./socket-dir.js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const mode = process.argv[2] ?? "preview";
const artifacts = resolve(
  root,
  `artifacts/setup-ui-${mode}-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
await mkdir(artifacts, { recursive: true });
if (!foregroundTests) {
  // Setup windows, System Settings and visible Chrome take the user's focus in every mode.
  await Bun.write(
    resolve(artifacts, "result.json"),
    JSON.stringify({ mode, outcome: "skipped", reason: foregroundSkipReason }),
  );
  console.log(`setup-ui ${mode} ${foregroundSkipReason}`);
  process.exit(0);
}

async function run(cmd: string[], options: { allowFailure?: boolean } = {}) {
  const child = Bun.spawn(cmd, { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const code = await child.exited;
  if (code && !options.allowFailure)
    throw new Error(
      `${cmd[0]} ${cmd[1] ?? ""} failed (${code}): ${err || out}`,
    );
  return { code, out, err };
}
const target = `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos14.2`;
const installedIcon = resolve(
  homedir(),
  "Applications/macOS Computer Use Worker.app/Contents/Resources/AppIcon.icns",
);

async function preview() {
  const bundle = resolve(
    root,
    "build/claude-ui/macOS Computer Use Setup Preview.app/Contents",
  );
  await mkdir(`${bundle}/MacOS`, { recursive: true });
  await mkdir(`${bundle}/Resources`, { recursive: true });
  await copyFile(installedIcon, `${bundle}/Resources/AppIcon.icns`).catch(
    () => {},
  );
  await writeFile(
    `${bundle}/Info.plist`,
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.setup-preview</string><key>CFBundleName</key><string>macOS Computer Use Setup Preview</string><key>CFBundleExecutable</key><string>setup-preview</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleIconFile</key><string>AppIcon</string><key>LSUIElement</key><true/></dict></plist>`,
  );
  await run([
    "xcrun",
    "swiftc",
    "-target",
    target,
    "-swift-version",
    "5",
    "-parse-as-library",
    "-framework",
    "AppKit",
    "-framework",
    "ApplicationServices",
    "native/Permissions.swift",
    "native/Browsers.swift",
    "native/Feedback.swift",
    "native/Capture.swift",
    "native/PrivacyStatus.swift",
    "native/ForegroundPolicy.swift",
    "native/SetupScenes.swift",
    "native/InterfaceKit.swift",
    "native/InterfaceArt.swift",
    "native/MenuBarArt.swift",
    "e2e/SetupPreview.swift",
    "-o",
    `${bundle}/MacOS/setup-preview`,
  ]);
  signForTests(resolve(bundle, ".."));
  const result = await run([`${bundle}/MacOS/setup-preview`, artifacts], {
    allowFailure: true,
  });
  const report = JSON.parse(
    await readFile(resolve(artifacts, "preview.json"), "utf8"),
  ) as { checks: { check: string; passed: boolean; detail: string }[] };
  const failed = report.checks.filter((check) => !check.passed);
  console.log(
    JSON.stringify({
      mode: "preview",
      label: "PREVIEW — injected states",
      checks: report.checks.length,
      failed,
      artifacts,
    }),
  );
  assert.equal(result.code, 0, result.err);
  assert.equal(failed.length, 0);
}

type Reply = {
  id: number;
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
};
/** One daemon connection, which the worker treats as one session. Requests run in order. */
class Session {
  private buffer = "";
  private waiting: ((reply: Reply) => void)[] = [];
  private next = 0;
  private constructor(private socket: Socket) {
    socket.on("data", (chunk) => {
      this.buffer += chunk.toString();
      for (
        let end = this.buffer.indexOf("\n");
        end >= 0;
        end = this.buffer.indexOf("\n")
      ) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        this.waiting.shift()?.(JSON.parse(line) as Reply);
      }
    });
  }
  static open(path: string): Promise<Session> {
    return new Promise((resolvePromise, reject) => {
      const socket = createConnection(path);
      socket.once("error", reject);
      socket.once("connect", () => resolvePromise(new Session(socket)));
    });
  }
  request(
    method: string,
    input: Record<string, unknown> = {},
    timeout = 20000,
  ) {
    return new Promise<Reply>((resolvePromise, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`${method} timed out`)),
        timeout,
      );
      this.waiting.push((reply) => {
        clearTimeout(timer);
        resolvePromise(reply);
      });
      this.socket.write(
        `${JSON.stringify({ id: ++this.next, method, ...input })}\n`,
      );
    });
  }
  async ok(method: string, input: Record<string, unknown> = {}) {
    const reply = await this.request(method, input);
    assert.ok(reply.ok, `${method}: ${JSON.stringify(reply.error)}`);
    return reply.result ?? {};
  }
  close() {
    this.socket.destroy();
  }
}
const steps: Record<string, unknown>[] = [];
function step(name: string, detail: Record<string, unknown> = {}) {
  steps.push({ at: new Date().toISOString(), step: name, ...detail });
  console.error(`✓ ${name}`);
}
async function signingIdentity() {
  if (process.env.MACOS_COMPUTER_USE_SIGNING_IDENTITY)
    return process.env.MACOS_COMPUTER_USE_SIGNING_IDENTITY;
  const { out } = await run([
    "security",
    "find-identity",
    "-v",
    "-p",
    "codesigning",
  ]);
  const found = [
    ...out.matchAll(
      /\b([A-F0-9]{40}) "(?:Apple Development|Developer ID Application):[^"\n]+"/g,
    ),
  ].map((match) => match[1]);
  assert.equal(found.length, 1, "Set MACOS_COMPUTER_USE_SIGNING_IDENTITY");
  return found[0];
}
async function ax(...args: string[]) {
  const result = await run(
    [resolve(root, "build/claude-ui/SetupAX"), ...args],
    {
      allowFailure: true,
    },
  );
  return JSON.parse(result.out || "{}") as Record<string, unknown> & {
    ok: boolean;
  };
}
type Item = { text?: string; button?: string; enabled?: boolean };
function texts(dump: Record<string, unknown>) {
  const windows = (dump.windows ?? []) as { title: string; items: Item[] }[];
  return windows.flatMap((window) => window.items);
}
async function windowShot(pid: number, title: string, name: string) {
  const list = (await ax("windows", String(pid))).windows as {
    id: number;
    title: string;
    layer: number;
  }[];
  const window = list.find((row) => row.title === title && row.layer === 0);
  assert.ok(window, `window ${title}`);
  await run([
    "screencapture",
    "-x",
    "-o",
    `-l${window.id}`,
    resolve(artifacts, `${name}.png`),
  ]);
}
async function waitFor<T>(
  read: () => Promise<T>,
  test: (value: T) => boolean,
  ms = 6000,
) {
  const deadline = Date.now() + ms;
  let value = await read();
  while (!test(value) && Date.now() < deadline) {
    await sleep(200);
    value = await read();
  }
  return value;
}

/** A signed build of the current native sources plus the fixture and AX helper. */
async function buildLive() {
  const directory = resolve(root, "build/claude-ui/live");
  const app = resolve(directory, "macOS Computer Use Worker.app");
  const contents = resolve(app, "Contents");
  await rm(app, { recursive: true, force: true });
  await mkdir(resolve(contents, "MacOS"), { recursive: true });
  await mkdir(resolve(contents, "Resources"), { recursive: true });
  await copyFile(installedIcon, resolve(contents, "Resources/AppIcon.icns"));
  await writeFile(
    resolve(contents, "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.worker</string><key>CFBundleName</key><string>macOS Computer Use Worker</string><key>CFBundleExecutable</key><string>macos-computer-use-worker</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleVersion</key><string>1</string><key>MacOSComputerUseBuildID</key><string>setup-ui-live</string><key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict><key>CFBundleIconFile</key><string>AppIcon</string><key>CFBundleShortVersionString</key><string>0.1.0</string><key>LSMinimumSystemVersion</key><string>14.2</string><key>LSUIElement</key><true/></dict></plist>`,
  );
  await run([
    "xcrun",
    "swiftc",
    "-target",
    target,
    "-swift-version",
    "5",
    "-O",
    "-framework",
    "AppKit",
    "-framework",
    "ApplicationServices",
    // Same worker sources as scripts/build.ts: every native file except standalone helpers.
    ...(await readdir(resolve(root, "native")))
      .filter((name) => name.endsWith(".swift") && name !== "Clipboard.swift")
      .sort()
      .map((name) => `native/${name}`),
    "-o",
    resolve(contents, "MacOS/macos-computer-use-worker"),
  ]);
  // The same signing identity keeps the installed app's permission identity.
  await run([
    "codesign",
    "--force",
    "--sign",
    await signingIdentity(),
    "--timestamp=none",
    "--identifier",
    "dev.novnski.macos-computer-use.worker",
    app,
  ]);
  await run([
    "xcrun",
    "swiftc",
    "-O",
    "-framework",
    "AppKit",
    "e2e/SetupAX.swift",
    "-o",
    resolve(root, "build/claude-ui/SetupAX"),
  ]);
  const fixture = resolve(directory, "macOS Computer Use Fixture.app/Contents");
  await mkdir(resolve(fixture, "MacOS"), { recursive: true });
  await writeFile(
    resolve(fixture, "Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture</string><key>CFBundleName</key><string>macOS Computer Use Fixture</string><key>CFBundleExecutable</key><string>macos-computer-use-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  await run([
    "xcrun",
    "clang",
    "-c",
    "e2e/AlertProbe.c",
    "-o",
    resolve(directory, "AlertProbe.o"),
  ]);
  await run([
    "xcrun",
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/Fixture.swift",
    resolve(directory, "AlertProbe.o"),
    "-o",
    resolve(fixture, "MacOS/macos-computer-use-fixture"),
  ]);
  step("built signed worker, fixture and AX helper", { app });
  return { directory, app };
}
/** Starts the build on its own daemon socket, so the installed worker is never restarted. */
async function startLive(_directory: string, app: string) {
  const socket = socketPath("control.sock");
  await rm(socket, { force: true });
  await run(["open", "-n", "-g", app, "--args", "--daemon", socket]);
  for (let i = 0; i < 50 && !existsSync(socket); i++) await sleep(100);
  return { socket, control: await Session.open(socket) };
}

async function live() {
  const { directory, app } = await buildLive();
  const { socket, control } = await startLive(directory, app);
  const sessions: Session[] = [control];
  let workerPid = 0;
  let fixturePid = 0;
  const failures: string[] = [];
  try {
    const status = await control.ok("permissions");
    workerPid = Number(status.pid);
    assert.equal(status.buildId, "setup-ui-live");
    assert.equal(status.accessibility, true, "live Accessibility grant");
    assert.equal(status.screenRecording, true, "live Screen Recording grant");
    step("live grants read by the new build", {
      pid: workerPid,
      accessibility: true,
      screenRecording: true,
    });

    // Setup window, live state: both grants exist, so it opens on the summary.
    await control.ok("request_permissions");
    const opened = await waitFor(
      () => ax("dump", String(workerPid)),
      (dump) =>
        texts(dump).some(
          (item) => item.text === "Connected" || item.text === "Not connected",
        ),
    );
    const openedItems = texts(opened);
    assert.ok(
      openedItems.some((item) => item.text === "SETUP COMPLETE"),
      JSON.stringify(openedItems),
    );
    assert.equal(
      openedItems.filter((item) => item.text === "Allowed").length,
      2,
    );
    assert.ok(
      openedItems.some((item) => item.button === "Done" && item.enabled),
    );
    assert.ok(
      !openedItems.some((item) => item.button === "Back"),
      "no Back without history",
    );
    const chromeLive = openedItems.find(
      (item) => item.text === "Connected" || item.text === "Not connected",
    )?.text;
    await windowShot(
      workerPid,
      "Set up macOS Computer Use",
      "live-01-setup-ready",
    );
    step("setup opens on live summary", {
      chrome: chromeLive,
      items: openedItems,
    });

    if (chromeLive === "Not connected") {
      assert.equal(
        (await ax("press", String(workerPid), "Set Up Browser…")).ok,
        true,
      );
      await sleep(500);
      const chromePage = texts(await ax("dump", String(workerPid)));
      assert.ok(
        chromePage.some((item) => item.button === "Skip Browser Setup"),
      );
      await windowShot(
        workerPid,
        "Set up macOS Computer Use",
        "live-02-chrome-page",
      );
      assert.equal((await ax("press", String(workerPid), "Back")).ok, true);
      step("Set Up Browser… and Back", { items: chromePage });
    }
    assert.equal((await ax("press", String(workerPid), "Done")).ok, true);
    const closed = await waitFor(
      () => ax("dump", String(workerPid)),
      (dump) => texts(dump).length === 0,
    );
    assert.equal(texts(closed).length, 0, "Done closes the window");
    step("Done closes setup");
    await control.ok("request_permissions");
    await waitFor(
      () => ax("dump", String(workerPid)),
      (dump) => texts(dump).some((item) => item.text === "SETUP COMPLETE"),
    );
    assert.equal((await ax("close", String(workerPid))).ok, true);
    await sleep(400);
    assert.equal(
      texts(await ax("dump", String(workerPid))).length,
      0,
      "close button closes",
    );
    step("reopen re-reads live state; close button closes");

    // Status menu with two sessions on two apps.
    await run([
      "open",
      "-n",
      "-g",
      resolve(directory, "macOS Computer Use Fixture.app"),
    ]);
    const apps = await waitFor(
      () => control.ok("list_apps"),
      (result) =>
        ((result.apps ?? []) as { bundleId: string; pid: number }[]).some(
          (row) =>
            row.bundleId === "dev.novnski.macos-computer-use.fixture" &&
            row.pid > 0,
        ),
    );
    fixturePid =
      (
        (apps.apps ?? []) as { bundleId: string; pid: number; path: string }[]
      ).find(
        (row) =>
          row.bundleId === "dev.novnski.macos-computer-use.fixture" &&
          row.pid > 0 &&
          row.path.startsWith(directory),
      )?.pid ?? 0;
    assert.ok(fixturePid > 0, "fixture launched");
    await sleep(800);
    const a = await Session.open(socket);
    const b = await Session.open(socket);
    sessions.push(a, b);
    const fixture = String(fixturePid);
    await a.ok("observe", { app: fixture, depth: 4, limit: 50 });
    await b.ok("observe", { app: "com.apple.finder", depth: 2, limit: 20 });
    const feedback = await control.ok("feedback");
    const targets = feedback.targets as {
      name: string;
      bundleId: string;
      sessions: string[];
    }[];
    assert.deepEqual(targets.map((row) => row.bundleId).sort(), [
      "com.apple.finder",
      "dev.novnski.macos-computer-use.fixture",
    ]);
    assert.equal(feedback.statusItemVisible, true);
    const fixtureName =
      targets.find(
        (row) => row.bundleId === "dev.novnski.macos-computer-use.fixture",
      )?.name ?? "";
    const shot = await ax(
      "menu-shot",
      String(workerPid),
      resolve(artifacts, "live-03-menu-two-apps.png"),
    );
    const menu = shot.menu as {
      title: string;
      enabled: boolean;
      submenu?: string[];
    }[];
    assert.ok(
      menu.some(
        (row) =>
          row.title === fixtureName &&
          row.submenu?.includes(`Stop using ${fixtureName}`),
      ),
      JSON.stringify(menu),
    );
    assert.ok(
      menu.some(
        (row) =>
          row.title === "Finder" && row.submenu?.includes("Stop using Finder"),
      ),
    );
    assert.ok(menu.some((row) => row.title === "Pause computer use"));
    assert.ok(
      menu.some(
        (row) => row.title.startsWith("Stop all computer use") && row.enabled,
      ),
    );
    step("menu lists both apps with Stop using", { menu, targets });

    // Stop the fixture while session A holds a key in it: the in-flight action ends early.
    const observation = await a.ok("observe", {
      app: fixture,
      depth: 4,
      limit: 50,
    });
    const started = Date.now();
    const holding = a.request("act", {
      observationId: observation.observationId,
      operation: "press_key",
      key: "shift",
      durationMs: 8000,
      delivery: "background",
    });
    await sleep(1200);
    const stop = await ax(
      "menu",
      String(workerPid),
      fixtureName,
      `Stop using ${fixtureName}`,
    );
    assert.equal(stop.ok, true, JSON.stringify(stop));
    const held = await holding;
    const elapsed = Date.now() - started;
    assert.equal(held.ok, false, "held key action stopped");
    assert.equal(held.error?.code, "app_stopped_by_user", JSON.stringify(held));
    assert.ok(elapsed < 6000, `stopped after ${elapsed} ms`);
    step("Stop using ends the in-flight action", {
      elapsedMs: elapsed,
      error: held.error,
    });

    const refusedA = await a.request("observe", {
      app: fixture,
      depth: 2,
      limit: 10,
    });
    const refusedB = await b.request("observe", {
      app: fixture,
      depth: 2,
      limit: 10,
    });
    const otherApp = await a.request("observe", {
      app: "com.apple.finder",
      depth: 2,
      limit: 10,
    });
    const c = await Session.open(socket);
    sessions.push(c);
    const fresh = await c.request("observe", {
      app: fixture,
      depth: 2,
      limit: 10,
    });
    assert.equal(refusedA.error?.code, "app_stopped_by_user");
    assert.equal(
      refusedB.error?.code,
      "app_stopped_by_user",
      "sessions running at the stop are blocked",
    );
    assert.equal(otherApp.ok, true, "other app continues");
    assert.equal(fresh.ok, true, "a new session may use the app");
    const afterStop = await control.ok("feedback");
    const stoppedTargets = afterStop.stoppedTargets as {
      bundleId: string;
      sessions: string[];
    }[];
    assert.equal(stoppedTargets.length, 1);
    assert.equal(
      stoppedTargets[0].bundleId,
      "dev.novnski.macos-computer-use.fixture",
    );
    assert.equal(stoppedTargets[0].sessions.length, 2);
    const stoppedMenu = await ax(
      "menu-shot",
      String(workerPid),
      resolve(artifacts, "live-04-menu-after-stop.png"),
    );
    assert.ok(
      (stoppedMenu.menu as { title: string }[]).some(
        (row) => row.title === "Stopped by you",
      ),
    );
    step("stop is per app and per running task", {
      stoppedTargets,
      menu: stoppedMenu.menu,
    });

    await a.ok("turn_ended");
    const again = await a.request("observe", {
      app: fixture,
      depth: 2,
      limit: 10,
    });
    assert.equal(again.ok, true, "block clears when the task ends");
    step("turn_ended clears the block for that session");

    // Pause and resume from the menu.
    assert.equal(
      (await ax("menu", String(workerPid), "Pause computer use")).ok,
      true,
    );
    // A pressed menu item runs its action after the menu closes.
    const pauseState = await waitFor(
      () => control.ok("feedback"),
      (state) => state.paused === true,
    );
    assert.equal(pauseState.paused, true, "menu Pause applied");
    const paused = await b.request("observe", {
      app: "com.apple.finder",
      depth: 2,
      limit: 10,
    });
    assert.equal(paused.error?.code, "operator_paused");
    await ax(
      "menu-shot",
      String(workerPid),
      resolve(artifacts, "live-05-menu-paused.png"),
    );
    assert.equal(
      (await ax("menu", String(workerPid), "Resume computer use")).ok,
      true,
    );
    await waitFor(
      () => control.ok("feedback"),
      (state) => state.paused === false,
    );
    assert.equal(
      (
        await b.request("observe", {
          app: "com.apple.finder",
          depth: 2,
          limit: 10,
        })
      ).ok,
      true,
    );
    step("Pause refuses input; Resume restores it");

    // A target that quits leaves the menu.
    process.kill(fixturePid, "SIGTERM");
    const gone = await waitFor(
      () => control.ok("feedback"),
      (state) =>
        !(state.targets as { bundleId: string }[]).some(
          (row) => row.bundleId === "dev.novnski.macos-computer-use.fixture",
        ),
    );
    assert.ok(
      !(gone.targets as { bundleId: string }[]).some(
        (row) => row.bundleId === "dev.novnski.macos-computer-use.fixture",
      ),
    );
    fixturePid = 0;
    step("quit app disappears from the menu", { targets: gone.targets });

    // Global stop ends every task and pauses until Resume.
    assert.equal(
      (await ax("menu", String(workerPid), "Stop all computer use")).ok,
      true,
    );
    const stoppedAll = await waitFor(
      () => control.ok("feedback"),
      (state) => state.paused === true,
    );
    assert.equal(stoppedAll.paused, true);
    assert.equal(stoppedAll.activeSessions, 0);
    assert.equal(
      (await ax("menu", String(workerPid), "Resume computer use")).ok,
      true,
    );
    step("Stop all ends every task and stays paused until Resume", {
      feedback: {
        paused: stoppedAll.paused,
        activeSessions: stoppedAll.activeSessions,
      },
    });
  } catch (error) {
    failures.push(String(error instanceof Error ? error.stack : error));
  } finally {
    for (const session of sessions.slice(1))
      await session.request("turn_ended").catch(() => {});
    const idle = await control
      .request("shutdown_if_idle")
      .catch((error) => ({ ok: false, error: String(error) }));
    for (const session of sessions) session.close();
    if (fixturePid) process.kill(fixturePid, "SIGTERM");
    await sleep(800);
    let alive = false;
    try {
      process.kill(workerPid, 0);
      alive = true;
    } catch {}
    if (alive && workerPid) process.kill(workerPid, "SIGTERM");
    steps.push({ step: "cleanup", shutdown: idle, killed: alive });
  }
  const result = {
    mode: "live",
    label:
      "LIVE — real grants, real setup window and status menu via Accessibility",
    outcome: failures.length ? "failed" : "passed",
    failures,
    steps,
  };
  await writeFile(
    resolve(artifacts, "result.json"),
    JSON.stringify(result, null, 2),
  );
  console.log(
    JSON.stringify({
      mode: "live",
      outcome: result.outcome,
      failures,
      artifacts,
    }),
  );
  assert.equal(failures.length, 0);
}

async function chromePage() {
  const { chromium } = await import("playwright-core");
  const { readdir } = await import("node:fs/promises");
  const extension = resolve(root, "build/claude-ui/extension");
  await rm(extension, { recursive: true, force: true });
  await mkdir(extension, { recursive: true });
  const built = await Bun.build({
    entrypoints: [
      resolve(root, "extension/background.ts"),
      resolve(root, "extension/setup.ts"),
    ],
    outdir: extension,
    target: "browser",
  });
  assert.ok(built.success, built.logs.join("\n"));
  for (const file of ["manifest.json", "setup.html"])
    await copyFile(resolve(root, "extension", file), resolve(extension, file));
  for (const size of [16, 32, 128])
    await copyFile(
      resolve(root, `dist/extension/icon${size}.png`),
      resolve(extension, `icon${size}.png`),
    );
  const cache = resolve(homedir(), "Library/Caches/ms-playwright");
  const candidates = (await readdir(cache))
    .filter((name) => /^chromium-\d+$/.test(name))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  const executablePath = resolve(
    cache,
    candidates[0],
    "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  );
  const checks: { check: string; passed: boolean; detail?: string }[] = [];
  const check = (name: string, passed: boolean, detail = "") => {
    checks.push({ check: name, passed, detail });
    console.error(
      `${passed ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`,
    );
  };

  // PREVIEW: the built page with a stubbed chrome API, every stored state the background writes.
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) =>
      new Response(
        Bun.file(
          resolve(
            extension,
            new URL(request.url).pathname.slice(1) || "setup.html",
          ),
        ),
      ),
  });
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    // Keep Chrome off the user's login keychain (no Safe Storage password prompt).
    args: ["--use-mock-keychain", "--password-store=basic"],
  });
  try {
    const states: [string, unknown][] = [
      ["checking", undefined],
      [
        "connecting",
        { connected: false, error: "Connecting to the desktop helper…" },
      ],
      ["connected", { connected: true, error: null }],
      [
        "host-missing",
        {
          connected: false,
          error: "Specified native messaging host not found.",
        },
      ],
      [
        "forbidden",
        {
          connected: false,
          error: "Access to the specified native messaging host is forbidden.",
        },
      ],
      ["disconnected", { connected: false, error: "Native host has exited." }],
      ["restarting", "throw"],
    ];
    for (const scheme of ["light", "dark"] as const) {
      for (const [name, state] of states) {
        const page = await browser.newPage({
          viewport: { width: 360, height: 520 },
          colorScheme: scheme,
        });
        await page.addInitScript((value) => {
          const listeners: ((changes: unknown, area: string) => void)[] = [];
          (globalThis as unknown as { chrome: unknown }).chrome = {
            runtime: {
              sendMessage: async () => {
                if (value === "throw")
                  throw new Error(
                    "Could not establish connection. Receiving end does not exist.",
                  );
                return value;
              },
            },
            storage: {
              onChanged: {
                addListener: (fn: (changes: unknown, area: string) => void) =>
                  listeners.push(fn),
              },
            },
          };
        }, state);
        await page.goto(`http://127.0.0.1:${server.port}/setup.html`);
        await page.waitForTimeout(250);
        const title = await page.locator("#status").textContent();
        const retryVisible = await page.locator("#retry").isVisible();
        await page.screenshot({
          path: resolve(artifacts, `preview-${name}-${scheme}.png`),
          fullPage: true,
        });
        const expected: Record<string, [string, boolean]> = {
          checking: ["Checking connection…", false],
          connecting: ["Connecting…", false],
          connected: ["Connected to your Mac", false],
          "host-missing": ["macOS Computer Use isn't installed", true],
          forbidden: ["This copy isn't allowed", true],
          disconnected: ["Disconnected", true],
          restarting: ["Extension is restarting", true],
        };
        check(
          `preview ${name} ${scheme}`,
          title === expected[name][0] && retryVisible === expected[name][1],
          `${title}, retry ${retryVisible}`,
        );
        await page.close();
      }
    }
    // Retry: busy while the helper answers, then the stored result replaces it.
    const page = await browser.newPage({
      viewport: { width: 360, height: 520 },
    });
    await page.addInitScript(() => {
      const listeners: ((changes: unknown, area: string) => void)[] = [];
      const box = globalThis as unknown as {
        state: unknown;
        fire: () => void;
        chrome: unknown;
      };
      box.state = { connected: false, error: "Native host has exited." };
      box.fire = () => {
        for (const fn of listeners) fn({}, "session");
      };
      box.chrome = {
        runtime: {
          sendMessage: async (message: { type: string }) => {
            if (message.type === "setup-reconnect") {
              box.state = {
                connected: false,
                error: "Connecting to the desktop helper…",
              };
              box.fire();
              return { ok: true };
            }
            return box.state;
          },
        },
        storage: {
          onChanged: {
            addListener: (fn: (changes: unknown, area: string) => void) =>
              listeners.push(fn),
          },
        },
      };
    });
    await page.goto(`http://127.0.0.1:${server.port}/setup.html`);
    await page.waitForTimeout(200);
    await page.click("#retry");
    await page.waitForTimeout(200);
    const busy = {
      label: await page.locator("#retry-label").textContent(),
      disabled: await page.locator("#retry").isDisabled(),
    };
    await page.screenshot({
      path: resolve(artifacts, "preview-retry-busy.png"),
      fullPage: true,
    });
    check(
      "preview retry shows progress and blocks double clicks",
      busy.label === "Connecting…" && busy.disabled,
      JSON.stringify(busy),
    );
    await page.evaluate(() => {
      const box = globalThis as unknown as { state: unknown; fire: () => void };
      box.state = { connected: true, error: null };
      box.fire();
    });
    await page.waitForTimeout(200);
    check(
      "preview retry result arrives through storage",
      (await page.locator("#status").textContent()) === "Connected to your Mac",
    );
    await page.close();
    const timeoutPage = await browser.newPage({
      viewport: { width: 360, height: 520 },
    });
    await timeoutPage.addInitScript(() => {
      const box = globalThis as unknown as { chrome: unknown };
      let state: unknown = {
        connected: false,
        error: "Native host has exited.",
      };
      box.chrome = {
        runtime: {
          sendMessage: async (message: { type: string }) => {
            if (message.type === "setup-reconnect")
              state = {
                connected: false,
                error: "Connecting to the desktop helper…",
              };
            return state;
          },
        },
        storage: { onChanged: { addListener: () => {} } },
      };
    });
    await timeoutPage.goto(`http://127.0.0.1:${server.port}/setup.html`);
    await timeoutPage.waitForTimeout(200);
    await timeoutPage.click("#retry");
    await timeoutPage.waitForTimeout(10600);
    await timeoutPage.screenshot({
      path: resolve(artifacts, "preview-no-answer.png"),
      fullPage: true,
    });
    check(
      "preview retry without an answer times out honestly",
      (await timeoutPage.locator("#status").textContent()) ===
        "No answer yet" && (await timeoutPage.locator("#retry").isEnabled()),
    );
    const wide = await browser.newPage({
      viewport: { width: 1100, height: 760 },
      colorScheme: "light",
    });
    await wide.addInitScript(() => {
      (globalThis as unknown as { chrome: unknown }).chrome = {
        runtime: {
          sendMessage: async () => ({ connected: true, error: null }),
        },
        storage: { onChanged: { addListener: () => {} } },
      };
    });
    await wide.goto(`http://127.0.0.1:${server.port}/setup.html`);
    await wide.waitForTimeout(200);
    await wide.screenshot({
      path: resolve(artifacts, "preview-options-tab.png"),
    });
  } finally {
    await browser.close();
    server.stop();
  }

  // LIVE: the real extension and native host in an isolated Chrome for Testing profile.
  const profile = resolve(artifacts, "profile");
  await mkdir(resolve(profile, "NativeMessagingHosts"), { recursive: true });
  const context = await chromium.launchPersistentContext(profile, {
    headless: false,
    executablePath,
    viewport: { width: 420, height: 640 },
    args: [
      "--use-mock-keychain",
      "--password-store=basic",
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
    ],
  });
  let hostPid = 0;
  let livePage: import("playwright-core").Page | undefined;
  try {
    const worker =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent("serviceworker", { timeout: 15000 }));
    const id = new URL(worker.url()).host;
    const page = await context.newPage();
    livePage = page;
    await page.goto(`chrome-extension://${id}/setup.html`);
    // Either the background reports the missing host, or the page bounds a lost answer.
    await page
      .locator("#status", {
        hasText: /macOS Computer Use isn't installed|No answer yet/,
      })
      .waitFor({ timeout: 15000 });
    const first = await page.locator("#status").textContent();
    await page.screenshot({
      path: resolve(artifacts, "live-host-missing.png"),
      fullPage: true,
    });
    check(
      "live: a missing host never leaves the page spinning",
      first !== "Connecting…",
      String(first),
    );
    check(
      "live: profile without the native host shows install guidance",
      first === "macOS Computer Use isn't installed" &&
        (await page.locator("#help").isVisible()),
      String(first),
    );
    // Install the host for this profile, as install:browser does for Chrome, then Retry.
    await copyFile(
      resolve(
        homedir(),
        "Library/Application Support/Google/Chrome/NativeMessagingHosts/dev.novnski.macos_computer_use.json",
      ),
      resolve(
        profile,
        "NativeMessagingHosts/dev.novnski.macos_computer_use.json",
      ),
    );
    await page.click("#retry");
    await page
      .getByText("Connected to your Mac", { exact: true })
      .waitFor({ timeout: 15000 });
    await page.screenshot({
      path: resolve(artifacts, "live-connected.png"),
      fullPage: true,
    });
    check("live: Retry connects through the real native host", true);
    // Find this profile's host by its registry entry and stop it: the page must follow on its own.
    const browserPid = Number(
      (
        await run(["pgrep", "-f", `user-data-dir=${profile}`], {
          allowFailure: true,
        })
      ).out.split("\n")[0],
    );
    const registry = resolve(
      homedir(),
      "Library/Caches/macos-computer-use/browsers",
    );
    for (const file of await readdir(registry)) {
      const row = JSON.parse(
        await readFile(resolve(registry, file), "utf8").catch(() => "{}"),
      );
      if (row.browserPid === browserPid) hostPid = row.pid;
    }
    check(
      "live: host registered for this profile",
      hostPid > 0,
      `browser ${browserPid}, host ${hostPid}`,
    );
    if (hostPid) {
      process.kill(hostPid, "SIGTERM");
      await page
        .getByText("Disconnected", { exact: true })
        .waitFor({ timeout: 8000 });
      await page.screenshot({
        path: resolve(artifacts, "live-disconnected.png"),
        fullPage: true,
      });
      check("live: killed host shows Disconnected", true);
      await page
        .getByText("Connected to your Mac", { exact: true })
        .waitFor({ timeout: 15000 });
      check("live: page follows the automatic reconnect", true);
    }
  } catch (error) {
    const shown = await livePage
      ?.locator("#card")
      .innerText()
      .catch(() => "");
    await livePage
      ?.screenshot({
        path: resolve(artifacts, "live-failure.png"),
        fullPage: true,
      })
      .catch(() => {});
    check("live chrome flow", false, `${error} — page showed: ${shown}`);
  } finally {
    await context.close();
  }
  const failed = checks.filter((item) => !item.passed);
  await writeFile(
    resolve(artifacts, "result.json"),
    JSON.stringify(
      {
        mode: "chrome",
        label:
          "preview-* images use a stubbed chrome API; live-* images use the real extension and native host",
        checks,
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({
      mode: "chrome",
      checks: checks.length,
      failed,
      artifacts,
    }),
  );
  assert.equal(failed.length, 0);
}

/**
 * LIVE record of Screen Recording consent as ScreenCaptureKit reports it now. It never answers the
 * macOS prompt. It reads status, asks ScreenCaptureKit once on request, opens setup, presses Check
 * Again once when capture is refused, and takes one real fixture screenshot, then checks that setup,
 * metadata and errors agree with that answer. `--installed` targets the installed worker's socket
 * without building, restarting or stopping it.
 */
async function consentLive() {
  const installed = process.argv.includes("--installed");
  const directory = resolve(root, "build/claude-ui/live");
  let socket = resolve(
    homedir(),
    "Library/Caches/macos-computer-use/control.sock",
  );
  let control: Session;
  if (installed) {
    await run([
      "xcrun",
      "swiftc",
      "-O",
      "-framework",
      "AppKit",
      "e2e/SetupAX.swift",
      "-o",
      resolve(root, "build/claude-ui/SetupAX"),
    ]);
    control = await Session.open(socket);
  } else {
    const built = await buildLive();
    ({ socket, control } = await startLive(built.directory, built.app));
  }
  const failures: string[] = [];
  let workerPid = 0;
  let fixturePid = 0;
  type Capture = {
    state: string;
    lastOutcome?: string;
    checkedAt?: string;
    checking: boolean;
  };
  try {
    const plain = await control.ok("permissions");
    workerPid = Number(plain.pid);
    const again = await control.ok("permissions");
    assert.deepEqual(
      again.screenCapture,
      plain.screenCapture,
      "a plain status read never queries ScreenCaptureKit",
    );
    const plainCapture = plain.screenCapture as Capture;
    assert.equal(
      plain.screenRecordingUsable,
      plain.screenRecording === true &&
        plainCapture.state === "ok" &&
        !plainCapture.checking,
      "usable needs a recorded success",
    );
    step("plain permissions read", {
      buildId: plain.buildId,
      pid: workerPid,
      screenRecording: plain.screenRecording,
      screenCapture: plainCapture,
      screenRecordingUsable: plain.screenRecordingUsable,
    });
    const checked = await control.ok("permissions", {
      recheckScreenCapture: true,
    });
    const capture = checked.screenCapture as Capture;
    step("explicit bounded recheck", {
      screenRecording: checked.screenRecording,
      screenCapture: capture,
      screenRecordingUsable: checked.screenRecordingUsable,
    });
    assert.ok(["ok", "declined", "unknown"].includes(capture.state));
    assert.equal(
      checked.screenRecordingUsable,
      checked.screenRecording === true && capture.state === "ok",
      "usable only after a successful check",
    );
    if (capture.state === "unknown")
      assert.ok(
        ["timeout", "error"].includes(capture.lastOutcome ?? ""),
        "unknown after a check names its outcome",
      );
    await control.ok("request_permissions");
    await waitFor(
      () => ax("dump", String(workerPid)),
      (value) => texts(value).some((item) => item.text === "Accessibility"),
    );
    await sleep(capture.state === "declined" ? 400 : 1500);
    const items = texts(await ax("dump", String(workerPid)));
    await windowShot(
      workerPid,
      "Set up macOS Computer Use",
      "consent-01-setup",
    );
    const instruction = items.some((item) =>
      item.text?.startsWith("macOS is asking you to confirm"),
    );
    const finish = items.find(
      (item) => item.button === "Continue" || item.button === "Done",
    );
    if (capture.state === "declined") {
      assert.ok(instruction, "declined capture shows the instruction");
      assert.equal(
        finish?.enabled,
        false,
        "Continue/Done stay off while macOS waits",
      );
      const afterOpen = await control.ok("permissions");
      assert.equal(
        (afterOpen.screenCapture as Capture).checkedAt,
        capture.checkedAt,
        "opening setup did not retry the known refusal",
      );
      assert.equal(
        (await ax("press", String(workerPid), "Check Again")).ok,
        true,
      );
      const rechecked = await waitFor(
        () => control.ok("permissions"),
        (state) =>
          !(state.screenCapture as Capture).checking &&
          (state.screenCapture as Capture).checkedAt !== capture.checkedAt,
        8000,
      );
      await sleep(300);
      await windowShot(
        workerPid,
        "Set up macOS Computer Use",
        "consent-02-after-check-again",
      );
      step("setup shows pending confirmation; Check Again asked once", {
        items: texts(await ax("dump", String(workerPid))),
        screenCapture: rechecked.screenCapture,
        screenRecordingUsable: rechecked.screenRecordingUsable,
      });
    } else if (capture.state === "ok") {
      assert.ok(!instruction);
      assert.equal(finish?.enabled, true, "a confirmed capture allows Done");
      step("setup shows a confirmed capture", { items });
    } else {
      assert.equal(
        finish?.enabled,
        false,
        "an unanswered check does not allow Done",
      );
      step("setup shows an unanswered check", { items });
    }
    // One real capture of the fixture: a refusal must come back as the stable code.
    await run([
      "open",
      "-n",
      "-g",
      resolve(directory, "macOS Computer Use Fixture.app"),
    ]);
    await sleep(1500);
    fixturePid = Number(
      (
        await run(
          ["pgrep", "-f", `${directory}/macOS Computer Use Fixture.app`],
          {
            allowFailure: true,
          },
        )
      ).out.split("\n")[0],
    );
    const session = await Session.open(socket);
    const observed = await session.request("observe", {
      app: String(fixturePid),
      depth: 2,
      limit: 5,
    });
    const windowId = (
      observed.result?.windows as { windowId: number }[] | undefined
    )?.[0]?.windowId;
    const shot = await session.request("screenshot", {
      app: String(fixturePid),
      windowId,
    });
    const after = await control.ok("permissions");
    await session.request("turn_ended").catch(() => {});
    session.close();
    if (capture.state === "declined")
      assert.equal(
        shot.error?.code,
        "screen_recording_consent_required",
        JSON.stringify(shot.error),
      );
    if (shot.ok)
      assert.equal(
        (after.screenCapture as Capture).state,
        "ok",
        "a real capture records success",
      );
    step("real fixture screenshot", {
      ok: shot.ok,
      error: shot.error,
      screenCapture: after.screenCapture,
      screenRecordingUsable: after.screenRecordingUsable,
    });
    assert.equal((await ax("close", String(workerPid))).ok, true);
  } catch (error) {
    failures.push(String(error instanceof Error ? error.stack : error));
  } finally {
    if (fixturePid) process.kill(fixturePid, "SIGTERM");
    if (!installed) {
      await control.request("shutdown_if_idle").catch(() => {});
      await sleep(800);
      try {
        process.kill(workerPid, 0);
        process.kill(workerPid, "SIGTERM");
      } catch {}
    }
    control.close();
  }
  const result = {
    mode: "consent",
    target: installed ? "installed worker" : "separate build",
    label:
      "LIVE — current ScreenCaptureKit consent; the macOS prompt is never answered by this test",
    outcome: failures.length ? "failed" : "passed",
    failures,
    steps,
  };
  await writeFile(
    resolve(artifacts, "result.json"),
    JSON.stringify(result, null, 2),
  );
  console.log(
    JSON.stringify({
      mode: "consent",
      outcome: result.outcome,
      failures,
      artifacts,
    }),
  );
  assert.equal(failures.length, 0);
}

if (mode === "preview") await preview();
else if (mode === "consent") await consentLive();
else if (mode === "live") await live();
else if (mode === "chrome") await chromePage();
else throw new Error(`Unknown mode ${mode}`);
