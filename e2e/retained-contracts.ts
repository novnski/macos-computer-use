// This release registry gate preserves evidence gaps while legacy comparisons stay explicit.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { productRuntime } from "../scripts/product-entrypoints.js";
import {
  acceptedReleaseScope,
  retainedSuiteCoverage,
} from "../scripts/retained-suite-coverage.js";
import { allSuites } from "../scripts/vm-e2e-suites.js";

assert.equal(
  process.env.MACOS_COMPUTER_USE_E2E_VM,
  "1",
  "VM-only release gate",
);
assert.equal(productRuntime(), "rust");
const directory = resolve(
  import.meta.dir,
  "../artifacts/retained-contracts-" + Date.now(),
);
await mkdir(directory, { recursive: true });
const only = process.argv[2] === "--only" ? process.argv[3] : undefined;
assert.ok(
  process.argv.length === 2 ||
    (process.argv.length === 4 &&
      only &&
      retainedSuiteCoverage.some((row) => row.legacy === only)),
  "usage: retained-contracts.ts [--only SUITE]",
);
const rows = retainedSuiteCoverage
  .filter((row) => !only || row.legacy === only)
  .map((row) => ({
    ...row,
    missingProductionSuites: row.production.filter((name) => !allSuites[name]),
  }));
const failed = rows.some((row) => row.missingProductionSuites.length > 0);
const pending = rows.flatMap((row) =>
  row.pending.map((contract) => ({ legacy: row.legacy, contract })),
);
const outcome = failed ? "failed" : pending.length ? "blocked" : "passed";
const artifact = resolve(directory, "result.json");
await writeFile(
  artifact,
  `${JSON.stringify({ outcome, runtime: "rust", scope: acceptedReleaseScope, rows, pending, note: "A mapped suite must also pass its real production E2E in the same release matrix; this registry is not runtime proof" }, null, 2)}\n`,
);
console.log(JSON.stringify({ outcome, pending: pending.length, artifact }));
process.exitCode = outcome === "passed" ? 0 : outcome === "blocked" ? 2 : 1;
