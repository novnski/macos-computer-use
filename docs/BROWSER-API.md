# Browser and execution APIs

The browser object exposes tab collections, user-tab discovery, history, session
names and capability discovery. Selecting a browser does not create a tab.

```js
var browser = await cua.getBrowser({ id: "chrome" });
nodeRepl.write(await browser.tabs.list());
var tab = await browser.tabs.get("ID_FROM_LIST");
```

`cua.browsers.list/get/getDefault/getForUrl` provides collection access.
`getForUrl` requires an exact, unique existing tab URL. `browser.tabs.new()`
creates a background blank tab; with `{url}` it then navigates that tab under the same
Blocked Sites redirect check as `goto`, and closes it if a redirect is refused. Frame-scoped
`goto` is checked the same way. `selected()` binds the selected tab. User tabs
can be inspected with `browser.user.openTabs()` and explicitly claimed with
`claimTab(id)`. `history({from,to,queries,limit})` returns visits `{url,title,dateVisited}`
(ISO 8601, newest first); `from`/`to` are epoch milliseconds and anything else is refused;
`nameSession(name)` labels this task's tab groups. History requires the extension's
`history` permission; reload the built extension after updating its manifest.

## Tab surfaces

The existing shared AX/input methods remain. Additional methods include
`title()`, `url()`, `screenshot({fullPage?,clip?})` and these groups:

| Surface | Methods and behavior |
| --- | --- |
| `clipboard` | `read/readText/write/writeText`. Reads/writes the actual macOS clipboard without activating the tab. Items contain `entries` with `mimeType` and exactly one of `text` or `base64`. Native UTI representations retain their identity through a reserved MIME encoding. Encoded payloads are bounded to 12 MiB. |
| `dom_cua` | `get_visible_dom()` returns frames and visible nodes with `node_id`, tag, name and optional value. `click/double_click/scroll/type/keypress/downloadMedia` act on that snapshot. IDs expire when another snapshot is taken or the node/document disappears. |
| `cua` | Coordinate `click/double_click/move/drag/scroll/type/keypress/downloadMedia`. Coordinates are viewport CSS pixels. Drag accepts a path; scroll accepts pixel deltas. Modifiers are released in a `finally` block. |
| `dev` | `logs({filter?,levels?,limit?})` returns a bounded console log history for the attached tab. Earlier messages before attachment are unavailable. `trace.start/stop/status` and `network.start/summary/stop` are described below. |
| `recording` | `start({fps?,maxWidth?,maxDurationMs?})`, `stop({keepFrames?})`, `status()`: a GIF of the tab with action overlays (below). |
| `capabilities` | `list()` and `get(id)`. Only implemented capabilities are advertised. Each returned capability supplies `documentation()`. |
| `content` | `exportGsuite(type)` validates a selected Google document and requests its export through the page; availability depends on account access and browser CORS. `exportYouTubeTranscript()` exports an already loaded visible transcript. These provider-specific success paths have not been certified against live accounts. |

Media helpers save bounded resource bytes below `MACOS_COMPUTER_USE_ARTIFACT_DIR`, or
`artifacts/downloads` in the server's working directory. They emit the saved
path. They fetch a selected resource; download waits below capture the original
browser response, including POST bodies and browser authentication.

## Ref snapshots, find, sensitive sites, traces and recordings

Contracts, failure modes and measurements: [features/browser.md](features/browser.md).

```js
nodeRepl.write(await tab.snapshot());          // "@e12 button \"Add to cart\"" lines; later calls diff
var hit = (await tab.find("add to cart blue mug")).matches[0];
await tab.click(hit.ref);                      // refs work in click/setValue/typeText/pressKey/scroll/drag
await tab.dev.trace.start(); await tab.reload(); var perf = await tab.dev.trace.stop();
await tab.recording.start(); /* actions */ var gif = await tab.recording.stop();
var clean = await cua.getBrowser({ isolated: true });  // fresh logged-out profile, deleted at turn end
```

- `snapshot({diff?,maxBytes?,headings?,emit?})` lists interactive elements only, with refs that
  stay stable for a DOM node, are never reused, and refuse with `stale_ref` after navigation or
  when the node changed. Output above `maxBytes` (default 6,000) is saved to a file whose path
  is in the text.
- `find(query,{limit?})` returns up to 20 refs with scores and reasons; more than `limit`
  equally good matches refuse with `find_ambiguous`. No model call.
- Inputs on banking, payment, password-manager and account-security pages refuse with
  `sensitive_site_requires_user`; `tab.sensitiveSite()` shows the matching rule. The list is
  editable in `~/Library/Application Support/macos-computer-use/sensitive-sites.txt`.
- Traces and recordings are saved under `MACOS_COMPUTER_USE_ARTIFACT_DIR` (or `artifacts/`)
  in `traces/` and `recordings/`; Pause, Stop or a helper restart discards them with
  `trace_interrupted` / `recording_interrupted`.

## Uploads and downloads

Arm a file chooser before the action that opens it:

```js
var opening = tab.playwright.waitForEvent("filechooser");
await tab.playwright.getByRole("button", {name: "Choose files"}).click();
var chooser = await opening;
nodeRepl.write(chooser.isMultiple());
await chooser.setFiles(["/absolute/path/report.csv", "/absolute/path/image.png"]);
```

`locator.setInputFiles(...)` also works, including `[]` to clear the selection.
References from a prior navigation are stale. Large encoded CDP requests are
transferred in bounded native-message chunks (80 MiB encoded-request limit);
an error keeps its CDP session identity instead of crashing the client.

For a download, await both the triggering action and the explicit download wait
inside the same cell:

```js
var incoming = tab.playwright.waitForEvent("download", {timeout: 30000});
await tab.playwright.getByRole("button", {name: "Export"}).click();
var download = await incoming;
nodeRepl.write(await download.path());
// Optional: await download.saveAs("/absolute/path/export.csv");
```

The wait completes after the entire file has been saved and its byte count and
SHA-256 verified. `url()`, `suggestedFilename()`, `path()`, `saveAs()`,
`createReadStream()`, `failure()`, `delete()` and `page()` are available.
`failure()` is `null` for a completed result; `cancel()` then has no work to do.
Files persist after the browser connection closes. Each gets its own private
directory below `MACOS_COMPUTER_USE_ARTIFACT_DIR` or `artifacts/downloads`, alongside
`.download.json` provenance. Filenames cannot escape that directory.

The collector handles HTTP(S) attachment/octet-stream/ZIP responses, links with
`download`, and same-origin Blob links, including script-created detached links.
It consumes the original response once, preserving cookies, POST data and
redirects. Blob bytes are read in the originating frame. It does not refetch a
download request or change Chrome's global download directory/behavior.
The Blob hook temporarily connects detached download anchors invisibly, dispatches
their real click once, and restores the page's existing click implementation.

Downloads are limited to 64 MiB. Timeouts are 1–120,000 ms (default 30,000);
`timeoutMs` is accepted too. A tab has one download owner at a time. Different
tabs can download the same URL independently. Timeout, reset, disconnect and Stop
cancel owned interception/streams; failed or incomplete files are never published.
The explicit download wait controls completion, so its click/key action does not
also wait for a navigation to commit. A stalled navigation is stopped only in the
leased tab. After an uncertain result, observe before deciding what to do.

Existing Playwright request routes conflict with collection and cause an explicit
`download_route_conflict`; remove those routes first. Persistent `on("download")`
listeners and download predicates are unsupported; use the awaited pattern above.
Small `data:` links are supported up to a 65,536-character URL; use Blob URLs for
larger in-memory files. Cross-process iframe downloads, browser-managed Save As
dialogs and arbitrary non-link Blob navigation are not certified. These are
independent local artifacts, not Chrome download-shelf handles.

Reload the extension after upgrading. Transfer protocol 2 is required; an older
loaded extension returns `extension_update_required` before a new collection or
large payload is dispatched.

## Dialogs

An action that opens a JavaScript dialog returns `dialog_pending` so the next
cell can handle it. Do not replay the triggering input.

```js
var dialog = await tab.getJsDialog();
nodeRepl.write(dialog?.type);
// After deciding the appropriate response:
await dialog.accept("prompt response"); // prompt/confirm only
// Or: await dialog.dismiss();
```

Dialog tokens are checked against the current browser dialog. A stale token
cannot resolve a later dialog.

## Capabilities and Playwright helpers

Browser capabilities currently include `viewport.set({width,height})/reset()`
for this task's claimed tabs, and `visibility.get()/set(boolean)` for normal
browser windows. Tab `cdp` supports tab-scoped `send()` and bounded `readEvents()`
with sequence cursors. A CDP capability binds to the first HTTP(S) origin it uses;
obtain a new capability after changing origins. Child-target selectors are not
supported. Host browser authentication, WebMCP, MCP Apps, IAB and mention URLs
are outside this independent server's provider scope.

`tab.playwright` retains ordinary Playwright locators and callbacks. Added
helpers are `domSnapshot()` (including frame snapshots), `elementInfo({x,y})`,
`elementScreenshot({x,y})`, `expectNavigation(action,options)` and locator
`downloadMedia()`. Reference-style `timeoutMs` options are adapted to Playwright
timeouts. `waitForLoadState` also accepts `{state,timeoutMs}`.

The Rust runtime implements this surface natively rather than proxying Node objects. Also
available: page and frame `$`, `$$`, `ariaSnapshot()`, `domSnapshot()`, `setContent()`,
`addScriptTag()`, `addStyleTag()`, `tap()` and `setChecked()`; frame `frameElement()` and `page()`;
page `isClosed()`, `viewportSize()`, `setViewportSize()` and `emulateMedia()`; locator
`elementHandle(s)()`, `ariaSnapshot()`, `frameLocator()`, `page()` and `describe()`; request
`redirectedFrom/To()`, `headerValue()`, `headersArray()` and `postDataBuffer()`; response
`headerValue(s)()` and `headersArray()`. Each redirect hop is its own request, and a redirect
response has no retained body. `ariaSnapshot` is a bounded subset of Playwright's YAML and never
shows a secure field's value. `addScriptTag({path})` refuses because it would read a host file.

Not implemented; these throw instead of pretending:

- Persist past the current document, so they could outrun the origin and site checks:
  `addInitScript`, `setExtraHTTPHeaders`, `routeFromHAR`, `routeWebSocket`.
- Would claim the user's profile as task state: context cookies, storage state, permissions,
  geolocation, credentials, offline mode and `newContext`.
- Would take the screen or stop a task: `bringToFront`, `pause`.
- Not ported: `pdf`, `video`, `opener`, `workers`, `clock`, `coverage`, `touchscreen`,
  `page.request`, `route.fetch`, `addLocatorHandler`, `locator.highlight`, `request.sizes/timing`.

Page evaluation is ordinary Playwright evaluation, including mutations; the
reference product's read-only evaluation policy is not reproduced here.

## Execution lifecycle

The JavaScript evaluator and computer-use service run in separate processes.
The evaluator receives remote object handles. Use `await` for service calls;
locator chains can still be constructed and saved without awaiting each link.
Synchronous read methods on request/response/console/dialog event objects retain
their usual callback behavior through captured metadata.

Calls already issued through the bridge settle before a cell reports success or
failure. Caught rejections remain caught; unobserved rejections fail the cell.
Image emissions follow the same rule, including Promise-valued inputs. A pending
JavaScript dialog is reported explicitly as an interruption instead of waiting
indefinitely. Timeouts and reset kill both child processes and report potentially
uncertain input outcomes without replay.

Callbacks retain their registering cell. They may still run local JavaScript
after that cell ends, but cannot issue computer-use calls or read stale remote
event methods. A new running cell may reuse previously returned handles.
This is execution-lifecycle isolation; evaluated code retains general Node access.

`nodeRepl` provides `cwd`, `homeDir`, `tmpDir`, a sanitized frozen `env`, `write`
and `emitImage`. `write(value,itemId)` replaces a prior output with that ID within
the current cell. The helper object is frozen. Host request metadata is absent
(`requestMeta: null`) without a host-specific adapter.

Run `bun run e2e:surfaces`, `bun run e2e:browser`, and `bun run e2e:runtime`.
Each suite saves its JSON outcome under `artifacts/`; the surface suite also saves
a screenshot and byte-verified media exports.

## Live-profile verification notes

The 2026-10-16 activation run passed in the normal installed Chrome profile after
adding focus emulation during debugger attachment. This is necessary because the
connection deliberately uses Playwright's `noDefaults` option.

Two integration limits were observed. An injected 1Password popup frame can cause
Chrome to detach the debugger; the live test fixture used the documented
`data-1p-ignore` attribute only on its dummy input. No password-manager settings
were changed. Also, Executor's current stdio dispatch creates a fresh process for
each tool call, so it cannot retain REPL bindings between calls. Use the existing
persistent Claude/local MCP connection for multi-cell sessions.

Evidence and repeat commands are in
`artifacts/live-activation-20261016/REPORT.md`.
