import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

/**
 * Isolated managed profiles: a fresh Chrome for Testing profile per task for work that needs no
 * sign-in. Headless, mock keychain, basic password store, this checkout's extension and native
 * host. Never the user's Chrome directory. Closed and deleted at turn end.
 */

export const isolatedRoot = join(
  homedir(),
  "Library/Caches/macos-computer-use/isolated-profiles",
);
const marker = "macos-computer-use-isolated.json";
type Marker = {
  taskId: string;
  ownerPid: number;
  chromePid?: number;
  created: string;
};

function fail(code: string, message: string): never {
  throw new Error(`${code}: ${message}`);
}

const alive = (pid: number | undefined) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Chrome for Testing: an explicit path, else the newest Playwright-installed build. */
export async function findChromeForTesting() {
  const explicit = process.env.MACOS_COMPUTER_USE_CHROME_FOR_TESTING;
  if (explicit) return existsSync(explicit) ? explicit : undefined;
  const cache = join(homedir(), "Library/Caches/ms-playwright");
  const versions = (await readdir(cache).catch(() => [] as string[]))
    .filter((name) => /^chromium-\d+$/.test(name))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  for (const version of versions)
    for (const folder of ["chrome-mac-arm64", "chrome-mac", "chrome-mac-x64"]) {
      const path = join(
        cache,
        version,
        folder,
        "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      );
      if (existsSync(path)) return path;
    }
  return undefined;
}

/** dist/ (the built extension and native host) from the bundled module's location. */
function distDirectory() {
  const here = dirname(fileURLToPath(import.meta.url));
  // dist/service-worker.js runs from dist/; bundled suites and scripts run from below the checkout.
  const candidates = [here];
  for (let up = here, i = 0; i < 4; i++, up = dirname(up))
    candidates.push(join(up, "dist"));
  for (const candidate of candidates)
    if (
      existsSync(join(candidate, "browser-host.js")) &&
      existsSync(join(candidate, "extension/manifest.json"))
    )
      return candidate;
  fail(
    "isolated_browser_unavailable",
    "the built extension and native host are missing; run bun run build",
  );
}

async function commandLine(pid: number) {
  return new Promise<string>((done) =>
    execFile(
      "/bin/ps",
      ["-ww", "-o", "command=", "-p", String(pid)],
      (error, out) => done(error ? "" : out.trim()),
    ),
  );
}

/** Deletes a profile only when it is a direct child of the managed root and carries the marker. */
async function removeProfile(profile: string) {
  const root = await realpath(isolatedRoot).catch(() => undefined);
  const real = await realpath(profile).catch(() => undefined);
  if (!root || !real || dirname(real) !== root || !real.startsWith(root + sep))
    return false;
  if (!existsSync(join(real, marker))) return false;
  await rm(real, { recursive: true, force: true });
  return true;
}

/** Ends one isolated browser after proving the PID still runs Chrome on that exact profile. */
async function terminate(profile: string, pid: number | undefined) {
  if (pid && alive(pid)) {
    const command = await commandLine(pid);
    if (command.includes(`--user-data-dir=${profile}`)) {
      process.kill(pid, "SIGTERM");
      for (let i = 0; i < 50 && alive(pid); i++) await sleep(100);
      if (alive(pid)) process.kill(pid, "SIGKILL");
      for (let i = 0; i < 20 && alive(pid); i++) await sleep(100);
    }
  }
  return removeProfile(profile);
}

/**
 * Closes the isolated browsers this task owns, and any whose owner process is gone (a crashed
 * runtime). Returns how many profiles were removed.
 */
export async function closeIsolatedBrowsers(
  taskId: string,
  options: { onlyStale?: boolean } = {},
) {
  let closed = 0;
  for (const name of await readdir(isolatedRoot).catch(() => [] as string[])) {
    const profile = join(isolatedRoot, name);
    let info: Marker | undefined;
    try {
      info = JSON.parse(await readFile(join(profile, marker), "utf8"));
    } catch {
      continue;
    }
    if (!info) continue;
    const mine = !options.onlyStale && info.taskId === taskId;
    const stale = !alive(info.ownerPid);
    if (!mine && !stale) continue;
    if (await terminate(profile, info.chromePid)) closed++;
  }
  return closed;
}

export type IsolatedBrowser = {
  profile: string;
  pid: number;
  close: () => Promise<boolean>;
};

/**
 * Launches a fresh isolated browser for the task and waits until its extension's native host has
 * registered (`registered` polls the browser registry for this profile).
 */
export async function launchIsolatedBrowser(
  taskId: string,
  registered: (profile: string) => Promise<string | undefined>,
): Promise<IsolatedBrowser & { browserId: string }> {
  const executable = await findChromeForTesting();
  if (!executable)
    fail(
      "isolated_browser_unavailable",
      "Chrome for Testing is not installed. Install it with `npx playwright install chromium` (nothing is downloaded automatically).",
    );
  await closeIsolatedBrowsers(taskId, { onlyStale: true });
  await mkdir(isolatedRoot, { recursive: true, mode: 0o700 });
  let running = 0;
  for (const name of await readdir(isolatedRoot).catch(() => [] as string[]))
    if (existsSync(join(isolatedRoot, name, marker))) running++;
  if (running >= 4)
    fail(
      "isolated_browser_limit",
      "four isolated browsers are already running on this Mac; end a task (turn_ended) first",
    );
  const dist = distDirectory();
  const profile = join(isolatedRoot, randomUUID());
  if (dirname(profile) !== isolatedRoot)
    fail("isolated_profile_invalid", "profile path escaped the managed root");
  await mkdir(join(profile, "NativeMessagingHosts"), {
    recursive: true,
    mode: 0o700,
  });
  const info: Marker = {
    taskId,
    ownerPid: process.pid,
    created: new Date().toISOString(),
  };
  await writeFile(join(profile, marker), JSON.stringify(info), { mode: 0o600 });
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  // The isolated browser's native host must reach the same worker as this runtime.
  const passed = [
    "MACOS_COMPUTER_USE_SOCKET_PATH",
    "MACOS_COMPUTER_USE_APP_PATH",
  ]
    .filter((name) => process.env[name])
    .map((name) => `export ${name}=${quote(String(process.env[name]))}\n`)
    .join("");
  const launcher = join(profile, "native-host");
  await writeFile(
    launcher,
    `#!/bin/sh\nexport MACOS_COMPUTER_USE_ISOLATED_PROFILE=${quote(profile)}\nexport MACOS_COMPUTER_USE_ISOLATED_TASK=${quote(taskId)}\n${passed}exec ${quote(process.execPath)} ${quote(join(dist, "browser-host.js"))} "$@"\n`,
    { mode: 0o700 },
  );
  await chmod(launcher, 0o700);
  const manifest = JSON.parse(
    await readFile(join(dist, "extension/manifest.json"), "utf8"),
  ) as { key: string };
  const extensionId = [
    ...createHash("sha256")
      .update(Buffer.from(manifest.key, "base64"))
      .digest()
      .subarray(0, 16),
  ]
    .map((value) => String.fromCharCode(97 + (value >> 4), 97 + (value & 15)))
    .join("");
  await writeFile(
    join(profile, "NativeMessagingHosts/dev.novnski.macos_computer_use.json"),
    JSON.stringify({
      name: "dev.novnski.macos_computer_use",
      description: "macOS Computer Use isolated-profile bridge",
      path: launcher,
      type: "stdio",
      allowed_origins: [`chrome-extension://${extensionId}/`],
    }),
    { mode: 0o600 },
  );
  const extension = join(dist, "extension");
  const child = spawn(
    executable,
    [
      `--user-data-dir=${profile}`,
      "--headless",
      // Chrome for Testing otherwise turns on its experimental field-trial configuration.
      "--disable-field-trial-config",
      "--use-mock-keychain",
      "--password-store=basic",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-sync",
      "--disable-default-apps",
      "--disable-component-update",
      "--disable-background-networking",
      "--mute-audio",
      "--window-size=1280,800",
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
      "about:blank",
    ],
    { stdio: "ignore", detached: false },
  );
  const pid = child.pid;
  child.unref();
  if (!pid) {
    await removeProfile(profile);
    fail("isolated_browser_unavailable", "Chrome for Testing did not start");
  }
  await writeFile(
    join(profile, marker),
    JSON.stringify({ ...info, chromePid: pid }),
    { mode: 0o600 },
  );
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  const deadline = Date.now() + 20000;
  let browserId: string | undefined;
  while (!browserId && !exited && Date.now() < deadline) {
    browserId = await registered(profile);
    if (!browserId) await sleep(200);
  }
  if (!browserId) {
    await terminate(profile, pid);
    fail(
      "isolated_browser_unavailable",
      exited
        ? "Chrome for Testing exited before its extension connected"
        : "the isolated browser's extension did not connect within 20 s",
    );
  }
  return {
    browserId,
    profile,
    pid,
    close: () => terminate(profile, pid),
  };
}
