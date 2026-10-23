// Verified compiler cache for three fixed guest helpers. Never a host app/fixture launcher.

import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";

if (
  process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim() !== "1"
)
  throw new Error("Swift VM helper is guest-only");
const [role, source, events, ...extra] = process.argv.slice(2);
if (
  !["approve", "display", "grants", "probe"].includes(role) ||
  !source ||
  !events ||
  extra.length
)
  throw new Error(
    "usage: vm-guest-helper.ts <approve|display|grants|probe> <source.swift> <events.jsonl>",
  );
const directory = resolve(
  homedir(),
  "Library/Caches/macos-computer-use/vm-helpers",
  role,
);
await mkdir(directory, { recursive: true });
if (
  (await lstat(directory)).isSymbolicLink() ||
  (await realpath(directory)) !== directory
)
  throw new Error("Redirected helper cache refused");
const lock = resolve(directory, "lock");
try {
  await mkdir(lock);
} catch {
  const owner = JSON.parse(await readFile(resolve(lock, "owner.json"), "utf8"));
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0)
    throw new Error("Invalid helper cache owner");
  let live = true;
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") live = false;
  }
  if (live) throw new Error("Helper compiler owner is active");
  await rm(lock, { recursive: true });
  await mkdir(lock);
}
await writeFile(
  resolve(lock, "owner.json"),
  JSON.stringify({ pid: process.pid }),
);
const started = performance.now();
try {
  const input = await readFile(source);
  const compiler = execFileSync("xcrun", ["swiftc", "--version"]);
  const sdk = execFileSync("xcrun", ["--show-sdk-path"], {
    encoding: "utf8",
  }).trim();
  const flags = [
    "-O",
    "-sdk",
    sdk,
    "-target",
    `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos14.2`,
  ];
  const key = createHash("sha256")
    .update(await readFile(import.meta.path))
    .update(input)
    .update(compiler)
    .update(sdk)
    .update(await readFile(resolve(sdk, "SDKSettings.json")))
    .update(JSON.stringify({ arch: process.arch, flags }))
    .digest("hex");
  const binary = resolve(directory, "helper");
  let cacheHit = false,
    sha256 = "";
  try {
    const entry = JSON.parse(
      await readFile(resolve(directory, "entry.json"), "utf8"),
    );
    if ((await stat(binary)).size > 128 * 2 ** 20)
      throw new Error("Oversized helper cache entry");
    sha256 = createHash("sha256")
      .update(await readFile(binary))
      .digest("hex");
    cacheHit = entry.key === key && entry.sha256 === sha256;
  } catch {}
  if (!cacheHit) {
    const temp = resolve(directory, `helper-${randomUUID()}.partial`);
    const stableSource = resolve(directory, "source.swift");
    await writeFile(stableSource, input);
    try {
      execFileSync("xcrun", ["swiftc", ...flags, stableSource, "-o", temp], {
        stdio: ["ignore", "ignore", "pipe"],
        timeout: 60000,
      });
      if ((await stat(temp)).size > 128 * 2 ** 20)
        throw new Error("Helper cache exceeds 128 MiB role budget");
      sha256 = createHash("sha256")
        .update(await readFile(temp))
        .digest("hex");
      await chmod(temp, 0o755);
      await rename(temp, binary);
      await writeFile(
        resolve(directory, "entry.json"),
        JSON.stringify({
          key,
          sha256,
          sdk,
          compiler: compiler.toString(),
          role,
        }),
      );
    } finally {
      await rm(temp, { force: true });
    }
  }
  await appendFile(
    events,
    JSON.stringify({
      role,
      key,
      sha256,
      cacheHit,
      wallMs: Math.round(performance.now() - started),
    }) + "\n",
  );
  console.log(binary);
} finally {
  await rm(lock, { recursive: true });
}
