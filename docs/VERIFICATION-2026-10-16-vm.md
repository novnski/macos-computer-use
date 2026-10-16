# Foreground verification in macOS VMs — 2026-10-16

> Audit correction (16 October 2026): the post-rename macOS 27 and 14 runs cited below
> recorded Chromium input as `outcome: "blocked"`, with zero executed cases, despite exit
> code 0. Their “23/23” counts therefore describe command exits, not 23 passing suites.
> See [the project audit](AUDIT-2026-10-16.md) for the corrected runner and fresh verification.

> Recorded before the project was renamed from Desktop Use to macOS Computer Use. The names below
> (`desktop_*` tools, Desktop Use Worker, `dev.novnski.desktop-use.*`, `DESKTOP_USE_*`) are the names that were tested.

Every E2E suite, including the steps that take the foreground (activation, full screen,
foreground paste and leases, status-menu Pause and Stop, the Agent Desk display), ran in Tart
macOS guests on the integrated tree at `2c90e29`. The background-only suites ran on the host
alongside. Nothing was clicked by hand: `scripts/vm-e2e.ts prepare` granted the staged worker
and Terminal in each guest's own TCC database and approved the monthly screen-capture alert
there.

## Setup

- Host: macOS 27.0.1 (26A434), Apple M3 Max. Tart 2.41.1 (Developer ID, Cirrus Labs).
- Guests: Cirrus Labs base images (SIP off, passwordless sudo, Tart guest agent), 6 CPUs,
  12 GB, display pinned to the configured 1920x1080 mode, no clipboard sharing.

| Guest | macOS | Build | Toolchain in the guest |
| --- | --- | --- | --- |
| `du-macos-27` | 27.0 | 26A428 | macOS 27 SDK |
| `du-macos-26` | 26.6.2 | — | macOS 26 SDK |
| `du-macos-15` | 15.7.7 | 24G720 | Swift 6.1.2, macOS 15.5 SDK |
| `du-macos-14` | 14.8.7 | 23J520 | Swift 6.0.3, macOS 15.2 SDK |

The worker and clipboard bridge were built and signed on the host (targeting macOS 14.2); each
suite compiled its own fixtures in the guest with the guest's SDK.

```bash
bun run build
bun scripts/vm-e2e.ts prepare du-macos-14
bun scripts/vm-e2e.ts run du-macos-14
```

## Results at 2c90e29

| Suites (23) | macOS 27 | macOS 26 | macOS 15 | macOS 14 |
| --- | --- | --- | --- | --- |
| native, native (daemon), paste, intervention, coherence, permissions, system UI, OCR, AX actions, waits, blockers, topology, Agent Desk (normal, crash, guard), lease and video, Chromium input, setup UI preview, runtime, gateway, surfaces, transfers, browser | 23/23 | 23/23 | 23/23 | 23/23 |

| Guest | Run | Artifact |
| --- | --- | --- |
| macOS 27 | all 23 in one run | `artifacts/vm/du-macos-27/2026-10-16T18-04-55-274Z` |
| macOS 26 | all 23 in one run | `artifacts/vm/du-macos-26/2026-10-16T18-06-34-411Z` |
| macOS 15 | 22 in one run; setup UI preview re-run after its stub fix | `artifacts/vm/du-macos-15/2026-10-16T17-51-01-418Z`, `…/2026-10-16T18-02-14-231Z` |
| macOS 14 | 22 in one run; setup UI preview re-run after its stub fix | `artifacts/vm/du-macos-14/2026-10-16T17-52-30-636Z`, `…/2026-10-16T18-02-07-736Z` |

Each run directory holds `summary.json`, one log per suite, `approvals.log` (capture alerts
approved by the runner: none in the final runs) and the guest's own artifacts.

### Host, background-only

All 19 background-only suites passed on the host with the user's apps running, nothing taking
the focus: `artifacts/host-regression-2026-10-16T17-52-40Z`. Topology first failed when a
browser's 22-point link status bubble moved with the user's pointer; with tiny transient
windows ignored it passed (`artifacts/topology-2026-10-16T18-03-38-569Z`, 104 checks).

## Product bugs found and fixed

| Bug | Seen on | Fix |
| --- | --- | --- |
| Clipboard bridge built for the SDK's macOS: `#available(macOS 15.4)` folded to true and it crashed on its first clipboard read | 14 (and 15.0–15.3) | Built for macOS 14.2 like the worker |
| A stepper's two arrow parts fail every AX attribute, so every paired capture and text read of an app with a stepper was refused | 14 | Elements without a readable role are skipped |
| Asset-writer recordings failed (AVFoundation -11800 / -16341) on ScreenCaptureKit's irregular frame times | 14, 15 VMs | Constant frame rate: frames copied onto a 1/fps grid, gaps repeat the previous frame |
| A second capture stream on a recorded window | 14, 15 | Captures reuse the recording's frames; stop handlers finish recordings first |
| Wheel events posted to a process do not scroll | all VMs | When the scroll area did not move, its scroll bar is set through Accessibility |
| Slider drags posted to a process never move the slider | 15, 14 | The slider's value is set at the drag's end point |
| Scroll geometry ignored always-visible scroll bars; AppKit reports overlay until its first lookup returns | VMs with a mouse | Bar thickness excluded; style read at launch and trusted after 1.5 s |
| No document size where AppKit hoists document children (offsets, paging, reveal) | 15, 14 | Measured from a position scroll's own movement |
| Focus guard ignored a self-activation retried 0.6 s after its revert | 27 | A verified revert ends the incident window |
| Paste treated a busy app (HTML import) as a focus change and gave up after 2 s | 26, 27 | Busy reads keep waiting; 5 s once the data was requested |
| Agent Desk attach switched the user's display mode | 27, 26 | Previous modes re-applied, app-only |
| Exiting full screen restored an older window frame | 26, 27 | The frame recorded at enter is restored |
| OCR accurate recognition and document structure fail in VMs | all VMs | Fast fallback, reported as `levelFallback` |
| OS version reported as `27.0.0` | 27.0 | `sw_vers` form |
| `app.lastLease` unreadable through the js tool's service handles | all | `app.getLastLease()` |
| `desktop_observe {windowId}` could spend its time budget on another window | 27 | The requested window is walked first |
| AVAssetWriter failure reported as `recording_no_frames` | 14, 15 | `recording_writer_failed` with the error |
| The project did not build with Swift 6.0 / 6.1 | 14, 15 toolchains | macOS 15.4 and 26 SDK APIs guarded by compiler version |

## VM-only conditions (not product behavior)

- No Neural Engine: Vision accurate recognition and `RecognizeDocumentsRequest` fail.
- Software H.264 in the guest; the hardware encoder path on real Macs was not exercised.
- Tart shares the clipboard with the host by default; the runner disables it, since it copied
  the suites' clipboard writes to the host and replaced a paste mid-way.
- The headless guest boots at 1024x768 and switches to its configured mode when a display
  appears; the runner pins the mode first.
- macOS 14's `lsappinfo front` prints a short ASN that `lsappinfo info` rejects, and macOS 14
  leaves no app in front after a fixture quits; the suites and runner handle both.

## After the rename (49865c3)

The project was then renamed to macOS Computer Use (`macos_*` tools, bundle ID
`dev.novnski.macos-computer-use.worker`). `prepare` granted the new identity in fresh guests
and every suite passed again: macOS 27 23/23 (`artifacts/vm/mcu-macos-27/2026-10-16T18-23-03-499Z`),
macOS 14 23/23 (`artifacts/vm/mcu-macos-14/2026-10-16T18-23-48-360Z`). The host suites need the
new worker to be granted Accessibility and Screen Recording once before they can run there.

## Not verified

- Real (non-VM) Macs on macOS 14, 15 and 26, Intel hardware and the x86_64 slice.
- Physical input devices: all input was synthetic or from a separate process.
- Real SecurityAgent and Gatekeeper dialogs, notification banner layout.
- The Persistent Content Capture entitlement (needs the user's Apple developer account).
