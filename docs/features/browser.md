# Browser: ref snapshots, find, isolated profile, sensitive sites, traces, recordings

Section 6 of the [competitive report](../competitive/README.md#6-browser). Other Chromium
browsers (distribution) and cached-action replay (record/replay) are out of scope here. The
Safari spike is [safari.md](safari.md).

Everything below is reached through the persistent `cua` runtime (`js` tool). Browser calls
are not exposed as separate MCP tools, so there is no direct-tool twin of `tab.find`.

## Failure modes, written before implementation

"Refuse" means an error whose message starts with the code, before anything is sent to the
page. Nothing is replayed after an uncertain result.

### 1. Ref snapshots (`tab.snapshot`)

1. **Stale ref after navigation.** A ref from a previous document must never resolve in the
   new one, even when a cross-process navigation reuses the same backend node id. Refs carry
   the frame's loader id; a mismatch refuses with `stale_ref`.
2. **Ref reuse.** Ref numbers are never reused within a tab binding, so an old ref cannot
   silently name a new element. The same DOM node keeps its ref across snapshots and `find`.
3. **Node changed in place** (virtualized lists recycle DOM nodes, frameworks reuse a button
   for another item). At action time the node's current role and name are read again; a
   different role or name refuses with `stale_ref` naming both.
4. **Node removed or detached.** `stale_ref`, never a click at the old coordinates.
5. **Unknown or malformed ref** (`"e0"`, `"x5"`, a ref from another tab): `unknown_ref`.
6. **Huge pages.** The interactive filter is bounded (5,000 AX nodes read, 1,500 elements
   kept, names cut to 120 characters). A snapshot larger than `maxBytes` (default 6,000,
   allowed 500–100,000) returns the first elements that fit, a count of what was left out, and
   the path of a file with the full snapshot under the artifact directory. The file is written
   atomically and never returned inline.
7. **Secure fields.** Password and other protected text values are `[REDACTED]`, as in
   `getAXState`; their length is not leaked.
8. **Diff against a different document.** A diff is only computed within one document; after
   navigation the result says `new document` and lists every element.
9. **Iframes.** Same-process frames are included with their own loader id. Cross-process
   (out-of-process) frames are not reachable through the extension's tab session and are
   listed as `iframe (not expanded)` so the agent knows content exists there.
10. **Concurrent snapshot and action.** Each read takes a fresh AX tree; an action resolves
    its ref at dispatch. A page that changes between the two still fails closed (items 3–4).

### 2. `tab.find(query)`

11. **Empty, non-string or over-long query** (over 200 characters): `invalid_query`.
12. **No model call.** Ranking is deterministic string scoring over role, accessible name,
    label, placeholder, description, value and nearby text. Same page, same query, same
    result.
13. **Ambiguous query.** If more elements than `limit` (default and maximum 20) share the top
    score tier, refuse with `find_ambiguous`, reporting the count and examples of nearby text
    that would tell them apart. A merely long tail of weaker matches is not ambiguous.
14. **No match.** An empty list with a hint, not an error and never a guess.
15. **Refs from `find`** are the same refs as from `snapshot` and obey items 1–5.
16. **Secure values** never take part in matching or reasons.

### 3. Isolated managed profile (`cua.getBrowser({ isolated: true })`)

17. **Chrome for Testing missing.** Refuse with `isolated_browser_unavailable` and the
    install command. Nothing is downloaded automatically.
18. **Never the user's profile.** The profile is a new directory under
    `~/Library/Caches/macos-computer-use/isolated-profiles/`. A resolved path outside that
    root is refused (`isolated_profile_invalid`). Chrome gets `--use-mock-keychain`,
    `--password-store=basic`, `--no-first-run`, `--no-default-browser-check`; it never sees
    the user's Chrome directory, Keychain items or native-host manifest.
19. **Focus.** The browser runs headless; a visible window would take the user's focus, so
    `visible: true` is refused (`isolated_visible_unsupported`).
20. **Cross-task use and name collisions.** An isolated browser registers with its owning
    task id. Other tasks do not list it, and it never matches `getBrowser({ id: "chrome" })`
    or `getBrowser()` without an exact id, so the user's real Chrome stays selectable.
21. **Extension never connects** (host crash, wrong extension id): fail within 20 s with
    `isolated_browser_unavailable`, close the browser and delete the profile.
22. **Turn end.** `turn_ended` (and client shutdown) closes every isolated browser owned by
    the task and deletes its profile. The process is only signalled after checking that its
    command line names that exact profile, so a reused PID is never killed.
23. **Crashed owner.** A profile whose owner process is gone is swept (browser closed, profile
    deleted) on the next isolated launch or turn end.
24. **Pause and Stop.** The isolated browser's native host enforces Pause and per-app Stop
    exactly like the user's browser.
25. **Runaway launches.** One isolated browser per task (a second request returns the same
    browser) and at most four on the Mac: `isolated_browser_limit`.

### 4. Explicit user site blocks

Tool approval belongs to the MCP host ([approval model](approval-model.md)); there is no
built-in sensitive-site list, consent provider or second approval prompt.

26. **Explicit user blocks.** Input on a site the user listed fails `site_blocked_by_user`
    before dispatch. Reads remain allowed by this legacy file; Settings > Blocked Sites is the
    separate extension-enforced blocklist. No bank, password-manager or sign-in domain is
    automatically denied by this module.
27. **Embedded frames.** The target frame is checked against explicit user entries too.
28. **List errors.** `sensitive-sites.txt` (or `MACOS_COMPUTER_USE_SENSITIVE_SITES`) is re-read
    when changed. Missing means no entries; an unreadable/oversized existing file refuses with
    an error. Malformed lines produce warnings. Legacy `-entry` lines have no built-in rule to
    remove and add no restriction.
29. **Matching.** Hosts use punycode and label boundaries; paths use segment boundaries.
30. **No approval API.** A caller cannot approve, override or temporarily bypass a user entry.
    Only the user edits the explicit list. `tab.sensitiveSite()` is a compatibility readout of
    matching user entries, not a request for approval.
31. **Navigation.** Rules are checked at dispatch; subsequent actions check the new URL.

### 5. Traces and network (`tab.dev.trace`, `tab.dev.network`)

32. **Second trace.** One trace per tab: `trace_already_running`. Chrome allows one tracing
    session per browser; its refusal is reported as `trace_busy`.
33. **Unbounded size or time.** Trace buffer capped (default 64 MiB, at most 256 MiB, ring
    buffer off: recording stops when full and the summary says `bufferFull`). Duration capped
    (default 30 s, at most 120 s); at the cap the trace stops and is saved by itself. Reading
    the stream stops at the byte cap (`truncated: true`).
34. **Pause, Stop, helper restart, tab closed.** The trace is aborted, the partial file is
    deleted, and `stop()` refuses with `trace_interrupted`. Nothing keeps tracing in Chrome:
    either the debugger detached or the trace was ended explicitly.
35. **Missing metrics.** LCP needs a navigation during the trace and CLS needs layout shifts;
    absent ones are `null` with a reason, never zero.
36. **Privacy.** Summaries strip query strings and fragments from URLs; the full trace stays
    a local file under the artifact directory.
37. **Network bounds.** At most 2,000 requests kept per capture (oldest dropped, counted).
    Failed requests include CDP failures (`net::ERR_…`, blocked, cancelled) and HTTP ≥ 400.

### 6. Tab recordings (`tab.recording`)

38. **Background tabs paint no screencast frames.** When no screencast frame arrives within
    one frame interval, a `Page.captureScreenshot` frame fills in; the manifest counts each
    source. A recording with no frames is an error (`recording_empty`), not an empty GIF.
39. **Duplicated cursor.** The page's activity cursor is hidden for the recording (overlays
    draw the clicks instead) and restored afterwards; `cursorHidden` reports whether hiding
    worked.
    The same stylesheet paints password inputs as solid `#787878` boxes with transparent text,
    and tab screenshots mask them, so no frame or screenshot shows their characters or length
    ([capture privacy](capture-privacy.md), items 29–30).
40. **Bounds.** Duration (default 60 s, at most 300 s), rate (default 5 fps, at most 10),
    width (default 800 px, 320–1600), frame bytes (300 MiB) and output size (50 MiB:
    `recording_too_large`) are capped.
41. **Verified artifact.** The GIF is written to a temporary name, re-read, structurally
    parsed (header, frame count, dimensions, trailer) and hashed before it is renamed into
    place with a `.recording.json` manifest. A failed check deletes it.
42. **Pause, Stop, helper restart, tab closed.** Screencast stops, frames are deleted and
    `stop()` refuses with `recording_interrupted`.
43. **Secrets in labels.** Text typed into a secure field is labelled `type ***`; other
    labels are cut to 24 characters.
44. **One recording per tab:** `recording_already_running`.

### Shared

45. **Cell lifecycle.** All new methods run through the tab's guard: work left behind by a
    returned cell cannot start traces, recordings or actions.
46. **Raw CDP client.** Traces, network capture and recordings use one extra extension client
    on the tab, closed when none of them runs. If it disconnects, every feature on it fails
    closed as above.

## What was built

| Item | API | Files |
| --- | --- | --- |
| Ref snapshots and diffs | `tab.snapshot({diff?,maxBytes?,headings?,emit?})`; refs in `click`, `setValue`, `selectText`, `typeText`, `pressKey`, `paste`, `scroll`, `drag`, `performSecondaryAction` | `src/browser-snapshot.ts` |
| Find | `tab.find(query,{limit?,emit?})` → `{query,total,matches:[{ref,role,name,score,reasons,…}],hint?}` | `src/browser-snapshot.ts` |
| Isolated profile | `cua.getBrowser({isolated:true})` → the usual browser object plus `isolated: true` and `close()` | `src/browser-isolated.ts`, `src/browser-host.ts` |
| Explicit user site blocks | `site_blocked_by_user`; compatibility `tab.sensitiveSite()` status | `src/browser-guard.ts` |
| Traces and network | `tab.dev.trace.start/stop/status`, `tab.dev.network.start/summary/stop` | `src/browser-dev.ts`, `src/browser-cdp.ts` |
| Recordings | `tab.recording.start/stop/status` | `src/browser-recording.ts`, `src/gif.ts` |

### Snapshots and refs

One `Page.getFrameTree` plus `Accessibility.getFullAXTree` per same-process frame. Only
interactive roles are kept (button, link, textbox, searchbox, combobox, checkbox, radio,
switch, slider, tab, menu items, options, focusable named elements and rich-text editors),
plus `#` heading lines for structure. Each line is `@e<N> role "name" value=… placeholder=…
[states]`. The ref registry maps a ref to `(frame id, loader id, backend node id, role,
name)`; the same node keeps its ref across snapshots and `find`, numbers only grow. Resolving
a ref re-reads the frame tree (document unchanged?) and `Accessibility.getPartialAXTree` for
the node (still present, same role and name?) before `DOM.resolveNode`. Chrome masks secure
text as bullets in the AX tree, which leaks the length; such values are reported as
`[REDACTED]`. The first snapshot of a document is full, later ones are diffs (`+` added, `-`
removed, `~` changed); a new document says so and is full again. Text over `maxBytes` is
written to `snapshots/` under the artifact directory and the inline text names the file.

### Find

Tokenizes the query, drops filler words (`the`, `to`, `click`, `please`, …) and scores each
element: best match per word across name (weight 1.0), placeholder (0.9), role
words (0.8, so "box", "field", "dropdown" and "checkbox" match roles), description (0.6),
value (0.5, never for secure fields), nearby text of the enclosing card/row/list item/form
(0.4), the preceding heading (0.3) and the link path (0.3). Matches are exact, stem, prefix or
a small synonym table (cart/basket/bag, sign in/log in, …). A query that names the whole label
gets a bonus, so "add to cart" prefers "Add to cart" over "Add to cart and checkout". Up to
`limit` (default and maximum 20) results with reasons; more than `limit` elements in the top
score tier refuse with `find_ambiguous` and example nearby text.

### Isolated profile

Spawns Chrome for Testing (the newest Playwright-installed build, or
`MACOS_COMPUTER_USE_CHROME_FOR_TESTING`) headless with a new `--user-data-dir` under
`~/Library/Caches/macos-computer-use/isolated-profiles/<uuid>`, `--use-mock-keychain`,
`--password-store=basic`, `--disable-field-trial-config`, no first run, no sync, and this
checkout's extension. The profile holds a native-host manifest whose launcher sets
`MACOS_COMPUTER_USE_ISOLATED_PROFILE`/`_TASK`; the host then registers as
`Chrome for Testing (isolated)` with its owner task. Only that task lists or selects it, and
only by exact id. A marker file records the owner PID and Chrome's PID. `turn_ended` (via
`endBrowserTask`, in the server process) terminates the task's isolated browsers after
checking `ps` shows `--user-data-dir=<that profile>`, then deletes the profile; profiles whose
owner process died are swept the same way at the next launch or turn end.

### Explicit site blocks (legacy sensitive-site file)

Only positive entries in the user's file are enforced. One entry per line is
`host[:port][/path]`; `#` starts a comment. The former built-in list and
`setSensitiveSiteConsent` provider API were removed on 2026-10-17. Settings > Blocked Sites
continues to be enforced by the extension. Input paths still check the target frame so a
user-listed iframe cannot be bypassed through another browser surface.

### Traces and network

`tab.dev.trace.start()` opens the tab's extra CDP client, enables Network and calls
`Tracing.start` (`ReturnAsStream`, `recordUntilFull`, buffer = `maxBytes`, categories
`devtools.timeline`, `disabled-by-default-devtools.timeline(.frame)`, `loading`,
`blink.user_timing`, `toplevel`, `v8.execute`, `latencyInfo`). `stop()` ends tracing, reads the
stream with `IO.read` into `traces/<id>/trace.json` (byte-capped, SHA-256), and summarizes it
line by line: long main-thread tasks (≥ 50 ms on the tab's `CrRendererMain`), blocking time,
FCP/LCP per navigation, CLS as the largest session window of unexpected layout shifts, plus
the network summary (slowest and failed requests, bytes, query strings stripped).

### Recordings

`Page.startScreencast` (PNG, `maxWidth`) plus `Page.captureScreenshot` fill-in frames when no
screencast frame arrived for one interval (background tabs paint none) and 200 ms after each
action. Tab actions and Playwright input record overlay events (position from the element's
box). At `stop()` frames are decoded (`src/gif.ts`: PNG decoder, compositing, 5×7 bitmap
font, popularity palette per frame, changed-rectangle frames with transparency, LZW), written
to `recordings/<id>/recording.gif.partial`, re-read and parsed, hashed and renamed, with
`recording.json` next to it. The extension's activity cursor is hidden with a constructed
stylesheet registered for the current and new documents, and restored at stop.

GIF delays are whole centiseconds, and browsers play a delay under 2 as 100 ms. Each frame starts
at its capture time on that 10 ms grid (`firstFrameMs` is on it too), and overlays are drawn by
the same start, so the GIF keeps real time. A frame that follows the previous one within 20 ms
starts 20 ms after it, and the next longer gap takes that back. `recording.json` lists every
frame's capture and start time (`frameTimes`): a frame identical to the one before it is
`merged` into it, and a frame inserted at an action's time (no frame was captured in its overlay
window) has the action's time as `capturedMs` and the repeated image's as `copiedFromMs`. That
image is the last capture before the action, or the first capture when the action came before
any (the capture at start is not awaited); then `copiedFromMs` is later than `capturedMs`.
browser-features checks the rule frame by frame, the decoded GIF against it and the GIF's end
against the stop. It cannot force the crowding case (frames within 20 ms, later starts catching
up): capture is capped at 10 fps and screencast frames arrive at least 80 ms apart, so the
frame-by-frame check covers that case whenever a run hits it (review of b247c5a). Per-frame delays (each rounded,
at least 20 ms, and 100 ms for two frames in the same millisecond) had run a 5 s recording
122 ms ahead under load, so a frame from before a drag played at the drag's time (gate of
a5787ea).

## Measurements

Same pages, same moment, from `artifacts/browser-features-2026-10-16T22-02-19-320Z/result.json`
(`data.measurements`). Tokens are estimated as bytes / 4, the convention the eval bench uses.

| Page (interactive elements) | `getAXState` | `playwright.domSnapshot()` (ARIA) | `dom_cua.get_visible_dom()` | `snapshot()` | Saving vs AX / ARIA |
| --- | --- | --- | --- | --- | --- |
| Shop: nav, search, filters, 24 product cards, footer (81) | 15,518 B ≈ 3,880 tok | 6,462 B ≈ 1,616 tok | 4,608 B ≈ 1,152 tok | 2,412 B ≈ 603 tok | 84 % / 63 % |
| Sign-up form with iframe (12) | 1,861 B ≈ 466 tok | 1,233 B ≈ 309 tok | 2,812 B ≈ 703 tok | 579 B ≈ 145 tok | 69 % / 53 % |
| Docs article, 60-link sidebar (120) | 40,955 B ≈ 10,239 tok | 17,882 B ≈ 4,471 tok | 3,120 B ≈ 780 tok | 4,262 B ≈ 1,066 tok | 90 % / 76 % |

- `get_visible_dom()` only lists nodes inside the viewport, which is why it is smaller than the
  snapshot on the long article (most of its 120 links are off-screen); the snapshot covers the
  whole page and carries refs.
- A diff after renaming one button and adding another: 221 B (≈ 56 tokens).
- Budget: the article with `maxBytes: 2000` returned 1,989 B inline and a 4,262 B file.
- Trace summary (summary plus network) for a 4.85 MB trace: 1,553 B (≈ 389 tokens).
- Recording of six actions over 4.6 s: 24 frames (10 screencast, 14 captured), 756×469, 50 KB GIF.

## Result shape

All of this is reached through `js` cells: methods return plain JavaScript values (strings for
`snapshot`, objects for `find`, traces and recordings) and, unless `emit: false`, `snapshot`
and `find` also write their text to the cell output. No new MCP tool, `structuredContent` or
image content is added, so clients that read only `content` (Claude Code) or only
`structuredContent` (Codex) see the same cell text.

## Verification (2026-10-17)

Run on this branch merged with `integration/build-out` at `ec313e4` (merge `2a3056f`), through
the shared E2E lock, after `bun run build` and `bun run check`:

| Suite | Result | Artifact |
| --- | --- | --- |
| `bun run e2e:browser-features` | 32 passed, 0 failed, 0 skipped (includes Pause from the menu) | `artifacts/browser-features-2026-10-16T22-46-13-680Z/` |
| `bun run e2e:browser` | passed | `artifacts/browser-2026-10-16T22-46-57-116Z/` |
| `bun run e2e:surfaces` | passed | `artifacts/surfaces-1792190838675/` |
| `bun run e2e:transfers` | passed, 39 steps | `artifacts/transfers-1792190846286/` |
| `bun run e2e:browser-host` | passed | `artifacts/browser-host-1792190869460/` |
| `bun run e2e` | passed | `artifacts/e2e-2026-10-16T22-47-49-711Z/` |
| `bun run e2e:target-stop` | skipped by design (takes the user's focus) | — |

The same set also passed on the previous trunk (`c71039d`) and, without the trunk, on this
branch alone (browser-features 32/32 twice).

The browser-features suite checks, among others: refs and diffs, stale/unknown refs after
in-place change, removal and reload, the byte budget file, an iframe ref click, `find` on
eleven queries including ambiguity and nearby text, every input path refused on a sensitive
page with reads still working, the former consent-provider cases, an embedded payment frame, the
built-in list through host-mapped domains (no network) and the user's file being re-read,
traces with LCP, CLS, long tasks and slow/failed requests, auto-stop and byte caps, GIF frames
decoded by Chrome's `ImageDecoder` with overlay, label and progress-bar pixels and no activity
cursor, the isolated profile's flags, logged-out state, invisibility to another task, turn-end
cleanup and the crashed-owner sweep, and interruption by a helper restart and by Pause.

### Not verified, and why

- **Headed Chrome background tabs.** Suites run headless so they never take focus. The
  capture fill-in path is exercised (14 of 24 recording frames came from captures), but not in
  a visible, occluded tab of a real Chrome window.
- **The user's own Chrome.** Not touched. The attach/detach fix in `extension/background.ts`
  reaches a loaded extension only after the user reloads it; until then the tab client retries
  the transient refusal for up to 1.5 s.
- **Out-of-process iframes** (cross-site) are reported as `iframe (not expanded)`; the fixtures
  only use same-origin frames.
- **Real sensitive domains.** The built-in list was exercised through Chrome host mapping for
  two of its hosts (several others, such as paypal.com, are HSTS-preloaded and cannot be served
  over plain HTTP locally). No request reached the real sites.
- **The four-browser limit** for isolated profiles (would launch four Chromes in a run).
- **Per-app "Stop using Chrome"** interrupts traces through the same socket close (4002) as
  Pause (4001); only Pause and a helper restart were exercised.
- **Historical consent provider.** The old test provider and built-in approval gate were removed;
  current E2E checks host-dispatched actions and explicit user blocks.
- **MP4.** Recordings are GIF only; MP4 would need AVFoundation in the worker or ffmpeg.
