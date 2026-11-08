# Rust typed text: D2 key and foreground routes

`RM-040D2` extends the observation-pinned `mcu_rust_type_text` contract from
[D1](rust-type-text.md). It covers physical-key text, control-key transitions and foreground
leases; it does not change `mcu_rust_insert_text` or claim the production cutover. The canonical
status remains in the [migration tracker](../RUST-MIGRATION-TASKS.md).

> Gate status: **complete** at integrated product/E2E HEAD `5ea830e`. The focused suite passes
> 23/23 scenarios. The exact cold Rust matrix is 38/39, with the sole pre-action ambiguous-target
> fixture failure and its passing isolated rerun documented below. `RM-040D3` later completed at
> `4b0d424`; the final integrated D1-D3 parent gate is `2026-10-21T07-31-27-744Z`.

## Routes and authority

`text_route: keys` selects physical key delivery for an observed, focused, non-secure target.
`foreground: lease` requires the existing operator foreground policy and restores the user's
previous app/window on exit. `auto` keeps printable background AppKit and Chromium text on their
Accessibility/value routes; it selects keys for supported control-key or text-like targets when
the D1 route cannot express the action. An explicit Accessibility/value route does not silently
fall through to keys. A foreground lease with an explicit Accessibility/value route refuses.

The observed element may be pinned with `expected_element_id`. Focus selection prefers an eligible
focused text descendant over an earlier focused app/window/web container; a pin must still refer
to that exact focused observed row. Native preparation rechecks security, editability, target
identity and the observed window before consumption. Chromium and layout-area key paths use a
descendant-aware focus policy; an unrelated focused window or changed target never gains authority.

## AppKit physical text

- Printable Unicode text is partitioned at scalar boundaries into key events of at most 20 UTF-16
  units. Every posted key-down has a key-up, including cancellation and target-exit paths. Native
  background delivery keeps the user's app in front; it does not use the clipboard or activate the
  target.
- One-line interior Return is refused before dispatch outside a supported grid transition. A
  trailing Return may submit exactly once but is unverified when its effect cannot be read back.
  Tab may continue only after a bounded read confirms a changed, editable, non-secure focus in
  the same window. Secure, non-editable and no-target outcomes stop before the suffix; the
  no-target fixture accepts the static `focus_not_moved` or `focus_unconfirmed` reason because a
  background AX focus baseline can itself be unreadable.
- Multiline Return is a physical key; Tab remains literal text in the text view. CRLF and CR
  normalize to one LF each. Supported grid Return and a 20-cell Tab row prove the controlled
  focus-transition route. Replacement through keys retains the overwrite guard and exact
  selection proof; it never substitutes Cmd+A for a targeted selection.
- Foreground key delivery requires an authorized lease, posts while the target is active and
  restores the previous user app/window. Lease, intervention, cancellation and target liveness
  are checkpointed between steps.

## Chromium: safe background boundary

The VM fixture creates a Chrome page/window through CDP, activates **that exact target ID** once
during setup, then restores the user's app before measurement. CDP sets up and reads the fixture;
MCP performs the measured typing. Chrome remains inactive and `document.hasFocus()` is false at
the background action boundary.

Detected Chromium cannot reliably edit a background renderer by posting typed key events. An
explicit `text_route: keys` on its observed background text field therefore refuses **before
dispatch** with `text_keys_require_foreground`/`refused`: no value, caret, key or input event may
change. That refusal does not consume the observation. The same observation ID must then work
with explicit `value`, producing the exact value/caret and a trusted DOM input event with no key
events or user-focus loss. A separate default-`auto` background case confirms the value route.
On macOS 27, background Chrome exposes no app `AXFocusedUIElement`, or only a focused `AXGroup`
above the editor. The value route therefore uses the Chromium key route's focus proof: the exact
observed editor must report `AXFocused`, and any app focus must be that editor or an `AXGroup`
ancestor of it. Other apps keep the exact app-focus check.
With an authorized foreground lease, Chrome keys must produce trusted key and input events and
restore the prior app/window. There is no synthetic-focus workaround for background typed keys.

## Failure, readback and privacy

Pre-dispatch validation failures send nothing and leave observation authority reusable where the
contract says so. After consumption, the engine never retries through another route or replays
on cancellation, timeout, transport loss, intervention or uncertain readback. A result that cannot
confirm exact value, selection or focus has `typing.verified=false`, a static post-read reason,
`requiresObservation=true`, and no effect or successor observation. Numeric progress records
total/posted/confirmed UTF-16 units, posted segments/control keys and focus transitions; it never
contains submitted text. A target exit before dispatch is a refusal; exit after consumption is
outcome unknown. Liveness checks use OS-confirmed disappearance or explicit termination, not a
transient AppKit omission of a still-live PID.

`rust-type-text-d2` runs only in a verified test VM against its native Swift and controlled Chrome
fixtures. The suite stores exact text, fixture readback and trace in a mode-0700 private directory
with mode-0600 files. Its public result carries counts and SHA-256 digests, not text. The privacy
gate scans public output, trace and process stderr for submitted text and sizable control-delimited
segments. A failed case retains a bounded private before/after snapshot; no uncertain action is
replayed for diagnosis.

The VM runner validates the physical guest checkout before clearing its generated `./artifacts`
for each run invocation; host output summaries and copied run evidence remain available. This
prevents copied artifact history from contaminating a fresh verdict. Cleanup recovered only
redownloadable Tart caches and an incomplete VM sync; it was not a product change or a substitute
for a fresh VM verdict.

## Completion gate manifest

Final integrated product/E2E HEAD is `5ea830e`. The earlier focused and touched-regression
captures are retained with their actual verdicts; they precede the D1 refusal-taxonomy and canvas
test amendments. The final cold matrix includes D1 and D2 on the exact final HEAD. A failed
episode remains diagnosis evidence, never a pass.

All timestamp-only artifacts below are under
`~/Library/Caches/mcu-vm/mcu-macos-27b/out/<timestamp>/`. Each run has `summary.json` and a
`<suite>.log`; public suite verdicts and private fixture evidence are in its `artifacts/`.

| Gate | Required readback | Artifact / verdict |
|---|---|---|
| Host static | `bun run build`, `bun run check`, and `bunx tsc -p eval --noEmit`; distinguish docs-branch checks from final integration checks. | Docs follow-up on `6ddc566` plus this documentation change: all three exit 0; `/tmp/rm040d2-docs-final-build.log`, `/tmp/rm040d2-docs-final-check.log`, `/tmp/rm040d2-docs-final-eval-tsc.log`. Eval dependencies installed from its frozen lockfile. The orchestrator records the full combined build after integrating this docs commit. |
| Focused VM | D2 native/Chrome readback, focus, exact progress, privacy scan and no replay. | `2026-10-21T06-03-40-291Z/summary.json`: pass, 23/23 scenarios (18 native, 5 Chromium), 56s; public `artifacts/rust-type-text-d2-1792562630812/result.json`. Final HEAD matrix repeats D2: pass, 23/23, 42s; `artifacts/rust-type-text-d2-1792565010184/result.json`. |
| Regression VM | Touched Rust text, key, foreground, intervention, deadline/read cancellation, protected-target and Chromium suites. | `2026-10-21T06-07-47-445Z/summary.json`: 15/16 suites pass: 13/14 Rust plus `native-actions` (178s) and `chromium-input` (136s). Only pre-fix D1 fails; final isolated D1 `2026-10-21T06-25-45-031Z/summary.json` passes (36s), as does final matrix D1 (28s). |
| Full Rust matrix | Canonical all-Rust suite set on `5ea830e`, including D1 and D2, with setup failures distinguished from product results. | Exact cold `2026-10-21T06-40-53-296Z/summary.json`: 38/39 pass. Only `rust-read-budget` fails before action with `target application is ambiguous (2 matches)`. Its exact isolated rerun `2026-10-21T06-53-18-339Z/summary.json` passes (21s). Earlier isolated `rust-foundation` + `rust-read-budget` also pass in `2026-10-21T06-38-47-241Z/summary.json` (0s/22s). These are separate runs, not a clean 39/39 matrix. |
| Final handoff | Integrated commit, artifact hashes and explicit remaining scope. | Product/E2E `5ea830e`; hashes below, tracker updated and real completion-ledger row appended. D3 subsequently completed at `4b0d424`. |

The touched Rust set was `rust-type-text`, `rust-insert-text`, `rust-select-text`, `rust-key`,
`rust-intervention`, `rust-focus-guard`, `rust-foreground-policy`, `rust-foreground-lease`,
`rust-key-window-lease`, `rust-key-routing`, `rust-successor-faults`, `rust-engine-deadline`,
`rust-engine-read-cancel` and `rust-protected-target`. The historical D1 failure is retained;
`d0acf80` preserves its control-refusal taxonomy and `3e799cd` scopes its canvas refusal to the
explicit value route, because D2 auto can select physical keys for a focused canvas.

SHA-256 readback of the focused public `result.json` is
`6add0f2f7ee6f0653a6ca933e30dee04ac6c4f0d851002cea372fae1821726d4`.
Its private evidence hashes match the public verdict:

| Evidence | SHA-256 |
|---|---|
| Server trace | `a09062915a3389cf8b4a5f96f3c6290a46183bddf8766ea9f076a3e5091d1bc8` |
| Native readback | `7c25d824f1de2dd22ccf41e8de9f87d8ebe28474337df0d8feb432fa767f0e39` |
| Chromium readback | `fde942ccda52cc5c3102624a5a71d32220cd3ccc2d5244d73b7dcc8203919bfd` |

`RM-040D3` independently owns crash-safe app-domain substitution suspension, recovery and exact
restoration. Its final gate now passes, so D1, D2 and D3 together complete `RM-040D`.
