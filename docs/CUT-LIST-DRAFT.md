# Cut list (draft for markup)

Drafted 2026-11-10. **Applied so far (branch `novnski/park-noncore-tools`):** the parking pass
for tools and suites, see "Parking pass" at the end. Deletions are not applied. Fill in the **Your call** column, or
strike a row and write what you want instead.

- **Keep**: on the 1.0 release path. Gets fixes, tests in the release matrix, and docs.
- **Park**: code stays, the tool is not published, its suites leave the release matrix, and no
  new work starts on it until after 1.0.
- **Delete**: code, tests and docs are removed. Git history keeps them.

Sizes are approximate. They come from grouping files by name, not from reading every file.
There is no usage data to lean on: I found no host install at `~/.local/bin/mcu` and no local
activity journal, so the calls below rest on the tracker and the 2026-10-17 benchmark note.

## Three decisions that shape the rest

| # | Decision | My call | Your call | Why |
|---|---|---|---|---|
| A | JS runtime (`js`, `js_reset`): a second public API for the same native actions | Park, if B is parked | **Park** (decided 2026-11-10) | 5.5k lines plus about 4.6k of tests. RM-050 is still open. If you keep it, `macos_batch` becomes the redundant one: the benchmark note records 16 episodes with no `macos_batch` call |
| B | Browser stack (`mcu-browser`, `extension/`, Playwright-style API through `js`) | Park | **Park** (decided 2026-11-10) | About 18k lines plus about 13k of tests. It is finished and passing, so parking saves matrix time and surface, not pending work. Native control is the part other tools do not give you |
| C | Is the default `core` profile the product? | Yes, and make it the only profile | | `core` already publishes 18 tools; `full` adds 23 and `js-only` is a third variant. Three profiles means three surfaces to test |

## Tools (42 defined; `full` publishes 41 because `macos_agent_desk` is hidden)

`●` marks a tool in the default `core` profile today.

### Keep (16 tools, about 46 KB of schema)

| Tool | Core | Schema | Your call |
|---|---|---|---|
| `macos_list_apps` | ● | 1.1 KB | |
| `macos_start_app` | ● | 2.1 KB | |
| `macos_activate_app` | ● | 1.4 KB | |
| `macos_observe` | ● | 3.4 KB | |
| `macos_find` | ● | 2.0 KB | |
| `macos_screenshot` | ● | 2.6 KB | |
| `macos_zoom` | ● | 1.9 KB | |
| `macos_click` | ● | 4.3 KB | |
| `macos_type_text` | ● | 4.1 KB | |
| `macos_press_key` | ● | 3.4 KB | |
| `macos_scroll` | ● | 3.5 KB | |
| `macos_drag` | ● | 3.8 KB | |
| `macos_menu` | ● | 3.2 KB | |
| `macos_wait` | ● | 4.8 KB | |
| `macos_batch` | ● | 4.1 KB | |
| `turn_ended` | ● | 0.5 KB | |

Since the trimming pass these 16 tools cost 8.6 KB with the server instructions (was
43.2 KB): see [tool budget](features/tool-budget.md).

### Park (22 tools)

| Tool | Schema | Your call | Why |
|---|---|---|---|
| `macos_window` | 2.5 KB | | First to promote if you miss it |
| `macos_set_value` | generated | | Not in `core` today; `macos_type_text` with `mode: "replace"` covers it. I missed this tool in the first draft |
| `macos_quit_app` | 1.7 KB | | Second to promote; the app menu covers it meanwhile |
| `macos_context_menu` | 2.2 KB | | Third to promote |
| `macos_move` | 3.1 KB | | Overlaps `macos_window`; its description is also wrong (RM-080 note) |
| `macos_permissions` | 1.1 KB | | `mcu doctor` reports the same state |
| `macos_read_text` | 3.0 KB | | OCR. The model can read a screenshot itself |
| `macos_blockers` | 1.4 KB | | The `blockers` suite is one of the open failures |
| `macos_secondary_action` | 2.6 KB | | Rare AX action |
| `macos_select_text` | 2.8 KB | | Rare |
| `macos_scroll_to` | 3.5 KB | | `macos_scroll` covers it in more steps |
| `macos_layout` | 1.3 KB | | Display geometry; multi-display is out of scope |
| `macos_script` | 2.4 KB | | Needs the separate signed `mcu-scripts` helper app |
| `macos_shortcuts` | 2.9 KB | | Same helper |
| `macos_record` | 2.3 KB | | Video; `lease-video` is an open failure, RM-025B is open |
| `macos_workflow` | 1.4 KB | | Record and replay; about 6k lines of tests |
| `macos_teach` | 6.5 KB | | Largest schema of all, tooltip tours |
| `macos_activity` | 1.2 KB | | Reads the session's own action journal |
| `macos_feedback` | 1.0 KB | | Reads cursor and menu-bar state |
| `macos_menu_extras` | 2.8 KB | | Status items |
| `macos_notifications` | 1.1 KB | | Read-only banners |
| `macos_dock` | 0.9 KB | | Read-only Dock items |

### Delete (2 tools)

| Tool | Schema | Your call | Why |
|---|---|---|---|
| `macos_agent_desk` | 1.8 KB | | You already excluded Agent Desk; the tool only says so |
| `macos_consent` | 0.8 KB | | Compatibility stub; approvals belong to the MCP host |

### Parked by decision A (2 tools)

| Tool | Core | Schema | Your call |
|---|---|---|---|
| `js` | ● | 1.0 KB | **Park** |
| `js_reset` | ● | 0.4 KB | **Park** |

## Subsystems

| Subsystem | Size | My call | Your call | Why |
|---|---|---|---|---|
| Old TypeScript runtime, `src/` | 24.6k lines | Delete right after the Rust cutover | | Today it is scheduled second to last (RM-082) |
| Old Swift worker, `native/` | 25.8k lines | Delete right after the Rust cutover | | Same |
| Agent Desk code and its 3 suites | 1.7k + 2.4k tests | Delete | | Excluded, yet its strict checks are open failures |
| macOS 14/15/26 and universal-build paths | small | Delete | | Out of scope since 2026-11-06 |
| OCR, marks, perception budget | about 5.6k + 8.8k tests | Park | | `marks` and `marks-electron` are open failures (RM-045) |
| C2 binary capture artifacts | about 2.3k lines | Park | | Still disabled in production; owns next-item 1 and gate 1 |
| C3 native search projection | — | Keep | | Already accepted |
| Recording and lease video | 1.9k + 2.7k tests | Park | | RM-025B |
| Workflows, teach, demonstrate | about 2k + 6.7k tests | Park | | Not needed to click and type |
| `mcu-scripts` helper app | 0.9k lines | Park | | Separate signed bundle to ship and test |
| `mcu-gateway` | 1.9k lines | Keep | | Executor closes each stdio process after a call, so the gateway keeps the session alive (README, "Use the installed native `mcu gateway`"). RM-012 stays |
| Telemetry | 1.5k + 1.6k tests | Keep the local log; park the diagnostics gates | | |
| Operator app, `mcu-app` | 6.7k lines | Keep setup, permissions, Stop/Pause, virtual cursor. Park sounds, timeline and activity pages, presence, teach UI | | RM-060 and RM-061 shrink to this |
| `mcu-cli` | 4.1k lines | Keep | | Setup and doctor |
| Packaging: DMG, Homebrew, npm | 7 files | Keep one (DMG); park the others | | One install path to verify |
| Benchmark harness: `eval/`, bench suites, ports | 9k + about 5k tests | Park; move to its own repo later | | RM-084, RM-085, RM-090 |
| Performance gates | — | Park | | RM-072 |
| `design/` | 6k lines | Delete from the tree | | Prototypes and renders |
| History docs under `docs/` | 188 files | Archive all but about 10 | | Keep the VM guide, failure contract, tracker, feature docs for kept tools |

## What this does to the pending list (under my calls)

- **Tracker rows:** of 20 pending, 7 drop out (RM-025B, 045, 050, 072, 084, 085, 090) and 6
  shrink (RM-014, 025, 044, 060, 063, 080). RM-081 and RM-082 move to the front.
- **Seven "next" items:** item 1 (C2 oracle) and item 6 (covered Chromium click) are parked.
  Items 4 and 5 (fullscreen on another Space) become a documented early refusal. Item 2 keeps
  its existing fixture patch. Item 3 (secure-field wrapper) stays as is: it is a privacy
  question. Item 7 (Executor) becomes a short manual smoke test, not a hermetic gate.
- **Open failing suites from 2026-11-08:** `universal`, `agent-desk`, `agent-desk-crash`,
  `rust-desktop-surfaces`, `lease-video`, `marks`, `marks-electron`, `topology`, `blockers` and
  `perception-fingerprint` leave the release matrix. `coherence` and the
  `rust-distribution` / `native-actions` leftover-notification problem stay.
- **Test code:** roughly 45–50k of the 175k e2e lines leave the release path. The rest
  (`capture` 11k, `batch` 9.7k, `type` 5.5k, `ax` 4.9k, and about 51k I could not group by
  name) needs the separate merge-and-tier pass.
- **JS is woven into the native suites.** Only 12 of the 138 ordinary suites are browser or JS
  suites by name, but about 58 other suite files also call `js` somewhere (for example
  `coherence-phase-02`, `executor`, `lease-video`). Parking therefore means: unpublish `js`
  from the default profile and keep it reachable under the existing `full` profile, so those
  suites still run. Decision C becomes "one published profile, `full` as a test-only switch"
  until parked code is deleted.
- **Engine size:** parking does not shrink `mcu-engine` much. Removing everything parked or
  deleted above would take the Rust product from about 118k to roughly 85–90k lines. The
  engine's bulk is depth in the kept tools, which is a later refactor. The files named
  `service_compatibility*` and `production_*` are live `macos_wait`, input and handler code,
  not leftover shims, so they are not cut candidates.

## Parking pass (applied 2026-11-10, not committed)

- **Default profile:** `core` publishes 16 tools; `js` and `js_reset` left it. `full` and
  `js-only` are unchanged and exist for suites.
- **Release matrix:** 38 suites moved to `parkedSuites` in `scripts/vm-e2e-suites.ts`. They run
  by name only. Strike any you want back:
  - JS runtime: `rust-js`, `rust-js-images`, `rust-js-app`, `rust-presentation`,
    `rust-js-native-cancel`, `runtime`, `cancellation`, `documentation`
  - Browser: `rust-browser-extension`, `rust-browser-transport`, `rust-browser-api`,
    `rust-browser-resource-lifecycle`, `rust-blocked-sites`, `transfers`
  - OCR and marks: `ocr`, `marks`, `marks-electron`
  - Capture artifacts: `rust-capture-artifacts-followthrough`, `rust-capture-artifacts`,
    `rust-cli-capture-artifacts`
  - Recording: `recording-idle-duration`, `lease-video`, `rust-recording`
  - Workflows and teach: `workflows`, `rust-workflows`, `rust-saved-workflows`, `teach`
  - Scripts and shortcuts: `structured-actions`, `rust-structured-actions`
  - Parked read and window tools: `system-ui`, `topology`, `activity`, `rust-set-value`,
    `rust-select-text`, `rust-quit-protected`
  - Benchmark harness: `eval-spend`, `workflow-benchmark`, `benchmark-iteration`
- **Kept in the matrix on purpose:** `blockers`, `rust-blockers`, `chromium-input`,
  `perception`, `perception-fingerprint`, `permissions`, `coherence` and the Agent Desk
  exclusion suites. They mostly test kept tools, or code that is not deleted yet.
- **Known leftovers:**
  - `documentation` and `eval-spend` pin `core` and call `js`. They are parked and will fail
    until they are pointed at `full`.
  - `macos_start_app` and `macos_screenshot` still say "`cua.getLayout()` in js" in their
    descriptions. The catalog is hash-pinned to the legacy baseline, so that edit belongs to
    the description-trimming pass.
  - The skill still documents the parked routes below its opening paragraph.
  - The old TypeScript server (`src/perception.ts`) and `docs/features/perception-budget.md`
    still list `js` in `core`. Both files are over the commit hook's 20,000-byte limit, so
    any edit forces a split. The old server is due for deletion; the doc is replaced in the
    schema-trimming pass.
- **VM evidence (2026-11-09 UTC, `mcu-macos-27`):** sessions `2026-11-09T23-14-49-578Z` and
  `2026-11-09T23-32-18-807Z`. Passed: `vm-workflow`, `native`, `perception`,
  `rust-publication-authority`, `rust-distribution-package`, `rust-action-settle`, `rust-js`.
  Failed: `rust-native-batch-transport` ("the engine must cut the terminal short; the peer
  took 70053 bytes"). It fails the same way on unmodified `main` (`8c7114af`, session
  `2026-11-09T23-46-24-093Z`, 70047 bytes), so it predates this pass and is still open.
