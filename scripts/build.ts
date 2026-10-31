// Production build orchestration only. The installed product contains the signed Rust runtime.
// The historical Node/Swift implementation is retained in build-legacy.ts for explicit comparisons.

import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";

const args = process.argv.slice(2);
if (
  args.length !== 0 &&
  !(args.length === 2 && args[0] === "--source-checkout" && args[1])
)
  throw new Error("usage: bun scripts/build.ts [--source-checkout PATH]");
const root = await realpath(resolve(args[1] ?? resolve(import.meta.dir, "..")));
const scripts = ["build-rust-app.ts", "build-e2e-support.ts"].map((script) =>
  resolve(root, "scripts", script),
);
for (const script of scripts)
  if (!existsSync(script))
    throw new Error(`Production build support is missing: ${script}`);
for (const script of scripts) {
  const child = Bun.spawn(
    [process.execPath, script, "--source-checkout", root],
    { cwd: root, stdin: "inherit", stdout: "inherit", stderr: "inherit" },
  );
  const exit = await child.exited;
  if (exit !== 0) process.exit(exit);
}
