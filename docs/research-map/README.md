# Feature and binary-address map

This is the durable index for the 2026-10-15/16 research and implementation. It
contains metadata, independent implementation locations and verification routes.
The reference binaries, copied JavaScript, pseudocode, disassembly, screenshots,
local handoffs and test output remain in ignored directories.

Start with the [feature table](FEATURES.md) or [features.json](features.json) for a public API or behavior, or search
one of the native TSV files for a symbol/address. Use [FOLLOWUPS.md](FOLLOWUPS.md)
for persistence, concurrent tasks, per-app Stop and setup changes made after the
original feature ledger. [provenance.json](provenance.json) pins the binary hashes,
versions, input index hashes and generated-file hashes.

## What the map does and does not establish

The ledger accounts for **220 features**: 147 browser surfaces, 13 runtime
behaviors, 14 native behaviors, 6 transport/host boundaries and 40 native IPC
entry points. A row marked `partial`, `missing` or `outside-portable-scope` keeps
that status; an API name alone does not prove reference-equivalent behavior.
`auditImplementation` points to the independent implementation. Its line numbers
belong to the frozen audit snapshot, not necessarily the latest source revision.
Use its path and feature name to locate current code.

The native tables account for **20,176 selected addresses** across seven
components. This is the entire selected research inventory, not every byte or
compiler-generated function in those executables. **20,164** selections have a
pseudocode export. Eleven real functions retain assembly-only evidence; one
installer selection is a Mach-O header rather than code. Ghidra warnings and
failed bodies are preserved. A successful decompilation is not proof that its
inferred types, names, control flow or behavior are exact.

**89 native addresses have direct feature/follow-up links.** The remaining rows
retain their selection and call-chain provenance and either a symbol-derived
implementation-area hint or `unmapped research helper`. Those hints are search
aids, not claims that thousands of runtime/library helpers were individually
ported. This distinction makes unknown coverage visible instead of inventing
one-to-one mappings.

| Component | Selected addresses | Pseudocode exports | Index |
| --- | ---: | ---: | --- |
| Computer Use service | 8,749 | 8,747 | [native-codex-computer-use.tsv](native-codex-computer-use.tsv) |
| Installer | 195 | 194 | [native-codex-computer-use-installer.tsv](native-codex-computer-use-installer.tsv) |
| Authorization plugin | 44 | 44 | [native-codexcomputeruseauthorizationplugin.tsv](native-codexcomputeruseauthorizationplugin.tsv) |
| Native client | 1,487 | 1,487 | [native-skycomputeruseclient.tsv](native-skycomputeruseclient.tsv) |
| Lock-screen guardian | 411 | 411 | [native-cualockscreenguardian.tsv](native-cualockscreenguardian.tsv) |
| Node REPL executable | 5,846 | 5,837 | [native-node-repl.tsv](native-node-repl.tsv) |
| Sky Node addon | 3,444 | 3,444 | [native-sky-node-addon.tsv](native-sky-node-addon.tsv) |

## How each mapping was made

1. Snapshot the installed reference inputs and hash each file. The manifest
   includes native bundle versions, four shipped JS packages, two installed
   extension versions and selected host modules. Installed does not mean active.
   [source-files.tsv](source-files.tsv) preserves package/extension file hashes.
   Embedded REPL source names, binary offsets, lengths and hashes are in provenance.
2. Enumerate documented browser surfaces, runtime behaviors and IPC selectors.
   Store a feature ID, exact reference path/line, implementation path, scope notes,
   confidence and the relevant verification route. No source excerpt is copied
   into the distributable feature ledger.
3. Select native seeds from symbols/IPC entries, expand direct callees, follow
   branch/code-pointer targets and retry unresolved bodies. The per-address
   `selectionHistory` retains each phase, seed label, parent and depth. `address`
   is the selected address; `entry` is Ghidra's recovered function entry and may
   differ. `calls` records discovered outgoing addresses, including external flags.
4. Merge duplicate selections by address, preferring a successful decompilation.
   `phase` and `bodyOrAssembly` identify the selected evidence under the ignored
   snapshot. Match feature reference-body paths to `(component,address)` for
   direct links. Later manually inspected concurrency addresses link to
   `F-CONCURRENCY-STOP` in FOLLOWUPS. Other area hints come only from symbol text.
5. Implement against public APIs and the standalone contracts, then run real MCP,
   native fixture, Chrome and UI flows. The tests exercise the implementation;
   static reference evidence explains intent. Neither replaces the other.

For example, `IPC-AppPerformAction-100154d90` links the IPC thunk at `100154d90`
and recovered body at `100154dec` to its independent implementation and limitations.
To inspect the original evidence locally, prepend
`research/feature-audit-20261015/` to a TSV `bodyOrAssembly` path. To investigate a
browser surface, use its feature reference path and the corresponding packaged
source hash. For runtime behavior, prefer the extracted JS source over guessed
semantics from a native runtime helper.

## Reproduce or validate the export

With the local ignored snapshot present:

```sh
bun scripts/export-research-map.ts
bun run check
```

The exporter asserts the 220-row feature scope, unique feature IDs and all seven
per-component coverage totals. It rejects user-home absolute paths, emits no
reference code and produces deterministic files from the same inputs. It uses
only Node/Bun built-ins; it does not execute the reference components. A fresh
clone can use the committed map but cannot regenerate missing proprietary inputs.

To validate a generated file against the saved digest without the reference:

```sh
bun -e 'const p=await Bun.file("docs/research-map/provenance.json").json();for(const [f,h] of Object.entries(p.generatedHashes)){const actual=new Bun.CryptoHasher("sha256").update(await Bun.file(`docs/research-map/${f}`).arrayBuffer()).digest("hex");if(actual!==h)throw Error(f)}console.log("map hashes verified")'
```

When adding a feature, preserve the old evidence and distinguish its audit status
from new live results. Add exact addresses and binary hashes, implementation paths,
a repeatable test command and observed limits. Do not relabel an inferred helper
mapping as verified without inspecting the actual path. Keep local coordination
notes and full test output under `artifacts/`.
