import { existsSync } from "node:fs";
import {
  cp,
  lstat,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { Run } from "./installers.js";
import { socketPath } from "./socket-dir.js";
export async function phase3(suiteContext: {
  check: typeof import("./installers.js").check;
  data: typeof import("./installers.js").data;
  skillsAgain: Run;
  claudeSkill: string;
  mcu: typeof import("./installers.js").mcu;
  skillSource: string;
  home: typeof import("./installers.js").home;
  errorCode: typeof import("./installers.js").errorCode;
  root: typeof import("./installers.js").root;
  directory: typeof import("./installers.js").directory;
}) {
  const {
    check,
    data,
    skillsAgain,
    claudeSkill,
    mcu,
    skillSource,
    home,
    errorCode,
    root,
    directory,
  } = suiteContext;

  check(
    "install-skill rerun is unchanged",
    (data(skillsAgain).results as { action: string }[]).every(
      (row) => row.action === "unchanged",
    ),
  );
  await writeFile(claudeSkill, "edited by the user\n");
  const skillUpdate = await mcu(["install-skill", "claude"]);
  const skillBackup = (data(skillUpdate).results as { backup?: string }[])[0]
    ?.backup;
  check(
    "a changed skill is replaced and the old folder kept as a backup",
    skillUpdate.exit === 0 &&
      (await readFile(claudeSkill, "utf8")) === skillSource &&
      !!skillBackup &&
      (await readFile(resolve(skillBackup, "SKILL.md"), "utf8")) ===
        "edited by the user\n",
  );
  const elsewhere = resolve(home, "shared-skill");
  await mkdir(elsewhere, { recursive: true });
  await writeFile(resolve(elsewhere, "SKILL.md"), "shared\n");
  await rm(resolve(home, ".codex/skills/macos-computer-use"), {
    recursive: true,
  });
  await symlink(elsewhere, resolve(home, ".codex/skills/macos-computer-use"));
  const linkedSkill = await mcu(["install-skill", "codex"]);
  check(
    "a symlinked skill folder is refused and left alone",
    linkedSkill.exit === 1 &&
      errorCode(linkedSkill) === "skill_is_symlink" &&
      (await readFile(resolve(elsewhere, "SKILL.md"), "utf8")) === "shared\n",
  );

  // ------------------------------------------------------------- browsers
  const listed = await mcu(["browsers"]);
  const rows =
    (data(listed).browsers as { id: string; installed: boolean }[]) ?? [];
  const installedIds = rows.filter((row) => row.installed).map((row) => row.id);
  check(
    "browsers: detects Chrome, Edge, Arc and Helium by bundle ID, not the impostor Brave",
    installedIds.join() === "chrome,edge,arc,helium",
    { installedIds },
  );
  const manifestFor = (dir: string) =>
    resolve(
      home,
      "Library/Application Support",
      dir,
      "NativeMessagingHosts/dev.novnski.macos_computer_use.json",
    );
  const dirs: Record<string, string> = {
    chrome: "Google/Chrome",
    edge: "Microsoft Edge",
    arc: "Arc/User Data",
    helium: "net.imput.helium",
  };
  const foreign = manifestFor(dirs.helium as string);
  await mkdir(dirname(foreign), { recursive: true });
  const foreignText = `${JSON.stringify({ name: "dev.novnski.macos_computer_use", path: "/opt/another-copy/host", type: "stdio", allowed_origins: [] }, null, 2)}\n`;
  await writeFile(foreign, foreignText);
  const browserDry = await mcu(["install-browser", "--dry-run"]);
  check(
    "install-browser --dry-run writes no manifest",
    browserDry.exit === 1 &&
      !existsSync(manifestFor(dirs.chrome as string)) &&
      !existsSync(
        resolve(
          home,
          "Library/Application Support/macOS Computer Use MCP/native-hosts.json",
        ),
      ),
  );
  const registered = await mcu(["install-browser"]);
  const results =
    (data(registered).results as { browser: string; action: string }[]) ?? [];
  const extensionId = data(registered).extensionId as string;
  const launcher = data(registered).launcher as string;
  const manifests = await Promise.all(
    ["chrome", "edge", "arc"].map(async (id) =>
      JSON.parse(await readFile(manifestFor(dirs[id] as string), "utf8")),
    ),
  );
  check(
    "install-browser registers the installed browsers and reports the foreign Helium host (exit 1)",
    registered.exit === 1 &&
      results.map((row) => `${row.browser}:${row.action}`).join() ===
        "chrome:create,edge:create,arc:create,helium:foreign_host" &&
      manifests.every(
        (manifest) =>
          manifest.path === launcher &&
          manifest.allowed_origins.length === 1 &&
          manifest.allowed_origins[0] === `chrome-extension://${extensionId}/`,
      ) &&
      (await readFile(foreign, "utf8")) === foreignText,
    { results },
  );
  const launcherText = await readFile(launcher, "utf8");
  check(
    "the launcher runs a stable Node with dist/browser-host.js and is executable",
    launcherText.includes(resolve(root, "dist/browser-host.js")) &&
      !launcherText.includes("fnm_multishells") &&
      ((await lstat(launcher)).mode & 0o111) !== 0,
    { launcher: launcherText },
  );
  const setupFile = JSON.parse(
    await readFile(
      resolve(
        home,
        "Library/Application Support/macOS Computer Use MCP/browser-setup.json",
      ),
      "utf8",
    ),
  );
  const hostsFile = JSON.parse(
    await readFile(
      resolve(
        home,
        "Library/Application Support/macOS Computer Use MCP/native-hosts.json",
      ),
      "utf8",
    ),
  );
  check(
    "browser-setup.json stays string-only (older workers read it) and native-hosts.json lists the owned hosts",
    Object.values(setupFile).every((value) => typeof value === "string") &&
      setupFile.nativeHost === manifestFor(dirs.chrome as string) &&
      hostsFile.browsers.map((row: { id: string }) => row.id).join() ===
        "chrome,edge,arc",
    {
      setupFile,
      hosts: hostsFile.browsers.map((row: { id: string }) => row.id),
    },
  );
  const replaced = await mcu([
    "install-browser",
    "--browser",
    "helium",
    "--replace",
  ]);
  const heliumResult = (
    data(replaced).results as { action: string; backup?: string }[]
  )[0];
  check(
    "--replace backs up the foreign manifest and takes it over",
    replaced.exit === 0 &&
      heliumResult?.action === "update" &&
      JSON.parse(await readFile(foreign, "utf8")).path === launcher &&
      (await readFile(heliumResult.backup as string, "utf8")) === foreignText,
  );
  const browserAgain = await mcu(["install-browser"]);
  check(
    "install-browser rerun is unchanged everywhere",
    browserAgain.exit === 0 &&
      (data(browserAgain).results as { action: string }[]).every(
        (row) => row.action === "unchanged",
      ) &&
      data(browserAgain).launcherAction === "unchanged",
  );
  const unknownBrowser = await mcu([
    "install-browser",
    "--browser",
    "netscape",
  ]);
  check("an unknown browser is a usage error", unknownBrowser.exit === 64);
  const all = await mcu(["install-browser", "--all"]);
  check(
    "--all registers every supported Chromium browser directory",
    all.exit === 0 && (data(all).results as unknown[]).length === 18,
    { count: (data(all).results as unknown[]).length },
  );
  await cp(
    resolve(home, "Library/Application Support/macOS Computer Use MCP"),
    resolve(directory, "setup-files"),
    { recursive: true },
  );

  // The registered launcher speaks Chrome's native messaging protocol through the real host.
  const host = Bun.spawn([launcher], {
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      MACOS_COMPUTER_USE_APP_PATH: resolve(home, "no-worker.app"),
      MACOS_COMPUTER_USE_SOCKET_PATH: socketPath("no-worker.sock"),
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const hello = Buffer.from(
    JSON.stringify({
      type: "hello",
      protocolVersion: 2,
      instanceId: "e2e",
      name: "E2E",
    }),
  );
  const header = Buffer.alloc(4);
  header.writeUInt32LE(hello.length);
  host.stdin.write(Buffer.concat([header, hello]));
  await host.stdin.flush();
  const reader = host.stdout.getReader();
  const received = Buffer.alloc(0);
  const deadline = Date.now() + 10000;
  return { host, reader, received, deadline };
}
