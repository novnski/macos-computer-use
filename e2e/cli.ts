// The `mcu` CLI against the included native fixture, through real processes:
//   bun e2e/cli.ts   (run under the shared E2E lock; needs `bun run build` first)
// - every command is a separate `node dist/cli.js … --json` process, as a shell user runs it
// - the staged signed test worker runs on a private socket; the first command launches it through
//   LaunchServices like any client
// - the fixture is targeted by PID (another suite's fixture may share its bundle ID), signed with
//   the build's certificate identity, verified, and launched without activation; its own state file
//   is the ground truth for every effect
// - a fake worker socket checks that an action whose answer is lost exits 3 and is not retried
// - a screen watcher (e2e/prompt-watch.ts) proves no permission prompt or worker setup window
//   appeared and the worker never came to the front
// Writes artifacts/cli-<time>/result.json, the CLI's screenshot and the fixture state.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { startPromptWatch } from "./prompt-watch.js";
import { signForTests } from "./sign.js";
import {
  removeStoppedSocket,
  stageTestWorker,
  waitForConsentSettled,
} from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const cli = resolve(root, "dist/cli.js");
assert.ok(existsSync(cli), "Run bun run build");
const directory = resolve(
  root,
  `artifacts/cli-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
await mkdir(directory, { recursive: true });
const app = await stageTestWorker(root);
const socketDir = resolve(homedir(), "Library/Caches/macos-computer-use");
await mkdir(socketDir, { recursive: true, mode: 0o700 });
const socket = resolve(socketDir, `cli-${process.pid}.sock`);
const statePath = resolve(directory, "fixture-state.json");
// A worker that mcu launches gets the suites' test-only fixture grants and private activity
// timeline, like every other suite's worker (e2e/test-worker.ts sets both on import). Without
// them a test worker would ask the user about the fixture and log to the user's history.
const testWorkerEnv = Object.fromEntries(
  [
    "MACOS_COMPUTER_USE_E2E_TEST_GRANTS",
    "MACOS_COMPUTER_USE_ACTIVITY_DIR",
  ].flatMap((key) =>
    process.env[key] ? [[key, process.env[key] as string]] : [],
  ),
);
const focusAtStart = frontmostApp();
const watch = await startPromptWatch(root, [
  "dev.novnski.macos-computer-use.worker",
]);
const started = Date.now();

const checks: { check: string; passed: boolean; detail?: unknown }[] = [];
const blocked: { check: string; reason: string }[] = [];
function check(name: string, passed: boolean, detail?: unknown) {
  checks.push({
    check: name,
    passed,
    ...(detail === undefined ? {} : { detail }),
  });
  console.error(`${passed ? "✓" : "✗"} ${name}`);
}

type Run = {
  exit: number;
  json: Record<string, unknown>;
  stdout: string;
  stderr: string;
};
const transcript: {
  args: string[];
  exit: number;
  ms: number;
  error?: unknown;
}[] = [];
async function mcu(
  args: string[],
  options: { json?: boolean; env?: Record<string, string> } = {},
): Promise<Run> {
  const begin = Date.now();
  const child = Bun.spawn(
    ["node", cli, ...args, ...(options.json === false ? [] : ["--json"])],
    {
      cwd: root,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: homedir(),
        MACOS_COMPUTER_USE_APP_PATH: app,
        MACOS_COMPUTER_USE_SOCKET_PATH: socket,
        ...testWorkerEnv,
        ...options.env,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const exit = await child.exited;
  let json: Record<string, unknown> = {};
  if (options.json !== false)
    try {
      json = JSON.parse(stdout);
    } catch {
      json = { unparsed: stdout };
    }
  transcript.push({
    args,
    exit,
    ms: Date.now() - begin,
    ...(json.error ? { error: json.error } : {}),
  });
  return { exit, json, stdout, stderr };
}
const data = (run: Run) => (run.json.data ?? {}) as Record<string, unknown>;
const code = (run: Run) =>
  (run.json.error as { code?: string } | undefined)?.code;
async function fixtureState(): Promise<Record<string, unknown>> {
  try {
    return JSON.parse(await readFile(statePath, "utf8"));
  } catch {
    return {};
  }
}
async function eventually<T>(
  read: () => Promise<T>,
  ok: (value: T) => boolean,
  timeoutMs = 4000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!ok(value) && Date.now() < deadline) {
    await Bun.sleep(150);
    value = await read();
  }
  return value;
}
type Element = {
  role: string;
  title: string;
  value: string;
  description: string;
};

// Fixture, compiled like the main native suite but at its own path and signed with the build's
// certificate identity before launch (e2e/sign.ts): ad-hoc code with com.apple.provenance can
// make Gatekeeper show an alert. Without a usable identity the fixture is not launched at all.
const fixtureBundle = resolve(
  root,
  "build/cli-fixture/macOS Computer Use Fixture.app/Contents",
);
await mkdir(`${fixtureBundle}/MacOS`, { recursive: true });
await Bun.write(
  `${fixtureBundle}/Info.plist`,
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture</string><key>CFBundleName</key><string>macOS Computer Use Fixture</string><key>CFBundleExecutable</key><string>macos-computer-use-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
for (const command of [
  [
    "xcrun",
    "clang",
    "-c",
    "e2e/AlertProbe.c",
    "-o",
    "build/cli-fixture/AlertProbe.o",
  ],
  [
    "xcrun",
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/Fixture.swift",
    "build/cli-fixture/AlertProbe.o",
    "-o",
    `${fixtureBundle}/MacOS/macos-computer-use-fixture`,
  ],
]) {
  const compile = Bun.spawn(command, {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
  });
  assert.equal(await compile.exited, 0, command.join(" "));
}
let fixtureSignature: string | undefined;
let signingError: string | undefined;
try {
  signForTests(resolve(fixtureBundle, ".."));
  fixtureSignature = spawnSync(
    "codesign",
    ["-dv", resolve(fixtureBundle, "..")],
    {
      encoding: "utf8",
    },
  ).stderr;
} catch (error) {
  signingError = error instanceof Error ? error.message : String(error);
}

let fixture: BackgroundApp | undefined;
let fakeActs = 0;
let cleaned: Promise<void> | undefined;
/** Quits the fixture and stops this suite's worker; also on Ctrl-C or SIGTERM, so nothing leaks. */
function cleanup(): Promise<void> {
  cleaned ??= (async () => {
    fixture?.kill();
    await cp(statePath, resolve(directory, "fixture-state-final.json")).catch(
      () => {},
    );
    const { queryWorker } = await import("../src/native.js");
    await waitForConsentSettled(() => queryWorker("permissions", socket)).catch(
      () => {},
    );
    await queryWorker("shutdown_if_idle", socket).catch(() => {});
    await removeStoppedSocket(socket, () =>
      queryWorker("permissions", socket),
    ).catch(() => {});
  })();
  return cleaned;
}
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void cleanup().finally(() => process.exit(130));
  });
try {
  // ------------------------------------------------------------- usage and reachability
  const usage = await mcu(["click"]);
  check(
    "usage error: missing argument exits 64 before any worker request",
    usage.exit === 64 && code(usage) === "usage_error" && !existsSync(socket),
  );
  const badNumber = await mcu(["observe", "Finder", "--limit", "many"]);
  check("usage error: a bad number exits 64", badNumber.exit === 64);
  const down = await mcu(["permissions", "--no-launch"]);
  check(
    "--no-launch with no worker exits 2 and launches nothing",
    down.exit === 2 &&
      code(down) === "worker_unreachable" &&
      !existsSync(socket),
    down.json,
  );
  const noApp = await mcu(["permissions"], {
    env: {
      MACOS_COMPUTER_USE_APP_PATH: resolve(directory, "missing.app"),
      MACOS_COMPUTER_USE_SOCKET_PATH: resolve(
        socketDir,
        `cli-none-${process.pid}.sock`,
      ),
    },
  });
  check("a missing worker app exits 2", noApp.exit === 2, noApp.json);

  // ------------------------------------------------------------- read commands
  const version = await mcu(["version"]);
  check(
    "version reports the layout and the worker build",
    version.exit === 0 &&
      data(version).app === app &&
      typeof data(version).appBuildId === "string",
    data(version),
  );
  const permissions = await mcu(["permissions"]);
  check(
    "permissions launches the worker through LaunchServices and reads it",
    permissions.exit === 0 && existsSync(socket),
    {
      accessibility: data(permissions).accessibility,
      screenRecording: data(permissions).screenRecording,
      bundlePath: data(permissions).bundlePath,
    },
  );
  // Doctor reads the app-rules setting from the same worker: it must run with the test-only grants,
  // so the fixture never raises an approval prompt on the user's screen.
  const rules = await mcu(["doctor", "--passive", "--no-launch"]);
  const consent = (
    (data(rules).checks as {
      id: string;
      detail?: Record<string, unknown>;
    }[]) ?? []
  ).find((item) => item.id === "consent");
  check(
    "the worker mcu launched runs with the suites' test-only grants",
    consent?.detail?.testMode === true &&
      typeof consent.detail.enforced === "boolean",
    consent,
  );
  const accessible = data(permissions).accessibility === true;
  const capturable = data(permissions).screenRecording === true;
  if (!accessible)
    blocked.push({
      check: "UI commands",
      reason: "the staged test worker has no Accessibility grant",
    });

  check(
    "the fixture is signed with the build's certificate identity and verifies before launch",
    !!fixtureSignature && !/Signature=adhoc/.test(fixtureSignature),
    fixtureSignature?.match(/^(Identifier|Authority|TeamIdentifier)=.*$/gm),
  );
  if (fixtureSignature)
    fixture = await launchInBackground(
      resolve(fixtureBundle, ".."),
      [statePath],
      async () => {
        const pid = (await fixtureState()).pid;
        return typeof pid === "number" ? pid : undefined;
      },
    );
  else
    blocked.push({
      check: "fixture commands",
      reason: `the fixture could not be signed with the build's identity (${signingError}); an unsigned fixture could make Gatekeeper show an alert, so it was not launched`,
    });
  const pid = String(fixture?.pid ?? 0);

  const apps = await mcu(["apps"]);
  const listed =
    (data(apps).apps as { pid: number; bundleId: string }[] | undefined) ?? [];
  check(
    "apps lists the fixture by PID",
    apps.exit === 0 &&
      (!fixture || listed.some((item) => item.pid === fixture?.pid)),
  );
  const layout = await mcu(["layout"]);
  check(
    "layout returns displays and windows",
    layout.exit === 0 &&
      (data(layout).displays as unknown[]).length >= 1 &&
      Array.isArray(data(layout).windows),
  );

  if (accessible && fixture) {
    const ready = await eventually(
      () => mcu(["observe", pid]),
      (run) =>
        ((data(run).elements as Element[] | undefined) ?? []).some(
          (item) => item.role === "AXButton" && item.title === "Increment",
        ),
      10000,
    );
    const elements = (data(ready).elements as Element[]) ?? [];
    check(
      "observe --json returns the fixture's tree",
      ready.exit === 0 && elements.length > 5,
      { count: elements.length },
    );
    const human = await mcu(["observe", pid], { json: false });
    check(
      "observe prints a readable tree without element IDs",
      human.exit === 0 &&
        human.stdout.includes('AXButton "Increment"') &&
        !human.stdout.includes("elementId"),
      human.stdout.split("\n").slice(0, 6),
    );

    // ----------------------------------------------------------- click, refusals
    const click = await mcu([
      "click",
      pid,
      "--role",
      "button",
      "--title",
      "Increment",
    ]);
    const afterClick = await eventually(
      fixtureState,
      (state) => state.clicks === 1,
    );
    check(
      "click by role and title presses the button in the background",
      click.exit === 0 &&
        afterClick.clicks === 1 &&
        afterClick.frontmost === false,
      data(click),
    );
    const clickText = await mcu(
      ["click", pid, "--role", "AXButton", "--title", "Increment"],
      { json: false },
    );
    check(
      "action output says dispatched, not verified",
      clickText.exit === 0 &&
        /Dispatched .*not verified/.test(clickText.stdout),
      clickText.stdout,
    );
    await eventually(fixtureState, (state) => state.clicks === 2);
    const ambiguous = await mcu(["click", pid, "--role", "staticText"]);
    const candidates = (
      (ambiguous.json.error as { details?: { candidates?: unknown[] } })
        ?.details?.candidates ?? []
    ).length;
    check(
      "an ambiguous selector is refused with candidates and dispatches nothing",
      ambiguous.exit === 1 &&
        code(ambiguous) === "ambiguous_element" &&
        candidates >= 2 &&
        (await fixtureState()).clicks === 2,
      ambiguous.json.error,
    );
    const absent = await mcu(["click", pid, "--title", "No such control"]);
    check(
      "a selector that matches nothing is refused",
      absent.exit === 1 && code(absent) === "element_not_found",
    );
    const byId = await mcu(["click", pid, "--element", "3"]);
    check(
      "--element is refused: IDs do not carry between commands",
      byId.exit === 64 &&
        /do not carry/.test(
          String((byId.json.error as { message?: string })?.message),
        ),
    );

    // ----------------------------------------------------------- set, type, key
    const set = await mcu([
      "set",
      pid,
      "CLI set value",
      "--label",
      "Fixture text",
    ]);
    const afterSet = await eventually(
      fixtureState,
      (state) => state.text === "CLI set value",
    );
    check(
      "set replaces the field's value through Accessibility",
      set.exit === 0 && afterSet.text === "CLI set value",
      data(set),
    );
    const secret = await mcu(["set", pid, "x", "--label", "Fixture secret"]);
    check(
      "a secure field is refused by the worker",
      secret.exit === 1 &&
        code(secret) === "secure_field" &&
        (await fixtureState()).secureLength === 0,
      secret.json.error,
    );
    const focus = await mcu(["click", pid, "--label", "Fixture text"]);
    await Bun.sleep(300);
    const selectAll = await mcu(["key", pid, "cmd+a"]);
    await Bun.sleep(200);
    const typed = await mcu(["type", pid, "Typed by mcu ✓"]);
    const afterType = await eventually(
      fixtureState,
      (state) => state.text === "Typed by mcu ✓",
    );
    check(
      "click focuses the field, key cmd+a selects, type inserts Unicode text in the background",
      focus.exit === 0 &&
        selectAll.exit === 0 &&
        typed.exit === 0 &&
        afterType.text === "Typed by mcu ✓" &&
        afterType.frontmost === false,
      {
        focus: focus.json.error,
        key: selectAll.json.error,
        type: typed.json.error,
        text: afterType.text,
      },
    );

    // ----------------------------------------------------------- scroll
    const areas = elements.filter((item) => item.role === "AXScrollArea");
    const nth =
      areas.findIndex((item) => item.description !== "Fixture rich text area") +
      1;
    const scroll = await mcu([
      "scroll",
      pid,
      "--role",
      "scrollArea",
      "--nth",
      String(nth),
      "--direction",
      "down",
      "--amount",
      "600",
    ]);
    const afterScroll = await eventually(
      fixtureState,
      (state) => Number(state.scrollY) > 0,
    );
    check(
      "scroll at the selected scroll area moves the document",
      scroll.exit === 0 && Number(afterScroll.scrollY) > 0,
      { nth, scrollY: afterScroll.scrollY, error: scroll.json.error },
    );

    // ----------------------------------------------------------- waits
    const waitTimeout = await mcu([
      "wait",
      pid,
      "--appears",
      "--value",
      "never shown",
      "--timeout",
      "500",
    ]);
    check(
      "wait times out with wait_timeout",
      waitTimeout.exit === 1 && code(waitTimeout) === "wait_timeout",
      waitTimeout.json.error,
    );
    const waiting = mcu([
      "wait",
      pid,
      "--appears",
      "--role",
      "staticText",
      "--value",
      "Clicks: 3",
      "--timeout",
      "8000",
    ]);
    await Bun.sleep(1200);
    await mcu(["click", pid, "--role", "button", "--title", "Increment"]);
    const waited = await waiting;
    check(
      "wait returns when another command's click changes the label",
      waited.exit === 0 && Array.isArray(data(waited).matchedConditions),
      data(waited),
    );

    // ----------------------------------------------------------- menus
    const menus = await mcu(["menu", pid]);
    const items =
      (data(menus).items as {
        path: string[];
        title: string;
        depth: number;
      }[]) ?? [];
    check(
      "menu lists the menu bar with paths",
      menus.exit === 0 &&
        items.some((item) => item.path.join(" > ") === "Edit > Copy"),
      items.slice(0, 8),
    );

    // ----------------------------------------------------------- screenshot
    const shot = resolve(directory, "fixture.png");
    if (!capturable)
      blocked.push({
        check: "screenshot",
        reason: "the staged test worker has no Screen Recording grant",
      });
    else {
      const screenshot = await mcu(["screenshot", pid, "--out", shot]);
      const bytes = existsSync(shot) ? await readFile(shot) : Buffer.alloc(0);
      const png = bytes.subarray(1, 4).toString() === "PNG";
      check(
        "screenshot writes a PNG of the window",
        screenshot.exit === 0 &&
          png &&
          Number(data(screenshot).width) > 100 &&
          data(screenshot).path === shot,
        { ...data(screenshot), error: screenshot.json.error },
      );
      const again = await mcu(["screenshot", pid, "--out", shot]);
      check(
        "screenshot never overwrites without --force",
        again.exit === 1 && code(again) === "output_exists",
      );
    }
    const noOut = await mcu(["screenshot", pid]);
    check("screenshot without --out is a usage error", noOut.exit === 64);

    // ----------------------------------------------------------- menu invoke ends the fixture
    const appMenu = items.find((item) => item.depth === 0)?.title;
    // The target PID, not the bundle ID: another suite's fixture may share it.
    const terminated = mcu(["wait", pid, "--terminated", "--timeout", "8000"]);
    await Bun.sleep(800);
    const quit = await mcu(["menu", pid, `${appMenu} > Quit`]);
    const exited = await Promise.race([
      fixture.exited.then(() => true),
      Bun.sleep(8000).then(() => false),
    ]);
    const waitedQuit = await terminated;
    check(
      "menu invokes Quit in the background; the fixture exits",
      quit.exit === 0 && exited,
      { appMenu, quit: quit.json.error ?? data(quit) },
    );
    check(
      "wait --terminated observes the fixture quitting",
      waitedQuit.exit === 0,
      waitedQuit.json.error ?? data(waitedQuit),
    );
    if (exited) fixture = undefined;
  }

  // ------------------------------------------------------------- lost answer: exit 3, no retry
  const fakeSocket = resolve(socketDir, `cli-fake-${process.pid}.sock`);
  await rm(fakeSocket, { force: true });
  const fake = createServer((connection) => {
    let buffer = "";
    connection.on("data", (chunk) => {
      buffer += chunk.toString();
      for (;;) {
        const end = buffer.indexOf("\n");
        if (end < 0) return;
        const request = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (request.method === "act") {
          fakeActs++;
          connection.destroy();
          return;
        }
        const result =
          request.method === "observe"
            ? {
                observationId: "00000000-0000-4000-8000-000000000000",
                app: { name: "Fake" },
                truncated: false,
                windows: [],
                elements: [
                  {
                    elementId: "1",
                    role: "AXButton",
                    title: "Send",
                    value: "",
                    description: "",
                    actions: ["AXPress"],
                    depth: 1,
                  },
                ],
              }
            : {
                accessibility: true,
                screenRecording: true,
                pid: 1,
                buildId: "fake",
              };
        connection.write(
          `${JSON.stringify({ id: request.id, ok: true, result })}\n`,
        );
      }
    });
  });
  await new Promise<void>((done) => fake.listen(fakeSocket, done));
  const lost = await mcu(["click", "Fake", "--title", "Send"], {
    env: { MACOS_COMPUTER_USE_SOCKET_PATH: fakeSocket },
  });
  fake.close();
  await rm(fakeSocket, { force: true });
  check(
    "an action whose answer is lost exits 3 (outcome_unknown) and is sent exactly once",
    lost.exit === 3 && code(lost) === "outcome_unknown" && fakeActs === 1,
    { exit: lost.exit, error: lost.json.error, acts: fakeActs },
  );
} finally {
  await cleanup();
  const seen = await watch.stop();
  await writeFile(
    resolve(directory, "prompt-watch.json"),
    `${JSON.stringify(seen, null, 2)}\n`,
  );
  check("the screen watcher ran for the whole suite", seen.started);
  check(
    "no permission, security or Gatekeeper window appeared (system agents from ProtectedSystemUI)",
    seen.prompts.length === 0,
    seen.prompts,
  );
  check(
    "the worker opened no setup or helper window (below the menu bar, 300×200 or larger)",
    seen.setupWindows.length === 0,
    seen.setupWindows,
  );
  check(
    "the worker never became the frontmost app",
    seen.frontmost.length === 0,
    seen.frontmost,
  );
  try {
    check(
      "the user's frontmost app was not taken by a test app",
      true,
      assertUserFocusKept(focusAtStart, "cli suite"),
    );
  } catch (error) {
    check(
      "the user's frontmost app was not taken by a test app",
      false,
      String(error),
    );
  }
}

async function cp(from: string, to: string) {
  await writeFile(to, await readFile(from));
}

const failed = checks.filter((item) => !item.passed);
const result = {
  suite: "cli",
  startedAt: new Date(started).toISOString(),
  durationMs: Date.now() - started,
  app,
  socket,
  passed: checks.length - failed.length,
  failed: failed.length,
  blocked,
  checks,
  transcript,
};
await writeFile(
  resolve(directory, "result.json"),
  `${JSON.stringify(result, null, 2)}\n`,
);
console.error(
  `${result.passed}/${checks.length} passed, ${blocked.length} blocked · ${directory}/result.json`,
);
if (failed.length) process.exitCode = 1;
