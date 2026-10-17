// Builds the Electron fixture (docs/features/marks.md, "Electron"): a copy of Electron.app from the
// `electron` dev dependency (or the matching zip in Electron's own download cache) with the
// fixture's bundle ID, so consent test grants cover it, and e2e/electron as its app. Never
// downloads anything; reports why when no Electron binary is available.
// check-chrome-launches: no launch (this file copies and signs Electron.app; e2e/marks.ts launches it
// with --use-mock-keychain --password-store=basic).
import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
} from "node:fs";
import { cp, mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { signForTests } from "./sign.js";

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
  // An agent (UI element) app: no Dock icon, and LaunchServices never activates it on launch.
  execFileSync("plutil", ["-replace", "LSUIElement", "-bool", "YES", plist]);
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
  // The build's identity, never ad hoc. Electron's release zip carries no CodeResources seals, so
  // its nested bundles do not verify as shipped: sign every nested Mach-O file and bundle inside
  // out, then the app, so the whole copy passes a strict deep verification.
  const files: string[] = [];
  const bundles: string[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(path);
        if (/\.(app|framework)$/.test(entry.name)) bundles.push(path);
      } else if (entry.isFile() && machO(path)) files.push(path);
    }
  };
  walk(resolve(app, "Contents/Frameworks"));
  const deepestFirst = (a: string, b: string) =>
    b.split("/").length - a.split("/").length;
  for (const path of files.sort(deepestFirst)) signForTests(path);
  for (const path of bundles.sort(deepestFirst)) signForTests(path);
  signForTests(app);
  execFileSync("codesign", ["--verify", "--strict", "--deep", app], {
    stdio: "pipe",
  });
  return { app, version, source };
}

function machO(path: string): boolean {
  const header = Buffer.alloc(4);
  const descriptor = openSync(path, "r");
  try {
    if (readSync(descriptor, header, 0, 4, 0) < 4) return false;
  } finally {
    closeSync(descriptor);
  }
  return [0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca].includes(
    header.readUInt32BE(0),
  );
}
