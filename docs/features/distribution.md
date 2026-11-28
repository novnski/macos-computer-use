# Distribution, setup and ecosystem

The `mcu` command line, `mcu doctor`, client and skill installers, native-host
registration for Chromium browsers other than Chrome, and the release pipeline
(notarized universal app, DMG, Homebrew cask template, npm package layout). This is
recommendation 8 and section 8 of the competitive research, plus the "other browsers"
item of its section 6.

This page describes the original release pipeline and its contracts. The older detail lives in
[its failure modes](distribution-failure-modes.md) and
[its 2026-10-16 verification](distribution-verification.md).

## Package manifest (Rust graph)

`Contents/Resources/rust-build-manifest.json` is the only package manifest. It stays `version: 1`:
`products[]` is unchanged, and `resources[]` lists every shipped file as
`{path, kind, role, mode, bytes, sha256}`. Recovery attestation reads only `products[]`, so its limit
of 64 is unaffected.

Three files cannot hash themselves into a manifest that the outer signature then seals:
the main executable, the outer `CodeResources` and the manifest itself. They carry
`sealedByBundle: true`. Their final hashes are in the external `build/rust-build-<time>.json`
(`files[]`) and in each release's `package-inventory.json`.

Where a package is refused:

| Stage | Check | Failure |
| --- | --- | --- |
| Native build, before signing and after | `inventory::verify` in `crates/mcu-dev/src/inventory.rs` | Build fails and nothing is promoted |
| Release | Independent distribution checks, plus source commit and version and the extracted DMG/npm payloads | Release fails; non-empty `--out` is refused |
| `mcu install`, `repair`, `rollback` | `crates/mcu-cli/src/package_inventory.rs`, before the signature checks | `package_incomplete`, exit 1, and the installation is unchanged |

The native producer uses the typed executable table in `mcu-dev/src/macho.rs`. The installer and guest verifier have independent required-file expectations. The historical extension packaging checks followed references from `manifest.json` and `setup.html`. Only an app that is already
installed (`rollback`, or `repair` in place) may predate `resources[]`; a fresh `install` may not.

`bun scripts/release-rust.ts --skip-build --test-package --candidate APP --out DIR` runs every
packaging step on an existing app for E2Es. It accepts a native or dirty build and always reports
`distributable: false`.

`bun run build` also prepares the upgrade suites' inputs in `dist/`: `rust-previous.app`, built from
the newest release tag behind `HEAD` or else the merge-base with `main`, and
`rust-signed-incomplete.app`, a validly signed copy that lost one file. `dist/` reaches the guest with
the ordinary source sync, so `rust-distribution`, `rust-distribution-upgrade` and
`rust-distribution-package` run in any `vm run`. See
[the Rust distribution page](rust-distribution.md#upgrade-inputs) for the selection, reuse and provenance.
`bun scripts/build-e2e-support.ts --prepare-previous REF` replaces them with another commit until the
next build; REF must already contain `resources[]`, because `mcu install` refuses a fresh install
without it.

`rust-distribution-upgrade` is `rust-distribution --no-capture`. A newly installed app raises a macOS
Screen Recording alert on its first capture; `rust-distribution` answers it with Allow and leaves no
alert behind, so it no longer has to run after other capturing suites.

## Historical TypeScript distribution contract

The source paths and JavaScript entry points below describe the retained implementation and its fixtures. For the current native CLI and doctor, use `crates/mcu-cli` and the [project README](../../README.md). The signed package contract above applies to the Rust product.


### `mcu` (src/cli.ts)

| Command | Worker method | Notes |
| --- | --- | --- |
| `permissions [--recheck-capture]` | `permissions` | `--recheck-capture` runs the bounded capture check |
| `apps [--all]` | `list_apps` | `--all` adds accessory and system UI processes |
| `observe <app>` | `observe` | `--limit`, `--depth`, `--window`, `--menu-bar`; human output omits element IDs |
| `screenshot <app> --out FILE` | `screenshot` | temporary file then rename; `--force` to replace |
| `click <app> <selector or --x --y>` | `observe`, `act` click | `--button`, `--count`, `--foreground` |
| `set <app> <text> <selector>` | `observe`, `act` set_value | |
| `type <app> <text>` | `observe`, `act` type_text | focused field, no clipboard |
| `key <app> <keys>` | `observe`, `act` press_key | `cmd+s`, `enter`, `shift+tab` |
| `scroll <app> [selector or --x --y]` | `observe`, `act` scroll | default target: the first scroll area |
| `wait [<app>] <conditions>` | `wait` | `--appears/--disappears/--enabled/--focused` with a selector, `--window-created/--window-closed [--type]`, `--launched B`, `--terminated [--bundle B]`, `--settle`, `--file P [--stable]`, `--condition JSON`, `--all`, `--timeout` |
| `menu <app> [--menu M]` / `menu <app> "A > B"` | `menu` / `observe`, `act` menu_invoke | invoke runs in the background |
| `layout` | `macos_layout` | |
| `doctor`, `install-client`, `install-skill`, `install-browser`, `browsers`, `version` | — | see below |
| `mcp`, `gateway` | — | run `dist/server.js` or `dist/gateway.js` (what clients launch) |

Selectors: `--role` (exact, `button` means `AXButton`), `--title`, `--description`, `--label`
(title or description), `--value` (never a secure value), substring unless `--exact`, `--nth`
to pick one of several. `--json` prints `{ok, data}` or `{ok: false, error: {code, message,
details}}`. Exit codes: 0 ok, 1 error, 2 worker unreachable, 3 outcome unknown, 64 usage,
130 interrupted. `--no-launch` never starts the worker. The CLI connects with
`WorkerConnection` (src/worker-connection.ts), which never restarts a running worker; when
none answers it launches the installed one through the same `NativeWorker` path as MCP clients.

### Doctor (src/doctor.ts)

Checks, in order: `runtime`, `node`, `app`, `signature`, `worker`, `accessibility`,
`screen_recording`, `consent`, `browsers`, `gateway`, `clients`, `skill`. `consent` reports the
user's app rules (`settings.enforced`, counts of always-allowed, denied and changed apps, open
prompts) from the worker's `consent` read and is always `info`: rules off is the default, and
only the user changes them. Each has `status` (`ok`, `warn`,
`fail`, `info`, `skip`), a one-line `summary` and `detail`. `fail`/`warn` make the result
`degraded` (exit 1); a missing app or an unreachable worker makes it `unreachable` (exit 2).
`accessibility.detail.dockItems` and `screen_recording.detail.captureAttempted` record what
was actually probed; `detail.simulated` marks a test worker's simulated missing grants.

### Installers

`install-client` writes, for the server name `macos-computer-use` (`--name` to change it):

| Client | File | Entry |
| --- | --- | --- |
| `claude` (Claude Code) | `$CLAUDE_CONFIG_DIR/.claude.json` or `~/.claude.json` | `mcpServers.<name>` `{type: "stdio", command, args}` |
| `claude-desktop` | `~/Library/Application Support/Claude/claude_desktop_config.json` | `mcpServers.<name>` `{command, args}` |
| `codex` | `$CODEX_HOME/config.toml` or `~/.codex/config.toml` | `[mcp_servers.<name>]` `command`, `args`, `tool_timeout_sec = 180` (only when absent) |
| `cursor` | `~/.cursor/mcp.json` | `mcpServers.<name>` `{command, args}` |
| `gemini` | `~/.gemini/settings.json` | `mcpServers.<name>` `{command, args}` |
| `opencode` | `$XDG_CONFIG_HOME/opencode/opencode.json` (or an existing `.jsonc`) | `mcp.<name>` `{type: "local", command: [...], enabled: true}` |
| `vscode` | `~/Library/Application Support/Code/User/mcp.json` | `servers.<name>` `{type: "stdio", command, args}` |

`command` is a stable Node 22–25 (src/layout.ts), `args` the absolute `dist/server.js`, or
`dist/gateway.js` with `--gateway` (outside a checkout the entry also sets
`MACOS_COMPUTER_USE_GATEWAY_DIR` to `~/Library/Caches/macos-computer-use/gateway`, since the
default would be inside the package). From an `npx` cache the entry is
`npx -y macos-computer-use@<version> mcp`.

`install-skill [claude|codex|all]` copies `skills/macos-computer-use/` into
`$CLAUDE_CONFIG_DIR/skills` or `~/.claude/skills`, and `$CODEX_HOME/skills` or `~/.codex/skills`.

`install-browser` writes `dev.novnski.macos_computer_use.json` into each chosen browser's
`NativeMessagingHosts` (table in `src/browsers.ts`, mirrored in `native/Browsers.swift`), the
launcher script (`build/browser-native-host` in a checkout, otherwise
`~/Library/Application Support/macOS Computer Use MCP/browser-native-host`), `browser-setup.json`
(unchanged string-only shape) and `native-hosts.json` (every browser whose manifest points at
this launcher). `scripts/install-browser.ts` (`bun run install:browser`) is the same operation.

### Release layout

| Channel | What | Notes |
| --- | --- | --- |
| DMG | `macOS Computer Use Worker.app` (universal, hardened runtime, Developer ID, notarized and stapled), `Applications` link, `README.txt` | runtime embedded in `Contents/Resources/mcp` (dist, extension, skill, production `node_modules`) |
| Homebrew cask | `packaging/homebrew/macos-computer-use.rb.template`, rendered to `Casks/macos-computer-use.rb` | installs the app, links `mcu` to the embedded `dist/cli.js`, depends on the `node` formula |
| npm | `packaging/npm/package.json`; `npx -y macos-computer-use <command>` | JavaScript only; needs the app from the DMG or cask; `license` is `UNLICENSED` until one is chosen |

`MACOS_COMPUTER_USE_RELEASE_IDENTITY`, `MACOS_COMPUTER_USE_NOTARY_PROFILE` and
`MACOS_COMPUTER_USE_RELEASE_URL` configure `scripts/release.ts`; results go to
`build/release/<version>-<time>/release.json` and `artifacts/release-<time>/result.json`.

