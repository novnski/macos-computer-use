# Distribution verification, 2026-10-16

Split from [Distribution](distribution.md). Historical results for the original pipeline.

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
