# Distribution failure modes

Split from [Distribution](distribution.md). Written before the original implementation.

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

