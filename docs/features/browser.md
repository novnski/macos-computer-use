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

### 4. Sensitive-site guard

26. **Inputs on a sensitive page** (click, drag, type, key, paste, set value, select text,
    secondary actions, coordinate and DOM-node actions, Playwright input and `evaluate`,
    mutating raw CDP) refuse with `sensitive_site_requires_user` before dispatch. Reads stay
    allowed: snapshot, find, AX state, screenshots, title/URL, visible DOM, logs, traces,
    recordings, scrolling and navigation.
27. **Embedded payment frames.** Element actions check the element's own frame URL;
    coordinate actions check the iframe under the point (one level). A sensitive frame inside
    an ordinary page is refused like a sensitive page.
28. **List errors.** The user's list
    (`~/Library/Application Support/macos-computer-use/sensitive-sites.txt`, or
    `MACOS_COMPUTER_USE_SENSITIVE_SITES`) is re-read when it changes. An unreadable or
    oversized file falls back to the built-in defaults (never fewer protections); malformed
    lines are ignored and reported by `tab.sensitiveSite()`.
29. **Matching tricks.** Hosts are compared as lower-case punycode on label boundaries
    (`paypal.com` matches `www.paypal.com`, not `notpaypal.com` or `paypal.com.evil.test`);
    paths match on segment boundaries; userinfo and ports cannot hide the host.
30. **Consent.** The check goes through a `SensitiveSiteConsent` interface. Until the
    worker-owned consent prompt (consent-safety branch) is wired in, the default provider
    answers `unavailable` and the action is refused. A provider answer of `allow_once`
    permits that action only; `allow_session` permits that host until the task's turn ends;
    `deny`, a timeout or a provider error refuse.
31. **Navigation during the check.** The URL is read at dispatch. A navigation that lands
    during an action's flight is not re-checked; the next action is.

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
