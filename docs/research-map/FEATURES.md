# Audited feature index

All 220 audit rows. Status and line numbers are historical; read [features.json](features.json) for exact reference locations, limitations and verification notes, and [FOLLOWUPS.md](FOLLOWUPS.md) for later changes. Implementation links resolve current files without claiming that historical line numbers still match.

| ID | Domain | Surface | Audit status | Independent implementation |
| --- | --- | --- | --- | --- |
| B-Agent.browsers | browser | Agent.browsers | added | [src/browser.ts](../../src/browser.ts), [src/cua.ts](../../src/cua.ts) |
| B-Agent.documentation | browser | Agent.documentation | partial | [src/cua.ts](../../src/cua.ts) |
| B-Browsers.get | browser | Browsers.get | added | [src/browser.ts](../../src/browser.ts), [src/cua.ts](../../src/cua.ts) |
| B-Browsers.getDefault | browser | Browsers.getDefault | added | [src/browser.ts](../../src/browser.ts), [src/cua.ts](../../src/cua.ts) |
| B-Browsers.getForUrl | browser | Browsers.getForUrl | partial | [src/browser.ts](../../src/browser.ts), [src/cua.ts](../../src/cua.ts) |
| B-Browsers.list | browser | Browsers.list | added | [src/browser.ts](../../src/browser.ts), [src/cua.ts](../../src/cua.ts) |
| B-Browser.browserId | browser | Browser.browserId | present | [src/browser.ts](../../src/browser.ts), [src/cua.ts](../../src/cua.ts) |
| B-Browser.capabilities | browser | Browser.capabilities | added | [src/browser.ts](../../src/browser.ts), [src/cua.ts](../../src/cua.ts) |
| B-Browser.tabs | browser | Browser.tabs | added | [src/browser.ts](../../src/browser.ts), [src/cua.ts](../../src/cua.ts) |
| B-Browser.user | browser | Browser.user | added | [src/browser.ts](../../src/browser.ts), [src/cua.ts](../../src/cua.ts) |
| B-Browser.documentation | browser | Browser.documentation | present | [src/browser.ts](../../src/browser.ts), [src/cua.ts](../../src/cua.ts) |
| B-Browser.history | browser | Browser.history | added | [src/browser.ts](../../src/browser.ts), [src/cua.ts](../../src/cua.ts) |
| B-Browser.nameSession | browser | Browser.nameSession | added | [src/browser.ts](../../src/browser.ts), [src/cua.ts](../../src/cua.ts) |
| B-BrowserUser.claimTab | browser | BrowserUser.claimTab | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-BrowserUser.getTabContext | browser | BrowserUser.getTabContext | outside-portable-scope | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-BrowserUser.openTabs | browser | BrowserUser.openTabs | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-Tabs.content | browser | Tabs.content | outside-portable-scope | [src/browser.ts](../../src/browser.ts), [src/cua.ts](../../src/cua.ts) |
| B-Tabs.get | browser | Tabs.get | added | [src/browser.ts](../../src/browser.ts), [src/cua.ts](../../src/cua.ts) |
| B-Tabs.list | browser | Tabs.list | added | [src/browser.ts](../../src/browser.ts), [src/cua.ts](../../src/cua.ts) |
| B-Tabs.new | browser | Tabs.new | added | [src/browser.ts](../../src/browser.ts), [src/cua.ts](../../src/cua.ts) |
| B-Tabs.selected | browser | Tabs.selected | added | [src/browser.ts](../../src/browser.ts), [src/cua.ts](../../src/cua.ts) |
| B-Tab.ax | browser | Tab.ax | outside-portable-scope | [src/browser.ts](../../src/browser.ts) |
| B-Tab.capabilities | browser | Tab.capabilities | added | [src/browser.ts](../../src/browser.ts), [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-Tab.clipboard | browser | Tab.clipboard | added | [src/browser.ts](../../src/browser.ts), [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-Tab.content | browser | Tab.content | added | [src/browser.ts](../../src/browser.ts), [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-Tab.cua | browser | Tab.cua | added | [src/browser.ts](../../src/browser.ts), [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-Tab.dev | browser | Tab.dev | added | [src/browser.ts](../../src/browser.ts), [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-Tab.dom_cua | browser | Tab.dom_cua | added | [src/browser.ts](../../src/browser.ts), [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-Tab.id | browser | Tab.id | present | [src/browser.ts](../../src/browser.ts) |
| B-Tab.playwright | browser | Tab.playwright | present | [src/browser.ts](../../src/browser.ts) |
| B-Tab.back | browser | Tab.back | present | [src/browser.ts](../../src/browser.ts) |
| B-Tab.close | browser | Tab.close | present | [src/browser.ts](../../src/browser.ts) |
| B-Tab.forward | browser | Tab.forward | present | [src/browser.ts](../../src/browser.ts) |
| B-Tab.getJsDialog | browser | Tab.getJsDialog | added | [src/browser.ts](../../src/browser.ts), [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-Tab.goto | browser | Tab.goto | present | [src/browser.ts](../../src/browser.ts) |
| B-Tab.markDeliverable | browser | Tab.markDeliverable | present | [src/browser.ts](../../src/browser.ts) |
| B-Tab.markHandoff | browser | Tab.markHandoff | present | [src/browser.ts](../../src/browser.ts) |
| B-Tab.reload | browser | Tab.reload | present | [src/browser.ts](../../src/browser.ts) |
| B-Tab.requestManualHandoff | browser | Tab.requestManualHandoff | outside-portable-scope | [src/browser.ts](../../src/browser.ts) |
| B-Tab.screenshot | browser | Tab.screenshot | added | [src/browser.ts](../../src/browser.ts), [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-Tab.title | browser | Tab.title | added | [src/browser.ts](../../src/browser.ts), [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-Tab.url | browser | Tab.url | added | [src/browser.ts](../../src/browser.ts), [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-AXAPI.click | browser | AXAPI.click | outside-portable-scope | [src/browser.ts](../../src/browser.ts) |
| B-AXAPI.drag | browser | AXAPI.drag | outside-portable-scope | [src/browser.ts](../../src/browser.ts) |
| B-AXAPI.get | browser | AXAPI.get | outside-portable-scope | [src/browser.ts](../../src/browser.ts) |
| B-AXAPI.paste | browser | AXAPI.paste | outside-portable-scope | [src/browser.ts](../../src/browser.ts) |
| B-AXAPI.performSecondaryAction | browser | AXAPI.performSecondaryAction | outside-portable-scope | [src/browser.ts](../../src/browser.ts) |
| B-AXAPI.pressKey | browser | AXAPI.pressKey | outside-portable-scope | [src/browser.ts](../../src/browser.ts) |
| B-AXAPI.scroll | browser | AXAPI.scroll | outside-portable-scope | [src/browser.ts](../../src/browser.ts) |
| B-AXAPI.selectText | browser | AXAPI.selectText | outside-portable-scope | [src/browser.ts](../../src/browser.ts) |
| B-AXAPI.setValue | browser | AXAPI.setValue | outside-portable-scope | [src/browser.ts](../../src/browser.ts) |
| B-AXAPI.typeText | browser | AXAPI.typeText | outside-portable-scope | [src/browser.ts](../../src/browser.ts) |
| B-AXAPI.write | browser | AXAPI.write | outside-portable-scope | [src/browser.ts](../../src/browser.ts) |
| B-ContentAPI.export | browser | ContentAPI.export | outside-portable-scope | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-ContentAPI.exportGsuite | browser | ContentAPI.exportGsuite | partial | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-ContentAPI.exportYouTubeTranscript | browser | ContentAPI.exportYouTubeTranscript | partial | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-CUAAPI.click | browser | CUAAPI.click | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-CUAAPI.double_click | browser | CUAAPI.double_click | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-CUAAPI.downloadMedia | browser | CUAAPI.downloadMedia | partial | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-CUAAPI.drag | browser | CUAAPI.drag | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-CUAAPI.keypress | browser | CUAAPI.keypress | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-CUAAPI.move | browser | CUAAPI.move | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-CUAAPI.scroll | browser | CUAAPI.scroll | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-CUAAPI.type | browser | CUAAPI.type | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-DomCUAAPI.click | browser | DomCUAAPI.click | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-DomCUAAPI.double_click | browser | DomCUAAPI.double_click | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-DomCUAAPI.downloadMedia | browser | DomCUAAPI.downloadMedia | partial | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-DomCUAAPI.get_visible_dom | browser | DomCUAAPI.get_visible_dom | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-DomCUAAPI.keypress | browser | DomCUAAPI.keypress | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-DomCUAAPI.scroll | browser | DomCUAAPI.scroll | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-DomCUAAPI.type | browser | DomCUAAPI.type | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-PlaywrightAPI.domSnapshot | browser | PlaywrightAPI.domSnapshot | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightAPI.elementInfo | browser | PlaywrightAPI.elementInfo | added | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightAPI.elementScreenshot | browser | PlaywrightAPI.elementScreenshot | added | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightAPI.evaluate | browser | PlaywrightAPI.evaluate | partial | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightAPI.expectNavigation | browser | PlaywrightAPI.expectNavigation | added | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightAPI.frameLocator | browser | PlaywrightAPI.frameLocator | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightAPI.getByLabel | browser | PlaywrightAPI.getByLabel | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightAPI.getByPlaceholder | browser | PlaywrightAPI.getByPlaceholder | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightAPI.getByRole | browser | PlaywrightAPI.getByRole | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightAPI.getByTestId | browser | PlaywrightAPI.getByTestId | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightAPI.getByText | browser | PlaywrightAPI.getByText | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightAPI.locator | browser | PlaywrightAPI.locator | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightAPI.waitForEvent | browser | PlaywrightAPI.waitForEvent | unverified | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightAPI.waitForLoadState | browser | PlaywrightAPI.waitForLoadState | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightAPI.waitForTimeout | browser | PlaywrightAPI.waitForTimeout | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightAPI.waitForURL | browser | PlaywrightAPI.waitForURL | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightFrameLocator.frameLocator | browser | PlaywrightFrameLocator.frameLocator | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightFrameLocator.getByLabel | browser | PlaywrightFrameLocator.getByLabel | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightFrameLocator.getByPlaceholder | browser | PlaywrightFrameLocator.getByPlaceholder | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightFrameLocator.getByRole | browser | PlaywrightFrameLocator.getByRole | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightFrameLocator.getByTestId | browser | PlaywrightFrameLocator.getByTestId | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightFrameLocator.getByText | browser | PlaywrightFrameLocator.getByText | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightFrameLocator.locator | browser | PlaywrightFrameLocator.locator | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.all | browser | PlaywrightLocator.all | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.allTextContents | browser | PlaywrightLocator.allTextContents | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.and | browser | PlaywrightLocator.and | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.check | browser | PlaywrightLocator.check | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.click | browser | PlaywrightLocator.click | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.count | browser | PlaywrightLocator.count | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.dblclick | browser | PlaywrightLocator.dblclick | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.downloadMedia | browser | PlaywrightLocator.downloadMedia | partial | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-PlaywrightLocator.evaluate | browser | PlaywrightLocator.evaluate | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.evaluateAll | browser | PlaywrightLocator.evaluateAll | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.fill | browser | PlaywrightLocator.fill | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.filter | browser | PlaywrightLocator.filter | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.first | browser | PlaywrightLocator.first | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.getAttribute | browser | PlaywrightLocator.getAttribute | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.getByLabel | browser | PlaywrightLocator.getByLabel | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.getByPlaceholder | browser | PlaywrightLocator.getByPlaceholder | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.getByRole | browser | PlaywrightLocator.getByRole | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.getByTestId | browser | PlaywrightLocator.getByTestId | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.getByText | browser | PlaywrightLocator.getByText | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.innerText | browser | PlaywrightLocator.innerText | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.isEnabled | browser | PlaywrightLocator.isEnabled | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.isVisible | browser | PlaywrightLocator.isVisible | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.last | browser | PlaywrightLocator.last | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.locator | browser | PlaywrightLocator.locator | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.nth | browser | PlaywrightLocator.nth | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.or | browser | PlaywrightLocator.or | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.press | browser | PlaywrightLocator.press | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.pressSequentially | browser | PlaywrightLocator.pressSequentially | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.selectOption | browser | PlaywrightLocator.selectOption | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.setChecked | browser | PlaywrightLocator.setChecked | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.textContent | browser | PlaywrightLocator.textContent | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.type | browser | PlaywrightLocator.type | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.uncheck | browser | PlaywrightLocator.uncheck | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightLocator.waitFor | browser | PlaywrightLocator.waitFor | present | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightDownload.path | browser | PlaywrightDownload.path | unverified | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightFileChooser.isMultiple | browser | PlaywrightFileChooser.isMultiple | unverified | [src/browser.ts](../../src/browser.ts) |
| B-PlaywrightFileChooser.setFiles | browser | PlaywrightFileChooser.setFiles | unverified | [src/browser.ts](../../src/browser.ts) |
| B-TabClipboardAPI.read | browser | TabClipboardAPI.read | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-TabClipboardAPI.readText | browser | TabClipboardAPI.readText | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-TabClipboardAPI.write | browser | TabClipboardAPI.write | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-TabClipboardAPI.writeText | browser | TabClipboardAPI.writeText | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-TabDevAPI.logs | browser | TabDevAPI.logs | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-AlertDialog.type | browser | AlertDialog.type | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-AlertDialog.dismiss | browser | AlertDialog.dismiss | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-BeforeUnloadDialog.type | browser | BeforeUnloadDialog.type | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-BeforeUnloadDialog.dismiss | browser | BeforeUnloadDialog.dismiss | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-ConfirmDialog.type | browser | ConfirmDialog.type | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-ConfirmDialog.accept | browser | ConfirmDialog.accept | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-ConfirmDialog.dismiss | browser | ConfirmDialog.dismiss | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-Documentation.get | browser | Documentation.get | partial | [src/cua.ts](../../src/cua.ts) |
| B-PromptDialog.type | browser | PromptDialog.type | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-PromptDialog.accept | browser | PromptDialog.accept | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| B-PromptDialog.dismiss | browser | PromptDialog.dismiss | added | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| R01 | runtime | Persistent bindings / error survival | partial | [src/repl-worker.ts](../../src/repl-worker.ts) |
| R02 | runtime | Separate user evaluator and computer-use service | added | [src/repl.ts](../../src/repl.ts) |
| R03 | runtime | Originating execution identity | added | [src/service-rpc.ts](../../src/service-rpc.ts) |
| R04 | runtime | Drain issued calls before successful completion | added | [src/service-rpc.ts](../../src/service-rpc.ts) |
| R05 | runtime | Drain issued calls on an exception | added | [src/repl-worker.ts](../../src/repl-worker.ts) |
| R06 | runtime | Observed versus ignored operation errors | added | [src/service-rpc.ts](../../src/service-rpc.ts) |
| R07 | runtime | Promise-valued image emission | added | [src/repl-worker.ts](../../src/repl-worker.ts) |
| R08 | runtime | Output item identity / replacement | added | [src/repl-worker.ts](../../src/repl-worker.ts) |
| R09 | runtime | Runtime cwd/env/home/tmp metadata | added | [src/repl-worker.ts](../../src/repl-worker.ts) |
| R10 | runtime | Synchronous event metadata and callback origin | added | [src/service-worker.ts](../../src/service-worker.ts) |
| R11 | runtime | Reset / timeout supervision | present | [src/repl.ts](../../src/repl.ts) |
| R12 | runtime | Trusted host configuration / authenticated fetch / elicitation | outside-portable-scope | [src/repl.ts](../../src/repl.ts) |
| R13 | runtime | Optional audio emission | outside-portable-scope | [src/repl-worker.ts](../../src/repl-worker.ts) |
| D01 | native | App inventory and canonical identity | partial | [native/Worker.swift](../../native/Worker.swift) |
| D02 | native | Paired state and screenshot | partial | [src/cua.ts](../../src/cua.ts) |
| D03 | native | Shared native action facade | partial | [src/cua.ts](../../src/cua.ts) |
| D04 | native | Hold-duration validation | partial | [native/Worker.swift](../../native/Worker.swift) |
| D05 | native | Physical user intervention / requery debounce | missing | [src/cua.ts](../../src/cua.ts) |
| D06 | native | Clear intervention after fresh state | missing | [native/Worker.swift](../../native/Worker.swift) |
| D07 | native | Pasteboard read acknowledgement | partial | [native/Worker.swift](../../native/Worker.swift) |
| D08 | native | UI settling and serial paste queue | partial | [native/Worker.swift](../../native/Worker.swift) |
| D09 | native | Per-app policy / persistent approvals | outside-portable-scope | [native/Permissions.swift](../../native/Permissions.swift) |
| D10 | native | Optional system audio recording | outside-portable-scope | [native/Capture.swift](../../native/Capture.swift) |
| D11 | native | Lock-screen guardian / unlock lease | outside-portable-scope | [native/Permissions.swift](../../native/Permissions.swift) |
| D12 | native | Independent signed transport and permissions UI | present | [native/Daemon.swift](../../native/Daemon.swift) |
| D13 | native | AX tree, window capture, background input, feedback | present | [native/Worker.swift](../../native/Worker.swift) |
| D14 | native | cua.computer lower-level methods | partial | [src/cua.ts](../../src/cua.ts) |
| W01 | browser transport | Multiple clients and execution context replay | added | [extension/background.ts](../../extension/background.ts) |
| W02 | browser transport | Tab close protocol identity | added | [extension/background.ts](../../extension/background.ts) |
| W03 | browser transport | Dialogs that block the triggering action | added | [src/browser.ts](../../src/browser.ts) |
| W04 | browser transport | Background typed clipboard without focus | added | [native/Clipboard.swift](../../native/Clipboard.swift) |
| W05 | browser transport | Bounded DOM/log/event snapshots | added | [extension/surfaces.ts](../../extension/surfaces.ts) |
| W06 | browser transport | Optional capabilities and host providers | partial | [src/browser-surfaces.ts](../../src/browser-surfaces.ts) |
| IPC-ListApps-10015240c | native IPC | ListApps | partial | [native/Worker.swift](../../native/Worker.swift) |
| IPC-StartAudioRecording-100152574 | native IPC | StartAudioRecording | outside-portable-scope |  |
| IPC-StopAudioRecording-1001527c4 | native IPC | StopAudioRecording | outside-portable-scope |  |
| IPC-FrontmostWindow-100152aec | native IPC | FrontmostWindow | partial | [native/Worker.swift](../../native/Worker.swift) |
| IPC-AppStart-100152bc4 | native IPC | AppStart | partial | [native/Worker.swift](../../native/Worker.swift) |
| IPC-AppStop-1001536cc | native IPC | AppStop | partial | [native/Worker.swift](../../native/Worker.swift) |
| IPC-AppModify-100153810 | native IPC | AppModify | partial | [native/Worker.swift](../../native/Worker.swift) |
| IPC-AppPerformAction-100154d90 | native IPC | AppPerformAction | partial | [native/Worker.swift](../../native/Worker.swift) |
| IPC-AppGetSkyshot-10015d598 | native IPC | AppGetSkyshot | partial | [native/Worker.swift](../../native/Worker.swift) |
| IPC-AppStartCapture-10015e608 | native IPC | AppStartCapture | partial | [native/Worker.swift](../../native/Worker.swift) |
| IPC-AppNextCaptureUpdate-100164228 | native IPC | AppNextCaptureUpdate | partial | [native/Worker.swift](../../native/Worker.swift) |
| IPC-CodexTurnEnded-100164490 | native IPC | CodexTurnEnded | present | [src/server.ts](../../src/server.ts) |
| IPC-CodexStatusItemMenuState-1001644bc | native IPC | CodexStatusItemMenuState | partial | [native/Worker.swift](../../native/Worker.swift) |
| IPC-EventStreamStart-1001659e8 | native IPC | EventStreamStart | outside-portable-scope |  |
| IPC-EventStreamStatus-100165d4c | native IPC | EventStreamStatus | outside-portable-scope |  |
| IPC-EventStreamStop-100166224 | native IPC | EventStreamStop | outside-portable-scope |  |
| IPC-SkysightStart-100166728 | native IPC | SkysightStart | outside-portable-scope |  |
| IPC-SkysightStatus-100166c30 | native IPC | SkysightStatus | outside-portable-scope |  |
| IPC-SkysightStop-100167108 | native IPC | SkysightStop | outside-portable-scope |  |
| IPC-SkysightPause-1001675e8 | native IPC | SkysightPause | outside-portable-scope |  |
| IPC-SkysightResume-1001683c8 | native IPC | SkysightResume | outside-portable-scope |  |
| IPC-SkysightGetSettings-1001688d0 | native IPC | SkysightGetSettings | outside-portable-scope |  |
| IPC-SkysightUpdateSettings-100168a7c | native IPC | SkysightUpdateSettings | outside-portable-scope |  |
| IPC-SkysightUpdateObservationPolicy-100168b8c | native IPC | SkysightUpdateObservationPolicy | outside-portable-scope |  |
| IPC-SkysightClearHistory-100168ccc | native IPC | SkysightClearHistory | outside-portable-scope |  |
| IPC-CalendarListCalendars-100169cb8 | native IPC | CalendarListCalendars | outside-portable-scope |  |
| IPC-CalendarListEvents-100169d6c | native IPC | CalendarListEvents | outside-portable-scope |  |
| IPC-CalendarGetEvent-100169ef0 | native IPC | CalendarGetEvent | outside-portable-scope |  |
| IPC-CalendarCreateEvent-10016a0f0 | native IPC | CalendarCreateEvent | outside-portable-scope |  |
| IPC-CalendarUpdateEvent-10016a2bc | native IPC | CalendarUpdateEvent | outside-portable-scope |  |
| IPC-CalendarDeleteEvent-10016a488 | native IPC | CalendarDeleteEvent | outside-portable-scope |  |
| IPC-MessagesFindChats-10016a538 | native IPC | MessagesFindChats | outside-portable-scope |  |
| IPC-MessagesSearchChats-10016a6c8 | native IPC | MessagesSearchChats | outside-portable-scope |  |
| IPC-MessagesReadMessages-10016a880 | native IPC | MessagesReadMessages | outside-portable-scope |  |
| IPC-MessagesSearchMessages-10016a99c | native IPC | MessagesSearchMessages | outside-portable-scope |  |
| IPC-MessagesPrepareSend-10016aa64 | native IPC | MessagesPrepareSend | outside-portable-scope |  |
| IPC-MessagesCommitSend-10016ac8c | native IPC | MessagesCommitSend | outside-portable-scope |  |
| IPC-MessagesCommitSend-10016ace4 | native IPC | MessagesCommitSend | outside-portable-scope |  |
| IPC-MessagesCountActivity-10016af5c | native IPC | MessagesCountActivity | outside-portable-scope |  |
| IPC-MessagesReadImage-10016b130 | native IPC | MessagesReadImage | outside-portable-scope |  |
