// Typechecks the setup UI preview's Swift build (e2e/setup-preview-sources.ts) on the host: no
// binary, no UI. Part of `bun run check`.
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { previewSwiftcArgs } from "../e2e/setup-preview-sources";

const root = resolve(import.meta.dir, "..");
const result = spawnSync(
  "xcrun",
  ["swiftc", "-typecheck", "-whole-module-optimization", ...previewSwiftcArgs],
  {
    cwd: root,
    encoding: "utf8",
  },
);
if (result.status !== 0) {
  console.error(
    "The setup UI preview does not compile (e2e/setup-preview-sources.ts): add the missing file or a stub to e2e/SetupPreview.swift.\n" +
      `${result.stderr || result.stdout}`.slice(0, 4000),
  );
  process.exit(1);
}
console.log("setup UI preview typechecks");
