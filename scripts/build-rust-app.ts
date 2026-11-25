// Compatibility for existing release scripts and predecessor worktrees.
import { resolve } from "node:path";

const child = Bun.spawn(
  [resolve(import.meta.dir, "mcu-dev"), "app", ...process.argv.slice(2)],
  { stdin: "inherit", stdout: "inherit", stderr: "inherit" },
);
process.exit(await child.exited);
