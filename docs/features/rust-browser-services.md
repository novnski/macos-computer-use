# Rust browser services

The Rust browser session owns opaque browser/tab handles, isolated Chrome profiles,
completed download objects and private artifact publication. Extension service state is
scoped to its exact client, task and tab. Explicit site blocks are checked on each call,
frame and network redirect; a service never retries a triggering input. Navigations run with
request-stage interception, so a redirect hop to a blocked site is refused before it is sent:
`goto` (including frame-scoped `goto`, also on an out-of-process frame's own target), `reload`,
history moves and a new tab's first navigation. `new_tab` opens `about:blank` because Chrome
would start a URL before any interception existed; `tabs.new` then navigates it through `goto`.

Per-app Stop ("Stop using <browser>", `stop_target` with the browser's bundle ID) expresses the
user's intent about the app, so it applies to every agent: every session the engine knows when
Stop is pressed is refused for that browser, including one that had not used it yet, while its
other apps keep working. A session that starts after Stop may use the browser. Stop all instead
pauses every session until Resume. `rust-browser-api` (`e2e/rust-browser-target-stop.ts`) proves an
in-flight loop ends with no later click, a second owner is refused, a native session on another app
still works and a new session can act; `transfers` proves Stop cancels an in-flight download.

`tab.dev.network` captures bounded request metadata and strips query/fragment values from
summaries. `tab.dev.trace` streams the real Chrome trace, summarizes main-thread long tasks,
FCP/LCP, CLS and network activity, and saves its bytes and SHA-256 in a verified artifact.
The default trace limit is 64 MiB/30 seconds; callers can request up to 256 MiB/120 seconds.
A duration stop retains its result until collected, while interruption removes the session.

`tab.recording` samples real PNG browser captures through the same geometry and password
redaction checks as screenshots. Timer frames and action fill-in frames are encoded natively
as GIF89a, with action labels, pointer rings, a progress bar and centisecond timing metadata.
It supports 1–10 fps, an encoded width of 320–1600 pixels and up to five minutes. Captured PNGs and
the encoded GIF each have a 64 MiB bound. Frame reads are indexed and non-destructive;
only successful artifact publication acknowledges disposal. `keepFrames` publishes the PNGs
and metadata in the same atomic artifact directory. Raw screencast pixels are not accepted
as proof of a redacted frame.

Downloads support both locator collection and the ordinary awaited Playwright pattern:

```js
const next = tab.playwright.waitForEvent('download');
await tab.playwright.getByRole('link', { name: 'Download' }).click();
const download = await next;
const path = await download.path();
```

The collector arms before the click and reads the original intercepted HTTP or Blob body
once, up to 64 MiB. The completed Download object exposes its owning page, URL, suggested
filename, failure, path, cancellation, deletion, `saveAs` and an async iterable read stream.
Saved-object operations use an opaque token; callers cannot select another source file.
`saveAs` atomically publishes a verified complete copy, retaining its replacement semantics.

Media downloads first reuse the exact loaded frame resource. A fallback Chrome resource
request retains browser credentials, follows redirects through the shared Fetch policy
broker and refuses conflicting request routes. Google document exports and visible YouTube
transcripts use these same bounded, private artifact paths. Rich clipboard representations
are authorized in the extension and handled by the app engine, with a separate bounded
bridge payload for text/HTML/PNG items.

A fresh headless Chrome for Testing profile uses mock keychain/basic password-store flags,
disables sync, and redirects its default downloads into its private profile. It never opens
or copies the user's Chrome profile. Four managed profiles may exist at once. Disk/media
caches are each capped at 32 MiB; a sampled 512 MiB total profile guard stops and removes a
profile that exceeds its storage budget. Sampling can briefly overshoot. Every cleanup
verifies the marker, ownership and exact Chrome profile command before killing or deleting.
Dead-owner profiles are swept at the next launch. Launch cancellation/deadline checks run
inside preparation, including immediately before Chrome is spawned.

An isolated browser loads the extension that ships with its server: `Contents/Resources/mcp/extension`
for a signed app's `Contents/MacOS` executables, or `extension/` beside the executables in a
development directory. `MACOS_COMPUTER_USE_DIST_DIR` overrides the executable directory and resolves
the same way. An extension without cleanup protocol 1 still registers, but every connection to it
refuses with `extension_update_required`. `bun run build` does not refresh `dist/extension`, which
only `scripts/build-legacy.ts` writes, so the VM suite sets this variable to the built app.

An isolated browser runs headless, so AppKit never lists it and the usual PID lookup cannot find it.
The browser host that it launched says so in its policy request, and the engine then accepts a live
process of this user that is the main executable of an app bundle. Every target policy check still
applies. Any other unlisted process still refuses with `browser_policy_unavailable`. With a finance or
developer-tool category policy on, this also refuses, because a category needs an AppKit entry.

Each artifact category admits at most 512 retained outputs and 2 GiB under a shared lock.
Published outputs are retained; capacity exhaustion refuses a new publication. Verified
partial directories from dead writers are recovered at the next admission. Streams retained
by the extension share a 256 MiB aggregate budget. Downloads honor
`MACOS_COMPUTER_USE_DOWNLOAD_DIR`; other artifacts use `MACOS_COMPUTER_USE_ARTIFACT_DIR`
or the private application cache.

`BrowserSession::turn_ended()` releases temporary tabs, recordings and isolated profiles
while ordinary handles remain available. `shutdown()` also closes handles and awaits tracked
profile and connection cleanup. `resource_state()` and `wait_for_cleanup()` provide lifecycle
readback; failed or pending cleanup remains visible to the server's shutdown ownership gate.

The production VM E2E entry point is `e2e/rust-browser-api.ts`, with focused service and
owner-crash helpers. It writes `services-evidence.json` (on failure too, with `complete: false`
and the steps that finished), native hashes, decoded GIF timing,
redaction-pixel evidence and the exact cell receipts. These sources define repeatable tests;
passing static checks alone does not establish VM acceptance.

Binary upload payloads cross a dedicated bridge rather than the ordinary JSON argument path.
Native staging accepts at most 60 MiB per file and 128 MiB per session, including pending
writers. Each file has an opaque reservation, an owner-private directory and a verified hash.
The extension associates it with the exact frame loader/session; navigation, frame removal,
client loss and turn/session cleanup revoke its native ownership. Successful cells keep the
file available to Chrome's lazy File readers. Lost lifecycle events clear all staged files
for that exact handle. Staged uploads from a dead owner are reclaimed at the next staging
admission; failed cleanup remains present in `resource_state()` and blocks a clean shutdown
receipt. Payload names and MIME/lastModified metadata remain separate from host source paths.
