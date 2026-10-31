# Retained JavaScript utilities: failure inventory and acceptance

Written before implementation, 2026-10-31. The retained contract is the real Node REPL
in `src/repl-worker.ts`, its callers in `e2e/runtime.ts` and `e2e/cancellation.ts`,
and the persistent-cell contract in `docs/RUST-MIGRATION.md`.

Failure cases to prevent:

1. `Buffer.from`, byte views, encoding conversions or filesystem reads alter image bytes.
2. Missing `require('fs')` or `node:fs` prevents reading/writing retained user artifacts.
3. Promise filesystem calls, callback filesystem calls or module loading perform work after
   a cell fails, times out, resets, is cancelled or disconnects. No operation is replayed.
4. Relative CommonJS dependencies resolve against the wrong directory; JSON, package main,
   index files, module caching, cycles or `require.resolve` change observable results.
5. Runtime path metadata is absent, mutable, fabricated as Node, or discloses extra environment
   variables in `nodeRepl.env`. Request metadata retains the legacy null value.
6. Named writes append old values instead of replacing them; malformed item IDs are accepted.
7. Promised image emission is lost on success or an ordinary error; image MIME follows a supplied
   label instead of decoded bytes; file/data URLs or complete GIF/JPEG/WebP images are rejected.
8. Malformed or oversized images allocate an unbounded frame or leak private bytes into errors.
9. Registered browser callbacks inherit a later cell's authority, or module-created timers escape
   cell cleanup. Ordinary saved objects and already loaded modules remain reusable.
10. A compatibility implementation quietly executes Node/Bun, or unsupported builtin/native addon
    behavior is represented as successful Node compatibility.
11. Rich clipboard items within their retained binary budgets fail the generic 1 MiB JSON limit;
    increasing that narrow transfer budget accidentally permits oversized unrelated bridge calls.
12. Disconnect emits session cleanup before the JavaScript actor has finished active/queued work
    and destroyed its isolate; an idle barrier blocks indefinitely on a full queue or idle actor.
13. Upload bytes are forced through JSON, truncated to 500 KiB, left readable in a public temp
    directory, deleted before Chrome consumes them, or retained beyond their browser/session owner.
14. Browser handles lose their real frame, serialize opaque objects into page code, reuse disposed
    or navigated objects, or bypass capture privacy through ElementHandle screenshots.

Acceptance uses the real Rust MCP process in the VM-only `rust-js` and `rust-js-images` suites.
Utility E2Es retain round-trip binary files, JSON/CommonJS fixtures, cancellation markers and
structured receipts beneath the suite artifact directory. The central integration lane runs
Cargo checks, full build, lint and VM suites; this worktree does not launch host fixtures or VMs.

Implemented utility surface: `Buffer` byte views, codecs and numeric reads/writes;
`TextEncoder`/`TextDecoder`; `URL`/`URLSearchParams`; CommonJS `require`, `require.resolve`,
cache/cycles, relative/absolute files, JSON, package `main` and directory indexes; QuickJS ESM
imports of builtin namespaces and `.mjs`/package `type:module` files. Builtins include `fs`,
`fs/promises`, `path`, `path/posix`, `os`, `url`, `util`, `util/types`, `buffer`, `process`,
`module`, `events`, `assert`, `assert/strict`, `timers`, `timers/promises`, `querystring` and
`string_decoder`. Filesystem operations include sync/promise/callback file reads/writes/appends,
metadata, directory listing/creation/removal, rename/copy, symbolic links, mode and truncation.
Reads, writes and copies are bounded to regular files and 16 MiB with checks per 64 KiB chunk.
`nodeRepl` metadata retains its frozen four-variable environment view and null request metadata.
The `process` facade identifies the real Rust process and QuickJS version; it never reports a
fabricated Node version. Its mutable environment object is scoped to the isolate.

This does **not** implement the Node ABI or all Node builtins: native addons, child-process,
network/HTTP, stream, crypto/zlib, filesystem descriptors/watchers and package `exports` conditions
remain outside this utility implementation. A dependency using one of those APIs cannot be
claimed compatible merely because its CommonJS entrypoint resolves. No retained positive test
has been changed into an unsupported assertion. The ordinary legacy runtime suite still contains
Node-process-topology assumptions and requires the integration lane's production-entrypoint
adaptation; the added Rust suites cover real bytes and effects rather than claiming Node itself.

The approved release boundary is Rust-only, preserving documented and exercised JavaScript
product APIs. Arbitrary Node-native addons are explicitly outside that release scope. This
boundary does not exempt any existing positive product-documentation or E2E behavior.

Application-content labeling belongs to each cell's `JsCallContext`: `mark_app_content()` sets
its independent atomic flag, and `JsResult.read_app_content` preserves it on success or failure.
Queue admission and pure-JavaScript cells do not inherit another cell's read label.

Browser handles retain their real tab/frame/loader identity, support owned handle arguments,
primitive values, properties, element queries/actions, frame lookup, screenshots and disposal.
The context helper enumerates actual task-selected/created pages and creates pages through that
same browser owner. It does not claim to enumerate all profile contexts or expose profile cookies.
Upload staging uses a separate binary bridge, bounded at 60 MiB per file, with the browser session
owning private files and their lifetime. It does not encode binary upload bodies into JSON.

Static API guides have their own bounded output slot and do not consume the ordinary 24 KiB
text budget. Failed cells withhold their guide and automatically emitted app states; explicit
user output and issued images remain. A later successful entry point receives the owed guide,
while intervening pure cells keep their own output. Completion values are printed after issued
images settle and only when the cell emitted no explicit output; background diagnostics retain
the existing Rust E2E completion behavior. Reset generations restore the production guide policy.

The same private task tracker drains actually issued browser API promises, including waits and
auto-waiting actions, before success or ordinary-error replies. Awaited/caught rejections remain
observed; ignored failures fail their originating cell. Plain timers and arbitrary detached
promises do not acquire this tracking authority, and all draining uses the original cell control.

The 24,576-byte ordinary-text budget includes the truncation notice itself and respects UTF-8
boundaries. Original string byte counts are measured before bounded rendering, so truncation
receipts retain their real source size. Diagnostics reserve space before ordinary payload text.
`JsResult.guide_bytes` and `protected_output_indices` identify the actual exempt guide and
protected diagnostics/notice blocks for the server's final suffix budgeting; they are trusted
Rust output metadata, not labels inferred from user strings.

Native `observe`/`perceive` replies allow up to 16 MiB for their engine-bounded snapshots,
including retained 2,000-node Unicode reads. Their argument budget stays at 1 MiB, and their
ordinary emitted text still shares the 24 KiB output cap. Other method budgets are unchanged.
