import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";

/**
 * macOS records the Screen Recording "bypass the system private window picker" approval per
 * executable path, so every checkout's build path (and every worktree) prompts the user again.
 * E2E suites run one at a time and copy this checkout's signed build to one stable per-user path,
 * which keeps a single approval for all of them. An explicit DESKTOP_USE_APP_PATH still wins,
 * for example to test the installed app.
 */
export async function stageTestWorker(root: string): Promise<string> {
  if (process.env.DESKTOP_USE_APP_PATH) return process.env.DESKTOP_USE_APP_PATH;
  const source = resolve(root, "build/Desktop Use Worker.app");
  if (!existsSync(source))
    throw new Error(`Run bun run build first. Missing ${source}`);
  const directory =
    process.env.DESKTOP_USE_TEST_WORKER_DIR ??
    resolve(
      homedir(),
      "Library/Application Support/desktop-use-mcp/test-worker",
    );
  const destination = resolve(directory, "Desktop Use Worker.app");
  const incoming = resolve(directory, `incoming-${process.pid}.app`);
  const previous = resolve(directory, `previous-${process.pid}.app`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await rm(incoming, { recursive: true, force: true });
  execFileSync("ditto", [source, incoming]);
  execFileSync("codesign", ["--verify", "--strict", incoming]);
  try {
    await rename(destination, previous);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    await rename(incoming, destination);
  } catch (error) {
    await rename(previous, destination).catch(() => {});
    throw error;
  }
  await rm(previous, { recursive: true, force: true });
  process.env.DESKTOP_USE_APP_PATH = destination;
  return destination;
}
