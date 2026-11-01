// Local signed Rust release. Public notarization requires the explicit --notarize option.
// The historical Node/Swift pipeline is retained in release-legacy.ts for explicit comparisons.
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const args = process.argv
  .slice(2)
  .map((arg) => (arg === "--require-notarization" ? "--notarize" : arg));
const child = Bun.spawn(
  [process.execPath, resolve(root, "scripts/release-rust.ts"), ...args],
  { cwd: root, stdin: "inherit", stdout: "inherit", stderr: "inherit" },
);
process.exit(await child.exited);
