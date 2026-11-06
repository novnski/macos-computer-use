# Native actions: Failure modes, written before implementation, part 2 of 2

Part of [Native actions](native-actions.md).

### 9. Context menus and the user's own input (follow-up, written before implementation)

1. While the target shows our menu, input the user sends to the target is handled by the
   app's menu tracking: keys move the highlight or choose (Return), Escape closes, a click
   dismisses or chooses. Measure each with input from another process (the intervention
   suite's method), never with a private test path.
2. After the input monitor saw external input reach the target during the call, the tool
   never chooses its `path` item and never returns items as a success: it closes the menu if
   it is still open and fails with `user_interaction_active` or
   `user_intervention_requires_observation`. (Found by E2E) The monitor sees input sent to a
   busy app only when the app takes it, so a choice sent just before can precede it; the call
   still fails with the intervention code and names that choice in `details.contextMenu.chosen`.
3. Input that arrives while the tool waits for the menu to appear: the menu can still appear
   afterwards (the request was delivered), so the tool closes it and fails the same way.
4. The user's input may itself choose an item or close the menu. That is the user's action:
   the tool reports the interruption and whether the menu is closed, never `chosen`.
5. "Closed" is verified against the menu the tool found (an open context menu is not among
   the application element's children, measured): the found `AXMenu` and the menu windows
   the call created, not only `kAXChildren`. Every error path cancels that menu.
6. The tool's own events (AXShowMenu, the routed right-click, its Escape) never count as user
   input; another app's input does not interrupt.
7. The intervention tap holds each external event until the worker services it; while the
   call blocks in a bounded AX read (0.5 s) the user's event to the target is delayed by up
   to that read, never dropped.
8. Whether hardware input meant for the user's own app is captured by a background app's
   menu tracking cannot be measured without hardware input (it would reach the user's
   frontmost app): recorded as not verified.

### 10. Sliders (round 3; docs/BENCHMARK-2026-10-17.md, item 71)

System Settings' Output volume could not be set (2c70d1c2, eac769c0): `app.setValue(168, "0.5")`
sent the text "0.5", which a slider refuses (AX -25200), and its AXValue is not settable at all;
clicks and steps left it at 0.71. Failure modes:

1. **Text for a number.** A slider's value is a number. `set_value` on an `AXSlider` parses the
   text as a number; anything else is refused before anything is sent (`invalid_input`, naming the
   range and the current value), and so is a number outside `AXMinValue`…`AXMaxValue`.
2. **AXValue not settable.** Set the number when AXValue is settable and the value read back moved
   or equals the request (`route: "value"`); otherwise step with AXIncrement or AXDecrement toward
   it (`route: "increment"`).
3. **Steps that never arrive.** Each step waits up to 0.3 s for the value to change; a step that
   changes nothing, or a failed action, ends the stepping (no endless loop); at most 200 steps.
4. **Overshoot.** Steps rarely land on the request (System Settings' volume moves by 1/16). After
   crossing it, the closer of the last two values is kept (one step back).
5. **Unverified result.** The result reports `slider {route, requested, value, steps}` with the
   value read back, not the value asked for. A slider with neither a settable value nor
   increment actions is `value_not_settable` (nothing sent), which names a drag (the drag sets
   the value at its end point). A settable value that did not read back within 0.3 s on a slider
   without increment actions is `value_not_confirmed`: the set may still apply, so the
   observation is used up.

`cua`'s `setValue(index, value)` takes a number or text. Checked in `bun e2e/batch.ts` ("a refusal
that sent nothing keeps its observation"): the fixture's step slider (value not settable, steps of
0.0625) goes from 0.75 to exactly 0.5 by increments, and the NSSlider to 60 by value.

### 11. Pointer input by app toolkit (OSWorld port, LibreOffice and GIMP; written before implementation)

Measured in the OSWorld lab (macOS 15.6.1, LibreOffice 25.2, GIMP 3.2) with the CLI and an MCP
client, then covered by stand-ins in `bun e2e/native-actions.ts`: this fixture's binary in bundles
that carry the library the worker detects.

1. **LibreOffice places a click at the real pointer.** VCL's macOS backend takes every click's
   position from `[NSEvent mouseLocation]` (vcl/osx/salframeview.mm, `sendMouseEventToFrame`),
   never from the event. A click posted to the process lands wherever the user's pointer is: every
   coordinate click of the three Calc episodes (1334ca3e, 0bf05a7d, 0a2e43bf) did nothing,
   `delivery: "foreground"` included, so no cell was ever selected and the typing went into A1.
   Found from the bundle's `Contents/Frameworks/libvclplug_osxlo.dylib` (25.2 merges the other
   libraries) or `libvcllo.dylib`.
2. **A cell or field is focused through Accessibility.** Calc lists its visible cells as
   `AXTextField`s titled with their address; setting `AXFocused` on one moves the cell cursor there
   (the Name Box reads it). A `macos_click` by `elementId` on a text-like element (text field, text
   area, combo box, search field, cell) of such an app does that, in the background, and reports
   `selection.route: "accessibility_focus"`. Not for radio buttons or check boxes: focused that way,
   LibreOffice's Zoom dialog radio stayed unselected.
3. **Other pointer input needs a foreground lease.** In the background, a coordinate click, a
   right-click, a drag, a scroll or a right-click context menu is refused before anything is sent
   (`pointer_requires_foreground`), with the routes that work. Moving the real pointer is
   foreground input (review of 90cee1b): `delivery: "foreground"` always runs it as a lease, also
   for an app already in front, so the user's foreground policy decides (refused under never,
   the idle wait under when_idle); the hardware pointer moves to each event's point (as a hover
   in a lease already does) and stays 150 ms after the input, since the app reads it when it
   handles the event, while the lease's input check stops the action if the user moves the mouse
   (`user_input_during_lease`); the lease puts the pointer back. `pointer.movedPointer` says so.
4. **A screenshot click goes to the screenshot's window.** x/y of a window screenshot's
   `captureId` are points the model saw in that window: the events name that window when it
   contains the point, even if another window of the app covers the point (before, the topmost of
   the app's windows there took them).
5. **GTK takes a click in its topmost window there.** GIMP's Preferences under its main window: a
   click at its "Theme" row, routed to Preferences, opened the main window's colour dialog (also in
   fbb548ca). Raising Preferences inside the action did not take (GTK kept the main window key and
   took the next click there, measured three times); a raise before a new screenshot does, once GTK
   has applied it, which can take a second. So for a GTK app (`libgtk-3.0.dylib`, `libgtk-4.1.dylib` or GTK 2's
   `libgtk-quartz-2.0.0.dylib` in the bundle; GTK apps run outside a bundle are not detected), a
   screenshot click whose window another window of the app covers at the point is refused before
   sending (`window_covered`, naming both windows), and `macos_window` raise waits up to 2 s until
   GTK reports the window focused (`gtkFocused`).
6. GIMP's windows expose no content to Accessibility (title-bar buttons only), so GIMP is screenshots,
   coordinate clicks, keys and menus; `macos_menu` works for both apps (GIMP > Settings…, View >
   Zoom > Zoom…).

