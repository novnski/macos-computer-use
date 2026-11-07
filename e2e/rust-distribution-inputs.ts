// What rust-distribution runs against: the candidate and predecessor apps, what `bun run build`
// recorded about the predecessor it prepared (scripts/build-upgrade-inputs.ts) or why it did not,
// and the batch fixture app it drives.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { launchInBackground } from "./focus-guard.js";
import { signForTests } from "./sign.js";

export type UpgradeReceipt = {
  prepared: boolean;
  skipped?: string;
  commit?: string;
  previous?: { buildId: string };
};

export function distributionInputs(root: string) {
  const candidate =
    process.env.MACOS_COMPUTER_USE_RUST_DISTRIBUTION_APP ??
    resolve(
      root,
      existsSync(resolve(root, "build/rust/macOS Computer Use Worker.app"))
        ? "build/rust/macOS Computer Use Worker.app"
        : "build/macOS Computer Use Worker.app",
    );
  const previous =
    process.env.MACOS_COMPUTER_USE_RUST_PREVIOUS_APP ??
    (existsSync(resolve(root, "dist/rust-previous.app"))
      ? resolve(root, "dist/rust-previous.app")
      : undefined);
  let upgradeInputs: UpgradeReceipt | undefined;
  try {
    upgradeInputs = JSON.parse(
      readFileSync(resolve(root, "dist/rust-build-manifest.json"), "utf8"),
    ).upgradeInputs;
  } catch {}
  return { candidate, previous, upgradeInputs };
}

/** Compiles, signs and launches the batch fixture app in the background; it writes `state`. */
export async function launchBatchFixture(
  root: string,
  directory: string,
  state: string,
) {
  const app = resolve(directory, "Batch Fixture.app");
  const binary = resolve(app, "Contents/MacOS/batch-fixture");
  await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      "e2e/BatchFixture.swift",
      "-o",
      binary,
    ],
    { cwd: root, stdio: "pipe" },
  );
  await writeFile(
    resolve(app, "Contents/Info.plist"),
    '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture.batch</string><key>CFBundleName</key><string>Batch Fixture</string><key>CFBundleExecutable</key><string>batch-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>',
  );
  signForTests(app);
  return launchInBackground(app, [state], async () =>
    existsSync(state)
      ? JSON.parse(await readFile(state, "utf8")).pid
      : undefined,
  );
}
