# Safari: feasibility spike (2026-10-17)

Question: can macOS Computer Use control Safari the way it controls Chrome (background tabs,
DOM and accessibility reads, trusted input, transfers), and what would it take? This page is
the deliverable; nothing was built and no Safari setting was changed. Checked on this Mac:
macOS 27.0.1, Safari 27.0.1, `/System/Cryptexes/App/usr/bin/safaridriver` ("Included with
Safari 27.0.1"), Xcode with `safari-web-extension-converter` and
`safari-web-extension-packager`.

## Summary

| Route | What it gives | What blocks parity | Verdict |
| --- | --- | --- | --- |
| Native Accessibility (already shipped) | Safari's web content is an `AXWebArea` tree; our native observe, AX press/set value, background typing and OCR already work on it | No DOM, no network, no per-tab identity beyond window titles, no downloads hook | Use now; document as the Safari path |
| Safari Web Extension + native messaging | Tab list and URLs, content-script DOM reads, `scripting.executeScript` in background tabs, `tabs.captureVisibleTab` | No `debugger`/CDP: no trusted input, no network or tracing, no background-tab capture; native messaging goes to a sandboxed app extension, not a stdio host; the user must enable the extension | Worth a small prototype for reads only |
| `safaridriver` (WebDriver) | Full scripted control with trusted-looking input in a dedicated automation window | Needs "Allow Remote Automation" (`safaridriver --enable`, admin password); one session per Mac; an isolated window with a glass pane the user cannot type into; no attach to existing tabs; WebDriver BiDi is still experimental in Safari | Possible "isolated Safari" mode, opt-in only |

Recommendation: keep Chrome as the programmable browser. For Safari, (1) state that the
native AX tools are the supported path today and add a fixture-free E2E against Safari's AX
tree in a VM; (2) if users ask, prototype a read-only Safari Web Extension (tabs, URL, DOM
text, element search) talking to the worker through an App Group; (3) offer `safaridriver` only
as an explicit, user-enabled isolated mode, the Safari analogue of the isolated Chrome profile.

## 1. Safari Web Extension plus native messaging

How it is built: a Web Extension (manifest v3, the same JavaScript as the Chrome extension
where APIs overlap) wrapped in a macOS app with an app extension target. `xcrun
safari-web-extension-converter <dir>` creates the Xcode project; `safari-web-extension-packager`
packages it. Distribution needs the containing app to be signed (App Store or Developer ID);
for development, Safari's Develop menu has "Allow Unsigned Extensions", which resets when
Safari quits. The user must enable the extension in Safari Settings → Extensions and grant
per-site access. The competitive report notes Safari 27 extensions build and test in Xcode
Cloud.

Native messaging differs from Chrome's in ways that matter here:

- `browser.runtime.sendNativeMessage` / `connectNative` require the `nativeMessaging`
  permission and are delivered to the containing app's extension handler
  (`SafariWebExtensionHandler`, `NSExtensionRequestHandling.beginRequest`), not to a stdio
  executable named in a manifest. There is no equivalent of our `dev.novnski.macos_computer_use`
  host manifest and `browser-host.js`.
- The handler runs in a sandboxed app-extension process, separate from the containing app.
  Reaching the worker means an App Group container shared with the worker (a socket or files
  there) or an XPC service; our worker would need the App Group entitlement and a
  Developer ID/App Store signing identity, which ties into the notarization work.
- App-to-extension messages use `SFSafariApplication.dispatchMessage`; replies use
  `completeRequest`. Developers report intermittent "Couldn't communicate with a helper
  application" (error 4099) failures, so the transport needs reconnect logic.

What an extension can do in background tabs:

- `tabs.query`, URLs and titles, `scripting.executeScript` into a background tab, DOM reads,
  `getBoundingClientRect` geometry: enough for snapshots, `find` and the sensitive-site check.
- Input from a content script is synthetic (`isTrusted === false`). Many sites ignore it;
  frameworks that check trust, file choosers and clipboard writes fail. Our native AX press
  or background typing would still be needed for input.
- `tabs.captureVisibleTab` captures only the visible area of a window's active tab: no
  background-tab screenshots (the native window capture also shows only the active tab).
- No `debugger` permission, so nothing from section 6 that depends on CDP: traces, network
  summaries, screencast recordings, download interception, JavaScript dialogs, viewport
  emulation.

## 2. `safaridriver` and "Allow Remote Automation"

- `safaridriver --enable` (or Develop → Allow Remote Automation) must be run once with an
  administrator password. This is a system-visible setting the agent must never change;
  only the user can opt in. This spike did not run it.
- Sessions run in automation windows "isolated from normal browsing windows, user settings,
  and preferences" (orange Smart Search field), without history or AutoFill. Safari installs
  a transparent glass pane over them: the user cannot type into them, and breaking the pane
  ends the session.
- Only one WebDriver session per Mac at a time, and it cannot attach to the user's existing
  windows or tabs.
- Capabilities worth noting: `safari:automaticProfiling` starts a Web Inspector Timeline
  recording (a possible trace source), `safari:automaticInspection`, virtual authenticators,
  `webkit:alwaysAllowAutoplay`. WebDriver BiDi is marked experimental in Selenium's Safari
  options; no Apple release note confirms it for Safari 27.
- Background control: the automation window is a real Safari window. Creating a session
  activates Safari, so it would take the user's focus unless it runs on the Agent Desk;
  that is untested and is the first thing a prototype must check against the focus guard.

## 3. What background control is possible today

Through the native tools, without any Safari setting: observe Safari windows (including
other Spaces), read web content through `AXWebArea`, press links and buttons with
`AXPress`, set text field values, type into the focused field in the background, OCR
canvas content, and record windows. Missing compared to Chrome: tab-level identity and
background tabs (only the window's active tab is rendered and exposed), DOM and network
access, downloads, dialogs and per-tab cleanup.

## Next steps (not started)

1. Add a VM E2E that drives a local fixture page in Safari through the native AX tools and
   records which controls are reachable in the background.
2. Prototype the read-only extension with an App Group transport once the worker has a
   Developer ID identity (distribution session).
3. Evaluate `safaridriver` on the Agent Desk for focus behavior before offering it.

Sources: Apple, [About WebDriver for Safari](https://developer.apple.com/documentation/webkit/about-webdriver-for-safari)
and [WebDriver (Safari developer tools)](https://developer.apple.com/documentation/safari-developer-tools/webdriver);
WebKit, [WebDriver is coming to Safari in iOS 13](https://webkit.org/blog/9395/webdriver-is-coming-to-safari-in-ios-13/);
`man safaridriver` on this Mac; Apple Developer Forums threads
[684828](https://developer.apple.com/forums/thread/684828),
[747067](https://developer.apple.com/forums/thread/747067) and
[777906](https://developer.apple.com/forums/thread/777906) (native messaging, third-party
reports); [Selenium Safari options](https://www.selenium.dev/selenium/docs/api/rb/Selenium/WebDriver/Safari/Options.html)
(BiDi status). Forum and Selenium claims were not reproduced here.
