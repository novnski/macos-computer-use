// Chromium browsers that can load the extension, their native-messaging host directories, and the
// per-browser host registration (docs/features/distribution.md, items 36–42).
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, resolve } from "node:path";
import { type Action, readConfig, writeConfig } from "./config-files.js";
import {
  layout as currentLayout,
  ephemeralPath,
  InstallError,
  type Layout,
  stableNode,
} from "./layout.js";

export const hostName = "dev.novnski.macos_computer_use";

export type BrowserSpec = {
  id: string;
  name: string;
  bundleId: string;
  app: string;
  /** Under ~/Library/Application Support; NativeMessagingHosts/ sits inside it. */
  dataDir: string;
  extensionsUrl: string;
};

export const browserSpecs: BrowserSpec[] = [
  ["chrome", "Google Chrome", "com.google.Chrome", "Google/Chrome"],
  [
    "chrome-beta",
    "Google Chrome Beta",
    "com.google.Chrome.beta",
    "Google/Chrome Beta",
  ],
  [
    "chrome-dev",
    "Google Chrome Dev",
    "com.google.Chrome.dev",
    "Google/Chrome Dev",
  ],
  [
    "chrome-canary",
    "Google Chrome Canary",
    "com.google.Chrome.canary",
    "Google/Chrome Canary",
  ],
  ["chromium", "Chromium", "org.chromium.Chromium", "Chromium"],
  [
    "edge",
    "Microsoft Edge",
    "com.microsoft.edgemac",
    "Microsoft Edge",
    "edge://extensions",
  ],
  [
    "edge-beta",
    "Microsoft Edge Beta",
    "com.microsoft.edgemac.Beta",
    "Microsoft Edge Beta",
    "edge://extensions",
  ],
  [
    "edge-dev",
    "Microsoft Edge Dev",
    "com.microsoft.edgemac.Dev",
    "Microsoft Edge Dev",
    "edge://extensions",
  ],
  [
    "edge-canary",
    "Microsoft Edge Canary",
    "com.microsoft.edgemac.Canary",
    "Microsoft Edge Canary",
    "edge://extensions",
  ],
  [
    "brave",
    "Brave Browser",
    "com.brave.Browser",
    "BraveSoftware/Brave-Browser",
    "brave://extensions",
  ],
  [
    "brave-beta",
    "Brave Browser Beta",
    "com.brave.Browser.beta",
    "BraveSoftware/Brave-Browser-Beta",
    "brave://extensions",
  ],
  [
    "brave-nightly",
    "Brave Browser Nightly",
    "com.brave.Browser.nightly",
    "BraveSoftware/Brave-Browser-Nightly",
    "brave://extensions",
  ],
  [
    "arc",
    "Arc",
    "company.thebrowser.Browser",
    "Arc/User Data",
    "arc://extensions",
  ],
  [
    "vivaldi",
    "Vivaldi",
    "com.vivaldi.Vivaldi",
    "Vivaldi",
    "vivaldi://extensions",
  ],
  [
    "vivaldi-snapshot",
    "Vivaldi Snapshot",
    "com.vivaldi.Vivaldi.snapshot",
    "Vivaldi Snapshot",
    "vivaldi://extensions",
  ],
  [
    "opera",
    "Opera",
    "com.operasoftware.Opera",
    "com.operasoftware.Opera",
    "opera://extensions",
  ],
  [
    "opera-gx",
    "Opera GX",
    "com.operasoftware.OperaGX",
    "com.operasoftware.OperaGX",
    "opera://extensions",
  ],
  ["helium", "Helium", "net.imput.helium", "net.imput.helium"],
].map(([id, name, bundleId, dataDir, extensionsUrl]) => ({
  id: id as string,
  name: name as string,
  bundleId: bundleId as string,
  app: `${name}.app`,
  dataDir: dataDir as string,
  extensionsUrl: extensionsUrl ?? "chrome://extensions",
}));

const support = () => resolve(homedir(), "Library/Application Support");
export const setupDirectory = () =>
  resolve(support(), "macOS Computer Use MCP");
export const manifestPath = (spec: BrowserSpec) =>
  resolve(support(), spec.dataDir, "NativeMessagingHosts", `${hostName}.json`);

/** Application folders searched; an override keeps tests away from the real /Applications. */
function applicationDirectories(): string[] {
  const override = process.env.MACOS_COMPUTER_USE_BROWSER_APP_DIRS;
  if (override !== undefined) return override.split(delimiter).filter(Boolean);
  return ["/Applications", resolve(homedir(), "Applications")];
}

function bundleIdOf(app: string): string | undefined {
  const plist = resolve(app, "Contents/Info.plist");
  if (!existsSync(plist)) return undefined;
  const text = readFileSync(plist, "utf8");
  const xml = text.match(
    /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/,
  )?.[1];
  if (xml) return xml;
  const raw = spawnSync(
    "plutil",
    ["-extract", "CFBundleIdentifier", "raw", "-o", "-", plist],
    { encoding: "utf8", timeout: 5000 },
  );
  return raw.status === 0 ? raw.stdout.trim() : undefined;
}

export type InstalledBrowser = BrowserSpec & { path: string };

/**
 * Installed Chromium browsers: known app names in the application folders (bundle ID checked),
 * then LaunchServices' index for renamed or relocated copies unless folders were overridden.
 */
export function detectBrowsers(): InstalledBrowser[] {
  const found = new Map<string, string>();
  const byBundle = new Map(browserSpecs.map((spec) => [spec.bundleId, spec]));
  for (const directory of applicationDirectories()) {
    let names: string[] = [];
    try {
      names = readdirSync(directory).filter((name) => name.endsWith(".app"));
    } catch {
      continue;
    }
    for (const name of names) {
      if (!browserSpecs.some((spec) => spec.app === name)) continue;
      const path = resolve(directory, name);
      const spec = byBundle.get(bundleIdOf(path) ?? "");
      if (spec && !found.has(spec.id)) found.set(spec.id, path);
    }
  }
  if (process.env.MACOS_COMPUTER_USE_BROWSER_APP_DIRS === undefined) {
    const query = browserSpecs
      .filter((spec) => !found.has(spec.id))
      .map((spec) => `kMDItemCFBundleIdentifier == "${spec.bundleId}"`)
      .join(" || ");
    const spotlight = query
      ? spawnSync("mdfind", [query], { encoding: "utf8", timeout: 5000 })
      : undefined;
    for (const path of spotlight?.stdout?.split("\n") ?? []) {
      if (!path.endsWith(".app")) continue;
      const spec = byBundle.get(bundleIdOf(path) ?? "");
      if (spec && !found.has(spec.id)) found.set(spec.id, path);
    }
  }
  return browserSpecs.flatMap((spec) => {
    const path = found.get(spec.id);
    return path ? [{ ...spec, path }] : [];
  });
}

/** The ID Chromium derives from the manifest key; the same in every Chromium browser. */
export function extensionId(where: Layout = currentLayout()): string {
  const candidates = [
    resolve(where.extension, "manifest.json"),
    resolve(where.root, "extension/manifest.json"),
  ];
  const file = candidates.find((path) => existsSync(path));
  if (!file)
    throw new InstallError(
      "extension_missing",
      `No extension manifest in ${candidates.join(" or ")}. Run bun run build first.`,
    );
  const key = JSON.parse(readFileSync(file, "utf8")).key as string;
  return [
    ...createHash("sha256")
      .update(Buffer.from(key, "base64"))
      .digest()
      .subarray(0, 16),
  ]
    .map((value) => String.fromCharCode(97 + (value >> 4), 97 + (value & 15)))
    .join("");
}

/**
 * Where the launcher script lives. A checkout keeps it in build/ (existing manifests point there);
 * a release app or npm package must not write into its own files, so it goes to Application Support.
 */
export function launcherPath(where: Layout = currentLayout()): string {
  return where.kind === "checkout"
    ? resolve(where.root, "build/browser-native-host")
    : resolve(setupDirectory(), "browser-native-host");
}

export type HostResult = {
  browser: string;
  name: string;
  installed: boolean;
  manifest: string;
  action: Action | "foreign_host" | "error";
  written: boolean;
  backup?: string;
  detail?: string;
};

export type RegisterResult = {
  extensionId: string;
  launcher: string;
  launcherAction: Action;
  node: string;
  extensionPath: string;
  results: HostResult[];
  setupFile: string;
  hostsFile: string;
  ok: boolean;
};

function manifestFor(launcher: string, id: string) {
  return {
    name: hostName,
    description: "Independent macOS Computer Use MCP browser bridge",
    path: launcher,
    type: "stdio",
    allowed_origins: [`chrome-extension://${id}/`],
  };
}

/**
 * Registers the native host for the chosen browsers: the installed ones by default, explicit IDs,
 * or every known browser. A manifest owned by another launcher is left alone unless `replace`.
 */
export async function registerNativeHosts(
  options: {
    browsers?: string[];
    all?: boolean;
    replace?: boolean;
    dryRun?: boolean;
    node?: string;
  } = {},
): Promise<RegisterResult> {
  const where = currentLayout();
  if (where.kind === "npx")
    throw new InstallError(
      "unstable_install",
      "This copy runs from an npx cache that can be deleted at any time, and browsers would launch the bridge from it. Install the package globally (npm i -g macos-computer-use) or use the release app, then run mcu install-browser.",
    );
  if (!existsSync(where.browserHost))
    throw new InstallError(
      "runtime_missing",
      `${where.browserHost} does not exist. Run bun run build first.`,
    );
  const unknown = (options.browsers ?? []).filter(
    (id) => !browserSpecs.some((spec) => spec.id === id),
  );
  if (unknown.length)
    throw new InstallError(
      "usage_error",
      `Unknown browser ${unknown.join(", ")}. Known: ${browserSpecs.map((spec) => spec.id).join(", ")}.`,
    );
  const installed = detectBrowsers();
  const chosen = options.all
    ? browserSpecs
    : options.browsers?.length
      ? browserSpecs.filter((spec) => options.browsers?.includes(spec.id))
      : installed.length
        ? installed
        : browserSpecs.filter((spec) => spec.id === "chrome");
  const id = extensionId(where);
  const node = stableNode(options.node);
  if (!node.supported && !options.node)
    throw new InstallError(
      "node_unsupported",
      `Node ${node.version} at ${node.path} is outside >=22 <26.`,
    );
  if (ephemeralPath(node.path))
    throw new InstallError(
      "unstable_install",
      `${node.path} is temporary; pass --node with a stable Node.`,
    );
  const launcher = launcherPath(where);
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const script = `#!/bin/sh\nexec ${quote(node.path)} ${quote(where.browserHost)} "$@"\n`;
  const currentScript = await readFile(launcher, "utf8").catch(() => undefined);
  const launcherAction: Action =
    currentScript === script
      ? "unchanged"
      : currentScript === undefined
        ? "create"
        : "update";
  const wanted = manifestFor(launcher, id);
  const results: HostResult[] = [];
  for (const spec of chosen) {
    const manifest = manifestPath(spec);
    const result: HostResult = {
      browser: spec.id,
      name: spec.name,
      installed: installed.some((item) => item.id === spec.id),
      manifest,
      action: "create",
      written: false,
    };
    results.push(result);
    try {
      const file = await readConfig(manifest);
      if (file.exists) {
        let existing: Record<string, unknown> | undefined;
        try {
          existing = JSON.parse(file.text);
        } catch {}
        if (!existing || existing.path !== launcher) {
          if (!options.replace) {
            result.action = existing ? "foreign_host" : "error";
            result.detail = existing
              ? `points at ${String(existing.path)}; pass --replace to back it up and replace it`
              : "manifest is not valid JSON; pass --replace to back it up and replace it";
            continue;
          }
        }
        result.action =
          JSON.stringify(existing) === JSON.stringify(wanted)
            ? "unchanged"
            : "update";
      }
      if (options.dryRun || result.action === "unchanged") continue;
      if (file.exists && result.action === "update") {
        const saved = await writeConfig(
          file,
          `${JSON.stringify(wanted, null, 2)}\n`,
        );
        result.backup = saved.backup;
      } else {
        await mkdir(dirname(manifest), { recursive: true });
        await writeFile(manifest, `${JSON.stringify(wanted, null, 2)}\n`, {
          mode: 0o600,
          flag: "wx",
        });
      }
      result.written = true;
    } catch (error) {
      result.action = "error";
      result.detail = error instanceof Error ? error.message : String(error);
    }
  }
  const setupFile = resolve(setupDirectory(), "browser-setup.json");
  const hostsFile = resolve(setupDirectory(), "native-hosts.json");
  if (!options.dryRun) {
    if (launcherAction !== "unchanged") {
      await mkdir(dirname(launcher), { recursive: true });
      await writeFile(launcher, script, { mode: 0o755 });
      await chmod(launcher, 0o755);
    }
    await mkdir(setupDirectory(), { recursive: true, mode: 0o700 });
    // browser-setup.json keeps its string-only shape; an older worker casts it to [String: String].
    const registered = browserSpecs.filter(
      (spec) => hostState(spec, launcher, id).owned,
    );
    const primary =
      registered.find((spec) => spec.id === "chrome") ?? registered[0];
    await writeIfChanged(
      setupFile,
      JSON.stringify({
        extensionId: id,
        extensionPath: where.extension,
        nativeHost: primary ? manifestPath(primary) : "",
      }),
    );
    await writeIfChanged(
      hostsFile,
      `${JSON.stringify(
        {
          version: 1,
          extensionId: id,
          launcher,
          extensionPath: where.extension,
          browsers: registered.map((spec) => ({
            id: spec.id,
            name: spec.name,
            bundleId: spec.bundleId,
            manifest: manifestPath(spec),
            extensionsUrl: spec.extensionsUrl,
          })),
        },
        null,
        2,
      )}\n`,
    );
  }
  return {
    extensionId: id,
    launcher,
    launcherAction,
    node: node.path,
    extensionPath: where.extension,
    results,
    setupFile,
    hostsFile,
    ok: results.every((result) =>
      ["create", "update", "unchanged"].includes(result.action),
    ),
  };
}

async function writeIfChanged(path: string, text: string) {
  if ((await readFile(path, "utf8").catch(() => undefined)) === text) return;
  await writeFile(path, text, { mode: 0o600 });
}

/** One browser's manifest as it is on disk. */
export function hostState(spec: BrowserSpec, launcher: string, id: string) {
  const manifest = manifestPath(spec);
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = JSON.parse(readFileSync(manifest, "utf8"));
  } catch {}
  const path = typeof parsed?.path === "string" ? parsed.path : undefined;
  const origins = Array.isArray(parsed?.allowed_origins)
    ? (parsed.allowed_origins as unknown[])
    : [];
  let launcherOk = false;
  try {
    launcherOk = !!path && (statSync(path).mode & 0o111) !== 0;
  } catch {}
  return {
    manifest,
    present: parsed !== undefined || existsSync(manifest),
    valid: parsed !== undefined,
    path,
    owned: path === launcher,
    launcherExists: launcherOk,
    originMatches: origins.includes(`chrome-extension://${id}/`),
  };
}

/** Live extension connections from the browser helpers' registry files. */
export async function liveConnections(): Promise<
  {
    browserPid: number;
    browser?: string;
    executable?: string;
    /** A managed isolated profile (src/browser-isolated.ts), not one of the user's browsers. */
    isolated?: boolean;
  }[]
> {
  const directory = resolve(
    homedir(),
    "Library/Caches/macos-computer-use/browsers",
  );
  let names: string[] = [];
  try {
    names = readdirSync(directory).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  const out: {
    browserPid: number;
    browser?: string;
    executable?: string;
    isolated?: boolean;
  }[] = [];
  for (const name of names.slice(0, 16)) {
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(await readFile(resolve(directory, name), "utf8"));
    } catch {
      continue;
    }
    const pid = Number(row.pid);
    const port = Number(row.port);
    if (
      !(pid > 0) ||
      !(port > 0 && port < 65536) ||
      typeof row.token !== "string"
    )
      continue;
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") continue;
    }
    const connected = await fetch(`http://127.0.0.1:${port}/status`, {
      headers: { authorization: `Bearer ${row.token}` },
      signal: AbortSignal.timeout(1000),
    })
      .then((response) => (response.ok ? response.json() : undefined))
      .then((body) => (body as { connected?: boolean })?.connected === true)
      .catch(() => false);
    if (!connected) continue;
    const browserPid = Number(row.browserPid);
    let executable: string | undefined;
    try {
      executable = execFileSync(
        "ps",
        ["-o", "comm=", "-p", String(browserPid)],
        {
          encoding: "utf8",
          timeout: 2000,
        },
      ).trim();
    } catch {}
    const spec = executable
      ? browserSpecs.find((item) => executable?.includes(`/${item.app}/`))
      : undefined;
    if (row.isolated) {
      out.push({ browserPid, executable, isolated: true });
      continue;
    }
    out.push({ browserPid, browser: spec?.id, executable });
  }
  return out;
}
