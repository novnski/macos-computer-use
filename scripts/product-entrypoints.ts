import { execFileSync } from "node:child_process";
// Selection only: scenarios use the real public transports, never an emulated tool or worker.
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { relative, resolve } from "node:path";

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
export type PackageRole =
  | "main-executable"
  | "cli"
  | "server"
  | "gateway"
  | "browser-host"
  | "substitution-guard"
  | "scripts-helper"
  | "bundle-metadata"
  | "bundle-seal"
  | "build-manifest"
  | "app-icon"
  | "extension"
  | "skill";
export type PackageResource = {
  path: string;
  kind: "file";
  role: PackageRole;
  mode: number;
  // Absent only for sealedByBundle files, whose final bytes cannot exist before outer signing.
  bytes?: number;
  sha256?: string;
  sealedByBundle?: boolean;
};
export type RustBuildManifest = {
  runtime: "rust";
  buildId: string;
  universal: boolean;
  products: { path: string; sha256?: string; sealedByBundle?: boolean }[];
  resources?: PackageResource[];
};
const scriptsHelper = "Contents/Helpers/macOS Computer Use Scripts.app";
const sealedFiles = new Set([
  "Contents/MacOS/macos-computer-use-worker",
  "Contents/_CodeSignature/CodeResources",
  "Contents/Resources/rust-build-manifest.json",
]);
const executableRoles: Record<string, PackageRole> = {
  "Contents/MacOS/macos-computer-use-worker": "main-executable",
  "Contents/MacOS/mcu": "cli",
  "Contents/MacOS/mcu-server": "server",
  "Contents/MacOS/mcu-gateway": "gateway",
  "Contents/MacOS/mcu-browser-host": "browser-host",
  "Contents/MacOS/mcu-substitution-guard": "substitution-guard",
  [`${scriptsHelper}/Contents/MacOS/macos-computer-use-scripts`]:
    "scripts-helper",
};
// Added by `stapler staple`, which runs after every signature and hash already exist.
const staplerTicket = "Contents/CodeResources";
function packageRole(path: string): PackageRole | undefined {
  const executable = executableRoles[path];
  if (executable) return executable;
  if (path === "Contents/Resources/rust-build-manifest.json")
    return "build-manifest";
  if (path.endsWith("/_CodeSignature/CodeResources")) return "bundle-seal";
  if (path.endsWith("Contents/Info.plist")) return "bundle-metadata";
  if (/^Contents\/Resources\/(AppIcon\.icns|Assets\.car)$/.test(path))
    return "app-icon";
  if (path.startsWith("Contents/Resources/mcp/extension/")) return "extension";
  if (path.startsWith("Contents/Resources/mcp/skills/")) return "skill";
  return undefined;
}
function roleMode(role: PackageRole | undefined) {
  return role && Object.values(executableRoles).includes(role) ? 0o755 : 0o644;
}
function bundleFiles(app: string) {
  const files: string[] = [];
  const walk = (directory: string) => {
    for (const name of readdirSync(directory).sort()) {
      const path = resolve(directory, name);
      const metadata = lstatSync(path);
      if (metadata.isDirectory()) walk(path);
      else if (metadata.isFile()) files.push(relative(app, path));
      else
        throw new Error(
          `Package inventory refuses non-regular file ${relative(app, path)}`,
        );
    }
  };
  walk(app);
  return files;
}
/** Gives every staged file the one mode its role allows. */
export function normalizePackageModes(app: string) {
  for (const path of bundleFiles(app))
    chmodSync(resolve(app, path), roleMode(packageRole(path)));
}
/** Records what the staged bundle contains. Call before outer signing. */
export function inventoryPackage(app: string): PackageResource[] {
  const seen = new Set(bundleFiles(app));
  // The outer seal and the manifest do not exist yet; they are still shipped files.
  for (const path of sealedFiles) seen.add(path);
  return [...seen].sort().map((path) => {
    const role = packageRole(path);
    if (!role) throw new Error(`Package inventory has no role for ${path}`);
    if (sealedFiles.has(path))
      return {
        path,
        kind: "file" as const,
        role,
        mode: roleMode(role),
        sealedByBundle: true,
      };
    const bytes = readFileSync(resolve(app, path));
    return {
      path,
      kind: "file" as const,
      role,
      mode: lstatSync(resolve(app, path)).mode & 0o777,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  });
}
function safePackagePath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.startsWith("Contents/") &&
    !path.includes("\\") &&
    path.split("/").every((part) => part && part !== "." && part !== "..")
  );
}
/** Every problem found, each naming the unmet requirement. Empty means complete. */
export function packageProblems(
  app: string,
  resources: PackageResource[] | undefined,
  { sealed = true }: { sealed?: boolean } = {},
) {
  if (!Array.isArray(resources)) return ["manifest has no resources inventory"];
  const problems: string[] = [];
  const declared = new Set<string>();
  for (const entry of resources) {
    if (!safePackagePath(entry.path)) {
      problems.push(`unsafe path ${JSON.stringify(entry.path)}`);
      continue;
    }
    if (declared.has(entry.path)) problems.push(`duplicate ${entry.path}`);
    declared.add(entry.path);
    if (entry.kind !== "file")
      problems.push(`unsupported kind ${entry.kind} for ${entry.path}`);
    if (packageRole(entry.path) !== entry.role)
      problems.push(`wrong role ${entry.role} for ${entry.path}`);
    if (entry.mode !== roleMode(entry.role))
      problems.push(`declared mode is wrong for ${entry.path}`);
    const path = resolve(app, entry.path);
    if (entry.sealedByBundle && !sealedFiles.has(entry.path))
      problems.push(`${entry.path} cannot be sealed-only`);
    if (entry.sealedByBundle && !sealed && entry.role !== "main-executable")
      continue;
    const metadata = lstatSync(path, { throwIfNoEntry: false });
    if (!metadata?.isFile()) {
      problems.push(`missing ${entry.role} ${entry.path}`);
      continue;
    }
    if ((metadata.mode & 0o777) !== entry.mode)
      problems.push(
        `mode ${(metadata.mode & 0o777).toString(8)} for ${entry.path}, expected ${entry.mode.toString(8)}`,
      );
    if (entry.sealedByBundle) continue;
    const bytes = readFileSync(path);
    if (
      bytes.length !== entry.bytes ||
      createHash("sha256").update(bytes).digest("hex") !== entry.sha256
    )
      problems.push(`content differs for ${entry.path}`);
  }
  for (const path of bundleFiles(app))
    if (!declared.has(path) && path !== staplerTicket)
      problems.push(`undeclared file ${path}`);
  // Required by role, not by what happened to be emitted: a build can lose a file and an
  // inventory taken from that build would still agree with itself.
  for (const path of Object.keys(executableRoles))
    if (!declared.has(path))
      problems.push(`missing required ${executableRoles[path]} ${path}`);
  for (const path of [
    "Contents/Info.plist",
    `${scriptsHelper}/Contents/Info.plist`,
    `${scriptsHelper}/Contents/_CodeSignature/CodeResources`,
    "Contents/Resources/AppIcon.icns",
    "Contents/Resources/Assets.car",
    "Contents/Resources/mcp/skills/macos-computer-use/SKILL.md",
    "Contents/Resources/mcp/extension/manifest.json",
    "Contents/Resources/mcp/extension/setup.html",
  ])
    if (!declared.has(path)) problems.push(`missing required ${path}`);
  problems.push(...extensionProblems(app, declared));
  return problems;
}
/** Final bytes of every shipped file, including what only exists after outer signing. */
export function packageFiles(app: string) {
  return bundleFiles(app).map((path) => {
    const absolute = resolve(app, path);
    const bytes = readFileSync(absolute);
    return {
      path,
      role: packageRole(path) ?? "stapler-ticket",
      mode: lstatSync(absolute).mode & 0o777,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  });
}
/** Differences between two extracted copies of one package. Empty means byte and mode equal. */
export function packageDifferences(left: string, right: string) {
  const index = (app: string) =>
    new Map(packageFiles(app).map((file) => [file.path, file]));
  const [a, b] = [index(left), index(right)];
  const differences: string[] = [];
  for (const [path, file] of a) {
    const other = b.get(path);
    if (!other) differences.push(`missing ${path}`);
    else if (other.sha256 !== file.sha256) differences.push(`content ${path}`);
    else if (other.mode !== file.mode) differences.push(`mode ${path}`);
  }
  for (const path of b.keys())
    if (!a.has(path)) differences.push(`extra ${path}`);
  return differences;
}
/** Follows Chromium's own declarations so a file the extension names cannot be left out. */
function extensionProblems(app: string, declared: Set<string>) {
  const base = "Contents/Resources/mcp/extension";
  const manifestPath = resolve(app, base, "manifest.json");
  if (!existsSync(manifestPath)) return [];
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    background?: { service_worker?: string };
    action?: { default_popup?: string; default_icon?: Record<string, string> };
    icons?: Record<string, string>;
  };
  const named = [
    manifest.background?.service_worker,
    manifest.action?.default_popup,
    ...Object.values(manifest.action?.default_icon ?? {}),
    ...Object.values(manifest.icons ?? {}),
  ];
  const html = resolve(app, base, "setup.html");
  if (existsSync(html))
    for (const match of readFileSync(html, "utf8").matchAll(
      /\b(?:src|href)="([^":#]+)"/g,
    ))
      named.push(match[1]);
  return named
    .filter((name): name is string => typeof name === "string")
    .filter((name) => !declared.has(`${base}/${name}`))
    .map((name) => `missing extension declaration ${name}`);
}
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
