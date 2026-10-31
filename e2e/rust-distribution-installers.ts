// Failure inventory: client comments/other servers/env lost, corrupt files overwritten, dry-run
// writes, repeated installs churn backups, symlink target overwritten, foreign native host replaced,
// browser launcher depends on Node/Bun, skill frontmatter lost. Real native CLI subprocesses only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rename,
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
  path: string;
  written: boolean;
  action: string;
  backup: string;
  ok: boolean;
  launcher: string;
  extensionId: string;
  results: {
    id?: string;
    target?: string;
    path: string;
    action: string;
    installed: boolean;
    backup?: string;
  }[];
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
  assert.ok((await lstat(resolve(linkHome, ".claude.json"))).isSymbolicLink());
  const cursorPath = resolve(home, ".cursor/mcp.json");
  const cursorOriginal = await readFile(cursorPath, "utf8");
  for (const malformed of [
    "[]",
    '{"mcpServers":null}',
    '{"mcpServers":[]}',
    '{"mcpServers":"invalid"}',
  ]) {
    await writeFile(cursorPath, malformed);
    const beforeBackups = (await readdir(dirname(cursorPath))).filter((file) =>
      file.includes("mcu-backup"),
    );
    await mcu(["install-client", "cursor"], 1);
    assert.equal(await readFile(cursorPath, "utf8"), malformed);
    assert.deepEqual(
      (await readdir(dirname(cursorPath))).filter((file) =>
        file.includes("mcu-backup"),
      ),
      beforeBackups,
    );
  }
  await writeFile(cursorPath, cursorOriginal);
  const codexPath = resolve(home, ".codex/config.toml");
  const codexOriginal = await readFile(codexPath, "utf8");
  const malformedToml = '[mcp_servers]\nmacos-computer-use = "invalid"\n';
  await writeFile(codexPath, malformedToml);
  await mcu(["install-client", "codex"], 1);
  assert.equal(await readFile(codexPath, "utf8"), malformedToml);
  await writeFile(codexPath, codexOriginal);
  checks.push(
    "malformed JSON/TOML container shapes refused byte-identically without backups",
  );
  const envConfig =
    '{"keep":true,"mcpServers":{"macos-computer-use":{"command":"old-placeholder","args":["old"],"env":{"LOCAL_CANARY":"keep-value"},"custom":true},"other":{"command":"keep-other"}}}\n';
  await writeFile(cursorPath, envConfig);
  const envUpdate = await mcu(["install-client", "cursor", "--gateway"]);
  const envReadback = JSON.parse(await readFile(cursorPath, "utf8"));
  assert.deepEqual(envReadback.mcpServers["macos-computer-use"].env, {
    LOCAL_CANARY: "keep-value",
  });
  assert.equal(envReadback.mcpServers["macos-computer-use"].custom, true);
  assert.equal(envReadback.mcpServers.other.command, "keep-other");
  assert.deepEqual(envReadback.mcpServers["macos-computer-use"].args, [
    "gateway",
  ]);
  assert.equal(await readFile(envUpdate.backup, "utf8"), envConfig);
  const tomlEnv =
    '[mcp_servers.macos-computer-use]\ncommand = "old-placeholder"\nargs = ["old"]\ntool_timeout_sec = 90\n[mcp_servers.macos-computer-use.env]\nLOCAL_CANARY = "keep-value"\n';
  await writeFile(codexPath, tomlEnv);
  await mcu(["install-client", "codex", "--gateway"]);
  const envToml = await readFile(codexPath, "utf8");
  assert.ok(envToml.includes('LOCAL_CANARY = "keep-value"'));
  assert.ok(envToml.includes("tool_timeout_sec = 90"));
  checks.push(
    "client runtime updates preserve user env, custom fields, other servers and timeout",
  );
  const defaultCodex = await readFile(codexPath, "utf8");
  const defaultClaude = await readFile(resolve(home, ".claude.json"), "utf8");
  const originalCodexHome = env.CODEX_HOME;
  const originalClaudeHome = env.CLAUDE_CONFIG_DIR;
  try {
    env.CODEX_HOME = resolve(home, "alternate-codex");
    env.CLAUDE_CONFIG_DIR = resolve(home, "alternate-claude");
    assert.equal(
      (await mcu(["install-client", "codex"])).path,
      resolve(env.CODEX_HOME, "config.toml"),
    );
    assert.equal(
      (await mcu(["install-client", "claude"])).path,
      resolve(env.CLAUDE_CONFIG_DIR, ".claude.json"),
    );
    const alternateSkills = await mcu(["install-skill", "all"]);
    assert.ok(
      alternateSkills.results.every((row) =>
        row.path.startsWith(
          row.target === "codex" ? env.CODEX_HOME : env.CLAUDE_CONFIG_DIR,
        ),
      ),
    );
    assert.equal(await readFile(codexPath, "utf8"), defaultCodex);
    assert.equal(
      await readFile(resolve(home, ".claude.json"), "utf8"),
      defaultClaude,
    );
  } finally {
    env.CODEX_HOME = originalCodexHome;
    env.CLAUDE_CONFIG_DIR = originalClaudeHome;
  }
  checks.push(
    "CODEX_HOME/CLAUDE_CONFIG_DIR overrides keep default configs untouched",
  );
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
  const claudeSkill = skill.results.find((row) => row.target === "claude");
  const codexSkill = skill.results.find((row) => row.target === "codex");
  assert.ok(claudeSkill && codexSkill);
  await writeFile(resolve(claudeSkill.path, "SKILL.md"), "user-edited skill\n");
  const editedSkill = await mcu(["install-skill", "claude"]);
  assert.ok(editedSkill.results[0].backup);
  assert.equal(
    await readFile(resolve(editedSkill.results[0].backup, "SKILL.md"), "utf8"),
    "user-edited skill\n",
  );
  const sharedSkill = resolve(home, "shared-skill");
  await rename(codexSkill.path, sharedSkill);
  const sharedText = await readFile(resolve(sharedSkill, "SKILL.md"), "utf8");
  await symlink(sharedSkill, codexSkill.path);
  await mcu(["install-skill", "codex"], 1);
  assert.ok((await lstat(codexSkill.path)).isSymbolicLink());
  assert.equal(
    await readFile(resolve(sharedSkill, "SKILL.md"), "utf8"),
    sharedText,
  );
  const drySkill = await mcu([
    "install-skill",
    "codex",
    "--force",
    "--dry-run",
  ]);
  assert.equal(drySkill.results[0].action, "update");
  assert.ok((await lstat(codexSkill.path)).isSymbolicLink());
  const forcedSkill = await mcu(["install-skill", "codex", "--force"]);
  const skillBackup = forcedSkill.results[0].backup;
  assert.ok(skillBackup);
  assert.ok((await lstat(skillBackup)).isSymbolicLink());
  assert.equal(await readlink(skillBackup), sharedSkill);
  assert.equal((await lstat(codexSkill.path)).isSymbolicLink(), false);
  assert.equal(
    await readFile(resolve(sharedSkill, "SKILL.md"), "utf8"),
    sharedText,
  );
  checks.push(
    "edited skill backup and symlink refusal/forced copy preserve external target",
  );
  for (const [name, bundle] of [
    ["Google Chrome", "com.google.Chrome"],
    ["Microsoft Edge", "com.microsoft.edgemac"],
    ["Arc", "company.thebrowser.Browser"],
    ["Helium", "net.imput.helium"],
    ["Brave Browser", "example.impostor"],
  ])
    await seed(
      resolve(browserApps, `${name}.app/Contents/Info.plist`),
      `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundle}</string></dict></plist>`,
    );
  const listed = await mcu(["browsers"]);
  assert.deepEqual(
    listed.results.filter((row) => row.installed).map((row) => row.id),
    ["chrome", "edge", "arc", "helium"],
  );
  await mcu(["install-browser", "--dry-run"]);
  assert.equal(
    existsSync(
      resolve(
        home,
        "Library/Application Support/Google/Chrome/NativeMessagingHosts/dev.novnski.macos_computer_use.json",
      ),
    ),
    false,
  );
  await mcu(["install-browser", "--browser", "not-a-browser"], 64);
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
  const replaced = browser.results.find((row) => row.id === "helium");
  assert.ok(replaced?.backup);
  assert.equal(await readFile(replaced.backup, "utf8"), foreignText);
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
