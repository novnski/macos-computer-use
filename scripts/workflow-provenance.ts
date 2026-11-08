import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { relative, resolve } from "node:path";
import { upgradeApps } from "./build-upgrade-inputs.js";
import { vmState } from "./vm-policy.js";
import { sourceIdentity } from "./workflow-plan.js";
export async function captureBuildProvenance(
  root: string,
  directory: string,
  source: ReturnType<typeof sourceIdentity>,
) {
  if (sourceIdentity(root).digest !== source.digest)
    throw new Error("Source changed during verification/build");
  const path = resolve(
      root,
      "build/macOS Computer Use Worker.app/Contents/Resources/rust-build-manifest.json",
    ),
    raw = await readFile(path);
  await writeFile(resolve(directory, "rust-build-manifest.json"), raw, {
    flag: "wx",
  });
  const files: {
    path: string;
    sha256?: string;
    link?: string;
    mode: number;
  }[] = [];
  async function walk(path: string) {
    for (const name of (await readdir(path)).sort()) {
      const p = resolve(path, name),
        s = await lstat(p);
      if (s.isDirectory()) await walk(p);
      else if (s.isSymbolicLink())
        files.push({
          path: relative(root, p),
          link: await readlink(p),
          mode: s.mode,
        });
      else
        files.push({
          path: relative(root, p),
          sha256: createHash("sha256")
            .update(await readFile(p))
            .digest("hex"),
          mode: s.mode,
        });
    }
  }
  await walk(resolve(root, "build/macOS Computer Use Worker.app"));
  const supportRaw = await readFile(
    resolve(root, "build/e2e-support-manifest.json"),
  );
  const support = JSON.parse(supportRaw.toString()) as {
    runtime: string;
    products: { path: string; sha256: string }[];
    upgradeInputs?: { prepared?: boolean };
  };
  if (support.runtime !== "rust" || !Array.isArray(support.products))
    throw new Error("Missing Rust E2E support identity");
  await writeFile(resolve(directory, "e2e-support-manifest.json"), supportRaw, {
    flag: "wx",
  });
  for (const product of support.products) {
    if (!/^(dist\/[a-z0-9-]+|build\/rust-telemetry-probe)$/.test(product.path))
      throw new Error("Unexpected support artifact path");
    const artifact = resolve(root, product.path),
      metadata = await lstat(artifact);
    if (!metadata.isFile() || metadata.isSymbolicLink())
      throw new Error(
        `Support artifact is not a regular file: ${product.path}`,
      );
    const actual = createHash("sha256")
      .update(await readFile(artifact))
      .digest("hex");
    if (actual !== product.sha256)
      throw new Error(`Support artifact drift: ${product.path}`);
    files.push({ path: product.path, sha256: actual, mode: metadata.mode });
  }
  // The upgrade suites' predecessor and signed incomplete bundle are bound byte for byte too.
  if (support.upgradeInputs?.prepared)
    for (const path of upgradeApps) await walk(resolve(root, path));
  const sdk = execFileSync("xcrun", ["--show-sdk-path"], {
    encoding: "utf8",
  }).trim();
  const value = {
    version: 1,
    sourceDigest: source.digest,
    supportManifestSha256: createHash("sha256")
      .update(supportRaw)
      .digest("hex"),
    rustManifestSha256: createHash("sha256").update(raw).digest("hex"),
    sdk,
    swift: execFileSync("xcrun", ["swiftc", "--version"], {
      encoding: "utf8",
    }).trim(),
    bun: Bun.version,
    workerFiles: files,
  };
  await writeFile(
    resolve(directory, "build-provenance.json"),
    JSON.stringify(value, null, 2),
    { flag: "wx" },
  );
  return value;
}
export async function lastResult(path: string, summary: unknown) {
  const destination = resolve(vmState, "last-result.json"),
    temp = `${destination}.${randomUUID()}.partial`;
  const raw = await readFile(path);
  try {
    await writeFile(
      temp,
      JSON.stringify(
        {
          path,
          sha256: createHash("sha256").update(raw).digest("hex"),
          summary,
        },
        null,
        2,
      ),
      { flag: "wx" },
    );
    await rename(temp, destination);
  } finally {
    await rm(temp, { force: true });
  }
}
