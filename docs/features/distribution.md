# Distribution, setup and ecosystem

The `mcu` command line, `mcu doctor`, client and skill installers, native-host
registration for Chromium browsers other than Chrome, and the release pipeline
(notarized universal app, DMG, Homebrew cask template, npm package layout). This is
recommendation 8 and section 8 of the competitive research, plus the "other browsers"
item of its section 6.

## Failure modes, written before implementation

Each item names the required behavior. Exit codes are part of the contract.

### CLI (`mcu`)

1. **Observation IDs do not cross processes.** The worker keeps observations and
   element IDs per socket connection (`native/Daemon.swift` creates one `Worker` per
   client), so an ID printed by one `mcu observe` is unknown to the next `mcu click`.
   A one-shot action must observe and act on one connection, and identify its target
   by attributes (role, title, value, description) or window coordinates, never by an
   element ID from an earlier command. `--element <id>` is refused with a pointer to
   selectors.
2. **Selector matches nothing.** `element_not_found` (exit 1) without dispatching; when
   the observation was truncated, the message says so and suggests `--limit`/`--depth`.
3. **Selector matches several elements.** `ambiguous_element` (exit 1) listing up to ten
   candidates; nothing is dispatched. `--nth <n>` picks one explicitly, never implicitly.
4. **Secure fields.** A selector never matches on a redacted value (`[REDACTED]`), and the
   CLI never prints secure values (the worker already redacts them).
5. **Uncertain outcome.** A timeout or dropped connection during an action is exit 3,
   `outcome_unknown`, with "observe before deciding; never replay". The CLI never retries
   an action, and never re-runs an action after re-launching the worker.
6. **Worker unreachable.** Missing app bundle, a launch that never answers, or (with
   `--no-launch`) no running worker: exit 2 with the cause. The CLI launches the worker the
   same way MCP clients do (LaunchServices, `open -g`), so permissions belong to the worker
   identity, not to the terminal.
7. **Usage errors.** Unknown command, missing argument, bad number or enum: exit 64 with
   the command's usage, before any worker request.
8. **Screenshot file.** `--out` is required; the parent directory must exist; an existing
   file is not overwritten without `--force`; the PNG is written to a temporary name and
   renamed, so a failed capture never leaves a truncated or blank file. Missing Screen
   Recording or a pending confirmation is the worker's error, not an empty image.
9. **Output.** `--json` prints exactly one JSON document on stdout (`{ok, data}` or
   `{ok:false, error:{code,message,details}}`), the same shape as MCP structured content.
   Diagnostics go to stderr. Human output never includes image bytes.
10. **Long waits.** `mcu wait` can block up to 120 s; Ctrl-C closes the connection, which
    the worker treats as cancellation (`wait_cancelled`), and exits 130.
11. **Foreground.** The CLI defaults to background delivery like the tools. `--foreground`
    passes through to the worker, which still applies the user's foreground policy.

### Doctor (`mcu doctor [--json]`)

12. **Exit codes.** 0 ok, 1 degraded (a required check failed or warned), 2 unreachable
    (no app bundle or no answering worker). Optional features (browsers, gateway, clients)
    never make the result degraded by being absent, only by being broken.
13. **Never prompt.** Doctor never requests a permission, never opens System Settings and
    never answers a macOS prompt. The live Screen Recording capture runs only when the
    stored grant is present (`CGPreflightScreenCaptureAccess`); otherwise macOS would show
    its first-time prompt. `--passive` skips the live AX read and capture entirely.
14. **Live, not inferred.** Accessibility is confirmed by a real AX read of another
    process (the Dock's item list); Screen Recording by the worker's bounded 2×2-pixel
    ScreenCaptureKit check (`recheckScreenCapture`). A stored grant whose live check fails
    (stale CDHash grant, pending confirmation) is reported as degraded, with the reason.
15. **Which app.** Doctor reports the bundle it would launch (env override, enclosing
    bundle, `~/Applications`, `/Applications`, the checkout's build) and the running
    worker's bundle and build ID. A running worker on an older build is a warning.
16. **Signature.** Ad-hoc signature: degraded (grants reset with every build). Signature
    that fails `codesign --verify --strict`: degraded. The designated requirement and
    signing authority are reported verbatim. Notarization (`spctl`) is reported, and is
    only a warning for a Developer ID-signed bundle that macOS rejects.
17. **Doctor must not start things that persist.** It may launch the worker (as any client
    would) unless `--no-launch`; it never starts the gateway daemon or a browser.
18. **Browser state.** Report every detected Chromium browser, whether its native-host
    manifest exists, whether it points at an existing launcher, whether its
    `allowed_origins` matches this extension's ID, and whether a live extension connection
    answers. A manifest owned by a different checkout is reported, not changed.
19. **Bounded.** Every probe has a timeout (worker 3 s per request, capture 5 s, browser
    status 1 s, `codesign`/`spctl` 10 s), so a hung component reports itself instead of
    hanging doctor.

### Client installers (`mcu install-client <client>`)

20. **Real configs in tests.** Every path derives from `$HOME` (and the client's own
    override such as `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `XDG_CONFIG_HOME`), so tests run with
    a temporary `HOME` and never touch the user's files. The result lists every path written.
21. **Idempotent.** An entry that already matches is `unchanged`: no write, no backup.
22. **Preserve everything else.** Other servers, unrelated settings, key order and the
    user's extra fields on our entry (for example `env`) are kept.
23. **Backup.** Before changing an existing file, copy its exact bytes to
    `<file>.mcu-backup-<UTC timestamp>`; the write is atomic (temporary file, then rename) and
    keeps the file's mode.
24. **Symlinked config.** A config that is a symlink (dotfile managers) is written at its
    target; the link stays a link.
25. **Unparseable or commented config.** Invalid JSON/TOML: refuse (`config_parse_error`),
    change nothing, print the entry to add by hand. JSON with comments (`opencode.jsonc`,
    VS Code's `mcp.json`) would lose its comments when rewritten: refuse
    (`config_has_comments`) unless `--force`, and print the entry.
26. **Unexpected shape.** `mcpServers` (or `servers`, `mcp`, `mcp_servers`) that is not an
    object, or Codex's inline `mcp_servers = {…}` table: refuse (`config_shape_unsupported`).
27. **Ephemeral paths.** Never write a path that disappears: a Node from a per-shell
    `fnm_multishells` directory or a temporary directory is resolved to its real path, or
    `/opt/homebrew/bin/node` / `/usr/local/bin/node` when those satisfy the engine range.
    When the CLI itself runs from an `npx` cache, the entry uses `npx -y
    macos-computer-use@<version> mcp` instead of a cache path.
28. **Node version.** A Node outside `>=22 <26` is refused (`node_unsupported`) unless
    `--node` names one explicitly.
29. **Dry run.** `--dry-run` writes nothing (no directories, no backups) and prints the
    action (`create`, `update`, `unchanged`) with the exact entry.
30. **Gateway.** `--gateway` writes `dist/gateway.js` for clients that reconnect per call;
    the default stays the persistent `dist/server.js`.
31. **Concurrent client rewrite.** Claude Code rewrites `~/.claude.json` itself. The file is
    re-read immediately before the atomic rename and the write is refused
    (`config_changed_concurrently`) if it changed since it was parsed.

### Skill (`skills/macos-computer-use/SKILL.md`, `mcu install-skill`)

32. **Frontmatter.** `name` and `description` are present, single-line and within Codex's
    and Claude's length limits, or the skill is skipped by the client.
33. **Install targets.** `$CLAUDE_CONFIG_DIR/skills` or `~/.claude/skills`, and
    `$CODEX_HOME/skills` or `~/.codex/skills`, one directory deep.
34. **Existing skill.** Identical: `unchanged`. Different: the old directory is renamed to a
    backup before the new copy is written. A skill directory that is itself a symlink is
    refused (`skill_is_symlink`) unless `--force`; a symlinked `skills/` parent is followed and
    its real path is reported.
35. **Content honesty.** The skill teaches only behavior this server has: routing, the
    observe–act–verify loop, waits, documented error codes, and never replaying uncertain
    actions.

### Chromium browsers (`mcu install-browser`, setup)

36. **One extension ID everywhere.** The manifest's `key` gives the same ID in every
    Chromium browser; `allowed_origins` lists exactly that ID.
37. **Per-browser directories.** User-level manifests go to each browser's
    `NativeMessagingHosts` directory: Google Chrome, Chrome Beta/Dev/Canary, Chromium,
    Microsoft Edge (and Beta/Dev/Canary), Brave (and Beta/Nightly), Arc (`Arc/User Data`),
    Vivaldi (and Snapshot), Opera (and GX), Helium (`net.imput.helium`).
38. **Detection.** A browser is installed when an app with its bundle ID exists in the
    application directories (or LaunchServices finds it). Default registration covers the
    installed ones; `--browser` and `--all` choose explicitly; with none installed, Chrome
    is registered as before.
39. **Foreign manifest.** A manifest with our host name whose `path` is another launcher is
    left alone and reported (`foreign_host`) for that browser; the others still register.
    `--replace` backs it up and replaces it.
40. **Stable launcher.** The launcher script references a stable Node (item 27) and the
    absolute `browser-host.js`. Running from an `npx` cache is refused (`unstable_install`).
41. **Partial failure.** Each browser reports `created`, `updated`, `unchanged`,
    `foreign_host` or `error`; the exit code is 1 if any requested browser failed.
42. **Setup UI.** Setup's browser page names the detected browsers, opens the extensions
    page of the browser the user is likely to use (running and registered first), and keeps
    "Load unpacked in each browser" explicit. A connected browser is named from the helper's
    registry, as before. `browser-setup.json` keeps its string-only shape so an older worker
    still reads it; the per-browser list is in a separate `native-hosts.json`.

### Release (`scripts/release.ts`)

43. **Missing credentials.** No `Developer ID Application` identity: signing for
    distribution is skipped with a message naming `MACOS_COMPUTER_USE_RELEASE_IDENTITY`; no
    notary keychain profile in `MACOS_COMPUTER_USE_NOTARY_PROFILE`: notarization and stapling
    are skipped. Skipped stages are recorded, the result says `distributable: false`, and
    `--require-notarization` turns any skip into exit 1. The script never creates
    certificates or keychain profiles and never prompts for passwords.
44. **Universal.** The app must contain arm64 and x86_64 slices (`lipo -verify_arch`);
    a native-only build is refused.
45. **Hardened runtime and timestamp.** Distribution signing uses `--options runtime` and a
    secure timestamp, inner Mach-O files first; `codesign --verify --deep --strict` must pass.
46. **Notarization.** `xcrun notarytool submit --wait` with the keychain profile; a status
    other than `Accepted` fails and the log is fetched into the release folder. Nothing is
    submitted without the profile.
47. **Staple and verify.** Staple app and DMG; `stapler validate`, `spctl --assess` for the app
    (execute) and the DMG (open), `hdiutil verify`. A development-signed preview is expected
    to be rejected by `spctl` and is reported as such, never as a pass.
48. **No publishing.** The cask is rendered from `packaging/homebrew/` into the release
    folder with the version and DMG SHA-256, and the npm package is assembled and checked
    with `npm pack --dry-run`. Nothing is pushed, tapped or published.
49. **Embedded runtime.** The release app carries the MCP server, gateway, CLI, extension and
    skill under `Contents/Resources/mcp`, sealed by the app signature. Nothing writes into
    the bundle after signing (the browser launcher goes to Application Support instead).

### Added after the integration run (2026-10-16), before the fix

50. **A missing-grant test must not use a real ungranted app.** Launching an ad-hoc copy under
    its own bundle ID made macOS 27 show its "Device Control and Data Access" (Accessibility)
    dialog on the user's screen. The granted test worker simulates the state instead:
    `--e2e-simulate-missing-grants` (native/TestSimulation.swift) is honored only together with
    the test-only grants on a private transport (`Consent.testMode`), reports both grants false,
    skips the capture check and makes every Accessibility gate refuse before any AX call. Doctor
    labels the result "simulated by the worker's test-only flag" (`detail.simulated`).
51. **Proof that nothing appeared.** The doctor and CLI suites watch the screen
    (e2e/prompt-watch.ts, see item 54 for how): any window from the permission, security and Gatekeeper agents listed
    in `ProtectedSystemUI` (native/Blockers.swift), any worker window below the menu-bar layer of
    at least 300×200 points (the 580×520 setup window, the 320×250 Settings helper panel) and the
    worker becoming frontmost fail the suite. The agent cursor (a ~100×55 layer-0 window ordered
    just above its target) and the menu-bar item are designed feedback and only recorded.
52. **mcu and doctor never open setup or activate.** They never call `request_permissions` or
    `activate_app`; a worker they start is launched with `open -g` and `--daemon`, a path that
    never shows the setup window.
53. **Suites pass the test-only grant and activity variables to `mcu`.** Otherwise a worker that
    `mcu` launches asks the user about the fixture and logs to the user's history.
54. **A suite never runs ad-hoc code it compiled.** The first screen watcher was a Swift helper
    compiled per run (ad-hoc, with `com.apple.provenance`); executing it made Gatekeeper show
    "could not verify … free of malware" (syspolicyd: `GatekeeperPolicyScanError -67018` for
    `prompt-watch`). The watcher is now a JavaScript for Automation script run by
    `/usr/bin/osascript`, an Apple platform binary, so nothing new is executed. The CLI suite's
    fixture is compiled at its own path (`build/cli-fixture/`), signed with the build's certificate
    identity (signForTests in e2e/sign.ts, the same choice as scripts/build.ts) and verified with
    `codesign --verify --strict` before launch; with no usable identity it is not launched.

    The audit runner has one explicit exception for disposable macOS guests: fixture signing
    may be ad hoc only when `MACOS_COMPUTER_USE_E2E_VM=1` and
    `sysctl kern.hv_vmm_present` both confirm the VM path. This does not change production
    signing or permit ad-hoc fixtures on the host. The signed worker is built on the host;
    signing private keys are not copied into guests.

## Contract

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

## Verification (2026-10-16, macOS 27.0.1, Apple M3 Max, final universal build)

Latest, on integration/build-out ac728f0 (merge ef407e0, then e09c81a), after the Gatekeeper fix
(item 54): doctor 19/19 (`artifacts/doctor-2026-10-16T23-04-50-270Z`), CLI 35/35
(`artifacts/cli-2026-10-16T23-04-59-434Z`), installers 59/59
(`artifacts/installers-2026-10-16T23-05-22-532Z`), run window 02:04:50–02:05:36 local. Both
screen watches recorded no window from any permission, security or Gatekeeper agent (including
CoreServicesUIAgent), no worker setup window and no worker activation. syspolicyd's log for the
window has no entry for `prompt-watch` (nothing is compiled for it any more). It does log
`GatekeeperPolicyScanError -67018` three times, all for Apple Development-signed code: twice for
the staged test worker (launched through LaunchServices; the same entry appears on every worker
launch by every suite, 148 times in the preceding 44 minutes) and once for the CLI fixture, now
signed with the same identity. Only Developer ID signing plus notarization would clear that log
entry; what the user saw was the separate alert for the ad-hoc helper, which no longer exists.

Latest, on integration/build-out d928952 (merge 8aab8a7) with the simulated missing grants and the
screen watch (items 50–53): doctor 19/19 (`artifacts/doctor-2026-10-16T22-36-44-697Z`), CLI 34/34
(`artifacts/cli-2026-10-16T22-36-53-758Z`), installers 59/59
(`artifacts/installers-2026-10-16T22-37-18-423Z`), `bun run e2e` passed with 62 steps
(`artifacts/e2e-2026-10-16T22-37-33-399Z`). Each suite's `prompt-watch.json` records no window
from the system's permission, security or Gatekeeper agents, no worker setup or helper window,
and the worker never frontmost; the CLI run recorded 45 agent-cursor and menu-bar windows. The
missing-grant report came from the granted test worker with the simulation flag (app and
signature ok, both grants failing with "[simulated by the worker's test-only flag]", no capture).

On integration/build-out c71039d (wave 1 merged, app rules off by default), after the fixes in
cdfc606: installers 59/59 (`artifacts/installers-2026-10-16T22-09-47-380Z`), doctor 15/15
(`artifacts/doctor-2026-10-16T22-10-02-086Z`, app rules reported as `info`, `settings.enforced`
false), CLI 30/30 (`artifacts/cli-2026-10-16T22-10-06-377Z`), `bun run e2e` passed with 60 steps
(`artifacts/e2e-2026-10-16T22-10-30-099Z`). Two suite defects were found there and fixed:

- The CLI and doctor suites spawned `mcu` with a hand-built environment that dropped
  `MACOS_COMPUTER_USE_E2E_TEST_GRANTS` and `MACOS_COMPUTER_USE_ACTIVITY_DIR`, so the worker `mcu`
  launched had no test-only fixture grants (consent prompts reached the user's screen while app
  rules were on by default) and logged to the user's activity history. Both suites now pass the
  variables through, and the CLI suite asserts the grant through `mcu doctor`.
- An interrupted CLI run left its fixture running; `wait --terminated --bundle` then waited for
  that unrelated process too. The check now waits on the fixture's PID, and both suites clean up
  their fixture and workers on SIGINT and SIGTERM.

After merging main at 4acd59c, the same suites passed again on the merged code: installers 59/59
(`artifacts/installers-2026-10-16T20-04-27-310Z`), doctor 14/14
(`artifacts/doctor-2026-10-16T20-04-40-556Z`), CLI 29/29 (`artifacts/cli-2026-10-16T20-04-44-386Z`),
`bun run e2e` passed with 50 steps (`artifacts/e2e-2026-10-16T20-05-04-271Z`), and the release
preview was rebuilt and verified (`artifacts/release-2026-10-16T20-05-31-424Z`). The tables below
are the pre-merge run.

| Suite | Result | Artifact |
| --- | --- | --- |
| `bun e2e/installers.ts` | 59/59 | `artifacts/installers-2026-10-16T19-58-20-319Z/result.json` |
| `bun e2e/doctor.ts` | 14/14, 0 blocked | `artifacts/doctor-2026-10-16T19-58-33-509Z/result.json` |
| `bun e2e/cli.ts` | 29/29, 0 blocked | `artifacts/cli-2026-10-16T19-58-37-774Z/result.json` |
| `bun scripts/release.ts` | preview built and verified; distribution stages skipped (no Developer ID identity, no notary profile) | `artifacts/release-2026-10-16T19-55-46-372Z/result.json` (and `hardened-runtime.log`) |
| `bun run e2e` (regression) | passed, 43 steps; foreground and full-screen steps skipped by policy | `artifacts/e2e-2026-10-16T19-58-57-474Z/result.json` |

- **Installers** ran every client (Claude Code, Claude Desktop, Codex, Cursor, Gemini CLI,
  opencode, VS Code), the skill and the browser registration in a temporary HOME with fake
  browser bundles. They checked create/unchanged/update with exact-byte backups, preservation of
  other servers, key order, comments in Codex's TOML and the entry's `env`, refusals that leave
  files byte-identical, a symlinked config, `CODEX_HOME`/`CLAUDE_CONFIG_DIR`, a foreign native
  host left alone and then replaced, and the registered launcher answering a real
  native-messaging `hello` with `ready`. The user's real configs, skills and manifests hashed the
  same before and after, and no backup or temporary file appeared in the real HOME.
- **Doctor** launched the staged signed worker through LaunchServices, read 13 Dock items through
  Accessibility and confirmed Screen Recording with the 2×2 capture (exit 0). `--passive` probed
  neither. `--no-launch` on an unused socket exited 2 and left no socket; a missing app exited 2
  without launching. An ad-hoc copy under its own bundle ID (never granted) was reachable, failed
  Accessibility and Screen Recording, was reported ad-hoc, attempted no capture, and exited 1.
  (That copy was later found to raise macOS 27's Accessibility dialog and was replaced by the
  simulation in item 50.)
- **CLI** drove the native fixture by PID in separate `mcu` processes: background click, `set`,
  secure-field refusal, click-to-focus + `cmd+a` + Unicode `type`, scroll by `--nth`, a wait that
  ended on another command's click, a wait timeout, menu listing, a screenshot (PNG of the window,
  no overwrite without `--force`), Quit through the menu in the background and `wait --terminated`.
  Ambiguous and missing selectors dispatched nothing (fixture click count unchanged). A fake
  worker that drops the connection on `act` made the CLI exit 3 with `outcome_unknown`, and it
  received exactly one `act`. The fixture never became frontmost; no alert sound was attempted.
- **Release**: universal build (arm64 + x86_64), runtime embedded with 14 production packages,
  hardened runtime, `codesign --verify --deep --strict`, mounted-DMG verification, `hdiutil
  verify`, the embedded CLI finding its enclosing worker, `npm pack` (16 files) and the npx
  layout writing `npx -y macos-computer-use@0.1.0 mcp` and refusing `install-browser`, the cask
  rendered with the DMG's SHA-256 and `ruby -c` clean. Gatekeeper and stapler rejected the app and
  DMG, which is the expected result for a preview that is not notarized.
- **Hardened runtime**: the staged release app, launched through LaunchServices on a private
  socket, kept the Accessibility and Screen Recording grants (same designated requirement) and
  listed Finder's menus through Accessibility.

### Not verified

- Developer ID signing, notarization and stapling: no Developer ID Application certificate or
  notary keychain profile exists on this Mac, and creating them is the account holder's step.
  The notarytool, stapler and secure-timestamp paths have not run.
- Capture, input and clipboard under the hardened runtime beyond the AX menu read: launching a
  capture from a new bundle path could raise the Screen Recording confirmation on the user's
  screen, so it was not attempted outside the stable test-worker path.
- Setup's browser page with the new wording: `bun e2e/setup-ui.ts` runs only with
  `MACOS_COMPUTER_USE_E2E_FOREGROUND=1`, which is not allowed on this Mac, and the VMs belong to
  another session. The Swift sources and the preview harness typecheck.
- Native-host manifests in each real browser other than Chrome: directories follow Chromium's
  `<user data dir>/NativeMessagingHosts` rule and match the folders other extensions (1Password,
  Claude) already use on this Mac for Arc, Opera and Helium; loading the extension in Edge, Brave,
  Arc, Vivaldi, Opera or Helium was not exercised.
- `npx` from the registry, the Homebrew cask through `brew` and the DMG on a clean Mac: nothing
  was published.
