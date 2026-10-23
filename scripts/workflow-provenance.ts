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
import { vmState } from "./vm-policy.js";
import { sourceIdentity } from "./workflow-plan.js";
export async function captureBuildProvenance(
  root: string,
  directory: string,
  source: ReturnType<typeof sourceIdentity>,
) {
  if (sourceIdentity(root).digest !== source.digest)
    throw new Error("Source changed during verification/build");
  const path = resolve(root, "dist/rust-build-manifest.json"),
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
  await walk(resolve(root, "dist"));
  const sdk = execFileSync("xcrun", ["--show-sdk-path"], {
    encoding: "utf8",
  }).trim();
  const value = {
    version: 1,
    sourceDigest: source.digest,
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
