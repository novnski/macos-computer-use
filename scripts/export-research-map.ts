// Exports metadata only from the ignored audit snapshot; never copies reference implementations.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, relative, resolve } from "node:path";

type Location = { path: string; line: number; detail?: string };
type Feature = {
  id: string;
  domain: string;
  surface: string;
  exposure: string;
  statusBefore: string;
  statusAfter: string;
  reference: Location[];
  implementationAfter: Location[];
  scopeNotes: string;
  verification: string;
  confidence: string;
};
type SourceFile = { local: string; sha256: string; bytes: number };
type Native = SourceFile & { bundle?: Record<string, unknown> };
type NativeRow = {
  address: string;
  label: string;
  depth: number;
  parent: string;
  functionName?: string;
  entry?: string;
  size?: number;
  status: string;
  file?: string;
  warnings?: string;
  calls?: { address: string; external: boolean }[];
  phase?: string;
};
type Coverage = {
  name: string;
  uniqueTargets: number;
  decompiled: number;
  unresolved: { address: string; assembly?: string; classification: string }[];
};
const root = resolve(import.meta.dir, "..");
const audit = resolve(
  root,
  process.argv[2] ?? "research/feature-audit-20261015",
);
const output = resolve(root, "docs/research-map");
await mkdir(output, { recursive: true });
const hash = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
const read = (path: string) => readFile(resolve(audit, path), "utf8");
const manifest = JSON.parse(await read("manifest.json")) as {
  observedAt: string;
  native: Native[];
  packages: { name: string; files: SourceFile[] }[];
  extensions: { version: string; files: SourceFile[] }[];
  hostArchive: {
    sha256: string;
    entries: number;
    textFilesScanned: number;
    selected: { path: string; bytes: number; sha256: string }[];
  };
};
const ledger = JSON.parse(await read("reports/FEATURE-LEDGER.json")) as {
  generatedAt: string;
  features: Feature[];
};
const coverage = JSON.parse(
  await read("reports/native-coverage.json"),
) as Coverage[];
function portable(path: string) {
  // Original snapshot records an absolute checkout; match its stable directory suffix.
  const marker = "/macos-computer-use/";
  return path.includes(marker)
    ? path.slice(path.indexOf(marker) + marker.length)
    : path;
}
function clean(value: string) {
  return value
    .replaceAll(`${root}/`, "")
    .replaceAll(/\/Users\/[^/\s]+/g, "<user-home>");
}
const features = ledger.features.map((row) => ({
  id: row.id,
  domain: row.domain,
  surface: row.surface,
  exposure: row.exposure,
  auditStatusBefore: row.statusBefore,
  auditStatusAfter: row.statusAfter,
  reference: row.reference.map(({ path, line }) => ({
    path: portable(path),
    line,
  })),
  auditImplementation: row.implementationAfter.map(({ path, line }) => ({
    path: portable(path),
    line,
  })),
  scopeNotes: clean(row.scopeNotes),
  verification: clean(row.verification),
  confidence: row.confidence,
}));
assert.equal(
  features.length,
  220,
  "Audit scope changed; review before exporting",
);
assert.equal(new Set(features.map((row) => row.id)).size, features.length);
const fileWrites: Record<string, string> = {};
fileWrites["features.json"] = `${JSON.stringify(
  {
    schemaVersion: 1,
    auditGeneratedAt: ledger.generatedAt,
    lineNumbers:
      "Reference and implementation line numbers belong to the 2026-10-15 audit snapshot. Resolve current code by path and symbol; follow-ups are in FOLLOWUPS.md.",
    features,
  },
  null,
  2,
)}\n`;
const cell = (value: string) =>
  value.replaceAll("|", "\\|").replaceAll(/\r?\n/g, " ");
fileWrites["FEATURES.md"] = [
  "# Audited feature index",
  "",
  "All 220 audit rows. Status and line numbers are historical; read [features.json](features.json) for exact reference locations, limitations and verification notes, and [FOLLOWUPS.md](FOLLOWUPS.md) for later changes. Implementation links resolve current files without claiming that historical line numbers still match.",
  "",
  "| ID | Domain | Surface | Audit status | Independent implementation |",
  "| --- | --- | --- | --- | --- |",
  ...features.map((row) => {
    const files = [
      ...new Set(row.auditImplementation.map((location) => location.path)),
    ];
    return `| ${cell(row.id)} | ${cell(row.domain)} | ${cell(row.surface)} | ${row.auditStatusAfter} | ${files.map((file) => `[${cell(file)}](../../${encodeURI(file)})`).join(", ")} |`;
  }),
  "",
].join("\n");
const featureByAddress = new Map<string, string[]>();
for (const feature of features)
  for (const location of feature.reference) {
    const match = location.path.match(
      /\/native\/([^/]+)\/[^/]+\/bodies\/([a-f0-9]+)\.c$/,
    );
    if (!match) continue;
    const key = `${match[1]}:${match[2]}`;
    featureByAddress.set(key, [
      ...new Set([...(featureByAddress.get(key) ?? []), feature.id]),
    ]);
  }
const followupAddresses = new Set([
  "10006ef24",
  "10006f000",
  "1000a74a8",
  "1000a7658",
  "1000a53f4",
  "1000a540c",
  "1000a5708",
  "1000a534c",
  "100083dd0",
]);
function hint(label: string) {
  if (/Clipboard|Pasteboard|pasteString|PasteString|pasteText/i.test(label))
    return "native/Clipboard.swift;native/Worker.swift";
  if (/Screenshot|ScreenCapture|Skyshot|CaptureSession/i.test(label))
    return "native/Capture.swift;native/Worker.swift";
  if (/UserInterven|Intervention/i.test(label))
    return "native/Intervention.swift;native/Worker.swift;src/cua.ts (independent state machine; see FOLLOWUPS.md)";
  if (
    /AppInstance|AppController|SerialExecutor|endByUserRequest|deactivate/i.test(
      label,
    )
  )
    return "native/Feedback.swift;native/Daemon.swift;native/Worker.swift";
  if (/Accessibility|AXUI|UIElement|ElementTree/i.test(label))
    return "native/Worker.swift";
  if (/Authorization|Installer|Permission/i.test(label))
    return "native/Permissions.swift (independent onboarding; no privileged plugin)";
  return "unmapped research helper";
}
const nativeSummary = [];
const indexHashes = [];
for (const native of manifest.native) {
  const name = basename(dirname(native.local));
  const base = `native/${name}`;
  const rows = new Map<string, NativeRow>();
  const selections = new Map<
    string,
    { phase: string; label: string; parent: string; depth: number }[]
  >();
  for (const phase of [
    "decompiled",
    "decompiled-expanded",
    "decompiled-code",
    "decompiled-retry",
  ]) {
    const path = `${base}/${phase}/index.jsonl`;
    const data = await read(path).catch(() => "");
    if (!data) continue;
    indexHashes.push({ path, sha256: hash(data) });
    for (const line of data.trim().split("\n")) {
      const row = { ...JSON.parse(line), phase } as NativeRow;
      selections.set(row.address, [
        ...(selections.get(row.address) ?? []),
        { phase, label: row.label, parent: row.parent, depth: row.depth },
      ]);
      const previous = rows.get(row.address);
      if (
        !previous ||
        row.status === "decompiled" ||
        previous.status !== "decompiled"
      )
        rows.set(row.address, row);
    }
  }
  const expected = coverage.find((row) => row.name === name);
  assert.ok(expected);
  assert.equal(rows.size, expected.uniqueTargets, name);
  assert.equal(
    [...rows.values()].filter((row) => row.status === "decompiled").length,
    expected.decompiled,
    name,
  );
  const header = [
    "address",
    "entry",
    "status",
    "phase",
    "label",
    "functionName",
    "size",
    "parent",
    "depth",
    "selectionHistory",
    "calls",
    "bodyOrAssembly",
    "featureIDs",
    "mappingKind",
    "implementationHint",
    "warning",
  ];
  const tsv = [header.join("\t")];
  let directlyMapped = 0;
  for (const row of [...rows.values()].sort((a, b) =>
    a.address.localeCompare(b.address),
  )) {
    const featureIDs = featureByAddress.get(`${name}:${row.address}`) ?? [];
    if (name === "Codex Computer Use" && followupAddresses.has(row.address))
      featureIDs.push("F-CONCURRENCY-STOP");
    if (featureIDs.length) directlyMapped++;
    const mappedFiles = [
      ...new Set(
        features
          .filter((f) => featureIDs.includes(f.id))
          .flatMap((f) =>
            f.auditImplementation.map((location) => location.path),
          ),
      ),
    ];
    const unresolved = expected.unresolved.find(
      (entry) => entry.address === row.address,
    );
    const values = [
      row.address,
      row.entry ?? "",
      row.status,
      row.phase,
      row.label,
      row.functionName ?? "",
      row.size ?? 0,
      row.parent,
      row.depth,
      JSON.stringify(selections.get(row.address)),
      (row.calls ?? [])
        .map((call) => `${call.address}${call.external ? ":external" : ""}`)
        .join(","),
      row.file
        ? `${base}/${row.phase}/${row.file}`
        : (unresolved?.assembly ?? unresolved?.classification ?? "unavailable"),
      featureIDs.join(","),
      featureIDs.length
        ? "direct evidence location; see feature limitations"
        : "symbol-derived hint only",
      mappedFiles.length ? mappedFiles.join(";") : hint(row.label),
      JSON.stringify(row.warnings ?? ""),
    ];
    tsv.push(
      values
        .map((value) => String(value ?? "").replaceAll(/[\t\r\n]/g, " "))
        .join("\t"),
    );
  }
  const file = `native-${name.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-")}.tsv`;
  fileWrites[file] = `${tsv.join("\n")}\n`;
  nativeSummary.push({
    name,
    file,
    binary: native.local,
    sha256: native.sha256,
    bytes: native.bytes,
    bundle: native.bundle ?? null,
    targets: rows.size,
    decompiled: expected.decompiled,
    unresolved: expected.unresolved,
    directlyMapped,
  });
}
assert.equal(
  nativeSummary.reduce((sum, row) => sum + row.targets, 0),
  20176,
);
assert.equal(
  nativeSummary.reduce((sum, row) => sum + row.decompiled, 0),
  20164,
);
const sourceFiles = [
  ...manifest.packages.flatMap((p) => p.files),
  ...manifest.extensions.flatMap((e) => e.files),
];
fileWrites["source-files.tsv"] = `${[
  "snapshotPath\tbytes\tsha256",
  ...sourceFiles.map((file) => `${file.local}\t${file.bytes}\t${file.sha256}`),
].join("\n")}\n`;
const nodeSources = JSON.parse(
  await read("reference/node-repl-sources.json"),
) as {
  name: string;
  local: string;
  offset: number;
  bytes: number;
  sha256: string;
}[];
const packages = await Promise.all(
  manifest.packages.map(async (entry) => ({
    name: entry.name,
    version: (
      JSON.parse(
        await read(`reference/packages/${entry.name}/package.json`),
      ) as { version: string }
    ).version,
    files: entry.files.length,
  })),
);
fileWrites["provenance.json"] = `${JSON.stringify(
  {
    schemaVersion: 1,
    observedAt: manifest.observedAt,
    snapshotRoot: relative(root, audit),
    native: nativeSummary,
    packages,
    extensions: manifest.extensions.map((e) => ({
      version: e.version,
      files: e.files.length,
    })),
    hostArchive: { ...manifest.hostArchive, source: undefined },
    nodeReplEmbeddedSources: nodeSources.map(
      ({ name, local, offset, bytes, sha256 }) => ({
        name,
        local,
        offset,
        bytes,
        sha256,
      }),
    ),
    inputHashes: [
      { path: "manifest.json", sha256: hash(await read("manifest.json")) },
      {
        path: "reports/FEATURE-LEDGER.json",
        sha256: hash(await read("reports/FEATURE-LEDGER.json")),
      },
      ...indexHashes,
    ],
    generatedHashes: Object.fromEntries(
      Object.entries(fileWrites).map(([file, data]) => [file, hash(data)]),
    ),
  },
  null,
  2,
)}\n`;
for (const [file, data] of Object.entries(fileWrites)) {
  assert.ok(!data.includes("/Users/"), `Private absolute path in ${file}`);
  await writeFile(resolve(output, file), data);
}
console.log(
  JSON.stringify({
    output: relative(root, output),
    features: features.length,
    nativeTargets: 20176,
    decompiled: 20164,
    directlyMapped: nativeSummary.reduce(
      (sum, row) => sum + row.directlyMapped,
      0,
    ),
    files: Object.keys(fileWrites).length,
  }),
);
