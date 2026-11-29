import { createHash } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { acquireVmLease, storageOverview, vmInventory } from "./vm-policy.js";
import { git } from "./workflow-plan.js";

function worktrees(root: string) {
  return git(root, ["worktree", "list", "--porcelain", "-z"])
    .split("\0")
    .filter((s) => s.startsWith("worktree "))
    .map((s) => s.slice(9));
}
export function retirementPlan(root: string, path: string) {
  path = resolve(path);
  const registered = worktrees(root);
  const blockers: string[] = [];
  if (!registered.includes(path))
    throw new Error("Worktree is not registered to this repository");
  if (realpathSync(path) !== path || !lstatSync(path).isDirectory())
    throw new Error("Redirected worktree refused");
  if (path === registered[0]) blockers.push("primary checkout is protected");
  const status = git(path, ["status", "--porcelain", "--untracked-files=all"]);
  if (status.trim())
    blockers.push("tracked/untracked changes require preservation");
  const ignored = git(path, [
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
    "-z",
  ])
    .split("\0")
    .filter(Boolean);
  const reproducible = (p: string) =>
    p.startsWith("target/") ||
    p.startsWith("node_modules/") ||
    p.startsWith("build/swift-cache/") ||
    p === ".DS_Store";
  const pinned = ignored.filter((p) => !reproducible(p));
  if (pinned.length)
    blockers.push(
      "ignored evidence, produced artifacts or prepared environment requires preservation before retirement",
    );
  for (const name of [
    "artifacts",
    "research",
    "eval/.venv-osworld",
    "eval/vendor",
  ]) {
    const p = resolve(path, name);
    if (existsSync(p) && lstatSync(p).isSymbolicLink())
      blockers.push(`pinned evidence/environment link: ${name}`);
  }
  const plan = {
    version: 1,
    path,
    head: git(path, ["rev-parse", "HEAD"]).trim(),
    status,
    pinned,
    disposableFiles: ignored.filter(reproducible),
    blockers,
  };
  return {
    ...plan,
    digest: createHash("sha256").update(JSON.stringify(plan)).digest("hex"),
  };
}
export async function maintain(root: string, args: string[]) {
  for (let i = 0; i < args.length; i++) {
    if (["--worktree", "--retire", "--approved-sha256"].includes(args[i])) {
      if (!args[++i] || args[i].startsWith("--"))
        throw new Error("Missing maintenance argument");
    } else if (args[i] !== "--plan")
      throw new Error(`Unknown maintenance option ${args[i]}`);
  }
  if (args.includes("--worktree") && args.includes("--retire"))
    throw new Error("Choose preview or retirement");
  const index = args.indexOf("--worktree"),
    retire = args.indexOf("--retire");
  if (index >= 0 || retire >= 0) {
    const path = args[(retire >= 0 ? retire : index) + 1];
    if (!path) throw new Error("Missing worktree path");
    const plan = retirementPlan(root, path);
    if (retire < 0) {
      console.log(JSON.stringify(plan, null, 2));
      return;
    }
    if (plan.blockers.length)
      throw new Error(
        `Worktree retirement blocked: ${plan.blockers.join("; ")}`,
      );
    const approval = args.indexOf("--approved-sha256");
    if (approval < 0 || args[approval + 1] !== plan.digest)
      throw new Error("Retirement approval plan changed or missing");
    acquireVmLease("approved worktree retirement");
    if (vmInventory().some((r) => r.State === "running"))
      throw new Error("Stop VMs before retirement");
    const common = resolve(
      root,
      git(root, ["rev-parse", "--git-common-dir"]).trim(),
    );
    const script =
      "import fcntl,os,subprocess,sys\nf=os.fdopen(os.open(sys.argv[1],os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600),'r+')\ntry: fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)\nexcept BlockingIOError: raise SystemExit('Build owner active; retirement refused')\ncheck=subprocess.run([sys.argv[4], '--eval', sys.argv[5], sys.argv[2], sys.argv[3], sys.argv[6]],capture_output=True,text=True)\nif check.returncode: raise SystemExit(check.stderr)\nraise SystemExit(subprocess.run(['git','-C',sys.argv[2],'worktree','remove',sys.argv[3]]).returncode)";
    const child = Bun.spawnSync(
      [
        "python3",
        "-c",
        script,
        resolve(common, "mcu-build.lock"),
        root,
        plan.path,
        process.execPath,
        `import { retirementPlan } from ${JSON.stringify(import.meta.url)}; const p=retirementPlan(process.argv[1],process.argv[2]); if(p.blockers.length || p.digest!==process.argv[3]) throw new Error("Retirement changed while acquiring build lock");`,
        plan.digest,
      ],
      { stdout: "pipe", stderr: "pipe", timeout: 60000 },
    );
    if (child.exitCode !== 0) throw new Error(child.stderr.toString());
    console.log(
      JSON.stringify({
        outcome: "passed",
        retired: plan.path,
        approvedPlan: plan.digest,
      }),
    );
    return;
  }
  if (args.some((a) => a !== "--plan"))
    throw new Error(
      "usage: vm maintain --plan [--worktree <path>] | --retire <path> --approved-sha256 <digest>",
    );
  const overview = await storageOverview(root);
  console.log(
    JSON.stringify(
      {
        mode: "preview-only",
        ...overview,
        retirement: worktrees(root).map((p) => retirementPlan(root, p)),
      },
      null,
      2,
    ),
  );
}
