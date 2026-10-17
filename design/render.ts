import { mkdir, readdir, rm } from "node:fs/promises";
import { resolve } from "node:path";

// Builds the offscreen design renderer, renders every prototype in both design generations and
// exports the Icon Composer documents with ictool. Nothing is shown on screen and nothing takes
// focus: the renderer runs with the prohibited activation policy and draws with cacheDisplay.
//
//   bun design/render.ts            # everything
//   bun design/render.ts 3 5A       # only scenes whose id starts with 3 or 5A

const root = resolve(import.meta.dir, "..");
const only = process.argv.slice(2);
const out = resolve(root, "design/gallery/img");
const bin = resolve(root, "build/design");
const ictool =
  "/Applications/Xcode.app/Contents/Applications/Icon Composer.app/Contents/Executables/ictool";

async function run(cmd: string[], cwd = root) {
  const child = Bun.spawn(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  if (await child.exited) throw new Error(`Failed: ${cmd.join(" ")}`);
}

async function swiftFiles(dir: string): Promise<string[]> {
  const entries = await readdir(resolve(root, dir), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) files.push(...(await swiftFiles(path)));
    else if (entry.name.endsWith(".swift")) files.push(path);
  }
  return files;
}

await mkdir(bin, { recursive: true });
await mkdir(out, { recursive: true });
const sources = [
  ...(await swiftFiles("design/Kit")),
  ...(await swiftFiles("design/Prototypes")),
  ...(await swiftFiles("design/Render")),
];
// The deployment target is the product's (14.2), so every macOS 26 API needs its availability check.
const target = `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos14.2`;
await run([
  "xcrun",
  "swiftc",
  "-swift-version",
  "5",
  "-Onone",
  "-target",
  target,
  "-framework",
  "AppKit",
  "-framework",
  "SwiftUI",
  ...sources,
  "-o",
  `${bin}/design-render`,
]);
// A copy that claims the macOS 15 SDK, so AppKit draws the Sonoma/Sequoia control set.
await rm(`${bin}/design-render-legacy`, { force: true });
await run([
  "vtool",
  "-set-build-version",
  "macos",
  "14.2",
  "15.0",
  "-replace",
  "-output",
  `${bin}/design-render-legacy`,
  `${bin}/design-render`,
]);
await run(["codesign", "-f", "-s", "-", `${bin}/design-render-legacy`]);

const onlyArgs = only.length ? ["--only", only.join(",")] : [];
const wantsIcons = !only.length || only.some((id) => id.startsWith("1"));
if (wantsIcons) {
  // Icon documents and legacy icons first: later scenes show the rendered icon.
  await run([`${bin}/design-render`, "--out", out, "--generation", "tahoe", "--only", "1-icons"]);
  const icons = resolve(root, "design/Icons");
  await mkdir(`${icons}/renders`, { recursive: true });
  for (const entry of await readdir(icons)) {
    if (!entry.endsWith(".icon")) continue;
    const name = entry.replace(/\.icon$/, "");
    for (const rendition of ["Default", "Dark", "TintedLight", "TintedDark", "ClearLight", "ClearDark"]) {
      await run([
        ictool,
        `${icons}/${entry}`,
        "--export-image",
        "--output-file",
        `${icons}/renders/${name}-${rendition}.png`,
        "--platform",
        "macOS",
        "--rendition",
        rendition,
        "--width",
        "1024",
        "--height",
        "1024",
        "--scale",
        "1",
        "--design-generation",
        "27",
        ...(rendition.startsWith("Tinted") ? ["--tint-color", "0.58", "--tint-strength", "0.8"] : []),
      ]);
    }
  }
}
const rest = only.filter((id) => !id.startsWith("1"));
if (!only.length || rest.length) {
  const restArgs = only.length ? ["--only", rest.join(",")] : [];
  await Promise.all([
    run([`${bin}/design-render`, "--out", out, "--generation", "tahoe", ...restArgs]),
    run([`${bin}/design-render-legacy`, "--out", out, "--generation", "legacy", ...restArgs]),
  ]);
}
if (wantsIcons) await run([`${bin}/design-render`, "--out", out, "--generation", "tahoe", "--only", "1-sheet"]);
// Contact sheets last: they read the renders of both generations.
await run([`${bin}/design-render`, "--out", out, "--generation", "tahoe", "--only", "9-sheets"]);
void onlyArgs;
