// Fails when code launches Chrome or Chrome for Testing without the flags that keep it off the
// user's login keychain. Without them Chrome reads "Chromium Safe Storage" and macOS asks the user
// for their keychain password, a prompt nobody running a test should ever see.
import { readdir, readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const directories = ["src", "e2e", "scripts", "eval", "extension"];
const required = ["--use-mock-keychain", "--password-store=basic"];
// A file launches a browser when it names one and starts processes or Playwright browsers.
// Electron is Chromium: its fixture reads the same keychain item unless launched with the flags.
const names =
  /Google Chrome for Testing|Chromium\.app|chrome-mac|ms-playwright|Electron\.app|buildElectronFixture/;
const launches =
  /\b(spawn|execFile|execFileSync|spawnSync|Bun\.spawn)\s*\(|["']open["']|\.launch\(|launchPersistentContext\(/;

async function files(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    () => [],
  );
  const found: string[] = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      // Installed third-party code: node_modules, and the OSWorld-port graders' Python venv.
      const skip = [
        "node_modules",
        ".venv-osworld",
        "build",
        "dist",
        "artifacts",
      ];
      if (!skip.includes(entry.name)) found.push(...(await files(path)));
    } else if (/\.(ts|js|mjs)$/.test(entry.name)) found.push(path);
  }
  return found;
}

const failures: string[] = [];
for (const directory of directories)
  for (const path of await files(join(root, directory))) {
    if (path === import.meta.path) continue;
    const text = await readFile(path, "utf8");
    // A file that only names or copies a browser opts out with this marker and a reason.
    if (text.includes("check-chrome-launches: no launch")) continue;
    if (!names.test(text) || !launches.test(text)) continue;
    const missing = required.filter((flag) => !text.includes(flag));
    if (text.includes("ignoreDefaultArgs") || missing.length)
      failures.push(
        `${relative(root, path)}: launches Chrome without ${missing.join(" and ") || "Playwright's default flags (ignoreDefaultArgs)"}`,
      );
  }

if (failures.length) {
  console.error(
    `Chrome launches must pass ${required.join(" ")} (see docs/features/chromium-input.md):\n${failures.join("\n")}`,
  );
  process.exit(1);
}
console.log("Chrome launch flags: ok");
