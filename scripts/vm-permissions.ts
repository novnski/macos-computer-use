// Offline TCC repair in a STOPPED managed guest disk only. No host TCC or security changes.
import { execFileSync } from "node:child_process";
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { posix, resolve } from "node:path";
import { acquireVmLease, managedVm, vmInventory } from "./vm-policy.js";

const vm = managedVm(process.argv[2] ?? "27");
acquireVmLease(`offline permissions ${vm}`);
if (vmInventory().some((row) => row.State === "running"))
  throw new Error("All VMs must be stopped for offline permission repair");
const tartHome = realpathSync(
  process.env.TART_HOME ?? resolve(process.env.HOME ?? "", ".tart"),
);
const disk = resolve(tartHome, "vms", vm, "disk.img");
const work = mkdtempSync(resolve(tmpdir(), "mcu-guest-grants-"));
const run = (program: string, args: string[]) =>
  execFileSync(program, args, { encoding: "utf8", timeout: 60000 });
let whole: string | undefined;
let mounted = false;
// Resolve absolute guest symlinks under its mount, never against the host's /opt or /usr.
function guestFile(path: string) {
  let pending = posix.resolve("/", path).split("/").filter(Boolean);
  let parts: string[] = [];
  let links = 0;
  while (pending.length) {
    const part = pending.shift();
    if (!part) throw new Error("Empty guest path component");
    const candidate = resolve(work, ...parts, part);
    let target: string | undefined;
    try {
      if (lstatSync(candidate).isSymbolicLink())
        target = readlinkSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (target !== undefined) {
      if (++links > 40) throw new Error("Guest symlink loop");
      const replacement = target.startsWith("/")
        ? target
        : posix.resolve("/", ...parts, target);
      pending = [
        ...posix.resolve("/", replacement).split("/").filter(Boolean),
        ...pending,
      ];
      parts = [];
    } else parts.push(part);
  }
  return resolve(work, ...parts);
}

try {
  const attached = run("diskutil", ["image", "attach", "--noMount", disk]);
  whole = attached.match(/^\/dev\/disk\d+/m)?.[0];
  if (!whole) throw new Error(`No attached device: ${attached}`);
  const containers = [
    ...attached.matchAll(/(disk\d+).*Apple_APFS_Container/g),
  ].map((match) => match[1]);
  let data: string | undefined;
  for (const container of containers) {
    data = run("diskutil", ["apfs", "list", container]).match(
      /(disk\d+s\d+) \(Data\)/,
    )?.[1];
    if (data) break;
  }
  if (!data) throw new Error(`No guest Data volume: ${attached}`);
  run("diskutil", ["mount", "-mountPoint", work, data]);
  mounted = true;
  const db = guestFile("/Library/Application Support/com.apple.TCC/TCC.db");
  // Require a pre-existing guest database; sqlite must never create a new one on a bad path.
  if (
    !readFileSync(db).subarray(0, 16).toString().startsWith("SQLite format 3")
  )
    throw new Error("Not a guest TCC database");
  const clients = [
    [
      "dev.novnski.macos-computer-use.worker",
      resolve(import.meta.dir, "../build/macOS Computer Use Worker.app"),
    ],
    ["com.apple.Terminal", "/System/Applications/Utilities/Terminal.app"],
  ];
  for (const [client, app] of clients) {
    const signed = Bun.spawnSync(["codesign", "-d", "-r-", app], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const requirement = `${signed.stdout}${signed.stderr}`.match(
      /designated => (.+)/,
    )?.[1];
    if (signed.exitCode || !requirement)
      throw new Error(`No signing identity for ${client}`);
    const reqfile = guestFile("/private/tmp/mcu-offline.csreq");
    const encoded = Bun.spawnSync(["csreq", "-r-", "-b", reqfile], {
      stdin: Buffer.from(requirement),
      stdout: "pipe",
      stderr: "pipe",
    });
    if (encoded.exitCode) throw new Error(encoded.stderr.toString());
    const hex = readFileSync(reqfile).toString("hex");
    for (const service of ["Accessibility", "ScreenCapture", "PostEvent"])
      run("sqlite3", [
        db,
        `INSERT OR REPLACE INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq, flags) VALUES ('kTCCService${service}', '${client}', 0, 2, 3, 1, X'${hex}', 0);`,
      ]);
    rmSync(reqfile);
  }
  console.log(
    run("sqlite3", [
      db,
      "SELECT service, client, auth_value FROM access WHERE client IN ('dev.novnski.macos-computer-use.worker', 'com.apple.Terminal') ORDER BY client,service;",
    ]),
  );
} finally {
  if (mounted) run("diskutil", ["unmount", work]);
  if (whole) run("diskutil", ["eject", whole]);
  rmSync(work, { recursive: true });
}
