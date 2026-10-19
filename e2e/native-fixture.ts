import { mkdir, readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { type BackgroundApp, launchInBackground } from "./focus-guard.js";
import { signForTests } from "./sign.js";

/**
 * The native fixture app (e2e/Fixture.swift) for suites outside e2e/run.ts: the benchmark and
 * the agent smoke suite. Same bundle identity and state file contract as run.ts. Always built
 * from the calling checkout, so results from different checkouts under test share one fixture.
 */
export const fixtureBundleId = "dev.novnski.macos-computer-use.fixture";

export type FixtureState = {
  pid?: number;
  clicks?: number;
  text?: string;
  scrollY?: number;
  attemptedBeeps?: number;
  frontmost?: boolean;
} & Record<string, unknown>;

export type RunningFixture = {
  app: BackgroundApp;
  pid: number;
  statePath: string;
  state(): Promise<FixtureState>;
  command(text: string): Promise<void>;
  /** Polls the state file until `predicate` holds or `timeoutMs` passes. */
  until(
    predicate: (state: FixtureState) => boolean,
    timeoutMs?: number,
  ): Promise<FixtureState | undefined>;
};

async function run(cmd: string[], cwd: string) {
  const child = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`${cmd.join(" ")} failed: ${stderr}`);
}

/** Compiles and signs the fixture bundle into build/ and returns its .app path. */
export async function buildFixture(root: string): Promise<string> {
  const app = resolve(root, "build/macOS Computer Use Fixture.app");
  const contents = resolve(app, "Contents");
  await mkdir(`${contents}/MacOS`, { recursive: true });
  await Bun.write(
    `${contents}/Info.plist`,
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${fixtureBundleId}</string><key>CFBundleName</key><string>macOS Computer Use Fixture</string><key>CFBundleExecutable</key><string>macos-computer-use-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  await run(
    ["xcrun", "clang", "-c", "e2e/AlertProbe.c", "-o", "build/AlertProbe.o"],
    root,
  );
  await run(
    [
      "xcrun",
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      "e2e/Fixture.swift",
      "build/AlertProbe.o",
      "-o",
      `${contents}/MacOS/macos-computer-use-fixture`,
    ],
    root,
  );
  // The build's identity, never ad-hoc: syspolicyd can reject ad-hoc helpers and show the user a
  // malware warning (e2e/sign.ts).
  signForTests(app);
  return app;
}

/** Launches the fixture in the background (never activated) with its state file in `directory`. */
export async function startFixture(
  app: string,
  directory: string,
): Promise<RunningFixture> {
  await mkdir(directory, { recursive: true });
  const statePath = resolve(directory, "fixture-state.json");
  // A state file an earlier run left in the same folder (the bench's fixed --out folder) names
  // that run's fixture: its pid would be taken before the new fixture writes its own.
  await rm(statePath, { force: true });
  const state = async (): Promise<FixtureState> =>
    JSON.parse(await readFile(statePath, "utf8").catch(() => "{}"));
  const background = await launchInBackground(app, [statePath], async () => {
    const pid = (await state()).pid;
    return typeof pid === "number" ? pid : undefined;
  });
  return {
    app: background,
    pid: background.pid,
    statePath,
    state,
    command: async (text) => {
      await Bun.write(`${statePath}.cmd`, text);
    },
    until: async (predicate, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      do {
        const value = await state();
        if (predicate(value)) return value;
        await Bun.sleep(50);
      } while (Date.now() < deadline);
      return undefined;
    },
  };
}
