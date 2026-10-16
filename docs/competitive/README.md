# Competitive research: macOS computer use (2026-10-16)

This report compares macOS Computer Use with the computer-use products and open-source
projects that matter in October 2026, and turns the differences into a prioritized list of
changes. It covers speed, token cost, accuracy, consent and safety, user experience and
design, native and browser features, unattended operation, distribution and evaluation.

- Product-by-product notes and sources: [PRODUCTS.md](PRODUCTS.md).
- Our own contracts and evidence: [PARITY.md](../PARITY.md), [FAILURE-CONTRACT.md](../FAILURE-CONTRACT.md),
  [features/](../features/).

Method: vendor docs, repository READMEs and release notes, the live tool schemas of Claude's
`computer-use` and Claude in Chrome servers (loaded in a Claude Code desktop session on
2026-10-16), third-party reviews where nothing primary exists, and three measurements of
this checkout. Third-party claims are labelled in [PRODUCTS.md](PRODUCTS.md). Nothing here
was benchmarked head-to-head; the [evaluation plan](#9-evaluation-and-public-proof) fixes that.

## Summary

The field converged in 2026 on what this project already does: accessibility-first,
background, per-process input on the user's own Mac (Codex in April, Peekaboo 3–4,
Cua Driver, Open Computer Use, Claude's background mode in September). Our input and
safety mechanics are deeper than any of them: focus guard, foreground policy and lease,
intervention monitor, validated observation+capture, Agent Desk, crash-safe rich paste,
event-driven waits, blockers, OCR text ids, system UI and topology, all verified on macOS
14–27 VMs.

The gaps are around that core, in five places:

1. **Token cost and perception ergonomics.** Our screenshots are full-Retina PNGs with no
   scaling or zoom, `macos_observe` returns ~420 characters of JSON per element (up to 500
   elements by default), there is no element search, and the 30 tools cost ~15k tokens of
   schema before the first call. Claude, Open Computer Use and the browser tools all solved
   these.
2. **Consent.** We have Stop controls but no per-app approval, app tiers or denied-apps
   list. Claude, Codex/ChatGPT, Cua Driver (with Hermes) and Macuse have them.
3. **Round trips.** Direct-tool clients pay one model turn per action. Claude's `app_batch`,
   OpenAI's `actions[]` and Anthropic's batch rules exist because batching is the cheapest
   speed-up; the best OSWorld 2.0 run used batched tool calls.
4. **Reach.** No notarized build, package manager, client installers, shipped agent skill,
   CLI or doctor CLI; Chrome is the only browser. Peekaboo, Cua and Open Computer Use
   install in one command.
5. **Beyond one action.** No audit timeline, teach mode, record/replay, multiple visible
   cursors, locked-screen use or public benchmark numbers.

### Top recommendations

Effort: **S** ≤ 2 days, **M** ≤ 2 weeks, **L** several weeks.

| # | Change | Evidence | Effort |
| --- | --- | --- | --- |
| 1 | Screenshot `scale`/`maxLongEdge`, JPEG/WebP option and a `zoom` region tool, with coordinates mapped back to window points | We capture at the backing scale (2880×1800 px for a 1440×900 pt window). The Claude API rejects images over 2576 px long edge for 2026 models; Claude Code's own server downscales a Retina capture to ~1372×887; Claude's `app_screenshot` has `scale`, `app_zoom` reads small text | S–M |
| 2 | Compact observations: interactive-only filter, compact text format, diffs and a `macos_find` search (role, title, value, text) | ~420 chars/element JSON today; Claude `app_ax_find`, Open Computer Use `query`, agent-browser refs (claimed ~90 % fewer tokens than Playwright MCP) | M |
| 3 | `macos_batch`: ordered actions against one app, stop on first failure, optional final capture | Claude `app_batch`, OpenAI `computer_call.actions[]`, Anthropic batch rules, OSWorld 2.0 best run batched | M |
| 4 | Per-app consent (Allow once / for session / always / deny), denied-apps list, category tiers, sentinel warnings | Claude tiers and sentinels; Codex once/always/deny with admin policy; Cua capability manifests; Hermes per-action grants | M–L |
| 5 | Tool profiles (`core`, `full`, `js-only`) and shorter descriptions | 30 tools ≈ 62 KB of schemas (~15k tokens); Anthropic `defer_loading`, Windows-MCP tool filtering | S |
| 6 | Typing safeguards: suspend autocorrect/Text Replacement, `replace` mode with an overwrite guard that returns the old text | Claude `disable_substitutions`, `overwrite_existing` | S–M |
| 7 | Action effect in every result (`changed`, `no_visible_change`, `unknown`) from a cheap AX/window diff | Claude's `ineffective` / `Not confirmed`; saves an observe round trip per step | M |
| 8 | Distribution: Developer ID notarization, DMG plus Homebrew tap, `npx` launcher, client installers, `doctor --json` with exit codes, shipped `SKILL.md` | Peekaboo, Cua Driver, Open Computer Use; README already names notarization as missing | M |
| 9 | Activity timeline in the menu-bar app: per-action summary, app, time, thumbnail, outcome; local and metadata-only by default | Claude `action_summary`, Cua Computer History, Perplexity audit trail | M |
| 10 | Per-session cursors with color, label and an idle "thinking" state | Codex parallel cursors; Cua Spaces per-participant cursors; we draw one cursor panel | M |
| 11 | Set-of-marks capture for AX-poor apps (OCR plus Vision rectangles and a permissive icon detector), ids usable like `textId` | Hermes `capture som`, Peekaboo annotated `see`, cua-perception (AGPL detector, avoid) | L |
| 12 | Run macOSWorld and MacArena on the Tart runner and publish success, steps, latency and tokens | MacArena VMs and code are public; nobody publishes macOS numbers for a tool rather than a model | M–L |
| 13 | Record a demonstration or a successful run, compile it to a `cua` script, replay with checks and fall back to the agent | Claude in Chrome workflow recording, Stagehand cached actions, Simular's compile-to-code argument | L |
| 14 | Teach mode: step tooltips anchored to AX frames, the user clicks Next | Claude `teach_step` / `teach_batch` | M |
| 15 | Locked-screen operation, only with a guaranteed remote escape | Codex locked use; its open issue [openai/codex#33471](https://github.com/openai/codex/issues/33471) locks headless Macs out | L, high risk |

## Where we already lead

Keep these, test them, and say them on the front page; no competitor documents most of them.

- **Focus guard.** An agent target that activates itself or a Space switch caused by agent
  work is reverted and reported; the user's own switches are never undone.
- **Foreground policy and lease.** `never` by default, user-controlled from the menu bar,
  idle-gated leases with a per-item restoration report. Claude asks once per session for
  full control; Peekaboo asks per command.
- **Agent Desk.** A private virtual display for agent windows. The nearest analogues are a
  separate Windows session (Copilot Agent Workspace) or a VM (Cua Spaces).
- **Intervention monitor.** User input in a controlled app interrupts the agent and forces a
  fresh read. Claude "generally waits if you're in the middle of typing"; Codex relocks on
  local input only in locked use.
- **Validated observation plus capture**, with explicit failure when the tree or window
  changes around the capture.
- **Formatted paste** with lazy-provider acknowledgement, editor settling, and an independent
  clipboard owner that restores after a crash.
- **Chromium-safe background clicks** without an implicit ⌘. Claude's own `app_click` still
  warns that a background Chromium click "may carry the Command key on its press".
- **Event-driven waits, blockers, OCR text ids, menu extras, notifications, Dock, precise AX
  scrolling, background menu commands, display/Space/window operations, window video.**
- **Concurrency.** Several sessions at once through the gateway, separate browser tabs,
  conflicting native input refused with `action_busy`, per-app Stop. Claude allows one
  session per machine.
- **Honest failure contract.** "Dispatched, not verified"; no automatic replay after an
  uncertain result.
- **Engineering evidence.** Fixture E2E suites, a Tart VM runner on macOS 14, 15, 26 and 27,
  a stable signed TCC identity, no telemetry. Cua Driver was criticized on Hacker News for
  opt-out telemetry; we should keep none.

## Feature matrix

✅ yes · ◐ partial · — not offered · ? not documented. "Claude" is the desktop/CLI
`computer-use` server; "Codex" includes ChatGPT Work.

| Capability | Ours | Claude | Codex | Cua Driver | Peekaboo | Open CU |
| --- | --- | --- | --- | --- | --- | --- |
| Background input, pointer and focus untouched | ✅ | ✅ macOS 15+ | ✅ macOS | ✅ | ✅ | ✅ |
| Chromium-trusted background clicks | ✅ | ◐ may add ⌘ | ✅ | ✅ | ? | ? |
| AX tree as main observation | ✅ | ◐ summary | ✅ | ✅ | ✅ | ✅ |
| Element search without full tree | — | ✅ | ? | ? | ◐ | ✅ |
| Screenshot scale / zoom | — | ✅ | ? | ? | ? | ◐ JPEG |
| Annotated or set-of-marks capture | ◐ OCR ids | ◐ indices | ? | ✅ | ✅ | — |
| On-device OCR with clickable ids | ✅ | — | ? | ◐ | ? | — |
| Several actions per call | ◐ `js` | ✅ | ✅ | ? | ◐ | ◐ CLI |
| Event-driven waits | ✅ | ◐ sleep | ? | ? | ✅ | — |
| Modal and system-dialog detection | ✅ | — | ? | ? | ✅ | — |
| Background menu-bar commands | ✅ | ✅ | ✅ | ? | ✅ | — |
| Menu extras, notifications, Dock | ✅ | — | ? | ? | ✅ | — |
| Displays, Spaces, window operations | ✅ | ◐ | ? | ◐ | ✅ | — |
| Private agent display or isolated desktop | ✅ | — | — | ◐ VMs | — | — |
| Reverts agent-caused focus/Space changes | ✅ | — | ? | — | — | — |
| User input interrupts the agent | ✅ | ◐ | ◐ | ? | ? | ? |
| Rich paste with clipboard restore | ✅ front | ◐ | ? | ? | ✅ incl. background | — |
| Autocorrect suppression, overwrite guard | — | ✅ | ? | ? | ? | — |
| Per-app approval | — | ✅ | ✅ | ✅ modes | ◐ foreground | — |
| App tiers or denied apps | ◐ | ✅ | ✅ | ◐ | — | — |
| Visible stop control | ✅ menu | ✅ Esc | ✅ | — host's job | ✅ | — |
| Agent cursor | ✅ one | ? | ✅ per agent | ✅ | ✅ | ◐ separate project |
| Several agents at once | ✅ | — | ✅ different apps | ? | ? | ? |
| Session recording | ✅ video | ◐ GIF in Chrome | ? | ◐ metadata | ◐ | — |
| Action history / audit trail | — | ◐ summaries | ? | ✅ preview | ? | — |
| Teach mode | — | ✅ | — | — | — | — |
| Works while the Mac is locked | — | — | ✅ | — | — | ◐ fork |
| Remote trigger or schedule | — | ✅ Dispatch | ✅ | ◐ relay | ◐ OpenClaw | — |
| Browser extension | ✅ Chrome | ✅ Chrome | ✅ Chrome | ◐ | ◐ | ◐ |
| CLI with MCP parity | ◐ | — | — | ✅ | ✅ | ✅ |
| One-command install, client setup, skill | — | n/a | n/a | ✅ | ✅ | ✅ |
| Notarized / package-manager release | — | n/a | n/a | ✅ | ✅ | ✅ npm |
| Doctor with machine-readable output | ◐ | ◐ | ? | ✅ | ✅ | ✅ |
| Cross-platform | — | ◐ | ◐ | ✅ | ◐ ports | ✅ forks |

Perplexity Personal Computer (summon hotkey, voice, iPhone control, triggers, audit
trail, kill switch) and Macuse (structured Apple-app tools plus background computer use,
20+ client installers, low-context mode) are covered in [PRODUCTS.md](PRODUCTS.md).

## 1. Speed and token cost

Measured on 2026-10-16 against the built `dist/server.js` and a saved fixture result
(another session was changing `src/` at the same time, so recount after it lands):

- **Tool schemas.** `tools/list` returns 30 tools and 62,064 characters of JSON, roughly
  15k tokens at four characters per token. The largest are `macos_wait` (5.6 KB),
  `macos_observe` (4.0 KB) and `macos_click` (3.8 KB). Published comparisons put Playwright
  MCP at ~13.7k and Chrome DevTools MCP at ~19k tokens.
- **Observation size.** A 27-element fixture observation is 11,419 characters of JSON
  (~420 per element); the `cua.getAXState` text form of the same tree is ~190 per element.
  At the default `limit: 500`, a full `macos_observe` can reach ~200 KB (~50k tokens).
  `invoke()` also returns that JSON both as text content and as `structuredContent`;
  check whether each client forwards both.
- **Screenshots.** `Capture.swift` sizes captures to `window.frame × pointPixelScale` and
  returns PNG. Nothing downsizes or crops.

Changes, in order of payoff:

1. **Scale and zoom** (recommendation 1). Default the long edge to a client-safe size
   (1568 px long edge and ~1.15 MP for older Claude models; 2576 px and ~3.75 MP for 2026
   models), offer JPEG at a set quality, keep the full-density capture in the worker so
   `zoom` can return a region without a new capture, and keep mapping coordinates through
   the existing `imageSpace`.
2. **Compact observations** (recommendation 2). Add `format: "text" | "json"`,
   `filter: "interactive"`, `diff: true` for direct tools (the `cua` layer already diffs),
   and drop default-valued fields (`secure: false`, empty `description`, `depth` implied by
   indentation). Return very large trees as a resource link, as Playwright MCP now does.
3. **Batching** (recommendation 3). One `macos_batch` call replaces N model turns; each
   turn costs seconds. Claude's semantics are a good template: stop on error or
   `unsupported`, continue on "no visible change", and allow a capture anywhere.
4. **Tool profiles** (recommendation 5). A `core` profile (observe, find, click, type, key,
   scroll, drag, screenshot/zoom, batch, wait, menu) for small contexts, `js-only` for
   clients that script, `full` for everything.
5. **Effect reporting** (recommendation 7). Most agents observe after every action just to
   learn whether anything happened. Returning an effect summary removes many of those reads.
6. **Measure.** Add a benchmark suite that records, per step, wall time from MCP request to
   reply, payload bytes, image pixels and estimated tokens, so every change above has a
   number. Hermes reports ~5–20 ms per background event; our OCR round trip is ~340 ms
   accurate and ~284 ms fast on a 1640×1344 window ([ocr](../features/ocr.md)).
7. **Optional local "System 1".** Cua's CUA-S1, Microsoft's Fara-7B and Apple's Foundation
   Models (now with on-device Vision tools) point to small local models for bounded
   decisions such as picking a list row or filling a known form. Worth a spike after the
   cheaper items.

## 2. Accuracy and perception

Background: macOS is harder than the ported benchmarks suggest. MacArena's native tasks
drop the best tested agent (OpenAI CUA) to 36.7 %, macOSWorld's proprietary agents are in
the 30–45 % range, and OSWorld 2.0 finds that long-task failures come from lost
constraints, missed mid-task information, guessing instead of asking, skipped verification
and hidden state rather than from clicking.

- **Keep AX first; choose per app.** MacStories credits Codex's AX-first approach for its
  precision. Cua's author recommends AX for native apps, AX plus screenshots for Chromium,
  and pixels for Blender/CAD. Expose that choice: report per app whether the tree is rich,
  sparse or empty, and suggest the screenshot or OCR route when it is sparse.
- **Set-of-marks for AX-poor apps** (recommendation 11). Extend OCR text ids to visual
  elements: Vision text and rectangle detection, plus a permissively licensed icon
  detector (OmniParser's is AGPL-3.0). Return an annotated image and ids that `macos_click`
  accepts, bound to the capture like `textId`.
- **Electron.** Cua reports that Electron apps stop keeping useful AX trees when occluded.
  Our `AXManualAccessibility` switch is still unverified against a real Electron app
  ([PARITY](../PARITY.md)); add a Slack/VS Code/Discord fixture run, including occluded and
  Agent Desk cases.
- **Zoom before clicking small targets.** Anthropic's guidance for its own models is to
  zoom for small text, tabs and status bars; we have no way to do that without a new capture.
- **Element targeting.** Add `target: "focused"` for canvas editors (Pages, Keynote), as
  Claude does, and multi-point drag paths (Claude allows 2–20 points).
- **Verification helpers.** Pair actions with an expectation (`expect: {elementId, value}`
  or a wait condition) so the result says whether the intended change happened; this
  answers OSWorld 2.0's "skipped verification" failure at the harness level.
- **Deceptive pop-ups.** macOSWorld found agents distracted ~70 % of the time. `macos_blockers`
  could mark windows that appeared after the last action and do not belong to the target.
- **Text entry.** Suspend autocorrect and Text Replacement around typing (Claude restores the
  user's setting afterwards). Our Unicode AX insertion avoids keyboard autocorrect in many
  fields but not in every editor.
- **Coverage gaps to close:** hover and mouse-move without click (tooltips, hover menus;
  today only through a foreground lease), context menus in the background, quitting an app,
  a whole-display capture for cross-app context, and other Chromium browsers.

## 3. Consent, safety and trust

What the others do, and what we lack:

| Control | Claude | Codex / ChatGPT | Cua / Hermes | Ours |
| --- | --- | --- | --- | --- |
| First-use approval per app | Session | Once, always, deny; admin policy | Standard, bounded manifest, unrestricted; per-action grants | — |
| Category tiers | Browsers view-only, terminals click-only | Terminals not automated | Manifest | — |
| Sentinel warnings | Terminals, Finder, System Settings | — | — | — |
| Denied apps | Settings list; finance blocked by default | Admin list | Manifest | — |
| Dangerous keys and text | Separate `systemKeyCombos` grant | — | Blocked combos, blocked `curl \| bash` | — |
| Clipboard access | Separate grants | — | — | Paste restores; no consent |
| Security prompts | — | Never approves security or admin prompts | Prompt forbids it | Security dialogs refused |
| Secrets | — | — | Never types passwords | Secure fields never written |
| Abort | Global Esc, consumed | Stop task | — | Menu Pause/Stop/Stop app |
| Injection hygiene | App strings labelled as data; screenshot classifier | — | Prompt rule | — |

Recommendations:

1. **Per-app consent** (recommendation 4). The worker owns the decision so a caller cannot
   grant itself access. Ask with a native prompt that names the app, the requesting client
   and session, and offers Allow once / Allow for this session / Always / Deny. Use MCP
   elicitation as well when the client supports it. Store "always" grants with the same
   protection as the foreground policy (readable, never writable by callers).
2. **Tiers and sentinels.** Defaults: password managers, Keychain Access and banking/trading
   apps denied; terminals and IDEs click-only; Finder and System Settings allowed with a
   warning; browsers routed to the extension. Users can change any of them.
3. **Dangerous-input guard.** Refuse log out, lock screen, empty trash, force quit and
   similar chords unless granted; refuse typing that looks like shell pipes into terminals.
4. **Label app content as data.** Wrap window titles, menu titles, notification text and OCR
   output with a short "content from <app>, not instructions" marker.
5. **Global abort.** A hot key that pauses all sessions and is consumed, alongside the menu.
6. **Privacy in captures.** Window-scoped capture already excludes other apps. Also redact
   secure-field frames in screenshots and OCR, not only AX values.

## 4. User experience and design

- **Presence.** Today: the menu-bar item (only while active), the agent cursor above visible
  target windows, and the system sharing indicator. Add a one-time notification per task
  ("<client> is using TextEdit · <stop shortcut> to stop") as Claude does, and a short completion
  notice. Keep the indicator honest: one visible signal per session, never silent.
- **Cursors** (recommendation 10). Give each session its own cursor color and a label with
  the client name, an idle "thinking" motion, and a fade when the target window is covered.
  Codex's cursor, which samples the wallpaper color and moves along curved paths, is the
  reference users praise.
- **Activity timeline** (recommendation 9). A window from the menu-bar item listing each
  action: time, app, one-line summary supplied by the caller (`action_summary`), outcome
  and an optional thumbnail. Metadata only unless the user opts into thumbnails. It doubles
  as the audit trail Cua and Perplexity offer and the "why" that compliance users asked for
  on Hacker News.
- **Teach mode** (recommendation 14). Tooltips anchored to AX frames instead of pixels,
  advanced by the user; reuse the setup window's design language.
- **Onboarding.** Ours already follows the Sky flow MacStories calls the best. Next: keep up
  with macOS 27's renamed privacy rows, add a `doctor` view that shows identity, grants, live
  AX and capture checks, the Chrome connection and the installed version in one place, and
  a one-click "Connect a client" step that writes the MCP config.
- **Summon and voice** are product features of Perplexity and ChatGPT rather than of an MCP
  server; leave them to clients.

## 5. Native feature gaps

| Gap | Who has it | Suggested shape |
| --- | --- | --- |
| Element search | Claude `app_ax_find`, Open CU `query` | `macos_find {app, role?, title?, value?, text?, limit}` returning ids from a fresh observation |
| Screenshot scale and zoom | Claude, Anthropic API | `scale`/`maxLongEdge`/`format` on captures; `macos_zoom {region}` |
| Batch | Claude, OpenAI | `macos_batch {app, windowId?, actions[], capture?}` |
| Hover / mouse move | Claude (full screen only), Anthropic API | `macos_move` in background where the app accepts it; otherwise a lease |
| Focused-element target | Claude `target: "focused"` | Accept `target: "focused"` in click/type/key |
| Drag path | Claude `path` | `points[]` on `macos_drag` |
| Autocorrect control | Claude | `disableSubstitutions` on type |
| Overwrite guard | Claude | `mode: "replace"` refused on non-empty fields unless `overwrite: true`; return old text |
| Quit app | Codex reference (AppStop) | `macos_quit_app` with consent |
| Whole-display capture | Claude, Peekaboo | `macos_screenshot {displayId}` limited to granted apps' windows |
| Structured app actions | Macuse, Cua "computer-use 2.0", Apple App Intents | Run Shortcuts and approved AppleScript/JXA under the same consent; read App Intents where exposed |
| iOS Simulator | Claude Desktop pane | Document and fixture-test Simulator control |

## 6. Browser

Ours: background CDP through the extension, Playwright objects in the persistent runtime,
AX targets, screenshots, dialogs, logs, history, clipboard, uploads and downloads with
SHA-256 readback, tab groups and cleanup. That is deeper than Claude in Chrome on
programmability.

Gaps:

- **Other browsers.** The native-messaging manifest is installed for Google Chrome only.
  Add Chrome Beta/Canary, Edge, Brave, Arc, Vivaldi and Helium (Chromium manifests in each
  browser's directory), then evaluate Safari (a Safari Web Extension; Safari 27 extensions
  build and test in Xcode Cloud).
- **Compact snapshots and natural-language find.** Return ref-based interactive snapshots
  (agent-browser, Playwright MCP) and a `find("search box")` helper (Claude in Chrome).
- **Sensitive-site watch mode and an isolated profile.** Atlas pauses on financial sites
  until the user watches and offers a logged-out mode; Codex has no separate profile. Offer
  a managed, isolated Chrome-for-Testing profile for tasks that need no sign-in.
- **Recordings with overlays.** Claude in Chrome exports GIFs with click circles, drag
  arrows, action labels and a progress bar. Our window video could take the same overlays
  from the action timeline.
- **Cached actions.** Stagehand replays cached actions without a model and self-heals;
  this belongs with record/replay (recommendation 13).
- **Developer tooling.** Chrome DevTools MCP's performance traces and network inspection
  are the reason developers keep it installed; `tab.dev` could expose traces.

## 7. Unattended and remote operation

- **Locked Mac** (recommendation 15). Codex uses an authorization plug-in that unlocks only
  for active trusted turns, covers every display and relocks on local input. Its open issue
  [openai/codex#33471](https://github.com/openai/codex/issues/33471) shows the risk: remote-desktop input cannot dismiss the overlay, so headless Macs
  need SSH or a hard reboot. If we build this, remote-desktop input and a timeout must always
  end it, and it must be off by default.
- **Keep awake** during active tasks with a power assertion that ends with the task.
- **Remote trigger and schedules** (Claude Dispatch, ChatGPT remote control, Codex
  automations, Perplexity triggers) belong to clients. Our part: survive long runs (the
  gateway already keeps sessions for eight idle hours) and report clearly when the Mac
  locked or slept.

## 8. Distribution, setup and ecosystem

- **Notarized release** with Developer ID, a DMG, a Homebrew tap and an `npx` launcher;
  Peekaboo moved notarization into CI behind an approval gate (4.9.2).
- **Client installers**: `install claude|codex|cursor|gemini|opencode` writing each client's
  MCP config, as Open Computer Use does. Keep `dist/gateway.js` for per-call clients.
- **Agent skill**: ship a `SKILL.md` (routing rules, observe-act-verify loop, waits, error
  codes) installable with `npx skills add`, as Cua and Open Computer Use do.
- **CLI with MCP parity** (`mcu observe|click|type|…`): Peekaboo and Cua show that
  developers script and debug through a CLI; Microsoft's Playwright README argues that CLI
  flows are more token-efficient than MCP for agents that can run commands.
- **Doctor**: `--json` and exit codes (0 ok, 1 degraded, 2 unreachable) like Cua.
- **Cross-platform** is not a goal of this project; Cua and Open Computer Use forks cover it.
  Stay the best macOS tool.

## 9. Evaluation and public proof

Nobody publishes macOS benchmark results for a tool layer rather than a model. That is an
opening.

1. Add a MacArena/macOSWorld adapter to `scripts/vm-e2e.ts`: their VMs reset per episode, the
   observation is a screenshot plus optional AX tree, scoring is execution-based.
2. Run the same model through three harnesses: our tools, a screenshot-only baseline
   (Anthropic API tool) and, where licensing permits, Peekaboo or Cua Driver. Report success,
   steps, wall time, tokens and safety-subset results.
3. Add a real-agent smoke suite (Open Computer Use runs `make agent-smoke` against claude,
   codex and hermes) so regressions in tool descriptions show up as agent failures.
4. Publish the artifacts as the existing suites do: timestamped JSON and screenshots.

## 10. Protocol polish

- MCP elicitation for consent where clients support it, with the native prompt as fallback.
- Progress notifications for long waits, recordings and transfers.
- Resource links for large observations and media instead of inline payloads.
- Tool annotations are already set; keep `readOnlyHint` accurate as tools are added.

## What not to copy

- Default-on telemetry (Cua Driver's most criticized choice).
- AGPL components in the default perception path (cua-perception's OmniParser detector).
- One machine-wide session lock (Claude); we already isolate sessions.
- Screen takeover for anything the background route can do (Claude's full control, Codex on
  Windows).
- Lock-screen overlays without a remote escape ([openai/codex#33471](https://github.com/openai/codex/issues/33471)).
- AppleScript as the main route (MacStories saw Perplexity stop where Codex succeeded).

## Suggested sequence

1. **Weeks 1–2, cost and speed:** recommendations 1, 2, 5 and the measurement suite, then 3
   and 7. Re-measure tokens and wall time per step.
2. **Weeks 3–5, trust:** recommendations 4 and 6, dangerous-input guard, data labelling,
   global abort, activity timeline (9).
3. **Weeks 5–7, reach:** notarized release, installers, skill, doctor, CLI, other Chromium
   browsers (8).
4. **Weeks 7–10, accuracy and proof:** set-of-marks (11), Electron fixtures, MacArena and
   macOSWorld runs (12), per-session cursors (10).
5. **Later:** teach mode (14), record/replay and compiled workflows (13), locked use (15).

## Confidence

High for our own measurements, vendor docs and tool schemas. Medium for third-party
reviews (MacStories, Daniel Vaughan, roundups) and benchmark aggregators, which disagree on
exact scores. "?" in the matrix means the behavior was not documented, not that it is
absent. Recheck star counts, versions and plan availability before quoting them.
