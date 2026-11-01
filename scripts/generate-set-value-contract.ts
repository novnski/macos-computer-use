// Only the promoted set-value Tool record is supported. Native policy stays handwritten.
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const source = "contracts/operations/set-value.v1.json";
const generator = "scripts/generate-set-value-contract.ts";
const mode = process.argv.slice(2);
if (mode.length !== 1 || !["--write", "--check"].includes(mode[0])) {
  throw new Error(`usage: bun ${generator} --write|--check`);
}

type ObjectValue = Record<string, unknown>;
function object(value: unknown, label: string): ObjectValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as ObjectValue;
}
function onlyKeys(value: ObjectValue, allowed: string[], label: string) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`${label}: unsupported ${key}`);
  }
}
// This is the subset used by this record and implemented by production_validation.rs.
// Unknown schema keywords, refs, transforms and refinements must never silently disappear.
function schema(value: unknown, label: string) {
  const row = object(value, label);
  onlyKeys(
    row,
    [
      "$schema",
      "type",
      "properties",
      "required",
      "additionalProperties",
      "propertyNames",
      "minLength",
      "maxLength",
      "description",
      "const",
      "enum",
    ],
    label,
  );
  if (
    row.type !== undefined &&
    !["object", "string", "number", "boolean"].includes(String(row.type))
  ) {
    throw new Error(`${label}: unsupported schema type`);
  }
  if (
    row.required !== undefined &&
    (!Array.isArray(row.required) ||
      row.required.some((key) => typeof key !== "string") ||
      new Set(row.required).size !== row.required.length)
  ) {
    throw new Error(`${label}: invalid required fields`);
  }
  if (
    row.enum !== undefined &&
    (!Array.isArray(row.enum) ||
      row.enum.length === 0 ||
      row.enum.some((item) => typeof item !== row.type))
  ) {
    throw new Error(`${label}: unsupported enum`);
  }
  if (row.const !== undefined && typeof row.const !== row.type)
    throw new Error(`${label}: unsupported const`);
  if (row.properties !== undefined) {
    if (row.type !== "object")
      throw new Error(`${label}: properties require object type`);
    for (const [key, child] of Object.entries(object(row.properties, label))) {
      schema(child, `${label}.${key}`);
    }
  }
  for (const key of ["additionalProperties", "propertyNames"]) {
    if (row[key] !== undefined && typeof row[key] !== "boolean")
      schema(row[key], `${label}.${key}`);
  }
  for (const key of ["minLength", "maxLength"]) {
    if (
      row[key] !== undefined &&
      (row.type !== "string" ||
        !Number.isSafeInteger(row[key]) ||
        Number(row[key]) < 0)
    ) {
      throw new Error(`${label}: invalid ${key}`);
    }
  }
}
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, child]) => [key, stable(child)]),
    );
  }
  return value;
}
const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const sourceText = await readFile(resolve(root, source), "utf8");
const generatorText = await readFile(resolve(root, generator), "utf8");
const tool = object(JSON.parse(sourceText), "Tool");
onlyKeys(
  tool,
  [
    "name",
    "title",
    "description",
    "inputSchema",
    "outputSchema",
    "annotations",
  ],
  "Tool",
);
if (tool.name !== "macos_set_value")
  throw new Error("expected exactly macos_set_value v1");
schema(tool.inputSchema, "inputSchema");
schema(tool.outputSchema, "outputSchema");
const input = object(tool.inputSchema, "inputSchema");
if (input.type !== "object" || input.additionalProperties !== undefined)
  throw new Error("preserve set-value object stripping");
const properties = object(input.properties, "properties");
onlyKeys(
  properties,
  [
    "observationId",
    "elementId",
    "text",
    "expect",
    "settleMs",
    "effect",
    "summary",
  ],
  "properties",
);
const required = input.required;
if (
  !Array.isArray(required) ||
  required.length !== 3 ||
  [...required].sort().join(",") !== "elementId,observationId,text"
) {
  throw new Error("the pilot supports exactly three required core fields");
}
const fields = required.map((name: unknown) => {
  if (typeof name !== "string")
    throw new Error("required fields must be strings");
  const field = object(properties[name], name);
  onlyKeys(field, ["type", "minLength", "maxLength", "description"], name);
  if (field.type !== "string")
    throw new Error(`${name}: only required non-null strings are supported`);
  if (
    Number(field.minLength ?? 0) >
    Number(field.maxLength ?? Number.MAX_SAFE_INTEGER)
  ) {
    throw new Error(`${name}: inverted string bounds`);
  }
  return {
    wire: name,
    rust: name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
  };
});
const maxText = object(properties.text, "text").maxLength;
if (!Number.isSafeInteger(maxText) || Number(maxText) <= 0)
  throw new Error("text requires a positive maximum length");
const header = `// @generated by ${generator}; do not edit.\n// Contract: set-value/v1; source: ${source}\n// Source SHA256: ${sha256(sourceText)}\n// Generator SHA256: ${sha256(generatorText)}\n`;
const declaration = fields
  .map(
    ({ wire, rust }) =>
      `    #[serde(rename = "${wire}")]\n    pub ${rust}: String,`,
  )
  .join("\n");
const engine = `${header}\npub const SET_VALUE_TEXT_MAX_LENGTH: usize = ${maxText};\n\n#[derive(Clone, Debug, Serialize, Deserialize)]\npub struct SetValueOptions {\n${declaration}\n}\n`;
const bridge = `${header}\n#[derive(Deserialize)]\n#[serde(deny_unknown_fields)]\nstruct NativeSetValueOptions {\n${declaration}\n}\n\nimpl From<NativeSetValueOptions> for SetValueOptions {\n    fn from(value: NativeSetValueOptions) -> Self {\n        Self {\n${fields.map(({ rust }) => `            ${rust}: value.${rust},`).join("\n")}\n        }\n    }\n}\n`;
// One declared inventory. Retirement requires an exact prior generated-content digest; never
// infer stale ownership from a filename or delete an unrelated file. JSON stays an unchanged Tool.
const outputs: { path: string; content?: string; retiredSha256?: string }[] = [
  { path: "crates/mcu-engine/src/set_value_contract.inc.rs", content: engine },
  { path: "crates/mcu-server/src/set_value_contract.inc.rs", content: bridge },
  {
    path: "crates/mcu-server/src/set-value-tool.generated.json",
    content: `${JSON.stringify(stable(tool))}\n`,
  },
];
async function existing(file: string) {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
const temporary =
  mode[0] === "--check"
    ? await mkdtemp(resolve(tmpdir(), "mcu-set-value-"))
    : undefined;
const drift: string[] = [];
try {
  // Validate the complete retirement plan before any writes or removals.
  for (const output of outputs) {
    if (output.content === undefined) {
      const prior = await existing(resolve(root, output.path));
      if (prior !== undefined && sha256(prior) !== output.retiredSha256)
        throw new Error(`unowned stale output: ${output.path}`);
    }
  }
  for (const output of outputs) {
    const destination = resolve(root, output.path);
    const prior = await existing(destination);
    if (output.content === undefined) {
      if (prior !== undefined) {
        drift.push(output.path);
        if (!temporary) await rm(destination);
      }
      continue;
    }
    if (temporary) {
      const rendered = resolve(temporary, output.path);
      await mkdir(dirname(rendered), { recursive: true });
      await writeFile(rendered, output.content);
    }
    if (prior === output.content) continue;
    drift.push(output.path);
    if (!temporary) {
      await mkdir(dirname(destination), { recursive: true });
      const pending = `${destination}.tmp-${process.pid}`;
      try {
        await writeFile(pending, output.content);
        await rename(pending, destination);
      } finally {
        await rm(pending, { force: true });
      }
    }
  }
} finally {
  if (temporary) await rm(temporary, { recursive: true, force: true });
}
console.log(
  JSON.stringify({
    mode: mode[0],
    source,
    sourceSha256: sha256(sourceText),
    generatorSha256: sha256(generatorText),
    drift,
    outputs: outputs.map(({ path, content }) => ({
      path,
      sha256: content === undefined ? null : sha256(content),
    })),
  }),
);
if (temporary && drift.length) process.exitCode = 1;
