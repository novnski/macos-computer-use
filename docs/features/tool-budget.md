# Tool budget: what a client loads up front

Decided 2026-11-10: the default profile must cost a client under **10 KB** (about 2.5k tokens)
for `tools/list` plus the server instructions. It was 43.2 KB for the same 16 tools.

## Failure modes (written before implementation)

1. A published argument that the validator does not know is refused on every call.
2. An argument that left the published schema stops working for callers that still send it.
3. Trimming drops the safety contract (untrusted data, dispatched is not verified, never replay).
4. The budget creeps back up because nothing fails when it does.
5. A permission hint changes meaning when its default-valued siblings are removed.

## Default catalog

The default (`core`) profile publishes 16 native tools. The table records the November 10, 2026 definition-trimming measurement.

| | Before trimming | After trimming (2026-11-10) |
| --- | --- | --- |
| Tools | 16 | 16 |
| `tools/list` | 43.2 KB | 7.9 KB |
| Instructions | 0.4 KB | 0.7 KB |
| Total | 43.6 KB (~10.9k tokens) | 8.6 KB (~2.2k tokens) |

- **Short definitions.** `crates/mcu-tool-schema/src/catalog-core-slim.json` holds one short
  description and the everyday arguments for each `core` tool. `core` publishes those instead of
  the full definitions. No output schema is published.
- **Validation is unchanged.** Calls are still checked against the complete schema, so every
  argument that left the published schema keeps working (`delivery`, `expect`, `settleMs`,
  `pointerRoute`, `format` and the rest). Refusals name the field to change. Startup fails if a
  slim argument is missing from the full schema (failure mode 1).
- **The shared contract moved to the instructions.** Untrusted data, the observation flow,
  "dispatched, not verified" and "never replay" are stated once there, not in every tool.
- **Hints.** Only annotation hints that differ from the protocol defaults are published.
- **Expanded catalog.** The `full` profile publishes 39 native tools with complete schemas. The server rejects the retired `js-only` profile at startup. AppleScript is the accepted language for `macos_script` in `full`.

## How it is enforced

`./scripts/mcu-dev check-catalog --report` measures the packaged server, checks the default and `core` profiles against the 10,000-byte budget, and checks `full` against its 95,000-byte budget. It compares all names and the expanded argument contracts with the checksummed reference and reviewed release changes. The `perception` suite
checks in the VM that `core` publishes slim definitions under 10 KB, that real `macos_observe`
and `macos_find` calls work through them, and that an unpublished argument still validates.

The historical 2026-11-10 run on `mcu-macos-27` used session `2026-11-10T00-06-15-115Z`. `vm-workflow`,
`native`, `perception` (56/56, `tools/list` 7,918 bytes), `rust-distribution-package`,
`gateway-rust` and `rust-foundation` passed on that build.

The profile table in [perception budget](perception-budget.md) predates this and still shows the
old `core`. That file is over the commit hook's 20,000-byte limit, so correcting it needs a split.
