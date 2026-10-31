# Rust release harness

Failure inventory before the harness migration:

- A suite launches `dist/server.js` or the Swift worker while its result is called Rust acceptance.
- Internal `mcu_rust_*` probes accidentally stand in for the public catalog and JavaScript API.
- A schema budget measures yesterday's binary before today's build.
- A missing universal slice or Rosetta prerequisite becomes a passing result.
- A Node/Swift baseline result is mixed into the ordinary release result.
- Retiring a direct TypeScript SDK suite silently loses its retained positive assertions.
- Private A/B workers share one app's environment, settings or engine socket.
- EOF or stale-owner cleanup replays work, stops a replaced owner, or removes a live socket.
- A source split loses an assertion, changes execution order or skips the original cleanup owner.

## Entrypoints

`MACOS_COMPUTER_USE_E2E_RUNTIME=rust` is the default. `scripts/product-entrypoints.ts`
selects the candidate from its Rust build manifest, verifies executable hashes, and runs the
signed bundle's public `mcu mcp`, `mcu gateway` or CLI command. Public tests reject migration
probe mode and a legacy-server fallback. `APP_PATH` can target a missing/outdated app during a
negative CLI case; `E2E_PRODUCT_APP_PATH` keeps that case's CLI executable bound to the actual
signed candidate.

`NativeWorker` remains a development client. In the Rust lane it uses the real public
`mcu worker-stdio` / `mcu worker-daemon SOCKET` JSON transport. Rust owns every method adapter.
Read/control probes use `--no-launch`; stale owners are inspected with `mcu status` and stopped
with the instance UUID read from that response. No test-side tool/result translation exists.

The stable staged Rust bundle remains at the original test-worker path. Private VM contexts
select a real signed app instance with an owned 0700 socket parent. Their typed socket is
`SOCKET_PATH + '.engine'`; direct engine-host diagnostics may use another explicitly private
socket. The shared private environment helper sets the required VM/test/preview flags and
never relaxes the product's kernel, owner or socket checks. The default product singleton is
unchanged.

Internal probes explicitly set `MIGRATION_PROBE=1` and `RUST_CONNECTED_SERVER=0`; an existing
app-owned `ENGINE_SOCKET` remains usable. Public clients explicitly use probe 0 and connected
mode 1. Results distinguish production, migration-probe and legacy-baseline surfaces.

## Preparation and receipts

The preparation order is source checks, Rust lint, eval typecheck, build, then the mandatory
production catalog budget. `check:source` needs no product binary. `check:catalog` uses the
signed candidate's authoritative `mcu-server --catalog` path. That path parses static catalog
and result-shape configuration before recovery, telemetry, native engine, JavaScript or UI
initialization. It does not contact an app or request permissions.

`bun run check` runs both source and catalog checks against the current prepared candidate.
Preparation receipt version 2 requires all five successful, hashed step logs, plus unchanged
source, dependency, toolchain and build evidence. Version 1 and four-step receipts fail closed.
The workflow-prepared E2E asserts ordering, refusal and reuse without rerunning preparation.

## Release matrix

The integration owner runs builds and all VM operations, in sequence. No host E2E, installation,
permission prompt, app activation or paid call is part of this worker's preparation.

```sh
# After the production build command has been cut over to the Rust builder:
MACOS_COMPUTER_USE_UNIVERSAL=1 bun run vm prepare --all
bun run vm verify --prepared /absolute/session/prepared.json --all --os 27

# Focused follow-up in a fresh preparation if source changed:
bun run vm verify --suite protocol --suite runtime --suite cancellation \
  --suite permissions --suite cli --suite doctor --suite retained-contracts --os 27

# Existing lower-level builder, if a candidate must be assembled explicitly:
MACOS_COMPUTER_USE_UNIVERSAL=1 bun scripts/build-rust-app.ts \
  --out 'build/macOS Computer Use Worker.app'
```

`universal` is registered in the ordinary matrix. It inspects the prebuilt Rust candidate and
all seven product executables, signing identities, hashes, both architecture slices and minimum
OS version. It runs harmless real CLI/catalog entrypoints per available architecture. It never
rebuilds a legacy product or installs Rosetta. Missing universal preparation or Rosetta produces
a blocked artifact and nonzero exit.

The accepted release boundary is local development signing, VM display coverage and the
documented/exercised JavaScript APIs. Public notarization, physical rotated/mixed-density
hardware coverage and arbitrary native Node addons are excluded and never reported as tested.

## Retained legacy comparisons

`legacy-baseline-*` suite names are explicit, excluded from ordinary selection and adaptive
source selection, and never count as Rust acceptance. Prepare the historical Node/Swift
artifacts separately, including `build/legacy/macOS Computer Use Worker.app` and its matching
`dist/*.js`, before selecting a comparison lane. The VM runner syncs that explicit baseline
bundle only when requested. There is no automatic product fallback.

Direct SDK/browser protocol and old installer expectations live in those comparison lanes.
`scripts/retained-suite-coverage.ts` names their production owners and remaining exact assertion
gaps. `retained-contracts` writes that inventory to an artifact and reports blocked while a
genuine retained assertion lacks a production mapping. Focused compatibility aliases also
check their own inventory first. A mapped suite must still pass against the real product in
the release matrix; a source mapping is not runtime evidence.

The runner records full ordinary coverage separately from a focused pass, preserves blocked
outcomes, and sets `releaseAcceptance` only for a complete passing ordinary matrix with actual
production evidence and no legacy comparison results. Unconfirmed private engine cleanup
retains its socket directory and writes a failed artifact instead of silently deleting a live
endpoint.

## Paid benchmark admission

The supported paid path is the aggregate orchestrator, with one remaining allowance across all
selected families and infrastructure attempts:

```sh
bun run vm bench 15 --suite macarena --suite macosworld-port --suite osworld-port \
  --max-usd 25 --approved
```

The host fingerprints the signed Rust CLI/server/app and bundle manifest. The lab copies that
bundle and its matching extension, retires only the old runtimes in its dedicated product
folder, registers the Rust native host, and checks actual guest file hashes before model calls.
Both the model and full-profile readiness probes use the real public `mcu mcp` command.

Each paid call first obtains the official no-cost token count. The reservation includes a
protocol margin, the highest configured input/cache-write rate and the full output allowance.
Unknown counts prevent paid dispatch. SDK retries and opt-in server fallback are disabled;
serving model, cache TTL and usage counters are checked. Pricing sources and verification date
are written to the plan and version 2 spend receipt.

A durable pending record is written before a model request. A lost response, invalid usage or
unconfirmed accounting leaves spending unresolved: no episode retry, resume or next family is
authorized by that receipt. Reported usage is debited across known infrastructure retries. An
old receipt or larger resume cap is refused. Reconciliation must establish prior spending
before any new allocation; another command never creates another $25 allowance for this work.

`eval-spend` uses the real SDK and real Rust MCP against a local HTTP fixture, with a literal
non-secret test key. It drops the second model response and checks that the SDK/episode/resume
issue no additional model request. It makes zero paid calls. External CLI agent-smoke remains a
separate VM-only diagnostic and is outside this aggregate budget.
