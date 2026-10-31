// Paid runs bind to signed Rust artifacts; source-tree commits alone cannot identify the server.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  productExecutable,
  rustBuildManifest,
} from "../../scripts/product-entrypoints.js";

export type Build = {
  version: 2;
  runtime: "rust";
  commit: string;
  serverTree: string;
  workerBuildId: string;
  cliBuildId: string;
  manifestSha256: string;
};
export function benchmarkBuild(root: string): Build {
  const app = resolve(root, "build/macOS Computer Use Worker.app");
  const env = { ...process.env, MACOS_COMPUTER_USE_APP_PATH: app };
  const manifest = rustBuildManifest(app) as ReturnType<
    typeof rustBuildManifest
  > & { source?: { commit?: string } };
  const hash = (name: string) =>
    createHash("sha256")
      .update(readFileSync(productExecutable(root, name, env)))
      .digest("hex");
  assert.ok(
    manifest.source?.commit,
    "Signed candidate omitted its source identity",
  );
  return {
    version: 2,
    runtime: "rust",
    commit: manifest.source.commit,
    serverTree: hash("mcu-server"),
    workerBuildId: hash("macos-computer-use-worker"),
    cliBuildId: hash("mcu"),
    manifestSha256: createHash("sha256")
      .update(
        readFileSync(
          resolve(app, "Contents/Resources/rust-build-manifest.json"),
        ),
      )
      .digest("hex"),
  };
}
export function guestProductFiles(root: string) {
  return [
    ...["mcu-server", "macos-computer-use-worker", "mcu"].map(
      (name) => `${root}/macOS Computer Use Worker.app/Contents/MacOS/${name}`,
    ),
    `${root}/macOS Computer Use Worker.app/Contents/Resources/rust-build-manifest.json`,
  ];
}
