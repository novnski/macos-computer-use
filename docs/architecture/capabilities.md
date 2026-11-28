# Capability routes

The signed server's `--catalog` output is authoritative for published names and schemas. Default and core advertise 16 tools; full advertises 39. This map groups all full-profile tools by the behavior an agent is changing. Names below use the `macos_` prefix except `turn_ended`. The public stdio handler normalizes against the full input schema, directs requests through the native dispatcher, shapes results and finalizes publication.

| Tools | Follow the call from `crates/mcu-server/src` | Behavioral owner in `crates/mcu-engine/src` |
| --- | --- | --- |
| turn_ended, feedback, activity | production_dispatch, production_resources | Service lifecycle/session cleanup, presentation and bounded activity state. Menu-bar rendering belongs to mcu-app. |
| permissions, consent | production_dispatch, worker permission bridge | OS grant reads and the engine's operator and consent policy. A tool caller cannot grant itself a macOS permission. |
| list_apps, start_app, activate_app, quit_app | production_dispatch, production_windows | App inventory, launch placement, focus and lifecycle operations. Preserve start/wait/cancellation distinctions. |
| menu_extras, notifications, dock, layout, window | production_dispatch, production_windows | System UI and topology reads, target/window authority and system actions. Reading geometry grants no input authority. |
| observe, find, read_text, screenshot, zoom | production_dispatch, production_perception, production_images | Observation store, perception, capture admission, leased image artifacts and output redaction. |
| blockers, wait | production_dispatch | Target-owned blocker scans, distraction tracking and bounded wait evaluation. Keep target and foreign-window visibility policies separate. |
| click, type_text, press_key, drag, move, scroll, scroll_to | production_actions | Observation consumption, focus/lease, native effect, successor readback; preferences restoration has a dedicated child process. |
| set_value, select_text, secondary_action, context_menu, menu | production_actions for targeted edits/actions; production_dispatch for menu | Native AX actions, menu read and selection, operation contracts. Set-value's generator input is `contracts/operations/set-value.v1.json`. |
| shortcuts, script | production_dispatch | Structured action and prompt policy, shortcuts storage and the app-bundled AppleScript helper. |
| record | production_dispatch, production_recording | Recording registry, ownership, bounded lifecycle and produced file links. |
| batch, workflow, teach | production_dispatch | Native batch admission/completion, saved-workflow registry, demonstration and per-session resources. |

Inspect the gateway separately when a reconnect or per-call client is involved. It owns session routing, child lifetimes, and transport recovery; the engine still owns effects. The worker compatibility entry point adapts its public calls to the same native dispatcher. CLI flags and their exit codes are owned by mcu-cli.

## Development and reference code

The Rust CLI is the delivered `mcu` executable. The former TypeScript CLI and doctor have historical distribution documentation and still typecheck. The native app is assembled from Cargo products. The entire historical Swift worker is also compiled by the full setup fixture's wildcard in `e2e/setup-ui.ts`; the preview typecheck compiles an explicit subset from `e2e/setup-preview-sources.ts`. The separate clipboard bridge build consumes `native/Clipboard.swift` and `native/ClipboardCore.swift`. They are different build targets.

The release performance baseline is rebuilt from pinned commit `c7bb87d2` in its own worktree. The live research exporter reads an ignored historical audit snapshot; its implementation hints are provenance. The frozen catalog manifest is an oracle. None of these facts alone proves a current source file is unused. In particular `src/native.ts` participates in guest permission checks, browser helpers are used by standalone E2Es, `src/repl.ts` selects a worker dynamically, and the old layout resolver checks for `src/server.ts`.

The static census at this audit examined all 841 tracked TypeScript files. TypeScript emission and Bun's import scanner initially found 1,818 distinct file-to-file edges (1,820 in the later source snapshot) and no multi-file cycle in **statically resolvable emitted imports**. Thirteen files outside the main tsconfig were separately transpiled for this census. Type-only references, runtime-computed imports, spawned executable paths and Swift compiler file lists require separate analysis. Compiler inclusion and VM synchronization are not evidence that a file is shipped or executed.

## Current developer migration

Of the 840 tracked TypeScript files at `9e7256c8`, 711 are in E2E, 59 in the retained implementation, 43 in scripts, 26 in evaluation and one in design. It also contains three tracked JavaScript files. The emitted TypeScript graph has 1,820 statically resolved local edges. The product-only build runs through the Rust developer driver. For the complete developer build, the two build entry points and their transitive local imports account for six TypeScript modules. The host VM command reaches 14 modules through static imports and the guest suite driver reaches 22, with shared modules counted in each entry point.

The 101 ordinary suite commands comprise 99 launched through Bun, one Python build-accounting check and the native distribution verifier. These counts describe the launch commands. Several suites drive native executables or run additional checks internally. [Entry points and migration inventory](planner-verification.json)

## Duplicate and alternate implementations

| Pair encountered in the census | Decision |
| --- | --- |
| Standalone guard and server guard flag | Two live entry points into one restoration implementation. Preserve both caller contracts. |
| Names in the core profile and slim schema rows | Canonicalized in mcu-tool-schema. Keep public compatibility fixture independent. |
| Native packager's three executable lists | One producer table. Installer and release verifier deliberately own independent expectations. |
| Rust and unused TypeScript prerequisite expansion | Removed the unused expansion. Retained VM command aliases with historical receipt names. |
| Blocker and distraction window ID lookup | One method on Observation; preserve the original comparison and ordering. |
| Repeated target checkpoints and modality-specific interruption mapping | Shared the identical sequences. Keep pre-effect and post-effect meaning distinct. |
| Worker and public action routing | One dispatcher and one action adapter. The worker is a compatibility caller. |
| Superseded worker implementations in Swift/TypeScript | Retained test/support/source contracts and dynamic callers. An explicit retirement of those entry points is a product change. |
| Pixel rectangles, points, display/window frames and cropped intersections | Different units and boundary conventions exist. Width/height validation, strict overlap, inclusive point membership and clipped area must be kept distinct. |
| Reader cache vs capture lease vs source/VM artifact store | Different lifetimes and trust boundaries. Type or file format similarity does not justify merging these stores. |
