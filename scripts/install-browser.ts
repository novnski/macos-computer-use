// Register the installed Rust native host. Never register the checkout or a Node launcher.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

const app = resolve(
  process.env.MACOS_COMPUTER_USE_WORKER_APP ??
    process.env.MACOS_COMPUTER_USE_APP_PATH ??
    resolve(homedir(), "Applications/macOS Computer Use Worker.app"),
);
const cli = resolve(app, "Contents/MacOS/mcu");
if (!existsSync(cli))
  throw new Error(
    "Install the signed Rust app with bun run install:local before registering its browser host",
  );
const child = Bun.spawn([cli, "install-browser", ...process.argv.slice(2)], {
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
process.exit(await child.exited);
