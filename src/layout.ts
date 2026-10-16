// Where this runtime is installed and which Node a client config should launch
// (docs/features/distribution.md, items 27, 28 and 40).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type LayoutKind = "checkout" | "app" | "npx" | "package";
export type Layout = {
  root: string;
  kind: LayoutKind;
  version: string;
  server: string;
  gateway: string;
  cli: string;
  browserHost: string;
  extension: string;
  skill: string;
};

export class InstallError extends Error {
  constructor(
    public code: string,
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** The package root: the checkout, the npm package, or Contents/Resources/mcp of a release app. */
export function packageRoot(): string {
  return (
    process.env.MACOS_COMPUTER_USE_PACKAGE_ROOT ??
    resolve(fileURLToPath(new URL("..", import.meta.url)))
  );
}

export function layout(root = packageRoot()): Layout {
  const kind: LayoutKind = /\.app\/Contents\/Resources\/mcp$/.test(root)
    ? "app"
    : root.includes("/_npx/")
      ? "npx"
      : existsSync(resolve(root, "src/server.ts"))
        ? "checkout"
        : "package";
  let version = "0.0.0";
  try {
    version = JSON.parse(
      readFileSync(resolve(root, "package.json"), "utf8"),
    ).version;
  } catch {}
  return {
    root,
    kind,
    version,
    server: resolve(root, "dist/server.js"),
    gateway: resolve(root, "dist/gateway.js"),
    cli: resolve(root, "dist/cli.js"),
    browserHost: resolve(root, "dist/browser-host.js"),
    extension: resolve(root, "dist/extension"),
    skill: resolve(root, "skills/macos-computer-use"),
  };
}

/**
 * The gateway's private directory. gateway.js defaults to build/gateway beside itself, which in a
 * release app would be inside the signed bundle; other layouts pass a cache directory instead.
 */
export function gatewayDirectory(where: Layout = layout()): string {
  return resolve(
    process.env.MACOS_COMPUTER_USE_GATEWAY_DIR ??
      (where.kind === "checkout"
        ? resolve(where.root, "build/gateway")
        : resolve(homedir(), "Library/Caches/macos-computer-use/gateway")),
  );
}

/** Engine range from package.json: >=22 <26. */
export function nodeSupported(version: string): boolean {
  const major = Number(version.replace(/^v/, "").split(".")[0]);
  return major >= 22 && major < 26;
}

/** A path that can vanish: fnm's per-shell links, temporary and per-user cache directories. */
export function ephemeralPath(path: string): boolean {
  const temp = realpathSafe(tmpdir());
  return (
    path.includes("/fnm_multishells/") ||
    path.includes("/_npx/") ||
    path.startsWith("/private/var/folders/") ||
    path.startsWith("/var/folders/") ||
    path.startsWith("/tmp/") ||
    path.startsWith("/private/tmp/") ||
    path.startsWith(`${temp}/`)
  );
}

function realpathSafe(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function which(name: string): string | undefined {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const candidate = resolve(directory, name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function nodeVersion(path: string): string | undefined {
  const result = spawnSync(path, ["--version"], {
    encoding: "utf8",
    timeout: 5000,
  });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

export type NodeChoice = {
  path: string;
  version: string;
  source: string;
  supported: boolean;
};

/**
 * The Node a client or browser should launch: the user's own (PATH, then this process) made stable,
 * then Homebrew's links. An explicit path wins and may be outside the engine range.
 */
export function stableNode(explicit?: string): NodeChoice {
  if (explicit) {
    const version = nodeVersion(explicit);
    if (!version)
      throw new InstallError(
        "node_unusable",
        `${explicit} did not run as Node (--version failed).`,
      );
    return {
      path: explicit,
      version,
      source: "explicit",
      supported: nodeSupported(version),
    };
  }
  const candidates: [string | undefined, string][] = [
    [which("node"), "PATH"],
    [process.versions.bun ? undefined : process.execPath, "this process"],
    ["/opt/homebrew/bin/node", "Homebrew"],
    ["/usr/local/bin/node", "/usr/local"],
  ];
  const rejected: string[] = [];
  for (const [found, source] of candidates) {
    if (!found || !existsSync(found)) continue;
    const path = ephemeralPath(found) ? realpathSafe(found) : found;
    if (ephemeralPath(path)) {
      rejected.push(`${path} (temporary)`);
      continue;
    }
    const version = nodeVersion(path);
    if (!version) continue;
    if (!nodeSupported(version)) {
      rejected.push(`${path} (${version})`);
      continue;
    }
    return {
      path,
      version,
      source: path === found ? source : `${source}, resolved`,
      supported: true,
    };
  }
  throw new InstallError(
    "node_unsupported",
    `No stable Node 22–25 found${rejected.length ? `; rejected ${rejected.join(", ")}` : ""}. Install one or pass --node <path>.`,
  );
}

/** npx for configs written from an npx cache, made stable like node. */
export function stableNpx(node: NodeChoice): string {
  const beside = resolve(node.path, "../npx");
  if (existsSync(beside)) return beside;
  const found = which("npx");
  if (found) return ephemeralPath(found) ? realpathSafe(found) : found;
  throw new InstallError(
    "npx_missing",
    "npx was not found next to Node or on PATH.",
  );
}
