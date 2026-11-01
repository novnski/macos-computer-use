import { execFileSync } from "node:child_process";
// Selection only: scenarios use the real public transports, never an emulated tool or worker.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

type Environment = Record<string, string | undefined>;
export type ProductRuntime = "rust" | "legacy-baseline";
export type ProductLaunch = {
  command: string;
  args: string[];
  env: Record<string, string>;
};
export function productRuntime(env: Environment = process.env): ProductRuntime {
  const runtime =
    env.MACOS_COMPUTER_USE_E2E_RUNTIME ??
    process.env.MACOS_COMPUTER_USE_E2E_RUNTIME ??
    "rust";
  if (runtime !== "rust" && runtime !== "legacy-baseline")
    throw new Error(`Unknown E2E runtime ${JSON.stringify(runtime)}`);
  return runtime;
}
export function productAppPath(root: string, env: Environment = process.env) {
  return resolve(
    env.MACOS_COMPUTER_USE_APP_PATH ??
      resolve(
        root,
        productRuntime(env) === "legacy-baseline"
          ? "build/legacy/macOS Computer Use Worker.app"
          : "build/macOS Computer Use Worker.app",
      ),
  );
}
export type RustBuildManifest = {
  runtime: "rust";
  buildId: string;
  universal: boolean;
  products: { path: string; sha256?: string; sealedByBundle?: boolean }[];
};
export function rustBuildManifest(app: string): RustBuildManifest {
  const path = resolve(app, "Contents/Resources/rust-build-manifest.json");
  if (!existsSync(path))
    throw new Error(
      `Rust acceptance requires a signed Rust bundle: missing ${path}`,
    );
  const manifest = JSON.parse(readFileSync(path, "utf8")) as RustBuildManifest;
  if (
    manifest.runtime !== "rust" ||
    !manifest.buildId ||
    !Array.isArray(manifest.products)
  )
    throw new Error(`Invalid Rust product manifest ${path}`);
  return manifest;
}
export function productExecutable(
  root: string,
  name: string,
  env: Environment = process.env,
) {
  const app = productAppPath(root, env);
  const manifest = rustBuildManifest(app);
  const relative = `Contents/MacOS/${name}`;
  const product = manifest.products.find((entry) => entry.path === relative);
  const binary = resolve(app, relative);
  if (!product || !existsSync(binary))
    throw new Error(`Rust product ${name} is missing from ${app}`);
  if (
    relative === "Contents/MacOS/macos-computer-use-worker" &&
    product.sealedByBundle === true &&
    product.sha256 === undefined
  ) {
    execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30000,
      maxBuffer: 16384,
    });
    return binary;
  }
  if (
    typeof product.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(product.sha256)
  )
    throw new Error(`Rust helper ${binary} has no exact SHA256 receipt`);
  const actual = createHash("sha256")
    .update(readFileSync(binary))
    .digest("hex");
  if (actual !== product.sha256)
    throw new Error(`Rust product ${binary} differs from its build receipt`);
  return binary;
}
function environment(env: Environment) {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}
export function productLaunch(
  root: string,
  kind: "mcp" | "gateway" | "cli",
  env: Environment = process.env,
): ProductLaunch {
  const selected = environment(env);
  selected.MACOS_COMPUTER_USE_E2E_RUNTIME = productRuntime(env);
  if (productRuntime(env) === "legacy-baseline")
    return {
      command: env.MACOS_COMPUTER_USE_NODE_PATH ?? "node",
      args: [resolve(root, `dist/${kind === "mcp" ? "server" : kind}.js`)],
      env: selected,
    };
  if (env.MACOS_COMPUTER_USE_MIGRATION_PROBE === "1")
    throw new Error(
      "Migration probes cannot count as Rust production acceptance",
    );
  if (env.MACOS_COMPUTER_USE_LEGACY_SERVER)
    throw new Error(
      "A legacy product fallback cannot count as Rust acceptance",
    );
  if (
    !selected.MACOS_COMPUTER_USE_ENGINE_SOCKET &&
    selected.MACOS_COMPUTER_USE_SOCKET_PATH
  )
    selected.MACOS_COMPUTER_USE_ENGINE_SOCKET = `${selected.MACOS_COMPUTER_USE_SOCKET_PATH}.engine`;
  if (
    selected.MACOS_COMPUTER_USE_E2E_VM === "1" &&
    selected.MACOS_COMPUTER_USE_E2E_TEST_GRANTS === "1" &&
    selected.MACOS_COMPUTER_USE_SOCKET_PATH
  ) {
    selected.MACOS_COMPUTER_USE_PRIVATE_ENGINE = "1";
    selected.MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN ??=
      "dev.novnski.macos-computer-use.worker.e2e";
  }
  selected.MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER = "1";
  selected.MACOS_COMPUTER_USE_MIGRATION_PROBE = "0";
  return {
    command: productExecutable(root, "mcu", {
      ...env,
      MACOS_COMPUTER_USE_APP_PATH:
        env.MACOS_COMPUTER_USE_E2E_PRODUCT_APP_PATH ??
        process.env.MACOS_COMPUTER_USE_E2E_PRODUCT_APP_PATH ??
        env.MACOS_COMPUTER_USE_APP_PATH,
    }),
    args: kind === "cli" ? [] : [kind],
    env: selected,
  };
}
