// Development-only upgrade inputs for the distribution suites. The ordinary build prepares them
// after the candidate; they stay in dist/ and are never copied into the product app.
//
// Failure inventory (written before implementation):
// - The ordinary build leaves them out, so rust-distribution, rust-distribution-upgrade and
//   rust-distribution-package always fail in a full VM run.
// - A stale predecessor is reused silently: another commit, a dirty source, another signer, or a
//   damaged or half-written bundle.
// - The predecessor has the candidate's build ID, so the "upgrade" re-signs identical source.
// - The signed incomplete bundle lacks more than its one file or has an invalid signature, so its
//   refusal could come from the signature check instead of the package inventory.
// - Building the predecessor changes this checkout's source or leaves its worktree registered.
// - Nothing binds a VM session to the predecessor bytes it actually ran.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  copyFile,
  cp,
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
} from "node:fs/promises";
import { resolve } from "node:path";
import {
  predecessorPackageProblems,
  rustBuildManifest,
  verifyNativeProducts,
} from "./product-entrypoints.js";

export const upgradeApps = [
  "dist/rust-previous.app",
  "dist/rust-signed-incomplete.app",
] as const;
const [previousPath, incompletePath] = upgradeApps;
const helper = "Contents/Helpers/macOS Computer Use Scripts.app";
const removed = "Contents/Resources/mcp/skills/macos-computer-use/SKILL.md";
const emptyDiff = createHash("sha256").update("").digest("hex");
type Source = { commit?: string; diff?: string; dirty?: boolean };
type Identity = { worker: string; helper: string };

const sha256 = (bytes: Buffer | string) =>
  createHash("sha256").update(bytes).digest("hex");
function codesign(args: string[]) {
  const result = spawnSync("codesign", args, { encoding: "utf8" });
  return {
    ok: result.status === 0,
    // Display output goes to stderr, the requirement listing to stdout.
    text: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}
function requirement(app: string) {
  const line = codesign(["-d", "-r-", app])
    .text.split("\n")
    .find((row) => row.startsWith("designated =>"));
  assert.ok(line, `No designated requirement for ${app}`);
  return line;
}
/** The worker and Scripts requirements that `mcu install` compares to keep privacy grants. */
function identity(app: string): Identity {
  return {
    worker: requirement(app),
    helper: requirement(resolve(app, helper)),
  };
}
const sameIdentity = (left: Identity, right: Identity) =>
  left.worker === right.worker && left.helper === right.helper;
const verifies = (app: string) =>
  codesign(["--verify", "--deep", "--strict", app]).ok;
function cdhash(app: string) {
  const value = codesign(["-dvvv", app]).text.match(/^CDHash=([0-9a-f]+)$/m);
  assert.ok(value, `No CDHash for ${app}`);
  return value[1] as string;
}
/**
 * The predecessor builds under this checkout's Cargo guard, which decides admission and caching,
 * not what the product contains. A guard that differs from the predecessor's is the only change
 * allowed in the predecessor's checkout, and it marks that build dirty.
 */
function guardDiffers(root: string, commit: string) {
  const pinned = spawnSync("git", ["show", `${commit}:scripts/cargo.py`], {
    cwd: root,
  });
  return (
    pinned.status !== 0 ||
    sha256(pinned.stdout) !==
      sha256(readFileSync(resolve(root, "scripts/cargo.py")))
  );
}
function source(app: string) {
  return (rustBuildManifest(app) as { source?: Source }).source ?? {};
}
async function manifestDigest(app: string) {
  return sha256(
    await readFile(resolve(app, "Contents/Resources/rust-build-manifest.json")),
  );
}
const incompleteProblems = [`missing skill ${removed}`];

/** Every reason the inputs already in dist/ cannot be reused. Empty means reuse them. */
async function staleness(root: string, commit: string, expected: Identity) {
  const previous = resolve(root, previousPath);
  const incomplete = resolve(root, incompletePath);
  if (!existsSync(previous) || !existsSync(incomplete)) return ["absent"];
  const problems: string[] = [];
  try {
    const built = source(previous);
    if (built.commit !== commit) problems.push(`built from ${built.commit}`);
    if (built.dirty !== guardDiffers(root, commit))
      problems.push("built from a modified checkout");
    for (const [name, app] of [
      ["previous", previous],
      ["incomplete", incomplete],
    ] as const) {
      if (!verifies(app)) problems.push(`${name} signature is invalid`);
      else if (!sameIdentity(identity(app), expected))
        problems.push(`${name} has another designated requirement`);
    }
    if (
      predecessorPackageProblems(
        previous,
        rustBuildManifest(previous).resources,
      ).length
    )
      problems.push("previous package is incomplete");
    if (
      JSON.stringify(
        predecessorPackageProblems(
          incomplete,
          rustBuildManifest(incomplete).resources,
        ),
      ) !== JSON.stringify(incompleteProblems)
    )
      problems.push(`incomplete bundle must lack only ${removed}`);
    if ((await manifestDigest(previous)) !== (await manifestDigest(incomplete)))
      problems.push("incomplete bundle comes from another build");
  } catch (error) {
    problems.push(String(error));
  }
  return problems;
}

function signingIdentity() {
  const identities = execFileSync(
    "security",
    ["find-identity", "-v", "-p", "codesigning"],
    { encoding: "utf8" },
  );
  const suitable = [
    ...identities.matchAll(
      /\b([A-F0-9]{40}) "(?:Apple Development|Developer ID Application):[^"\n]+"/g,
    ),
  ].map((match) => match[1] as string);
  const chosen =
    process.env.MACOS_COMPUTER_USE_SIGNING_IDENTITY ??
    (suitable.length === 1 ? suitable[0] : undefined);
  assert.ok(chosen, "Select MACOS_COMPUTER_USE_SIGNING_IDENTITY");
  return chosen;
}

async function build(root: string, commit: string) {
  const git = (...command: string[]) =>
    execFileSync("git", command, { cwd: root, encoding: "utf8" }).trim();
  const checkout = resolve(root, `build/previous-source-${process.pid}`);
  const previous = resolve(root, previousPath);
  const incomplete = resolve(root, incompletePath);
  await mkdir(resolve(root, "build"), { recursive: true });
  await mkdir(resolve(root, "dist"), { recursive: true });
  // Neither input may survive a failed rebuild and look reusable.
  await rm(incomplete, { recursive: true, force: true });
  await rm(previous, { recursive: true, force: true });
  git("worktree", "add", "--detach", checkout, commit);
  try {
    await symlink(
      resolve(root, "node_modules"),
      resolve(checkout, "node_modules"),
    );
    if (guardDiffers(root, commit))
      await copyFile(
        resolve(root, "scripts/cargo.py"),
        resolve(checkout, "scripts/cargo.py"),
      );
    const log = resolve(root, "build/rust-previous-build.log");
    const child = spawnSync(
      process.execPath,
      [
        resolve(checkout, "scripts/build-rust-app.ts"),
        "--source-checkout",
        checkout,
        "--out",
        previous,
      ],
      { cwd: checkout, encoding: "utf8", maxBuffer: 64 * 2 ** 20 },
    );
    await Bun.write(log, `${child.stdout ?? ""}${child.stderr ?? ""}`);
    assert.equal(
      child.status,
      0,
      `Predecessor build of ${commit} failed; see ${log}`,
    );
  } finally {
    git("worktree", "remove", "--force", checkout);
  }
  const staged = `${incomplete}.${process.pid}.partial`;
  await rm(staged, { recursive: true, force: true });
  await cp(previous, staged, { recursive: true, verbatimSymlinks: true });
  await rm(resolve(staged, removed));
  execFileSync("codesign", [
    "--force",
    "--options",
    "runtime",
    "--timestamp=none",
    "--identifier",
    "dev.novnski.macos-computer-use.worker",
    "--sign",
    signingIdentity(),
    staged,
  ]);
  await rename(staged, incomplete);
}

type Selection = {
  commit: string;
  selectedBy: "tag" | "merge-base" | "first-parent" | "argument";
  ref: string;
};
/**
 * The predecessor stands in for the previous release: the newest release tag behind HEAD, else
 * the merge-base with main, where this branch left it. On main itself that is HEAD, so the
 * previous main build (HEAD's first parent) is used. The receipt records which rule chose it.
 */
function selectPredecessor(root: string, ref?: string): Selection {
  const git = (...args: string[]) =>
    spawnSync("git", args, { cwd: root, encoding: "utf8" });
  const commitOf = (name: string) => {
    const result = git("rev-parse", "--verify", "-q", `${name}^{commit}`);
    return result.status === 0 ? result.stdout.trim() : undefined;
  };
  if (ref) {
    const commit = commitOf(ref);
    assert.ok(commit, `Unknown predecessor ref ${ref}`);
    return { commit, selectedBy: "argument", ref };
  }
  const head = commitOf("HEAD");
  assert.ok(head, "No HEAD commit");
  for (const tag of git("tag", "--merged", "HEAD", "--sort=-creatordate")
    .stdout.split("\n")
    .filter((name) => /^v?\d+(\.\d+)+/.test(name))) {
    const commit = commitOf(tag);
    if (commit && commit !== head)
      return { commit, selectedBy: "tag", ref: tag };
  }
  const main = ["origin/main", "main"].find((name) => commitOf(name));
  assert.ok(main, "No main branch to upgrade from; fetch origin");
  const base = git("merge-base", "HEAD", main).stdout.trim();
  if (base && base !== head)
    return { commit: base, selectedBy: "merge-base", ref: main };
  const parent = commitOf("HEAD^1");
  assert.ok(parent, "HEAD has no parent to upgrade from");
  return { commit: parent, selectedBy: "first-parent", ref: "HEAD^1" };
}

export type UpgradeInputs =
  | ({ prepared: false; skipped: string } & Selection)
  | ({
      prepared: true;
      guardCopied: boolean;
      reused: boolean;
      stale: string[];
      buildMs: number;
      candidateBuildId: string;
      previous: {
        path: string;
        buildId: string;
        cdhash: string;
        manifestSha256: string;
        designatedRequirement: Identity;
      };
      incomplete: {
        path: string;
        removed: string;
        cdhash: string;
        packageProblems: string[];
      };
    } & Selection);

/**
 * Ensures dist/ holds a predecessor app built from the selected commit (or an explicit ref) and a
 * validly signed copy that lost one file, both under the candidate's designated requirements.
 * Reuses verified existing inputs; otherwise rebuilds both. Returns the provenance receipt.
 */
export async function prepareUpgradeInputs(
  root: string,
  ref?: string,
): Promise<UpgradeInputs> {
  const started = Date.now();
  const selection = selectPredecessor(root, ref);
  const { commit } = selection;
  const candidate = resolve(root, "build/macOS Computer Use Worker.app");
  const manifest = rustBuildManifest(candidate);
  verifyNativeProducts(manifest);
  const candidateBuildId = manifest.buildId;
  const built = source(candidate);
  const remove = async (skipped: string) => {
    for (const path of upgradeApps)
      await rm(resolve(root, path), { recursive: true, force: true });
    return { prepared: false as const, skipped, ...selection };
  };
  // An unmodified checkout of an explicit predecessor has nothing to upgrade from.
  if (built.commit === commit && built.diff === emptyDiff)
    return remove("candidate-is-predecessor");
  // `mcu install` refuses ad-hoc code, so an ad-hoc candidate cannot take part in an upgrade.
  const signature = codesign(["-dv", "--verbose=3", candidate]);
  if (signature.ok && /^Signature=adhoc$/m.test(signature.text))
    return remove("adhoc-candidate");
  const expected = identity(candidate);
  if (expected.worker.includes("cdhash")) return remove("adhoc-candidate");
  const stale = await staleness(root, commit, expected);
  if (stale.length) await build(root, commit);
  const previous = resolve(root, previousPath);
  const incomplete = resolve(root, incompletePath);
  const previousBuildId = rustBuildManifest(previous).buildId;
  // Same rule as the upgrade suite: identical source re-signed proves no upgrade.
  if (previousBuildId === candidateBuildId) return remove("same-build-id");
  // Reused inputs were just verified; rebuilt ones must pass the same checks.
  const after = stale.length ? await staleness(root, commit, expected) : [];
  assert.deepEqual(after, [], `Upgrade inputs are not usable: ${after}`);
  return {
    prepared: true,
    ...selection,
    guardCopied: guardDiffers(root, commit),
    reused: stale.length === 0,
    stale,
    buildMs: Date.now() - started,
    candidateBuildId,
    previous: {
      path: previousPath,
      buildId: previousBuildId,
      cdhash: cdhash(previous),
      manifestSha256: await manifestDigest(previous),
      designatedRequirement: identity(previous),
    },
    incomplete: {
      path: incompletePath,
      removed,
      cdhash: cdhash(incomplete),
      packageProblems: incompleteProblems,
    },
  };
}
