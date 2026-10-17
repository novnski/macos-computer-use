# Design prototypes (Phase 1)

Three designs for each of seven elements of macOS Computer Use, written as SwiftUI/AppKit code
that can move into `native/` once one is chosen, and rendered offscreen into a gallery.

| # | Element | Designs | Code |
| --- | --- | --- | --- |
| 1 | App icon | 1A Agent Cursor · 1B Window & Click · 1C Path | `Prototypes/Icon`, `Icons/*.icon` |
| 2 | Setup | 2A Guided · 2B Checklist · 2C Storyboard | `Prototypes/Setup` |
| 3 | Settings | 3A System Settings · 3B Classic Preferences · 3C Live Preview | `Prototypes/Settings` |
| 4 | Menu-bar icon | 4A Dart · 4B Disc · 4C Dart and Count | `Prototypes/MenuBar/MenuBarDesigns.swift` |
| 5 | Agent cursor | 5A Classic Arrow · 5B Glass Dart · 5C Name Tag | `Prototypes/Cursor` |
| 6 | Menu-bar panel | 6A Richer Native Menu · 6B Glass Panel · 6C Control Center Menu | `Prototypes/MenuBar/MenuPanels.swift` |

The top-of-screen presence notices are off by default (the menu-bar icon already shows activity),
so they have no designs of their own: Settings has one Notifications row in General (an
off-by-default toggle and a position), and the activity they carried lives in the menu-bar panel.

## Performance

Nothing here may slow computer use down:

- Every animation is Core Animation (the render server animates it; no main-thread work per
  frame), runs only while its surface is visible, and is removed when agents go idle.
- The menu-bar icon's active motion is one layer on the status-item button, added on active and
  removed on idle, pause or Reduce Motion (`StatusItemMotion`).
- The menu or panel does no work while closed. It is built on open from the feedback state the
  worker already keeps, ticks durations from one 1 Hz timer in the common run-loop modes while
  open, follows the existing change notifications coalesced to 4 Hz, and is torn down on close.
- Cursor travel is set after an action's reply; agent actions never wait on UI.
- Setup scenes and the Settings preview stage animate only while their window is visible.
| 7 | Timeline | 7A Console Table · 7B Sessions & Story · 7C Overview | `Prototypes/Timeline` |

Open `gallery/index.html` after rendering. It has every state in light and dark, on macOS 26/27 and
14/15, the animation frames and APNGs, and a contact sheet per element (`gallery/img/sheet-N.png`).

## Render

```sh
bun design/render.ts            # everything (about 6 minutes)
bun design/render.ts 3 5A       # scenes whose id starts with 3 or 5A
```

The script compiles `Kit`, `Prototypes` and `Render` into `build/design/design-render` with the
product's deployment target (macOS 14.2), so every macOS 26 API sits behind `#available`. It then:

1. Writes the Icon Composer documents and 14/15 fallback iconsets, and exports each `.icon` with
   `ictool` (Default, Dark, Tinted light/dark, Clear light/dark; design generation 27).
2. Renders the Liquid Glass generation with that binary and the 14/15 generation with a copy whose
   `LC_BUILD_VERSION` SDK is rewritten to 15.0 (`vtool`), which makes AppKit draw the genuine
   Sonoma/Sequoia controls.
3. Builds the contact sheets.

Renders are build output and are not committed (`.gitignore`); the `.icon` documents are.

### Nothing is shown on screen

The renderer runs with the `.prohibited` activation policy (no Dock icon, cannot activate), creates
windows that are never ordered in, and draws them with `cacheDisplay(in:to:)`. Controls draw in their
active state because the window subclass and `NSApp.isActive` report key/active to AppKit in this
process only. It never launches the worker, Chrome or a VM, never touches TCC, and never prompts.

### What the renders cannot show exactly

- **Liquid Glass.** Offscreen rendering drops `glassEffect` and never blurs materials. The renderer
  draws twice: once with glass surfaces hidden, then with each surface sampling a blurred copy of
  that first pass, plus a tint and a specular rim (`SimulatedGlass` in `Kit/DesignKit.swift`). The
  prototype code calls the real `glassEffect`, `.glass`/`.glassProminent` button styles and
  materials when not rendering.
- **The Tahoe sidebar.** `NavigationSplitView`'s floating glass sidebar draws no rows offscreen, so
  3A's renders use a replica; the live branch of `Settings3A` uses the real split view.
- **Menus.** The system draws `NSMenu`. 6A and 6C are described as data (`MenuEntry`) that builds
  the product `NSMenu` and the drawn mock.
- **Blur and blend modes.** SwiftUI `.blur` and `.blendMode` do not draw offscreen; glows are radial
  gradients and the 4B glyph uses an even-odd fill.
- **Window radii.** Offscreen theme frames report 16 pt on macOS 27, so the renderer uses 10 pt on
  14/15 and 16/26 pt (titlebar/toolbar windows) on 26+.
- **3B's toolbar** is the real `NSTabViewController` toolbar; on 26+ its selected-tab glass platter
  falls back to a bordered box offscreen.

## Phase 2: moving a chosen design into the product

Each prototype names the product window it replaces and its window configuration in its header
comment. Shared pieces:

- `Kit/DesignKit.swift`: `DesignGeneration`, `glassSurface(_:)`, session palette. The snapshot
  branches (`GlassSnapshotPass`) stay in the renderer and are dropped from product code.
- `Kit/Motion.swift`: phase-driven easing and the cursor's curved path; live views drive the same
  phase with `LivePhase`/`TimelineView` and honour Reduce Motion.
- `Kit/AppArt.swift`: original pointer geometry (dart, classic, name tag) replacing the recovered
  `AgentCursor.path` noted in `docs/REVERSE-ENGINEERING.md`.
- `Prototypes/Settings/SettingsModel.swift`: every setting with its persisted key in the worker's
  defaults domain (readable by callers, never writable, like the foreground policy).

Targets: 1 → an `AppIcon.icon` compiled by `actool` (checked: `xcrun actool AppIcon.icon --compile
<Resources> --platform macosx --minimum-deployment-target 14.2 --app-icon AppIcon` writes
`Assets.car` and `AppIcon.icns` and sets `CFBundleIconName`/`CFBundleIconFile`), with the drawn 14/15
fallback replacing `scripts/icon.swift`;
2 → `native/Permissions.swift`; 3 → a new Settings window opened from the menu (⌘,);
4 and 6 → the status item and its menu in `native/Feedback.swift` (6B adds a non-activating panel);
5 → `CursorDrawing` in `native/AgentCursors.swift`; 7 → `native/TimelineWindow.swift`.
