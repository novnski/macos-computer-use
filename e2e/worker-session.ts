// Raw-worker scenarios connect to the actual public Rust worker-daemon transport.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import {
  productLaunch,
  productRuntime,
} from "../scripts/product-entrypoints.js";

const starting = new Map<string, Promise<void>>();
export async function ensureWorkerDaemon(
  root: string,
  socket: string,
  env: Record<string, string | undefined> = process.env,
) {
  if (productRuntime(env) === "legacy-baseline" || existsSync(socket)) return;
  if (env.MACOS_COMPUTER_USE_E2E_VM !== "1")
    throw new Error("VM-only worker transport");
  const active = starting.get(socket);
  if (active) return active;
  const startup = (async () => {
    const selected = productLaunch(root, "cli", {
      ...env,
      MACOS_COMPUTER_USE_SOCKET_PATH: socket,
    });
    const child = spawn(selected.command, ["worker-daemon", socket], {
      env: selected.env,
      detached: true,
      stdio: "ignore",
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.unref();
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const reachable = await new Promise<boolean>((resolve) => {
        const connection = createConnection(socket);
        connection.once("connect", () => {
          connection.destroy();
          resolve(true);
        });
        connection.once("error", () => resolve(false));
      });
      if (reachable) return;
      await sleep(100);
    }
    throw new Error(
      `Public Rust worker-daemon did not become ready at ${socket}`,
    );
  })();
  starting.set(socket, startup);
  try {
    await startup;
  } finally {
    starting.delete(socket);
  }
}
