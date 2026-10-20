# Rust Chromium pointer integration

Status: RM-042C1 wheel gate complete on 2026-10-20. Chromium drag refusal/foreground delivery remains
RM-042C2. See [Rust wheel input](rust-wheel-input.md) and [Rust drag input](rust-drag-input.md) for the
native transport contracts.

## Test boundary

`rust-chromium-pointer` launches only Chrome for Testing from the Playwright cache with a fresh
profile and the required `--use-mock-keychain --password-store=basic` flags. It starts with no window,
then creates a background page window over browser CDP. `--force-renderer-accessibility` is fixture
setup only; production observation owns activating renderer accessibility separately.

Native input is sent exclusively through connected Rust MCP. CDP is read-only evidence:
`Runtime.evaluate` reads the page's trusted wheel log and scroll position. It does not use CDP Input,
Playwright locators or DOM event synthesis.

## Wheel result

The Rust observer finds the labeled DOM scroller in Chrome's AX tree. Each direction starts at
`scrollLeft=400`, `scrollTop=600` with a fresh observation. `mcu_rust_scroll` uses `pointer_route:auto`.
Bundle framework detection reports `appKind: chromium`; the selected route is `skylight`.

The macOS 27 VM delivered one trusted DOM wheel per action:

| direction | DOM delta | resulting axis |
|---|---:|---:|
| down | `deltaY +200` | `scrollTop 800` |
| up | `deltaY -200` | `scrollTop 400` |
| right | `deltaX +200` | `scrollLeft 600` |
| left | `deltaX -200` | `scrollLeft 200` |

The DOM scroller exposes no readable enclosing AX scrollbar value, so
`scroll.effectDirection: "unverified"` is correct: native delivery is verified by DOM evidence, while
the engine never falsely claims an AX effect or runs an AX scrollbar fallback. Page focus stays false;
the user's foreground and hardware cursor remain unchanged.

Evidence:

- first run without fixture renderer accessibility reached Chrome but found no DOM AX node:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T07-36-54-285Z/summary.json`;
- final four-way pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T07-38-30-313Z/summary.json`.

## Pending drag gate

Chromium ignores a synthetic background dragged stream without real hardware button state. RM-042C2
must refuse that route before consuming authority, then prove the same path through a policy-gated
foreground lease with trusted DOM mouse events and exact user restoration. Cancellation remains
non-replayable and must deliver one matching up before cursor/app unwind.
