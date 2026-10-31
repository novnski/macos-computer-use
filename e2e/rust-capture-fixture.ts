import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { launchInBackground } from "./focus-guard.js";
import {
  eventually,
  type CaptureFixture as Fixture,
} from "./rust-capture-readiness.js";
import { signForTests } from "./sign.js";
export async function buildCaptureFixture(
  root: string,
  privateDirectory: string,
  fixtures: Fixture[],
  name: string,
  bundle: string,
  source: string,
  arguments_: string[] = [],
  category?: string,
): Promise<Fixture> {
  if (category && !/^public\.app-category\.[a-z-]+$/.test(category))
    throw new Error("Invalid native fixture category");
  const app = resolve(privateDirectory, `${name}.app`);
  const binary = resolve(app, "Contents/MacOS/fixture");
  const state = resolve(privateDirectory, `${name}.json`);
  await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      source,
      "-o",
      binary,
    ],
    { cwd: root, stdio: "inherit" },
  );
  await writeFile(
    resolve(app, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundle}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/>${category ? `<key>LSApplicationCategoryType</key><string>${category}</string>` : ""}</dict></plist>`,
  );
  signForTests(app);
  const process = await launchInBackground(
    app,
    [state, ...arguments_],
    async () =>
      existsSync(state)
        ? (JSON.parse(await readFile(state, "utf8")) as { pid: number }).pid
        : undefined,
  );
  const data = JSON.parse(await readFile(state, "utf8")) as {
    windowNumber?: number;
    overlappingWindowNumber?: number;
    accessibleWindowCount?: number;
    compositorReady?: boolean;
  };
  if (data.compositorReady !== undefined) {
    await eventually(async () => {
      const current = JSON.parse(await readFile(state, "utf8")) as {
        compositorReady?: boolean;
      };
      return current.compositorReady === true;
    }, `${name} did not reach the CoreGraphics on-screen list`);
  }
  const result = {
    process,
    bundle,
    state,
    windowId: data.windowNumber ?? 0,
    overlappingWindowId: data.overlappingWindowNumber ?? 0,
    accessibleWindowCount: data.accessibleWindowCount ?? 0,
  };
  fixtures.push(result);
  return result;
}
