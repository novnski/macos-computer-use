// Immutable legacy SDK output, independently captured before retiring the TypeScript runtime.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

export async function publicCatalogBaseline(root: string) {
  const directory = resolve(root, "e2e/fixtures/public-catalog");
  const manifest = JSON.parse(
    await readFile(resolve(directory, "manifest.json"), "utf8"),
  ) as {
    sourceCommit: string;
    tools: number;
    catalogSha256: string;
    chunks: { name: string; sha256: string }[];
  };
  assert.match(manifest.sourceCommit, /^[0-9a-f]{40}$/);
  const hash = (value: string) =>
    createHash("sha256").update(value).digest("hex");
  const tools: Record<string, unknown>[] = [];
  for (const chunk of manifest.chunks) {
    const content = await readFile(resolve(directory, chunk.name), "utf8");
    assert.equal(
      hash(content),
      chunk.sha256,
      `${chunk.name} immutable legacy receipt`,
    );
    tools.push(...JSON.parse(content));
  }
  assert.equal(tools.length, manifest.tools);
  assert.equal(hash(JSON.stringify(tools)), manifest.catalogSha256);
  return tools;
}
