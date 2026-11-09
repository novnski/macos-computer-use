// Paid runs bind to explicit signed runtime bytes; source commits alone cannot identify a server.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  fileDigest,
  verifyFrozenBaseline,
} from "../../scripts/frozen-legacy-baseline.js";
import {
  productExecutable,
  rustBuildManifest,
} from "../../scripts/product-entrypoints.js";

export type OwnerProbe = { sourceSha256: string; sha256: string };
export type Build = {
  version: 2;
  runtime: "rust" | "legacy-baseline";
  baselineRoot?: string;
  ownerProbe?: OwnerProbe;
  guestNode?: { path: string; version: string; sha256: string };
  commit: string;
  serverTree: string;
  workerBuildId: string;
  cliBuildId: string;
  manifestSha256: string;
};
export async function benchmarkBuild(
  root: string,
  baselineRoot?: string,
): Promise<Build> {
  if (baselineRoot) {
    const frozen = await verifyFrozenBaseline(baselineRoot);
    assert.equal(
      frozen.manifest.rebuilt,
      true,
      "Paid legacy runs require a provenance-bound rebuilt baseline",
    );
    assert.match(String(frozen.manifest.sourceCommit), /^[0-9a-f]{40}$/);
    return {
      version: 2,
      runtime: "legacy-baseline",
      baselineRoot: frozen.root,
      commit: String(frozen.manifest.sourceCommit),
      serverTree: (await fileDigest(resolve(frozen.root, "dist/server.js")))
        .sha256,
      workerBuildId: frozen.main.sha256,
      cliBuildId: (await fileDigest(resolve(frozen.root, "dist/cli.js")))
        .sha256,
      manifestSha256: frozen.manifestDigest.sha256,
    };
  }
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
