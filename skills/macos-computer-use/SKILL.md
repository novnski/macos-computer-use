---
name: macos-computer-use
description: Operate native Mac apps through the macOS Computer Use MCP server or mcu CLI. Use for Mac UI tasks that need Accessibility observations, window captures, targeted input, or verification of a visible result.
---

# macOS Computer Use

Use `mcu mcp` for persistent clients and `mcu gateway` for clients that reconnect between calls. With the gateway, call `session_open` once, pass its `session_id` on subsequent calls and close the session when finished. `mcu install-client CLIENT` configures a client. Add `--gateway` for a reconnecting client. `mcu doctor --json` reports setup status, and `mcu setup` opens the permission controls.

## Choose the app and action

Use the app or workflow the user requested. When they refer to the current app, `macos_list_apps` identifies it with `isFrontmost`. If the task asks to copy something, select and copy it in the source app, paste it in the destination, and verify the result there. Native observations and input can also address a browser's visible window, menus and dialogs.

Use a service's dedicated API or CLI when the task concerns its data. For work in an app window, start with `macos_observe`. The default tool profile includes app discovery, launch and activation, observation, find, screenshot, zoom, input, menu, wait, batch and `turn_ended`. Check the client's tool list before using optional tools.

When published, `macos_shortcuts` lists existing shortcuts and runs one by exact name or ID. Run only a shortcut whose purpose matches the request. `macos_script` accepts AppleScript targeting one app through its scripting dictionary. Keep Finder searches bounded to the folder the user named. A timeout leaves the outcome uncertain. Read back the effect in the app before acting again. When macOS requests Automation permission, only the user should answer the prompt.

## Observe, act and verify

1. Call `macos_observe` with the app's bundle ID. Select an element by role and title. Request `includeScreenshot: true` for visual layouts or `text: "ocr"` for text in images. For a document, `macos_start_app` accepts its path in `open`.
2. Pass the observation ID to the action. Use `macos_click` for an element, `macos_type_text` to enter text in the focused field, and `macos_menu` to invoke a named menu command. `macos_type_text` with `mode: "replace"` replaces a field's contents. Coordinates must come from the current window observation.
3. Read the result and use the returned observation ID for the next action. After a refusal or layout change, observe again. For a batch, use the batch's own returned ID. Verify the requested state in the destination app, such as a saved document's title or a changed setting.

For example, this batch clicks a TextEdit element from the preceding observation and enters text.

```json
{
  "app": "com.apple.TextEdit",
  "observationId": "…",
  "steps": [
    { "type": "click", "elementId": "12" },
    { "type": "type_text", "text": "Meeting notes" }
  ]
}
```

Each CLI command creates a separate connection. Use attributes or menu paths for targets across commands.

```sh
mcu observe TextEdit --json
mcu click TextEdit --role AXButton --title "Bold"
mcu type TextEdit "Meeting notes"
mcu key TextEdit cmd+s
mcu wait TextEdit --window-created --type sheet --timeout 5000
```

Background delivery preserves the user's foreground app, pointer and Space. If a control requires foreground delivery, establish whether the request and foreground policy allow it, then use the tool's documented foreground mode. Check `isFrontmost` after activation. A foreground lease returns the previous app when the action finishes.

Some native surfaces need different targeting. The Dock exposes items on `macos_observe {app: "com.apple.dock"}`. In LibreOffice Calc, pick the cell by Accessibility address and use tabs and newlines to enter a range. In GIMP, use screenshots, menu paths and keyboard shortcuts. After raising a covered window, capture it again before using coordinates.

## Wait and recover

`macos_wait` can wait for an element or window, changing values, a visual settle, an app lifecycle event, or file existence and stability. Use the returned observation to continue. On `wait_timeout`, inspect whether the condition or the app changed.

| Result | Response |
| --- | --- |
| `stale_observation`, `element_changed`, `observation_required` | Observe the same app again and select the target in the new result. |
| `worker_timeout`, `worker_disconnected`, `paste_not_confirmed`, `paste_ui_not_settled`, or CLI exit code 3 | The action may have happened. Read the resulting state before considering a retry. |
| `user_intervention_requires_observation` or `action_busy` | Pause input and observe once the app is available. |
| `window_required`, `window_covered` or `outside_app_window` | Select the intended window and get a fresh observation. |
| `no_text_focus`, `no_key_focus`, `menu_item_disabled` | Inspect the focused element and available menu commands before another attempt. |
| `accessibility_permission_required`, `screen_recording_permission_required` or `screen_recording_consent_required` | Report which permission is needed. The user handles the system prompt or enables it in Settings. |
| `consent_denied`, `security_dialog_protected`, `app_stopped_by_user` or `operator_paused` | Stop input to that target and respect the user's decision. |
| `shortcut_timeout` or `script_timeout` | Inspect the target app for the effect. The operation may still be running. |

Call `turn_ended` when the task finishes to release temporary native interaction state.
