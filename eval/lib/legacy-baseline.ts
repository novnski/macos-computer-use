// Deliberate legacy comparison path. This never supplies a fallback for a Rust run.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { verifyFrozenBaseline } from "../../scripts/frozen-legacy-baseline.js";
import type { Build } from "./product.js";
import type { Exec } from "./vm.js";

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
export function legacySshCommand(root: string) {
  const baseline = `${root}/legacy`;
  return `env MACOS_COMPUTER_USE_TOOL_PROFILE=core MACOS_COMPUTER_USE_E2E_VM=1 MACOS_COMPUTER_USE_E2E_RUNTIME=legacy-baseline MACOS_COMPUTER_USE_WORKER_MODE=daemon MACOS_COMPUTER_USE_SOCKET_PATH=${quote(`${root}/legacy-worker.sock`)} MACOS_COMPUTER_USE_APP_PATH=${quote(`${baseline}/build/macOS Computer Use Worker.app`)} node ${quote(`${baseline}/dist/server.js`)}`;
}
export async function verifyLegacyGuest(
  root: string,
  expected: Build,
  ssh: (command: string, timeoutMs?: number) => Promise<Exec>,
) {
  const result = await ssh(
    `node ${quote(`${root}/verify-frozen-baseline.mjs`)} ${quote(`${root}/legacy`)}`,
    120000,
  );
  assert.equal(
    result.code,
    0,
    `Legacy guest verification failed: ${result.stderr.slice(-2000)}`,
  );
  const identity = JSON.parse(result.stdout);
  assert.equal(identity.manifestSha256, expected.manifestSha256);
  assert.equal(identity.mainSha256, expected.workerBuildId);
  assert.equal(identity.sourceCommit, expected.commit);
  assert.match(identity.node?.version ?? "", /^v2[2-5]\./);
  assert.match(identity.node?.sha256 ?? "", /^[0-9a-f]{64}$/);
  if (expected.guestNode)
    assert.deepEqual(
      identity.node,
      expected.guestNode,
      "Guest Node changed during this comparison",
    );
  else expected.guestNode = identity.node;
}
export async function stageLegacyBaseline(
  checkout: string,
  root: string,
  build: Build,
  ssh: (command: string, timeoutMs?: number) => Promise<Exec>,
  rsync: (from: string, to: string) => Promise<void>,
) {
  assert.equal(build.runtime, "legacy-baseline");
  assert.ok(build.baselineRoot);
  const baseline = await verifyFrozenBaseline(build.baselineRoot);
  assert.equal(baseline.manifestDigest.sha256, build.manifestSha256);
  const ready = await ssh(
    `mkdir -p ${quote(`${root}/legacy`)} && node -e 'if (!/^v2[2-5]\\./.test(process.version)) process.exit(1)'`,
  );
  assert.equal(
    ready.code,
    0,
    "Guest Node22-25 is required for the frozen baseline",
  );
  await rsync(`${baseline.root}/`, `${root}/legacy/`);
  const directory = await mkdtemp(resolve(tmpdir(), "mcu-legacy-verifier-"));
  try {
    const source = await readFile(
      resolve(checkout, "scripts/frozen-legacy-baseline.ts"),
      "utf8",
    );
    const code = new Bun.Transpiler({
      loader: "ts",
      target: "node",
    }).transformSync(source);
    const helper = resolve(directory, "verify-frozen-baseline.mjs");
    await writeFile(
      helper,
      `${code}\nconst checked = await verifyFrozenBaseline(process.argv[2]); console.log(JSON.stringify({manifestSha256:checked.manifestDigest.sha256,mainSha256:checked.main.sha256,sourceCommit:checked.manifest.sourceCommit,node:{path:process.execPath,version:process.version,sha256:(await fileDigest(process.execPath)).sha256}}));\n`,
    );
    await rsync(helper, `${root}/verify-frozen-baseline.mjs`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  await verifyLegacyGuest(root, build, ssh);
  await verifyFrozenBaseline(build.baselineRoot);
}
