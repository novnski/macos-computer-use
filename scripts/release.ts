// Local signed Rust release. Public notarization requires the explicit --notarize option.
// --test-package runs in the native controller. Every other release stays with the packager.
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const args = process.argv
  .slice(2)
  .map((arg) => (arg === "--require-notarization" ? "--notarize" : arg));
const command = args.includes("--test-package")
  ? [resolve(root, "scripts/mcu-dev"), "release", ...args]
  : [process.execPath, resolve(root, "scripts/release-rust.ts"), ...args];
const child = Bun.spawn(command, {
  cwd: root,
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
process.exit(await child.exited);
