// Install the built signed Rust app through its transactional native installer.
// This command is explicit installation; ordinary builds never execute it.
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const app = resolve(root, "build/macOS Computer Use Worker.app");
const cli = resolve(app, "Contents/MacOS/mcu");
if (!existsSync(cli))
  throw new Error(
    "Build the signed Rust app with bun run build before installing it",
  );
const child = Bun.spawn([cli, "install", app, ...process.argv.slice(2)], {
  cwd: root,
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
process.exit(await child.exited);
