# Proposal 5 Share common JavaScript between packaged entrypoints

Prepared 1 November 2026 against `main` at `c7bb87d2`. This is a proposed implementation plan. Verify the current production runtime and file ownership before starting.

**Status, 7 November 2026.** Shared chunks do not apply: the shipped graph is native Rust and has no Node bundles. The manifest-driven packaging this proposal asked for is implemented against that graph. See [Package manifest](../features/distribution.md#package-manifest-rust-graph). The text below is the original proposal.

Read the [overview and shared verification workflow](../COMPLEXITY-REDUCTION-IMPLEMENTATION-BRIEF.md) alongside this proposal. Preserve all capabilities and unrelated work; write failure cases and native-fixture E2E scenarios before implementation. Run E2Es only in the existing VM workflow, add no unit tests, and do not replay uncertain actions. Benchmarks require the authorization and cost cap described in the overview.


## Existing behavior and opportunity

[scripts/build.ts](../../scripts/build.ts) bundles six Node entrypoints: server, gateway, evaluator worker, service worker, browser host, and CLI. The configuration does not enable shared splitting. External dependencies such as the MCP packages, Zod, Playwright, and ws are separate from these bundled sources.

[scripts/release.ts](../../scripts/release.ts) copies a fixed list of six JavaScript files through `runtimeFiles`. Enabling shared chunks without updating that packaging logic would produce incomplete distributions.

The duplication to measure is common code inside entrypoint bundles. Shared chunks will not deduplicate already-external dependency packages, remove Node, or automatically reduce memory across processes.

## Proposed design

Build the six entrypoints as ESM with shared chunks, preserving their stable public filenames and process roles. Let build metadata define the complete runtime artifact set. Package those files and their transitive imports, rather than maintaining a hand-edited shipping list.

Illustrative configuration to verify against the installed Bun API:

```ts
const result = await Bun.build({
  entrypoints: runtimeEntrypoints,
  outdir: runtimeStage,
  target: "node",
  format: "esm",
  splitting: true,
  naming: {
    entry: "[name].[ext]",
    chunk: "chunks/[name]-[hash].[ext]",
    asset: "assets/[name]-[hash].[ext]",
  },
  external: existingRuntimeExternals,
});
```

This is proposed build configuration, not an instruction to replace the full build script. Preserve signing, manifests, native artifacts, extension packaging, file modes, and source provenance.

A runtime artifact manifest should record stable entrypoints, all emitted runtime files, relative paths, byte sizes, and hashes. Validate paths remain within staging. Build into a clean staging directory and promote one complete generation so old entrypoints cannot resolve new or missing chunks.

For example, the manifest can have `schemaVersion`, `buildId`, an `entrypoints` map such as `{"cli":"cli.js","server":"server.js"}`, and `files` records with `path`, `kind`, `bytes`, and `sha256`. Paths are relative to the runtime output directory. Include emitted JavaScript, required assets, and sourcemaps according to the existing distribution policy; keep extension and native artifacts in their existing packaging paths. Packaging verifies every listed hash and refuses missing files. Generate the manifest after bundling and before the existing signing/provenance steps.

## Implementation sequence

1. Confirm that JavaScript remains in the production distribution. If the production runtime has migrated to Rust, reassess this proposal against the actual shipped artifact set.
2. Establish a matching-source baseline: raw and compressed sizes for the six bundles, dependencies, extension, native code, and total package. Measure or inspect duplicated modules before claiming savings.
3. Enable splitting in a staging build. Keep entrypoint names and external-dependency decisions unchanged initially. Avoid combining this experiment with minification or dependency upgrades.
4. Audit every runtime `import.meta.url`, relative resource lookup, worker spawn path, and executable wrapper. Code moved into a chunk may resolve resources relative to a different directory.
5. Generate the artifact manifest from actual outputs. Update release/npm copy routines, VM synchronization or receipt allowlists, and signature/provenance inputs that assume the old six-file layout.
6. Package a candidate and verify all entrypoints from that package in the VM. Ensure they cannot accidentally resolve missing chunks or dependencies from the checkout.
7. Compare size and startup with the same source, toolchain, architecture, and dependency lockfile. Consider lazy imports separately only if measurements justify them.

Likely owners: `scripts/build.ts`, `scripts/release.ts`, package templates under `packaging/npm/`, runtime path helpers, and relevant package/VM artifact manifests. Worker behavior should not change simply because its code moves to a chunk.

## Failure cases to capture before coding

- A package includes entrypoints but omits a required chunk or asset.
- `import.meta.url` resolves a worker, app, extension, or resource from the wrong directory.
- A CLI entrypoint loses executable mode or its expected launcher behavior.
- A local checkout masks a missing package dependency during testing.
- Partial upgrades mix entrypoints and chunks from different builds.
- Signing or provenance excludes newly emitted runtime files.
- Shared module initialization changes side-effect ordering, exposes a cycle, or starts an unwanted worker.
- More module opens and resolutions increase cold startup enough to offset size savings.
- Removing sourcemaps or runtime assets is incorrectly counted as deduplication while degrading an existing supported feature.

## E2E acceptance and evidence

Use `runtime`, `gateway`, `browser-host`, `cli`, `installers`, `doctor`, and `native` where touched. Launch the packaged copies of all six entrypoints in the guest. Exercise evaluator creation/reset, service calls, browser-host connection, gateway reconnect, and CLI commands against the native fixture. Move the package to a different path and make the checkout unavailable to module resolution.

Retain the runtime manifest, import/resource audit, package file inventory, per-entrypoint smoke result, package hashes, and native fixture result. A deliberately incomplete package must fail clearly. Do not mutate a signed candidate in place and then treat its resulting signature failure as a test of module resolution; use a separate test artifact for that case.

Under an approved performance plan, compare uncompressed and distributable sizes, number of files, cold/warm startup, and time to first successful fixture operation. Shared chunks are acceptable only if the measured size benefit is worthwhile and startup remains within an agreed tolerance.

## First deliverable and rollback

Deliver splitting, manifest-driven packaging, and packaged-entrypoint E2Es together. Roll back using the complete previous package generation. Preserve process separation; moving common code into a shared file does not require merging workers or their mutable state.
