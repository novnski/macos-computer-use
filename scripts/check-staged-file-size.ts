import { spawnSync } from "node:child_process";
import { basename, extname } from "node:path";

const TOKEN_LIMIT = 5_000;
const BYTE_LIMIT = TOKEN_LIMIT * 4;

const lockfiles = new Set([
  "Cargo.lock",
  "Gemfile.lock",
  "Package.resolved",
  "Pipfile.lock",
  "Podfile.lock",
  "bun.lock",
  "bun.lockb",
  "composer.lock",
  "go.sum",
  "package-lock.json",
  "pnpm-lock.yaml",
  "poetry.lock",
  "uv.lock",
  "yarn.lock",
]);

const generatedPaths = [
  /(^|\/)(?:generated|__generated__|codegen)(\/|$)/,
  /\.(?:gen|generated)\.[^/]+$/,
  /^docs\/research-map\/(?:FEATURES\.md|features\.json|provenance\.json|source-files\.tsv|native-[^/]+\.tsv)$/,
];

function git(root: string, args: string[]) {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "buffer",
    env: process.env,
  });
  if (result.status !== 0) {
    const error = result.stderr.toString("utf8").trim();
    throw new Error(`git ${args.join(" ")} failed${error ? `: ${error}` : ""}`);
  }
  return result.stdout;
}

function repositoryRoot() {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    env: process.env,
  });
  if (result.status !== 0) {
    throw new Error("not inside a Git worktree");
  }
  return result.stdout.trim();
}

function ignoredAuthorship(path: string) {
  if (lockfiles.has(basename(path))) return "dependency lockfile";
  if (generatedPaths.some((pattern) => pattern.test(path))) {
    return "generated/codegen output";
  }
  return undefined;
}

function stagedMode(root: string, path: string) {
  const row = git(root, ["ls-files", "--stage", "-z", "--", path])
    .toString("utf8")
    .split("\0", 1)[0];
  return row?.split(" ", 1)[0] ?? "";
}

function stagedBytes(root: string, path: string) {
  const raw = git(root, ["cat-file", "-s", `:${path}`])
    .toString("utf8")
    .trim();
  const bytes = Number(raw);
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new Error(`invalid staged size for ${path}: ${raw}`);
  }
  return bytes;
}

function stagedBinary(root: string, path: string) {
  const numstat = git(root, [
    "diff",
    "--cached",
    "--numstat",
    "-z",
    "--",
    path,
  ]);
  return numstat.subarray(0, 4).toString("utf8") === "-\t-\t";
}

function tokenCount(bytes: number) {
  const tokens = bytes / 4;
  return Number.isInteger(tokens) ? tokens.toFixed(0) : tokens.toFixed(2);
}

function splitAdvice(path: string) {
  const extension = extname(path).toLowerCase();
  if (
    [".test.ts", ".spec.ts"].some((suffix) => path.endsWith(suffix)) ||
    path.startsWith("e2e/")
  ) {
    return "Split scenarios by behavior into focused E2E files/suites, preserving shared fixture helpers and one repeatable artifact per suite.";
  }
  if ([".ts", ".tsx", ".js", ".jsx"].includes(extension)) {
    return "Extract cohesive types, helpers, and feature handlers into named modules; keep the original file as a small entry point that imports/re-exports them.";
  }
  if (extension === ".swift") {
    return "Move each cohesive type or extension into its own Swift file; keep shared internal types in a narrowly named support file.";
  }
  if (extension === ".md") {
    return "Split major sections into topic-focused Markdown files and replace the original body with a short linked index/overview.";
  }
  return "Split the file along cohesive feature/data boundaries; leave a small index or entry file that composes the new files without duplicating content.";
}

try {
  const root = repositoryRoot();
  const paths = git(root, [
    "diff",
    "--cached",
    "--name-only",
    "--diff-filter=ACMR",
    "-z",
  ])
    .toString("utf8")
    .split("\0")
    .filter(Boolean);

  const oversized: { path: string; bytes: number }[] = [];
  for (const path of paths) {
    if (ignoredAuthorship(path)) continue;
    if (stagedMode(root, path) === "160000") continue;
    const bytes = stagedBytes(root, path);
    if (bytes <= BYTE_LIMIT || stagedBinary(root, path)) continue;
    oversized.push({ path, bytes });
  }

  if (oversized.length > 0) {
    console.error(
      `\nCommit blocked: ${oversized.length} staged authored file${oversized.length === 1 ? " is" : "s are"} over ${TOKEN_LIMIT.toLocaleString("en-US")} tokens (${BYTE_LIMIT.toLocaleString("en-US")} bytes at bytes/4).\n`,
    );
    for (const file of oversized) {
      console.error(
        `- ${file.path}: ${file.bytes.toLocaleString("en-US")} bytes = ${tokenCount(file.bytes)} tokens`,
      );
      console.error(`  Split it: ${splitAdvice(file.path)}`);
    }
    console.error(
      [
        "",
        "How to fix the commit:",
        "1. Unstage the oversized file: git restore --staged -- <file>",
        "2. Split it using the guidance above; do not duplicate the same implementation across files.",
        "3. Stage every new module plus the smaller original file.",
        "4. Review the staged result with: git diff --cached --stat && git diff --cached",
        "5. Commit again; the hook checks the staged blobs only, so unstaged work is not measured.",
        "",
        "Generated outputs and lockfiles must use the explicit exclusions in scripts/check-staged-file-size.ts; do not bypass the limit by renaming authored files.",
        "",
      ].join("\n"),
    );
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`pre-commit staged-size check failed: ${String(error)}`);
  process.exitCode = 2;
}
