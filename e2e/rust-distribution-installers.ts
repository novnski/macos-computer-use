// Failure inventory: client comments/other servers/env lost, corrupt files overwritten, dry-run
// writes, repeated installs churn backups, symlink target overwritten, foreign native host replaced,
// browser launcher depends on Node/Bun, skill frontmatter lost. Real native CLI subprocesses only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";

assert.equal(
  process.env.MACOS_COMPUTER_USE_E2E_VM,
  "1",
  "VM-only distribution suite",
);
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
);
const root = resolve(import.meta.dir, "..");
const artifact = resolve(
  root,
  `artifacts/rust-distribution-installers-${Date.now()}`,
);
await mkdir(artifact, { recursive: true });
const home = await mkdtemp(resolve(tmpdir(), "mcu-installers-"));
const candidate =
  process.env.MACOS_COMPUTER_USE_RUST_DISTRIBUTION_APP ??
  resolve(
    root,
    existsSync(resolve(root, "build/rust/macOS Computer Use Worker.app"))
      ? "build/rust/macOS Computer Use Worker.app"
      : "build/macOS Computer Use Worker.app",
  );
const cli = resolve(candidate, "Contents/MacOS/mcu");
const browserApps = resolve(home, "BrowserApps");
await mkdir(browserApps);
const env = {
  ...process.env,
  HOME: home,
  CODEX_HOME: resolve(home, ".codex"),
  CLAUDE_CONFIG_DIR: home,
  XDG_CONFIG_HOME: resolve(home, ".config"),
  MACOS_COMPUTER_USE_BROWSER_APP_DIRS: browserApps,
};
type ResultData = {
  runtime: string;
  written: boolean;
  action: string;
  backup: string;
  ok: boolean;
  launcher: string;
  extensionId: string;
  results: { path: string; action: string; installed: boolean }[];
};
const transcript: unknown[] = [];
const checks: string[] = [];
async function mcu(args: string[], expected = 0, executable = cli) {
  const child = Bun.spawn([executable, ...args, "--json"], {
    env,
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const result = JSON.parse(stdout);
  transcript.push({ args, exit, result, stderr });
  assert.equal(exit, expected, `${args.join(" ")}: ${stdout} ${stderr}`);
  return result.data as ResultData;
}
async function seed(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}
let failure: string | undefined;
try {
  assert.equal((await mcu(["version"])).runtime, "rust");
  const clients = {
    claude: ".claude.json",
    "claude-desktop":
      "Library/Application Support/Claude/claude_desktop_config.json",
    codex: ".codex/config.toml",
    cursor: ".cursor/mcp.json",
    gemini: ".gemini/settings.json",
    opencode: ".config/opencode/opencode.jsonc",
    vscode: "Library/Application Support/Code/User/mcp.json",
  };
  for (const [client, relative] of Object.entries(clients)) {
    const key =
      client === "vscode"
        ? "servers"
        : client === "opencode"
          ? "mcp"
          : "mcpServers";
    const original =
      client === "codex"
        ? '# retained comment\nmodel = "kept"\n[mcp_servers.other]\ncommand = "other"\n'
        : `{\n  // retained comment\n  "keep": [3, 2, 1],\n  "${key}": {"other": {"command": "other", "env": {"TOKEN": "placeholder"}}},\n}\n`;
    const path = resolve(home, relative);
    await seed(path, original);
    const dry = await mcu(["install-client", client, "--dry-run"]);
    assert.equal(dry.written, false);
    assert.equal(await readFile(path, "utf8"), original);
    const created = await mcu(["install-client", client]);
    assert.equal(created.action, "create");
    assert.equal(await readFile(created.backup, "utf8"), original);
    const written = await readFile(path, "utf8");
    assert.ok(written.includes("retained comment"));
    assert.ok(
      written.includes('"other"') || written.includes("mcp_servers.other"),
    );
    const again = await mcu(["install-client", client]);
    assert.equal(again.action, "unchanged");
    assert.equal(await readFile(path, "utf8"), written);
    const updated = await mcu(["install-client", client, "--gateway"]);
    assert.equal(updated.action, "update");
    assert.equal(await readFile(updated.backup, "utf8"), written);
    const gatewayWritten = await readFile(path, "utf8");
    assert.ok(gatewayWritten.includes("gateway"));
    assert.ok(gatewayWritten.includes("retained comment"));
    checks.push(
      `${client}: create/dry-run/unchanged/update/comment/exact-backup`,
    );
  }
  const invalid = resolve(home, ".cursor/mcp.json");
  await writeFile(invalid, "{broken");
  await mcu(["install-client", "cursor"], 1);
  assert.equal(await readFile(invalid, "utf8"), "{broken");
  const forced = await mcu(["install-client", "cursor", "--force"]);
  assert.equal(await readFile(forced.backup, "utf8"), "{broken");
  const linked = resolve(home, "shared.json");
  await seed(linked, '{"keep":true}\n');
  const linkHome = resolve(home, "linked");
  await mkdir(linkHome);
  await symlink(linked, resolve(linkHome, ".claude.json"));
  const previousClaude = env.CLAUDE_CONFIG_DIR;
  env.CLAUDE_CONFIG_DIR = linkHome;
  await mcu(["install-client", "claude"]);
  env.CLAUDE_CONFIG_DIR = previousClaude;
  assert.ok((await readFile(linked, "utf8")).includes("macos-computer-use"));
  checks.push("corrupt refusal/forced exact backup/symlinked config target");
  const cached = resolve(
    artifact,
    "_npx/native-cache/app/macOS Computer Use Worker.app",
  );
  await cp(candidate, cached, { recursive: true });
  const beforeConfig = await readFile(resolve(home, ".claude.json"), "utf8");
  await mcu(
    ["install-client", "claude"],
    1,
    resolve(cached, "Contents/MacOS/mcu"),
  );
  await mcu(["install-browser"], 1, resolve(cached, "Contents/MacOS/mcu"));
  assert.equal(
    await readFile(resolve(home, ".claude.json"), "utf8"),
    beforeConfig,
  );
  checks.push(
    "npx cache client/browser registration refused without changing configuration",
  );
  const skill = await mcu(["install-skill", "all"]);
  assert.equal(skill.results.length, 2);
  for (const row of skill.results)
    assert.match(
      await readFile(resolve(row.path, "SKILL.md"), "utf8"),
      /name: macos-computer-use/,
    );
  assert.ok(
    (await mcu(["install-skill", "all"])).results.every(
      (row) => row.action === "unchanged",
    ),
  );
  checks.push("skill create/unchanged/frontmatter");
  for (const [name, bundle] of [
    ["Google Chrome", "com.google.Chrome"],
    ["Helium", "net.imput.helium"],
  ])
    await seed(
      resolve(browserApps, `${name}.app/Contents/Info.plist`),
      `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundle}</string></dict></plist>`,
    );
  const foreign = resolve(
    home,
    "Library/Application Support/net.imput.helium/NativeMessagingHosts/dev.novnski.macos_computer_use.json",
  );
  const foreignText =
    '{"name":"dev.novnski.macos_computer_use","path":"/foreign/host","type":"stdio","allowed_origins":[]}\n';
  await seed(foreign, foreignText);
  const partial = await mcu(["install-browser"], 1);
  assert.equal(partial.ok, false);
  assert.equal(await readFile(foreign, "utf8"), foreignText);
  const browser = await mcu(["install-browser", "--replace"]);
  assert.equal(browser.ok, true);
  assert.ok(browser.launcher.endsWith("/mcu-browser-host"));
  const native = Bun.spawn([browser.launcher], {
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const hello = Buffer.from(
    JSON.stringify({
      type: "hello",
      instanceId: "rust-distribution-installers",
      protocolVersion: 1,
      browserPid: process.pid,
      extensionId: browser.extensionId,
    }),
  );
  const header = Buffer.alloc(4);
  header.writeUInt32LE(hello.length);
  native.stdin.write(header);
  native.stdin.write(hello);
  native.stdin.end();
  const nativeBytes = Buffer.from(
    await new Response(native.stdout).arrayBuffer(),
  );
  await native.exited;
  assert.ok(nativeBytes.length > 4);
  const ready = JSON.parse(
    nativeBytes.subarray(4, 4 + nativeBytes.readUInt32LE(0)).toString(),
  );
  assert.equal(ready.type, "ready");
  const manifests = await mcu(["install-browser"]);
  assert.ok(
    manifests.results
      .filter((row) => row.installed)
      .every((row) => row.action === "unchanged"),
  );
  checks.push("browser foreign refusal/replace/native binary hello/unchanged");
  await writeFile(
    resolve(artifact, "native-ready.json"),
    `${JSON.stringify(ready, null, 2)}\n`,
  );
  assert.ok((await readdir(home)).length > 0);
} catch (error) {
  failure = error instanceof Error ? error.stack : String(error);
} finally {
  await writeFile(
    resolve(artifact, "result.json"),
    `${JSON.stringify({ ok: !failure, suite: "rust-distribution-installers", candidate, home, checks, failure, transcript, repeat: "MACOS_COMPUTER_USE_E2E_VM=1 bun e2e/rust-distribution-installers.ts" }, null, 2)}\n`,
  );
}
if (failure) throw new Error(failure);
console.log(JSON.stringify({ ok: true, artifact, checks: checks.length }));
