// Builds the Electron fixture (docs/features/marks.md, "Electron"): a copy of Electron.app from the
// `electron` dev dependency (or the matching zip in Electron's own download cache) with the
// fixture's bundle ID, so consent test grants cover it, and e2e/electron as its app. Never
// downloads anything; reports why when no Electron binary is available.
// check-chrome-launches: no launch (this file copies and signs Electron.app; e2e/marks.ts launches it
// with --use-mock-keychain --password-store=basic).
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { cp, mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";

export const electronBundleId =
  "dev.novnski.macos-computer-use.fixture.electron";

export async function buildElectronFixture(
  root: string,
): Promise<
  | { app: string; version: string; source: string }
  | { blocked: string; version?: string }
> {
  const manifest = resolve(root, "node_modules/electron/package.json");
  if (!existsSync(manifest))
    return {
      blocked: "The electron dev dependency is not installed (bun install).",
    };
  const version = JSON.parse(readFileSync(manifest, "utf8")).version as string;
  let source = resolve(root, "node_modules/electron/dist/Electron.app");
  if (!existsSync(source)) {
    // Bun does not run Electron's postinstall download; its cache may already hold the zip.
    const arch = process.arch === "arm64" ? "arm64" : "x64";
    const name = `electron-v${version}-darwin-${arch}.zip`;
    const cache = resolve(homedir(), "Library/Caches/electron");
    const zip = existsSync(cache)
      ? readdirSync(cache)
          .map((entry) => resolve(cache, entry, name))
          .find((path) => existsSync(path))
      : undefined;
    if (!zip)
      return {
        blocked: `No Electron ${version} binary: node_modules/electron/dist is missing and ${name} is not in ${cache}. Run node node_modules/electron/install.js once.`,
        version,
      };
    const extracted = resolve(root, `build/electron-${version}`);
    source = resolve(extracted, "Electron.app");
    if (!existsSync(source)) {
      await rm(extracted, { recursive: true, force: true });
      await mkdir(extracted, { recursive: true });
      execFileSync("ditto", ["-x", "-k", zip, extracted]);
    }
  }
  const app = resolve(root, "build/macOS Computer Use Electron Fixture.app");
  await rm(app, { recursive: true, force: true });
  execFileSync("ditto", [source, app]);
  // A quarantined copy would raise a Gatekeeper prompt; this one was never downloaded by a browser.
  execFileSync("xattr", ["-cr", app]);
  const plist = resolve(app, "Contents/Info.plist");
  for (const [key, value] of [
    ["CFBundleIdentifier", electronBundleId],
    ["CFBundleName", "Marks Electron Fixture"],
    ["CFBundleDisplayName", "Marks Electron Fixture"],
  ])
    execFileSync("plutil", ["-replace", key, "-string", value, plist]);
  await rm(resolve(app, "Contents/Resources/default_app.asar"), {
    force: true,
  });
  await cp(
    resolve(root, "e2e/electron"),
    resolve(app, "Contents/Resources/app"),
    {
      recursive: true,
    },
  );
  execFileSync("codesign", ["--force", "--deep", "--sign", "-", app], {
    stdio: "pipe",
  });
  return { app, version, source };
}
