// Recover the Guest Agent without a replacement VM, disk unlock password, or a working agent.
// `prepare` seeds SSH and backs up the working tool files ONCE, after a successful E2E gate.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  type Lab,
  labDown,
  labRunning,
  labSsh,
  labUp,
  sshArgs,
} from "../eval/lib/lab.js";
import { execLocal, labDefaults } from "../eval/lib/vm.js";
import {
  acquireVmLease,
  assertOnlyTargetRunning,
  managedVm,
  vmInventory,
} from "./vm-policy.js";

const [action, version = "27"] = process.argv.slice(2);
if (action !== "prepare" && action !== "repair")
  throw new Error(
    "usage: bun scripts/vm-rescue.ts prepare|repair <14|15|26|27>",
  );
const vm = managedVm(version);
acquireVmLease(`agent rescue ${action} ${vm}`);
assertOnlyTargetRunning(vm);
if (vmInventory().some((row) => row.State === "running"))
  throw new Error("Stop the guest before rescue");
const root = resolve(import.meta.dir, "..");
const lab: Lab = { name: "rescue", vm, sshPort: 2202, chromiumPort: 29222 };
const cache = resolve(
  homedir(),
  "Library/Application Support/macos-computer-use/agent-recovery",
  vm,
);
mkdirSync(cache, { recursive: true, mode: 0o700 });
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
async function checked(result: Awaited<ReturnType<typeof execLocal>>) {
  if (result.code) throw new Error(result.stderr.slice(-3000));
  return result.stdout;
}
async function agentReady() {
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    const result = await execLocal(
      "tart",
      ["exec", vm, "/bin/echo", "agent-ready"],
      { timeoutMs: 5000 },
    );
    if (result.code === 0 && result.stdout.trim() === "agent-ready") return;
    await Bun.sleep(1000);
  }
  throw new Error(
    "Guest Agent did not answer; use the already-prepared SSH repair path",
  );
}
const inspect = `import glob,hashlib,json,os,plistlib
paths=glob.glob('/Library/LaunchAgents/*tart*.plist')+glob.glob(os.path.expanduser('~/Library/LaunchAgents/*tart*.plist'))
for path in paths:
 p=plistlib.load(open(path,'rb')); args=p.get('ProgramArguments',[])
 if '--run-agent' not in args and '--run-rpc' not in args: continue
 binary=os.path.realpath(args[0]); b=open(binary,'rb').read(); bs=os.stat(binary); ps=os.stat(path)
 p['ProgramArguments'][0]=binary
 print(json.dumps(dict(configPath=path,binaryPath=binary,plist=p,sha256=hashlib.sha256(b).hexdigest(),binaryUid=bs.st_uid,binaryGid=bs.st_gid,configUid=ps.st_uid,configGid=ps.st_gid)))
 break
else: raise RuntimeError('No known Tart RPC LaunchAgent')`;
const restore = `import hashlib,json,os,plistlib,sys
m=json.load(sys.stdin); stage='/Users/admin/mcu-rescue-agent.new'; b=open(stage,'rb').read()
assert hashlib.sha256(b).hexdigest()==m['sha256']
for path,data,uid,gid,mode in [(m['binaryPath'],b,m['binaryUid'],m['binaryGid'],0o755),(m['configPath'],plistlib.dumps(m['plist']),m['configUid'],m['configGid'],0o644)]:
 os.makedirs(os.path.dirname(path),exist_ok=True)
 with open(path+'.mcu-new','wb') as f: f.write(data)
 os.chmod(path+'.mcu-new',mode); os.chown(path+'.mcu-new',uid,gid); os.replace(path+'.mcu-new',path)
os.remove(stage)
print('Agent files restored in this guest')`;
let failure: string | undefined;
let agentAvailableBeforeRepair: boolean | undefined;
async function startNetwork() {
  const child = spawn(
    "python3",
    ["-I", resolve(root, "eval/lab/tart-net.py"), vm, "2202"],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
  const deadline = Date.now() + 15000;
  while (!labRunning(lab) && Date.now() < deadline) await Bun.sleep(100);
  if (!labRunning(lab)) throw new Error("Userspace network launcher failed");
}
try {
  await startNetwork();
  if (action === "prepare") {
    await agentReady();
    const publicKey = readFileSync(`${labDefaults.keyPath}.pub`, "utf8").trim();
    await checked(
      await execLocal(
        "tart",
        [
          "exec",
          "-i",
          vm,
          "/bin/bash",
          "-c",
          String.raw`set -e
umask 077; mkdir -p ~/.ssh; touch ~/.ssh/authorized_keys; chmod 700 ~/.ssh; chmod 600 ~/.ssh/authorized_keys
key=$(cat); grep -Fqx "$key" ~/.ssh/authorized_keys || printf '%s\n' "$key" >> ~/.ssh/authorized_keys
sudo -n launchctl enable system/com.openssh.sshd
sudo -n launchctl bootstrap system /System/Library/LaunchDaemons/ssh.plist 2>/dev/null || true`,
        ],
        { input: publicKey, timeoutMs: 20000 },
      ),
    );
  }
  // SSH is deliberately independent of the Guest Agent; userspace networking keeps the VPN on.
  await labUp(root, lab);
  if (action === "prepare") {
    const metadata = JSON.parse(
      await checked(await labSsh(lab, `/usr/bin/python3 -c ${quote(inspect)}`)),
    );
    const fd = openSync(resolve(cache, "agent.bin"), "w", 0o600);
    try {
      const transfer = Bun.spawn(
        ["ssh", ...sshArgs(lab), `cat ${quote(metadata.binaryPath)}`],
        { stdout: fd, stderr: "pipe", timeout: 60000 },
      );
      const [exit, error] = await Promise.all([
        transfer.exited,
        new Response(transfer.stderr).text(),
      ]);
      if (exit) throw new Error(error);
    } finally {
      closeSync(fd);
    }
    if (digest(readFileSync(resolve(cache, "agent.bin"))) !== metadata.sha256)
      throw new Error("Agent changed during backup");
    writeFileSync(
      resolve(cache, "agent.json"),
      JSON.stringify(
        { ...metadata, vm, savedAt: new Date().toISOString() },
        null,
        2,
      ),
      { mode: 0o600 },
    );
  } else {
    const before = await execLocal(
      "tart",
      ["exec", vm, "/bin/echo", "agent-ready"],
      { timeoutMs: 5000 },
    );
    agentAvailableBeforeRepair =
      before.code === 0 && before.stdout.trim() === "agent-ready";
    const metadata = JSON.parse(
      readFileSync(resolve(cache, "agent.json"), "utf8"),
    );
    if (
      metadata.vm !== vm ||
      digest(readFileSync(resolve(cache, "agent.bin"))) !== metadata.sha256
    )
      throw new Error("Agent backup identity/integrity mismatch");
    if (
      !/^\/(opt|usr\/local|Users\/admin)\/.+tart-guest-agent$/.test(
        metadata.binaryPath,
      ) ||
      !/^\/(Library|Users\/admin\/Library)\/LaunchAgents\/[A-Za-z0-9._-]+\.plist$/.test(
        metadata.configPath,
      ) ||
      !/^[A-Za-z0-9._-]+$/.test(metadata.plist.Label)
    )
      throw new Error("Unexpected agent restore paths");
    const upload = Bun.spawn(
      ["ssh", ...sshArgs(lab), "cat > ~/mcu-rescue-agent.new"],
      {
        stdin: Bun.file(resolve(cache, "agent.bin")),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60000,
      },
    );
    const [exit, error] = await Promise.all([
      upload.exited,
      new Response(upload.stderr).text(),
    ]);
    if (exit) throw new Error(error);
    await checked(
      await execLocal(
        "ssh",
        [...sshArgs(lab), `sudo -n /usr/bin/python3 -c ${quote(restore)}`],
        { input: JSON.stringify(metadata), timeoutMs: 30000 },
      ),
    );
    // Cold-start THIS disk: also clears a stale host/guest RPC connection, without cloning.
    await labDown(lab);
    await startNetwork();
    await labUp(root, lab);
    await agentReady();
  }
  console.log(`${vm}: ${action} passed; agent files cached at ${cache}`);
} catch (error) {
  failure = String(error);
  console.error(failure);
} finally {
  if (vmInventory().some((row) => row.Name === vm && row.State === "running")) {
    const stopped = await execLocal("tart", ["stop", vm, "--timeout", "30"], {
      timeoutMs: 60000,
    });
    if (stopped.code) failure ??= stopped.stderr;
  }
  const inventory = vmInventory();
  const stoppedDeadline = Date.now() + 15000;
  while (labRunning(lab) && Date.now() < stoppedDeadline) await Bun.sleep(100);
  if (
    inventory.some((row) => row.Name === vm && row.State === "running") ||
    labRunning(lab)
  )
    failure ??= "Rescue guest/launcher still running";
  writeFileSync(
    resolve(cache, `${action}-result.json`),
    JSON.stringify(
      {
        vm,
        action,
        agentAvailableBeforeRepair,
        outcome: failure ? "failed" : "passed",
        failure,
        inventory,
      },
      null,
      2,
    ),
  );
  if (failure) process.exitCode = 1;
}
