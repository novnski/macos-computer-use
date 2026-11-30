// Explicit migration and private VM launch selectors. These never translate tool arguments.
import assert from "node:assert/strict";
import { chmodSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { offlineNative } from "../eval/lib/offline-native.js";
import { productExecutable } from "../scripts/product-entrypoints.js";

type Environment = Record<string, string | undefined>;
export function migrationProbeEnvironment(env: Environment) {
  return {
    ...env,
    MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "0",
  } as Record<string, string>;
}
export function privateEngineEnvironment(
  root: string,
  env: Environment,
  mode: "app" | "engine-host" = "engine-host",
) {
  assert.equal(env.MACOS_COMPUTER_USE_E2E_VM, "1", "VM-only private engine");
  const socket = env.MACOS_COMPUTER_USE_ENGINE_SOCKET;
  assert.ok(
    socket && isAbsolute(socket),
    "Explicit private engine socket required",
  );
  const parent = dirname(socket);
  const metadata = statSync(parent);
  assert.ok(metadata.isDirectory() && metadata.uid === process.getuid?.());
  assert.equal(
    realpathSync(parent),
    resolve(parent),
    "Private socket parent cannot be a symlink",
  );
  // Older fixtures created their own artifact parent with the process umask. Tighten only that
  // owned fixture directory; never change an installed/shared product directory.
  if ((metadata.mode & 0o077) !== 0) {
    assert.ok(
      parent.startsWith(`${resolve(root, "artifacts")}/`),
      "Expected an owned artifact directory",
    );
    chmodSync(parent, 0o700);
  }
  return {
    ...env,
    MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN:
      env.MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN ??
      "dev.novnski.macos-computer-use.worker.e2e",
    MACOS_COMPUTER_USE_PRIVATE_ENGINE: "1",
    MACOS_COMPUTER_USE_PRIVATE_ENGINE_MODE: mode,
    MACOS_COMPUTER_USE_E2E_TEST_GRANTS: "1",
    MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
  } as Record<string, string>;
}

/** A bundle-sealed main executable must never be relocated into an unsigned standalone alias. */
export function appBinary(root: string) {
  const override = process.env.MACOS_COMPUTER_USE_RUST_APP;
  const bundle = override?.match(
    /^(.*\.app)\/Contents\/MacOS\/macos-computer-use-worker$/,
  )?.[1];
  if (override && !bundle)
    throw new Error(
      "RUST_APP must select the canonical main inside a verified signed app bundle",
    );
  return productExecutable(root, "macos-computer-use-worker", {
    ...process.env,
    MACOS_COMPUTER_USE_E2E_RUNTIME: "rust",
    MACOS_COMPUTER_USE_APP_PATH:
      bundle ?? resolve(root, "build/macOS Computer Use Worker.app"),
  });
}

/** The signed candidate and development alias identity a VM-only Rust harness records. */
export type HarnessBuild = {
  worker: string;
  serverAlias: string;
  buildId: string;
  source: { commit: string; diff: string; dirty: boolean };
  sourceScope: string;
  bundleManifestSha256: string;
  supportManifestSha256: string;
  workerSha256: string;
  serverSha256: string;
};
/** Verified by `mcu-dev harness-identity`: manifests, Info.plist, alias receipt and signature. */
export function verifiedHarnessBuild(root: string): HarnessBuild {
  // The driver returns JSON text so the receipt keeps its key order.
  return JSON.parse(
    offlineNative<string>("harness-identity", {
      operation: "build",
      root,
      worker: appBinary(root),
    }),
  ) as HarnessBuild;
}
/** SHA-256 of a regular file that is not a link. */
export function harnessFileDigest(path: string): string {
  return offlineNative<string>("harness-identity", {
    operation: "digest",
    path,
  });
}
