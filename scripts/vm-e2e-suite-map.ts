// Stable operator interface. Comparison protocols require staged inputs and explicit selection.
import assert from "node:assert/strict";
import { allSuites, ordinarySuites } from "./vm-e2e-suites.js";

const args = process.argv.slice(2);
assert.ok(
  args.length === 0 || (args.length === 1 && args[0] === "--all"),
  "usage: bun scripts/vm-e2e-suite-map.ts [--all]",
);
for (const name of args.includes("--all")
  ? Object.keys(allSuites)
  : ordinarySuites())
  console.log(`${name}|${allSuites[name]}`);
