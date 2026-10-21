// Official runner invokes this inside the verified guest BEFORE fresh removes artifact binaries.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { fixtureCleanupSession } from "./rust-system-lifecycle-cleanup.js";

assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1");
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
);
const root = resolve(import.meta.dir, "..");
assert.equal(
  await realpath(root),
  resolve(await realpath(homedir()), "macos-computer-use"),
);
const destination = process.argv[2];
assert.match(
  destination ?? "",
  /^\/Volumes\/My Shared Files\/out\/[0-9T-]+Z\/lifecycle-pre-fresh\.json$/,
);
const cacheRoot = resolve(
  homedir(),
  "Library/Caches/macos-computer-use/lifecycle-pre-fresh",
);
let cache: string | undefined;
let error: unknown;
let ok = false;
try {
  await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
  const metadata = await lstat(cacheRoot);
  assert(
    metadata.isDirectory() &&
      metadata.uid === process.getuid?.() &&
      (metadata.mode & 0o077) === 0,
  );
  assert.equal(await realpath(cacheRoot), cacheRoot);
  cache = await mkdtemp(resolve(cacheRoot, "run-"));
  const cleanup = await fixtureCleanupSession(root, cache, "all");
  await cleanup.run("official-runner-before-fresh", "all");
  ok = true;
} catch (failure) {
  error = failure;
} finally {
  const cleanup = cache
    ? await readFile(resolve(cache, "fixture-cleanup.json"), "utf8")
        .then((value) => JSON.parse(value))
        .catch(() => null)
    : null;
  const report = {
    ok,
    phase: "before-artifact-deletion",
    root,
    cache,
    cleanup,
    error: error === undefined ? null : String(error),
  };
  // Preserve native candidate/signal evidence before allowing the runner's destructive fresh step.
  await writeFile(`${destination}.tmp`, JSON.stringify(report, null, 2), {
    mode: 0o600,
  });
  await rename(`${destination}.tmp`, destination);
  // The complete JSON is now in the exchange. Remove only this validated mkdtemp cache.
  if (cache) {
    assert.equal(dirname(cache), cacheRoot);
    assert(basename(cache).startsWith("run-"));
    assert.equal(await realpath(cache), cache);
    await rm(cache, { recursive: true, force: true });
  }
}
if (!ok)
  throw (
    error ??
    new Error("fixture cleanup did not succeed; artifacts must be preserved")
  );
