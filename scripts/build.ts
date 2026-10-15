import { copyFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const bundle = resolve(root, "build/Desktop Use Worker.app/Contents");
await mkdir(`${bundle}/MacOS`, { recursive: true });
await Bun.write(
  `${bundle}/Info.plist`,
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.desktop-use.worker</string><key>CFBundleName</key><string>Desktop Use Worker</string><key>CFBundleExecutable</key><string>desktop-use-worker</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleVersion</key><string>1</string><key>LSUIElement</key><true/></dict></plist>`,
);
async function run(cmd: string[]) {
  const child = Bun.spawn(cmd, {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (await child.exited) throw new Error(`Failed: ${cmd[0]}`);
}
await run([
  "xcrun",
  "swiftc",
  "-target",
  `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos14.2`,
  "-swift-version",
  "5",
  "-O",
  "-framework",
  "AppKit",
  "-framework",
  "ApplicationServices",
  "native/Worker.swift",
  "native/Feedback.swift",
  "native/Capture.swift",
  "native/Daemon.swift",
  "native/Permissions.swift",
  "-o",
  `${bundle}/MacOS/desktop-use-worker`,
]);
await run([
  "codesign",
  "--force",
  "--sign",
  "-",
  "--identifier",
  "dev.novnski.desktop-use.worker",
  resolve(bundle, ".."),
]);
const result = await Bun.build({
  entrypoints: [
    resolve(root, "src/server.ts"),
    resolve(root, "src/repl-worker.ts"),
    resolve(root, "src/browser-host.ts"),
  ],
  outdir: resolve(root, "dist"),
  target: "node",
  external: [
    "@modelcontextprotocol/server",
    "@modelcontextprotocol/server/stdio",
    "zod/v4",
    "playwright-core",
    "ws",
  ],
  sourcemap: "external",
});
if (!result.success) throw new Error(result.logs.join("\n"));
const extension = await Bun.build({
  entrypoints: [resolve(root, "extension/background.ts")],
  outdir: resolve(root, "dist/extension"),
  target: "browser",
});
if (!extension.success) throw new Error(extension.logs.join("\n"));
await copyFile(
  resolve(root, "extension/manifest.json"),
  resolve(root, "dist/extension/manifest.json"),
);
console.log("Built standalone worker and MCP server.");
