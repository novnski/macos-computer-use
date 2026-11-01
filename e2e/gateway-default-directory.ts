// VM regression: bundled gateway defaults must never write into the signed app, depend on
// checkout cwd, or silently choose the legacy server. A missing HOME must fail before writes.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { productExecutable } from "../scripts/product-entrypoints.js";

export async function verifyGatewayDefaultDirectory(
  root: string,
  env: Record<string, string>,
) {
  const home = await mkdtemp("/tmp/mcu-gw-");
  const command = productExecutable(root, "mcu-gateway", env);
  const childEnv: Record<string, string> = {
    ...env,
    HOME: home,
    MACOS_COMPUTER_USE_RUST_SERVER: productExecutable(root, "mcu-server", env),
    MACOS_COMPUTER_USE_ENGINE_SOCKET: resolve(home, "unused-engine.sock"),
  };
  delete childEnv.MACOS_COMPUTER_USE_GATEWAY_DIR;
  delete childEnv.MACOS_COMPUTER_USE_GATEWAY_RUNTIME;
  delete childEnv.MACOS_COMPUTER_USE_LEGACY_SERVER;
  const directory = resolve(
    home,
    "Library/Caches/macos-computer-use/gateway-rust",
  );
  try {
    const status = Bun.spawnSync([command, "--status"], {
      env: childEnv,
      cwd: home,
    });
    assert.equal(status.exitCode, 70, status.stderr.toString());
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    assert.equal(
      existsSync(resolve(directory, "ipc.sock")),
      false,
      "status never starts a daemon",
    );
    delete childEnv.HOME;
    const missingHome = Bun.spawnSync([command, "--status"], {
      env: childEnv,
      cwd: home,
    });
    assert.equal(missingHome.exitCode, 78);
    assert.match(
      missingHome.stderr.toString(),
      /HOME must be an absolute user home/,
    );
    return {
      defaultRuntime: "rust",
      directory,
      privateMode: "0700",
      statusOnly: true,
      missingHomeRefused: true,
    };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
