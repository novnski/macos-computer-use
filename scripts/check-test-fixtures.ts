// Fails when test code could put something in front of the user: fixture windows above the normal
// level (a fake alert floated over the user's apps once) or ad-hoc signed helpers (syspolicyd
// rejected one and macOS can then show a malware warning). A deliberate exception carries the
// marker below with its reason on the same or the previous line.
import { readdir, readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const marker = "check-test-fixtures:";
const raisedLevel =
  /\.level\s*=\s*\.(floating|statusBar|modalPanel|popUpMenu|screenSaver|mainMenu|dock|torn)|NSWindow\.Level\(rawValue|CGWindowLevelForKey|alwaysOnTop/;
const adHoc = /["']--sign["']\s*,\s*["']-["']/;

async function files(directory: string, pattern: RegExp): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    () => [],
  );
  const found: string[] = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!["node_modules", "build", "dist", "artifacts"].includes(entry.name))
        found.push(...(await files(path, pattern)));
    } else if (pattern.test(entry.name)) found.push(path);
  }
  return found;
}

const failures: string[] = [];
async function scan(paths: string[], rule: RegExp, problem: string) {
  for (const path of paths) {
    if (path === import.meta.path) continue;
    const lines = (await readFile(path, "utf8")).split("\n");
    lines.forEach((line, index) => {
      if (!rule.test(line)) return;
      if (line.includes(marker) || lines[index - 1]?.includes(marker)) return;
      failures.push(`${relative(root, path)}:${index + 1}: ${problem}`);
    });
  }
}

await scan(
  await files(join(root, "e2e"), /\.(swift|html|js|ts)$/),
  raisedLevel,
  "fixture window above the normal level would cover the user's apps",
);
await scan(
  [
    ...(await files(join(root, "e2e"), /\.ts$/)),
    ...(await files(join(root, "eval"), /\.ts$/)),
  ],
  adHoc,
  "ad-hoc signing (use signForTests from e2e/sign.ts)",
);

if (failures.length) {
  console.error(
    `Test code must stay out of the user's way (add "${marker} <reason>" only for a deliberate exception):\n${failures.join("\n")}`,
  );
  process.exit(1);
}
console.log("Test fixture safety: ok");
