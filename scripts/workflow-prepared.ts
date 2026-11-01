import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  lstat,
  readdir,
  readFile,
  readlink,
  realpath,
  writeFile,
} from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import type { sourceIdentity } from "./workflow-plan.js";
import { captureBuildProvenance } from "./workflow-provenance.js";

type Source = ReturnType<typeof sourceIdentity>;
type Provenance = Awaited<ReturnType<typeof captureBuildProvenance>>;
export type WorkflowStep = {
  name: string;
  exit: number;
  ms: number;
  log: string;
};
const checks = [
  "check",
  "rust-check",
  "eval-check",
  "build",
  "catalog-check",
] as const;
type Preparation = {
  version: 2;
  checkout: string;
  sourceDigest: string;
  buildDigest: string;
  dependenciesDigest: string;
  toolsDigest: string;
  checks: (WorkflowStep & { sha256: string })[];
};

const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function fileHash(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function dependenciesDigest(root: string) {
  const hash = createHash("sha256");
  async function dependencyTree(path: string) {
    const directory = await realpath(path);
    hash.update(JSON.stringify([relative(root, path), directory]));
    async function walk(path: string) {
      const metadata = await lstat(path);
      const name = relative(directory, path);
      hash.update(JSON.stringify([name, metadata.mode]));
      if (metadata.isDirectory()) {
        for (const name of (await readdir(path)).sort())
          await walk(resolve(path, name));
      } else if (metadata.isSymbolicLink()) {
        const link = await readlink(path);
        const lexicalTarget = resolve(dirname(path), link);
        let target: string;
        let missing = false;
        try {
          target = await realpath(path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          target = lexicalTarget;
          missing = true;
        }
        if (target !== directory && !target.startsWith(`${directory}${sep}`))
          throw new Error(
            `Prepared reuse requires dependency links inside their tree: ${path}`,
          );
        hash.update(JSON.stringify(["link", link, missing]));
      } else if (metadata.isFile()) hash.update(await fileHash(path));
      else throw new Error(`Unsupported dependency file type: ${path}`);
    }
    await walk(directory);
  }
  await dependencyTree(resolve(root, "node_modules"));
  const evalModules = resolve(root, "eval/node_modules");
  try {
    await lstat(evalModules);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    hash.update("no-eval-node-modules");
    return hash.digest("hex");
  }
  await dependencyTree(evalModules);
  return hash.digest("hex");
}

function toolsDigest(root: string) {
  const version = (command: string, args: string[]) =>
    execFileSync(command, args, {
      cwd: root,
      encoding: "utf8",
      timeout: 30_000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  return digest({
    bun: Bun.version,
    platform: process.platform,
    architecture: process.arch,
    node: version("node", ["--version"]),
    rust: version("rustc", ["--version", "--verbose"]),
    cargo: version("cargo", ["--version"]),
    // Values are hashed, not written to the receipt or logs.
    environment: [
      "MACOS_COMPUTER_USE_UNIVERSAL",
      "MACOS_COMPUTER_USE_SIGNING_IDENTITY",
      "MACOS_COMPUTER_USE_NODE_PATH",
      "SDKROOT",
      "MACOSX_DEPLOYMENT_TARGET",
      "RUSTFLAGS",
      "CARGO_ENCODED_RUSTFLAGS",
      "CARGO_BUILD_TARGET",
      "RUSTC_WRAPPER",
      "RUSTC_WORKSPACE_WRAPPER",
    ].map((name) => [name, process.env[name] ?? null]),
  });
}

export async function preparationInputs(root: string) {
  return {
    dependenciesDigest: await dependenciesDigest(root),
    toolsDigest: toolsDigest(root),
  };
}

export async function savePreparation(
  root: string,
  directory: string,
  source: Source,
  provenance: Provenance,
  steps: WorkflowStep[],
  inputs: Awaited<ReturnType<typeof preparationInputs>>,
) {
  const evidence: Preparation["checks"] = [];
  for (const name of checks) {
    const step = steps.find((step) => step.name === name);
    if (step?.exit !== 0)
      throw new Error(`Cannot prepare without a successful ${name}`);
    evidence.push({ ...step, sha256: await fileHash(step.log) });
  }
  const current = await preparationInputs(root);
  if (digest(current) !== digest(inputs))
    throw new Error("Dependencies/toolchain changed during preparation");
  const receipt: Preparation = {
    version: 2,
    checkout: await realpath(root),
    sourceDigest: source.digest,
    buildDigest: digest(provenance),
    ...current,
    checks: evidence,
  };
  const path = resolve(directory, "prepared.json");
  await writeFile(path, JSON.stringify(receipt, null, 2), {
    flag: "wx",
    mode: 0o600,
  });
  return path;
}

export async function reusePreparation(
  root: string,
  directory: string,
  source: Source,
  path: string,
) {
  const metadata = await lstat(path);
  if (!metadata.isFile() || metadata.size > 64 * 1024)
    throw new Error(
      "Invalid prepared receipt: expected a file of at most 64 KiB",
    );
  const receipt = JSON.parse(await readFile(path, "utf8")) as Preparation;
  if (
    receipt.version !== 2 ||
    receipt.checkout !== (await realpath(root)) ||
    !Array.isArray(receipt.checks) ||
    receipt.checks.length !== checks.length
  )
    throw new Error(
      "Prepared receipt is invalid or belongs to another checkout",
    );
  if (receipt.sourceDigest !== source.digest)
    throw new Error("Source changed since preparation; run vm prepare again");
  for (const [index, name] of checks.entries()) {
    const step = receipt.checks[index];
    if (
      !step ||
      step.name !== name ||
      step.exit !== 0 ||
      typeof step.log !== "string" ||
      (await fileHash(step.log)) !== step.sha256
    )
      throw new Error(`Prepared ${name} evidence is missing or changed`);
  }
  if (receipt.toolsDigest !== toolsDigest(root))
    throw new Error("Toolchain/configuration changed since preparation");
  if (receipt.dependenciesDigest !== (await dependenciesDigest(root)))
    throw new Error(
      "Dependencies changed since preparation; run vm prepare again",
    );
  let provenance: Provenance;
  try {
    provenance = await captureBuildProvenance(root, directory, source);
  } catch (error) {
    throw new Error(
      "Build outputs changed since preparation; run vm prepare again",
      { cause: error },
    );
  }
  if (receipt.buildDigest !== digest(provenance))
    throw new Error(
      "Build outputs changed since preparation; run vm prepare again",
    );
  return { provenance, path: await realpath(path) };
}
