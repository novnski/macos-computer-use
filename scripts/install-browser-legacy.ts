// Explicit historical Node native-host registrar; never selected by install:browser.
// Registers the extension's native host for the installed Chromium browsers (Chrome, Edge, Brave,
// Arc, Vivaldi, Opera, Helium, …). Same as `mcu install-browser`; flags pass through:
//   bun scripts/install-browser.ts [--browser ID ...] [--all] [--replace] [--dry-run] [--node PATH]
import { registerNativeHosts } from "../src/browsers.js";

const args = process.argv.slice(2);
const browsers: string[] = [];
for (let index = 0; index < args.length; index++)
  if (args[index] === "--browser") browsers.push(args[++index] ?? "");
const flag = (name: string) => args.includes(`--${name}`);
const known = new Set([
  "--browser",
  "--all",
  "--replace",
  "--dry-run",
  "--node",
]);
const unknown = args.filter(
  (arg, index) =>
    arg.startsWith("--") &&
    !known.has(arg) &&
    !["--browser", "--node"].includes(args[index - 1] ?? ""),
);
if (unknown.length) throw new Error(`Unknown option ${unknown.join(", ")}`);
const nodeIndex = args.indexOf("--node");
const result = await registerNativeHosts({
  browsers,
  all: flag("all"),
  replace: flag("replace"),
  dryRun: flag("dry-run"),
  node: nodeIndex >= 0 ? args[nodeIndex + 1] : undefined,
});
const primary = result.results.find((row) => row.browser === "chrome");
console.log(
  JSON.stringify(
    {
      nativeHost: primary?.manifest ?? result.results[0]?.manifest,
      extensionId: result.extensionId,
      loadUnpacked: result.extensionPath,
      launcher: result.launcher,
      browsers: result.results.map(({ browser, action, manifest, detail }) => ({
        browser,
        action,
        manifest,
        ...(detail ? { detail } : {}),
      })),
    },
    null,
    2,
  ),
);
if (!result.ok) process.exitCode = 1;
