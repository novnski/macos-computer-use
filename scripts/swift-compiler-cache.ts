import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises";
import { basename, resolve } from "node:path";

/** Reuse only verified unsigned Swift products; signing and packaging stay with the caller. */
export async function createSwiftCompilerCache(
  root: string,
  producerBytes: Buffer,
  universal: boolean,
  compileSwift: (
    args: string[],
    output: string,
    target?: string,
  ) => Promise<void>,
) {
  const helperBytes = await readFile(import.meta.path);
  // One verified unsigned compiler product per executable. Never cache signed bundles/provenance.
  const compilerIdentity = Bun.spawnSync(["xcrun", "swiftc", "--version"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  const sdkIdentity = Bun.spawnSync(["xcrun", "--show-sdk-path"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  assert.equal(compilerIdentity.exitCode, 0, "Cannot identify Swift compiler");
  assert.equal(sdkIdentity.exitCode, 0, "Cannot identify macOS SDK");
  const sdkPath = sdkIdentity.stdout.toString().trim();
  const sdkSettings = await readFile(resolve(sdkPath, "SDKSettings.json"));
  async function swiftc(args: string[], output: string, target?: string) {
    const digest = createHash("sha256");
    digest.update(producerBytes);
    digest.update(helperBytes);
    digest.update(compilerIdentity.stdout);
    digest.update(compilerIdentity.stderr);
    digest.update(sdkPath);
    digest.update(sdkSettings);
    digest.update(
      JSON.stringify({ args, target, universal, arch: process.arch }),
    );
    for (const arg of args.filter((arg) => /\.(swift|h)$/.test(arg))) {
      digest.update(arg);
      digest.update(await readFile(resolve(root, arg)));
    }
    const key = digest.digest("hex");
    const directory = resolve(root, "build/swift-cache");
    const cached = resolve(directory, basename(output));
    const metadata = `${cached}.json`;
    try {
      const entry = JSON.parse(await readFile(metadata, "utf8"));
      const binary = await readFile(cached);
      if (
        entry.key === key &&
        createHash("sha256").update(binary).digest("hex") === entry.sha256
      ) {
        // Use the bytes just verified, rather than reopening a cache path another build could
        // replace between verification and copying.
        await writeFile(output, binary);
        await chmod(output, 0o755);
        console.log(`Swift cache hit: ${basename(output)}`);
        return;
      }
    } catch {
      // Missing/incomplete/corrupted cache is not a build failure or permission to use stale code.
    }
    await compileSwift(args, output, target);
    const binary = await readFile(output);
    await mkdir(directory, { recursive: true });
    await copyFile(output, `${cached}.${process.pid}.pending`);
    await writeFile(
      `${metadata}.${process.pid}.pending`,
      JSON.stringify({
        key,
        sha256: createHash("sha256").update(binary).digest("hex"),
      }),
    );
    await rename(`${cached}.${process.pid}.pending`, cached);
    await rename(`${metadata}.${process.pid}.pending`, metadata);
  }
  return swiftc;
}
