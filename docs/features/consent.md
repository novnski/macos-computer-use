# Consent, app tiers and safety guards

**App rules are off by default.** The MCP client (the user's harness) already asks the user
before it lets an agent call this server, so the server adds no second approval: every app is
allowed without prompts, tiers, default denials, the dangerous-input guard or elicitation. This
follows the user's decision of 2026-10-17 after seeing a prompt during a test run ("I don't want
to ever have to approve"; "the permission is controlled by the user's harness"). What stays on
regardless: the abort key, the data labels on app content, and the refusals of the worker's own
windows, secure fields and security, permission and Gatekeeper dialogs. `macos_consent` reports
`settings.enforced`.

**With app rules on** (one switch, "Use app rules", in Apps… in the menu-bar item; only the user
changes it), the worker asks before the first non-passive operation on an app in a session:
**Deny**, **Allow Once** (this call), **Allow for This Session** or **Always Allow**. The
worker owns every decision. MCP callers can read grants (`macos_consent`) but have no
method that writes them. The prompt is the worker's own floating panel, not a system
privacy (TCC) prompt. When the MCP client supports elicitation, the server offers the same
request there as well; the worker stays the authority and the native prompt stays up as the
fallback. The failure modes below describe the rules when they are on. Code:
`native/Consent*.swift`, `native/DangerousInput.swift`, `native/AbortHotkey.swift`,
`src/consent.ts`, `src/untrusted.ts`.

## Failure modes, written before implementation

### Who decides

1. **A caller grants itself access.** No worker method writes a grant, a tier or a
   setting. Grants come from three places only: the native prompt's buttons, the Apps view,
   and (once or session only) an elicitation answer relayed for a request the same
   connection is waiting on. Persistent values live in the worker's own persistent defaults
   domain (same protection as the foreground policy in [lease-video](lease-video.md));
   `-Consent…` launch arguments (NSArgumentDomain) are never read. A process running as the
   user can still run `defaults write`; that is outside an MCP caller's reach but is not a
   security boundary, and `js` cells have full Node access (see [README](../../README.md)).
2. **A caller answers its own prompt.** Pending prompts carry a 128-bit nonce. Only the
   connection (worker session) that made the request can wait on or answer it, and only
   with the nonce. The server keeps the nonce in its own process: `consent_pending`
   details never reach `js` cells or tool results, and caller-supplied `consent*`
   arguments are stripped before a request reaches the worker.
3. **An agent clicks the prompt.** The worker refuses to observe or act on its own
   process (`consent_denied`, reason `worker_ui`). The panel never becomes key (stray
   Return or Space presses cannot answer it), and it ignores mouse events posted by the
   worker itself (event source PID). Accessibility presses (VoiceOver, Switch Control)
   still work.
4. **Elicitation answered by an unattended client.** An elicitation answer can grant Allow
   Once or Allow for This Session, never Always; persistent grants need the worker's own
   UI. The user can turn elicitation answers off in the Apps view. The answer's source is
   recorded (`via: "elicitation"`) and shown in `macos_consent`.
5. **Nobody answers.** The prompt waits a bounded time (default 60 s, user setting
   10–600 s; a request can only shorten it), then the call fails `consent_timeout` and the
   prompt closes. Nothing is approved without an answer, in any mode. A timeout records no
   decision; the next request asks again.
6. **The client disconnects, the session ends, or the user presses Stop/Pause while a
   prompt is open.** The prompt closes and the request fails (`cancelled`,
   `operator_paused`); a late button press has no effect.
7. **Two sessions ask at once.** Each gets its own prompt (stacked), its own decision and
   its own session grants. A session's grant never applies to another session.

### Scope of a grant

8. **Allow Once outliving its call.** A once grant covers the MCP tool call that asked
   (every native request the server tags with that call's id, for example all requests of
   one `js` cell), at most 10 minutes. A raw socket request without a call id gets the one
   request only.
9. **The target changes between prompt and dispatch.** Grants are keyed by bundle ID (or
   executable path for apps without one) and re-checked on the main thread right before
   dispatch. A request whose target resolves to a different app than the one approved fails
   `consent_required` without prompting again.
10. **Deny repeated prompts.** Deny records a session denial: the session's later requests
    for that app fail `consent_denied` at once. Persistent denials are set in the Apps view.
11. **Passive and system-wide reads.** Status, permissions, app lists, the display layout,
    Dock items, menu-extra lists and notification banners need no per-app grant; they are
    inventories. Their app strings are labelled as data (item 22). Opening or selecting a
    menu extra needs a grant for the app that owns it.

### Tiers and categories

12. **Wrong category.** Categories come from bundle-ID lists first, then
    `LSApplicationCategoryType` (`public.app-category.finance` → finance,
    `public.app-category.developer-tools` → developer tool). Unknown apps get the full tier
    and still need a grant.
13. **Defaults:** password managers, Keychain Access and banking/trading/crypto apps
    (and the finance category) are denied without a prompt; terminals, IDEs and developer
    tools are click-only (read, left click, scroll, window management; no typing, keys,
    paste, values, drags, right or modified clicks, menu commands) with a "shell access"
    sentinel; Finder and System Settings are allowed with a sentinel; browsers whose
    macOS Computer Use extension is connected are read-only and refused input points to the
    browser API. The user can change any of these per app in the Apps view.
14. **A tier refusal looks like a bug.** Tier refusals use `consent_denied` with
    `details.reason` (`tier_click_only`, `tier_read_only`, `browser_api`) and say what is
    allowed and how the user can change it.
15. **The prompt hides the risk.** Sentinel text is shown in the prompt, in the elicitation
    message, in `consent_*` error details and in `macos_consent`.

### Dangerous input

16. **System chords.** `press_key` chords for log out (⇧⌘Q, ⌥⇧⌘Q), lock screen (⌃⌘Q),
    force quit (⌥⌘⎋, ⌥⇧⌘⎋), empty trash (⇧⌘⌫, ⌥⇧⌘⌫) and shut down, restart or sleep
    (⌃⌘/⌃⌥⌘/⌥⌘ with eject or power) fail `dangerous_input_blocked` before anything is sent,
    unless the user turned on "System shortcuts" for that app in the Apps view. Menu
    commands with those effects (Log Out…, Lock Screen, Force Quit…, Empty Trash, Shut
    Down…, Restart…, Sleep) are refused through `macos_menu` the same way.
17. **Shell pipes into terminals.** Typing, pasting or setting text that downloads and
    pipes into a shell or interpreter (`curl … | sh`, `wget … | bash`, `bash <(curl …)`,
    `sh -c "$(curl …)"`) into a terminal, IDE or developer tool fails
    `dangerous_input_blocked` (reason `shell_pipe`) even when the user raised that app to
    the full tier, unless "System shortcuts and shell pipes" is on for that app.

### Abort hotkey

18. **The abort key reaches the app.** ⌃⌥⌘. (Control-Option-Command-period) is registered
    with Carbon `RegisterEventHotKey`, which the system consumes: the frontmost app never
    receives it. It needs no Input Monitoring or Accessibility permission (no event tap).
19. **It must stop everything.** The hotkey does what "Stop all computer use" does: every
    session's in-flight input stops, open prompts close, and computer use stays paused until
    the user resumes from the menu-bar item.
20. **Registration fails** (another app owns the chord, or macOS refuses). The failure is
    reported in `macos_consent.abortHotkey`; the menu-bar Stop still works.
21. **Secure input.** While another app has secure keyboard entry on (a password field),
    macOS may not deliver hot keys; the menu-bar Stop still works. Not verified here.

### Labelling app content

22. **App text read as instructions.** Every direct tool result that carries app strings
    (window, menu and element titles and values, notification text, OCR text, menu extras,
    Dock items) is labelled as untrusted data, and a `js` result whose cell read from apps starts
    with the same notice. One function (`src/untrusted.ts`) decides this for every tool, so new
    tools are covered. Clients read different halves of a result (Claude Code gives the model
    `content`; Codex only `structuredContent` when present; Executor scripts get both), so the
    notice is in both: `structuredContent.data.dataNotice` (the first key of `data`, which every
    output schema leaves open; the top level is closed) and in the text: inside `data` for JSON
    text, as the first line for compact line text (observations, waits). Results without
    structured data (errors, image tools) carry it the same way in their text;
    with structured content turned off the text still carries it. Consent codes and messages are
    in both forms already (`{ok:false, error:{code, message, details}}`). JSON stays parseable;
    a `js` cell that did not touch apps gets no notice. The generic notice is one sentence, said
    once per session in the server's MCP `instructions` (sent with `initialize`) and on the
    session's first result that carries app strings, and it explains the fixed marker
    `[untrusted data]` that every later such result or cell carries in the same places (4–8 tokens
    where repeating the sentence cost ~62, docs/features/perception-budget.md). A source-specific notice the worker
    sets (a shortcut's or a script's output) stays, first in `data`, on every such result.

### Test-only grants

23. **Existing suites hang on prompts.** A worker launched with `--e2e-test-grants` on a
    private transport (stdio, or a daemon socket other than the default
    `~/Library/Caches/macos-computer-use/control.sock`) grants E2E fixtures
    (`dev.novnski.macos-computer-use.fixture*`, `…setup-preview`) for the session, keeps its
    consent store in a separate defaults domain (`…worker.e2e`), and accepts test-only
    category assignments for `dev.novnski.macos-computer-use.consent.*` bundle IDs.
24. **Normal callers using that path.** The shared worker on the default socket ignores the
    flag. Even when somebody launches a test worker, the path only auto-grants apps that
    carry our fixture bundle-ID namespace (programs the suites build, holding no user data),
    and category assignments can only add restrictions. A test worker's empty store can lose
    the user's persistent denials, but every app outside the fixture namespace still needs a
    real answer in the prompt. Nothing in the path approves a real app.

### Gateway

25. **Consent through Executor.** Each gateway session is its own server and worker
    session, so "for this session" means the gateway session. Elicitation requests are
    relayed from the session's server through the gateway daemon to the proxy that is
    serving the current call; when the outer client has no elicitation support the relay
    answers `cancel` and the native prompt decides. While a prompt is open the server sends
    progress, which resets the gateway's timeouts, so a pending prompt is never reported as
    an uncertain action outcome. Consent codes reach the caller unchanged.

### Off by default, and tests

26. **A prompt the user did not want.** Rules are off unless the user turns them on in Apps; with
    them off, `Consent.evaluate` allows every request right after the worker-window check, so no
    prompt, refusal by rule or elicitation can happen.
27. **A test prompt on the user's screen.** No suite turns rules on except `e2e/consent.ts`, and
    only in the test worker's own domain (`…worker.e2e`), which it deletes at start, at the end and
    on SIGINT/SIGTERM/SIGHUP. A test worker draws its prompts and Apps view fully transparent and
    passing the pointer through (`Consent.hideFromScreenInTests`); the suite answers them through
    Accessibility and checks with the window server that they were invisible (alpha 0). A real
    worker on the default socket never enables test mode.

## How it works

- **Gate and check.** `Consent.gate` (native/ConsentGate.swift) runs on the client's own thread
  in the daemon and stdio loops, before a request reaches the main thread. It resolves the
  target app on the main thread, evaluates the policy, opens a prompt when needed and waits
  there, so other clients and the main run loop keep working. An approval for this request is
  passed on as a one-use token. `Consent.authorize` runs on the main thread right before
  dispatch (MandatoryFeedback.swift): it never asks, and accepts only a grant that exists at
  that moment or the gate's token for the same session and app.
- **Deferred mode.** The MCP server sends `consentDefer: true`; the worker then answers
  `consent_pending` at once (with the prompt id and nonce) instead of blocking the connection.
  The server waits with short `consent_wait` calls, offers the prompt through elicitation, relays
  an elicitation answer with `consent_answer`, and re-sends the original request with the
  prompt id. Raw socket clients without the flag simply block until the prompt is answered.
- **Store.** `ConsentApps` in the worker's persistent defaults domain:
  `{bundle ID: {decision: always|deny, tier: full|click|read, dangerousInput: true, name, path}}`,
  plus `ConsentPromptSeconds` and `ConsentAcceptElicitation`. Only the prompt's Always button
  and the Apps view write it.
- **Abort hot key.** `AbortHotkey.register()` at worker start: `InstallEventHandler` for
  `kEventHotKeyPressed` on the application target and `RegisterEventHotKey(kVK_ANSI_Period,
  controlKey | optionKey | cmdKey)`. Carbon hot keys are matched by the window server and
  delivered only to the registering process; no event tap reads the keyboard, so neither Input
  Monitoring nor Accessibility is involved. The handler calls the menu's Stop all.

## Test-only grants: why this is safe

The E2E suites drive fixture apps through the real worker and must not hang on prompts. The
path is narrow on purpose:

- **Who can turn it on.** Only a worker launched with `--e2e-test-grants` on a private transport:
  stdio (a child process of the server that spawned it) or a daemon socket other than the
  default control socket. The user's shared worker on the default socket ignores the flag, so
  their MCP clients never get test grants, even if somebody restarts that worker with the flag.
- **What it grants.** Session grants only for bundle IDs in the fixture namespace
  (`dev.novnski.macos-computer-use.fixture*`, `dev.novnski.macos-computer-use.setup-preview`).
  These are programs the suites compile; they hold no user data. A real app is never granted,
  whatever the caller passes, and the worker itself stays refused (`worker_ui`).
- **What else changes.** The test worker reads and writes `dev.novnski.macos-computer-use.worker.e2e`
  instead of the user's domain, so suites never change the user's choices. Fixtures in
  `dev.novnski.macos-computer-use.consent.*` may declare a category in their Info.plist, and the
  worker also reads browser-registry rows from `~/Library/Caches/macos-computer-use/e2e-browsers/`
  (so a fixture can stand in for a browser with the extension connected). Every category is at
  least as restrictive as an unknown app and a connected extension only lowers a browser to
  read-only, so both can only add restrictions; the user's own browser registry is never written.
- **What a misuse gains.** A process that launches its own test worker could control apps it
  built under the fixture namespace, and loses the user's persistent denials in that worker
  (those apps are asked about again; they are not approved). Launching a worker means running
  code as the user: no native tool can do it, and a `js` cell that can is already outside any
  boundary this project claims (it has full Node access; see the README).
- **What it cannot do.** It has no method, argument or environment variable that approves a
  real app, writes a grant, or answers a prompt. `consent_open_apps` (shows the Apps view
  without activating it) exists only in test mode.

## Interfaces

- Codes: `consent_required` (no grant and no prompt possible), `consent_denied`
  (`details.reason`: `user_denied`, `session_denied`, `default_denied_category`,
  `tier_click_only`, `tier_read_only`, `browser_api`, `worker_ui`), `consent_timeout`,
  `dangerous_input_blocked` (`details.reason`: `system_chord`, `system_menu_command`,
  `shell_pipe`).
- `macos_consent {classify?: [bundle IDs]}`: read-only; `settings.enforced` says whether app rules
  are on. Always-allowed and denied apps,
  tier overrides, this session's grants, pending prompts (no nonces), settings, the abort
  hotkey state and, for `classify`, each app's effective category, tier, decision and
  sentinel.
- Menu-bar item → **Apps…**: always-allowed, denied and restricted apps, installed apps that
  a default denies or restricts, this session's grants, the prompt timeout and the
  elicitation switch.

## Verification (macOS 27.0.1, Apple M3 Max, two displays, background only)

`bun e2e/consent.ts` under the suite lock, on a private test daemon, after merging
`integration/build-out` (c71039d): 143 passed, 0 failed
(`artifacts/consent-2026-10-16T22-16-13-283Z/result.json`). It covers:

- App rules off (the default, `settings.enforced: false`): a new app, finance and password-manager
  fixtures are allowed without a prompt, typing into a developer tool and a system chord are not
  refused, a client that supports elicitation is never asked, no prompt opens and no grant is
  recorded; the worker's own windows are still refused (`invalid_target`).
- The suite then turns the rules on with the Apps view's "Use app rules" switch, in the test
  domain only. The test worker's Apps view and prompts were fully transparent in the window
  server (alpha 0) while the suite answered them through Accessibility.

- Each choice through the real panel, pressed through Accessibility the way VoiceOver would:
  Allow Once covers one call and the next call asks again; Deny refuses and the session is
  refused at once afterwards; Allow for This Session holds for that session only; Always Allow
  holds for new sessions, is stored in the test domain (`defaults read`) and survives a worker
  restart. The panel names the app (with its icon), client, session, operation and countdown,
  offers the four choices, and never takes keyboard focus.
- An unanswered prompt refuses with `consent_timeout` after the bounded wait and closes.
- Elicitation with a test client that supports it: once, session, decline (`consent_denied`),
  cancel (the native prompt then decides), a native answer cancelling a pending elicitation, no
  Always choice offered, the source recorded as `elicitation`. A `js` cell with a 3 s timeout
  outlives a 4 s elicitation answer.
- Raw connections: wrong nonce, another connection, `always` from a client and a forged token
  are refused; the worker refuses its own process; closing a connection closes its prompt.
- Tiers: finance (LSApplicationCategoryType) and password-manager fixtures denied without a
  prompt; a developer-tools fixture is click-only with the shell sentinel (click delivered, typing
  and keys refused, nothing typed); real apps classified (Terminal, VS Code click-only; Finder and
  System Settings with sentinels; Keychain Access and Passwords denied); a fixture standing in for
  a browser with the extension connected is read-only and refused input points to the browser API,
  and is full again once the extension row is gone.
- Apps view: lists always-allowed, denied and default-restricted installed apps; changing the
  tier to Read refuses a click (nothing delivered); Reset removes the stored choice; raising a
  developer tool to Full lets ordinary text through while `curl … | sh` and `bash -c "$(curl …)"`
  are refused; the "System shortcuts and shell pipes" switch lets a chord through.
- Dangerous chords (⇧⌘Q, ⌥⌘⎋, ⌃⌘Q, ⇧⌘⌫, ⌃⌥⌘⏏, ⌥⇧⌘Q) and a Log Out… menu command are refused
  before anything is sent; the accessory fixture received no key.
- Gateway: elicitation reaches the outer client through proxy and daemon, the prompt names the
  outer client, the session grant holds across proxies, and a prompt answered after 15 s completes
  a `js` call whose own budget is 3 s (gateway about 8 s, proxy about 13 s): progress keeps every
  timeout alive.
- Abort hot key: with a prompt open, ⌃⌥⌘. posted at the HID level pauses computer use, refuses the
  prompt as `operator_paused`, is recorded, and never reaches the user's frontmost app (an
  app-scoped tap on that app saw the control key-up but not the chord).
- Data labels: the server instructions carry the notice; a session's first app result has
  `data.dataNotice` first and a first notice line in its compact text, and later results carry
  the `[untrusted data]` marker there instead; a `js` cell that read an app starts with the notice
  or the marker, one that did not has none. The user's frontmost app was kept.

After the merge, the same build also passed `bun run e2e`, `cancellation.ts --native`,
`gateway.ts --native` and system-ui (42 passed, 6 foreground skips); no fixture process from this
checkout was left running and the test domain was empty afterwards. The results below the next
paragraph are from the pre-merge build.

Existing suites with consent enabled (fixtures through the test-only path), same build:
`bun run e2e` passed (49 steps, 2 foreground skips); coherence passed; blockers 41 passed,
7 foreground skips; topology 105 passed; lease-video 32 passed, 3 skipped; OCR 84 passed;
intervention passed; permissions 42 passed, 2 blocked by design (they need a real pending
Screen Recording confirmation or a changed System Settings value); `cancellation.ts --native`
passed; `gateway.ts --native` passed; ax-actions 60 passed; system-ui 42 passed, 6 foreground
skips; waits 26 passed.

Not verified here:

- Agent Desk: 24 passed, 2 failed (`artifacts/agent-desk-2026-10-16T20-35-03-150Z`). Both failures
  are its "no user window moved" checks: macOS moved the user's own Finder window, which extended
  past the bottom of the display, when the suite's virtual display attached. Unrelated to consent
  (the suite's consent-relevant steps passed); not rerun so as not to move the user's windows again.
- Chromium input: blocked by its own guard (no display of at least 1360×840 without the user's
  pointer).
- Foreground-only steps of every suite (`MACOS_COMPUTER_USE_E2E_FOREGROUND` is never set on this
  Mac), including clicking the prompt with a real pointer and the hot key's delivery check with
  a test app in front. The VMs belong to another session.
- Secure keyboard entry and the hot key (item 21); MCP 2026-07-28 multi-round-trip elicitation
  (push-style elicitation throws there and the native prompt decides).
- `lifecycle.ts` and `runtime.ts` were not run: they use the user's default worker socket
  (lifecycle stops that worker).
