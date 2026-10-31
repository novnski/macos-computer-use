// Evidence model and source-only staging. Importing this module cannot launch a product app.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { promisify } from "node:util";

export const protocol = {
  version: 1,
  rounds: 2,
  measuredStartsPerRound: 20,
  warmups: 3,
  measuredGatewayCallsPerRound: 40,
  idleWindows: 3,
  idleWindowMs: 5000,
  settleMs: 5000,
  startupP95Ms: 50,
  gatewayP95Ms: 2,
  telemetryP95Micros: 250,
  incrementalBuildMs: 10000,
  sharedApps: 1,
  mcpProcessesPerClient: 1,
} as const;
export type Role = "baseline" | "candidate";
export type Gate = {
  name: string;
  status: "passed" | "failed" | "blocked";
  requirement: string;
  actual?: unknown;
  detail?: string;
};
export type Digest = { sha256: string; bytes: number };
export type Command = {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
};
export type Span = {
  schemaVersion: number;
  component: string;
  event: string;
  pid: number;
  processInstanceId?: string;
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  droppedTotal?: number;
  fields?: { operation?: string; durationMs?: number; outcome?: string };
};
export type Usage = {
  pid: number;
  executable: string;
  processStart: string;
  residentBytes: number;
  footprintBytes: number;
  lifetimeMaxFootprintBytes: number;
  packageIdleWakeups: number;
  interruptWakeups: number;
  userTimeNs: number;
  systemTimeNs: number;
};
export type Idle = {
  role: Role;
  round: number;
  index: number;
  wallMs: number;
  cpuPercent: number;
  packageWakeupsPerSecond: number;
  interruptWakeupsPerSecond: number;
  footprintBytes: number;
  processes: { before: Usage; after: Usage }[];
};
export type RuntimeSample = {
  role: Role;
  round: number;
  index: number;
  kind: "initialize" | "gateway";
  ok: boolean;
  wallMs: number;
  traceId?: string;
  upstreamMs?: number;
  proxyMs?: number;
  overheadMs?: number;
  error?: string;
};
export type SourceFile = { path: string; sha256: string; bytes: number };
export type Prepared = {
  version: 1;
  createdAt: string;
  candidateSha256: string;
  candidateSourceCommit: string;
  sourceTree: string;
  sourceFiles: SourceFile[];
  gpui?: { version: string; checksum: string; sourceFiles: SourceFile[] };
  telemetryProbe?: {
    file: string;
    sha256: string;
    declaredSourceCommit: string;
    sharedSourcesMatch: boolean;
  };
  baselineManifestSha256: string;
  producerSha256: string;
};
export const run = promisify(execFile);
export async function command(
  file: string,
  args: string[],
  options: {
    env?: Record<string, string>;
    cwd?: string;
    timeout?: number;
    maxBuffer?: number;
  } = {},
) {
  const result = await run(file, args, {
    encoding: "utf8",
    timeout: options.timeout ?? 10000,
    maxBuffer: options.maxBuffer ?? 4 * 1024 * 1024,
    ...options,
  });
  return { stdout: result.stdout, stderr: result.stderr };
}
export async function digest(path: string): Promise<Digest> {
  const bytes = await readFile(path);
  return {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
  };
}
export function hash(bytes: string | Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}
export async function json(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}
export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
export function stats(values: number[]) {
  assert.ok(values.length > 0);
  assert.ok(values.every((v) => Number.isFinite(v) && v >= 0));
  const sorted = [...values].sort((a, b) => a - b);
  return {
    n: sorted.length,
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    max: sorted.at(-1) as number,
  };
}
export function cleanEnvironment(): Record<string, string> {
  return Object.fromEntries(
    ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL"].flatMap((key) =>
      process.env[key] === undefined ? [] : [[key, process.env[key] as string]],
    ),
  );
}
export async function vmIdentity() {
  assert.equal(process.platform, "darwin");
  assert.equal(
    process.env.MACOS_COMPUTER_USE_E2E_VM,
    "1",
    "VM-only performance gate",
  );
  const sys = async (name: string) =>
    (await command("/usr/sbin/sysctl", ["-n", name])).stdout.trim();
  assert.equal(
    await sys("kern.hv_vmm_present"),
    "1",
    "Physical-host execution is forbidden",
  );
  return {
    bootSessionUuid: (await sys("kern.bootsessionuuid")).toLowerCase(),
    boot: await sys("kern.boottime"),
    os: (await command("/usr/bin/sw_vers", ["-productVersion"])).stdout.trim(),
    build: (await command("/usr/bin/sw_vers", ["-buildVersion"])).stdout.trim(),
    architecture: process.arch,
    logicalCpus: await sys("hw.ncpu"),
    memoryBytes: await sys("hw.memsize"),
  };
}
export async function verifyCandidate(app: string) {
  await command("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  const displayed = await command("/usr/bin/codesign", ["-d", "-r-", app]);
  const requirement = displayed.stdout + displayed.stderr;
  assert.ok(
    requirement.includes("designated =>") && !requirement.includes("cdhash"),
    "Candidate must retain certificate privacy identity",
  );
  const manifest = object(
    JSON.parse(
      await readFile(
        resolve(app, "Contents/Resources/rust-build-manifest.json"),
        "utf8",
      ),
    ),
  );
  assert.equal(manifest.runtime, "rust");
  assert.equal(
    object(manifest.source).dirty,
    false,
    "Candidate source must be committed",
  );
  const products = manifest.products as {
    path: string;
    sha256?: string;
    sealedByBundle?: boolean;
  }[];
  assert.ok(Array.isArray(products));
  for (const product of products) {
    assert.ok(
      !isAbsolute(product.path) && !product.path.split("/").includes(".."),
    );
    if (product.sha256)
      assert.equal(
        (await digest(resolve(app, product.path))).sha256,
        product.sha256,
      );
    else assert.equal(product.sealedByBundle, true);
  }
  for (const name of [
    "mcu",
    "mcu-server",
    "mcu-gateway",
    "macos-computer-use-worker",
  ]) {
    assert.ok(products.some((p) => p.path === `Contents/MacOS/${name}`));
  }
  return {
    manifest,
    main: await digest(
      resolve(app, "Contents/MacOS/macos-computer-use-worker"),
    ),
    requirement,
  };
}
export async function verifyBaseline(root: string) {
  const manifestPath = resolve(root, "baseline-manifest.json");
  const manifest = object(JSON.parse(await readFile(manifestPath, "utf8")));
  assert.equal(manifest.kind, "frozen-pre-cutover-baseline");
  assert.ok(Array.isArray(manifest.files));
  for (const entry of manifest.files as {
    path: string;
    kind: string;
    sha256?: string;
    bytes?: number;
    target?: string;
    mode?: number;
  }[]) {
    assert.ok(!isAbsolute(entry.path) && !entry.path.split("/").includes(".."));
    const path = resolve(root, entry.path);
    if (entry.kind === "file") {
      assert.deepEqual(await digest(path), {
        sha256: entry.sha256,
        bytes: entry.bytes,
      });
      if (entry.mode !== undefined)
        assert.equal((await stat(path)).mode & 0o777, entry.mode);
    } else if (entry.kind === "symlink") {
      assert.equal(await readlink(path), entry.target);
      assert.ok(
        (await realpath(path)).startsWith(`${await realpath(root)}/`),
        "Frozen dependency symlink escapes its root",
      );
    } else assert.fail(`Unknown frozen entry kind ${entry.kind}`);
  }
  const app = resolve(root, "build/macOS Computer Use Worker.app");
  await command("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  return { manifest, manifestDigest: await digest(manifestPath), app };
}
export async function prepare(root: string, argv: string[]) {
  const option = (key: string) => {
    const index = argv.indexOf(key);
    return index < 0 ? undefined : argv[index + 1];
  };
  const app = option("--candidate-app"),
    baseline = option("--baseline-root"),
    output = option("--out");
  assert.ok(
    app && baseline && output,
    "--prepare requires --candidate-app, --baseline-root and --out",
  );
  assert.ok(
    !resolve(output).startsWith(`${await realpath(app)}/`) &&
      resolve(output) !== (await realpath(app)),
    "Provenance output must not modify the signed app",
  );
  assert.ok(
    !resolve(output).startsWith(`${await realpath(baseline)}/`) &&
      resolve(output) !== (await realpath(baseline)),
    "Provenance output must not modify frozen baseline bytes",
  );
  const verified = await verifyCandidate(resolve(app));
  const commit = String(object(verified.manifest.source).commit);
  assert.match(commit, /^[a-f0-9]{40}$/);
  const git = async (args: string[]) =>
    (await command("git", args, { cwd: root })).stdout;
  const tree = (await git(["rev-parse", `${commit}^{tree}`])).trim();
  const sourceFiles: SourceFile[] = [];
  const paths = (
    await git([
      "ls-tree",
      "-r",
      "--name-only",
      commit,
      "--",
      "crates/mcu-app/src",
      "crates/mcu-telemetry",
      "crates/mcu-protocol",
      "Cargo.lock",
      "Cargo.toml",
      "rust-toolchain.toml",
    ])
  )
    .trim()
    .split("\n")
    .filter(
      (path) =>
        path.endsWith(".rs") || path.endsWith(".toml") || path === "Cargo.lock",
    );
  for (const path of paths) {
    const bytes = await git(["show", `${commit}:${path}`]);
    const target = resolve(output, "source", path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes);
    sourceFiles.push({
      path: `source/${path}`,
      sha256: hash(bytes),
      bytes: Buffer.byteLength(bytes),
    });
  }
  const prepared: Prepared = {
    version: 1,
    createdAt: new Date().toISOString(),
    candidateSha256: verified.main.sha256,
    candidateSourceCommit: commit,
    sourceTree: tree,
    sourceFiles,
    baselineManifestSha256: (
      await digest(resolve(baseline, "baseline-manifest.json"))
    ).sha256,
    producerSha256: (await digest(import.meta.path)).sha256,
  };
  const lock = await git(["show", `${commit}:Cargo.lock`]);
  const gpui = lock.match(
    /\[\[package\]\]\nname = "gpui"\nversion = "([^"]+)"\nsource = "[^"]+"\nchecksum = "([^"]+)"/,
  );
  if (gpui) {
    const registry = resolve(
      process.env.CARGO_HOME ?? resolve(homedir(), ".cargo"),
      "registry/src",
    );
    for (const index of await readdir(registry).catch(() => [])) {
      const directory = resolve(registry, index, `gpui-${gpui[1]}`);
      let checksums: Record<string, unknown>;
      try {
        checksums = object(
          JSON.parse(
            await readFile(resolve(directory, ".cargo-checksum.json"), "utf8"),
          ),
        );
      } catch {
        continue;
      }
      assert.equal(checksums.package, gpui[2]);
      const files: SourceFile[] = [];
      for (const path of [
        "src/platform/mac/platform.rs",
        "src/platform/mac/window.rs",
        "src/platform/mac/display_link.rs",
      ]) {
        const bytes = await readFile(resolve(directory, path));
        assert.equal(hash(bytes), object(checksums.files)[path]);
        const target = `gpui/${path}`;
        await mkdir(dirname(resolve(output, target)), { recursive: true });
        await writeFile(resolve(output, target), bytes);
        files.push({ path: target, sha256: hash(bytes), bytes: bytes.length });
      }
      prepared.gpui = {
        version: gpui[1],
        checksum: gpui[2],
        sourceFiles: files,
      };
      break;
    }
  }
  const probe = option("--telemetry-probe"),
    probeCommit = option("--probe-source-commit");
  if (probe) {
    assert.ok(
      probeCommit && /^[a-f0-9]{7,40}$/.test(probeCommit),
      "Probe source commit is an explicit builder attestation, never inferred from mtime",
    );
    const expanded = (await git(["rev-parse", probeCommit])).trim();
    let same = true;
    for (const file of sourceFiles.filter(
      (file) =>
        file.path.startsWith("source/crates/mcu-telemetry/") ||
        file.path.startsWith("source/crates/mcu-protocol/"),
    )) {
      const path = file.path.slice(7);
      try {
        same &&=
          hash(await git(["show", `${expanded}:${path}`])) === file.sha256;
      } catch {
        same = false;
      }
    }
    const dependencies = new Set([
      "mcu-telemetry",
      "mcu-protocol",
      "libc",
      "serde",
      "serde_core",
      "serde_derive",
      "serde_json",
      "thiserror",
      "thiserror-impl",
      "uuid",
      "getrandom",
      "cfg-if",
      "memchr",
      "itoa",
      "zmij",
    ]);
    const relevant = (text: string) =>
      text
        .split("[[package]]")
        .filter((block) =>
          dependencies.has(block.match(/\nname = "([^"]+)"/)?.[1] ?? ""),
        )
        .map((block) => block.trim())
        .sort();
    same &&=
      JSON.stringify(relevant(lock)) ===
      JSON.stringify(relevant(await git(["show", `${expanded}:Cargo.lock`])));
    const release = (text: string) =>
      text.match(/\[profile\.release\]([\s\S]*?)(?=\n\[|$)/)?.[0];
    same &&=
      release(await git(["show", `${commit}:Cargo.toml`])) ===
      release(await git(["show", `${expanded}:Cargo.toml`]));
    same &&=
      (await git(["show", `${commit}:rust-toolchain.toml`])) ===
      (await git(["show", `${expanded}:rust-toolchain.toml`]));
    const target = resolve(output, "telemetry-probe");
    await mkdir(output, { recursive: true });
    await writeFile(target, await readFile(probe), { mode: 0o755 });
    prepared.telemetryProbe = {
      file: "telemetry-probe",
      sha256: (await digest(target)).sha256,
      declaredSourceCommit: expanded,
      sharedSourcesMatch: same,
    };
  }
  await json(resolve(output, "provenance.json"), prepared);
  return prepared;
}
export async function verifyPrepared(
  directory: string,
  app: string,
  baselineManifestSha256?: string,
) {
  const proof = JSON.parse(
    await readFile(resolve(directory, "provenance.json"), "utf8"),
  ) as Prepared;
  assert.equal(proof.version, 1);
  const appManifest = object(
    JSON.parse(
      await readFile(
        resolve(app, "Contents/Resources/rust-build-manifest.json"),
        "utf8",
      ),
    ),
  );
  assert.equal(proof.candidateSourceCommit, object(appManifest.source).commit);
  assert.equal(
    proof.candidateSha256,
    (await digest(resolve(app, "Contents/MacOS/macos-computer-use-worker")))
      .sha256,
  );
  if (baselineManifestSha256)
    assert.equal(proof.baselineManifestSha256, baselineManifestSha256);
  for (const file of [
    ...proof.sourceFiles,
    ...(proof.gpui?.sourceFiles ?? []),
  ]) {
    assert.ok(!isAbsolute(file.path) && !file.path.split("/").includes(".."));
    assert.deepEqual(await digest(resolve(directory, file.path)), {
      sha256: file.sha256,
      bytes: file.bytes,
    });
  }
  if (proof.telemetryProbe)
    assert.equal(
      (await digest(resolve(directory, proof.telemetryProbe.file))).sha256,
      proof.telemetryProbe.sha256,
    );
  return proof;
}
