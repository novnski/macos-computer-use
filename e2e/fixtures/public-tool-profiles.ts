// Public profile names. The catalog fixture independently checks full native schemas.
export const toolProfiles = {
  core: [
    "turn_ended",
    "macos_list_apps",
    "macos_start_app",
    // The only way to leave an app in front when the user's policy allows it (graders and users
    // read the frontmost window; docs/features/tool-loop.md, section 11n).
    "macos_activate_app",
    "macos_observe",
    "macos_find",
    "macos_screenshot",
    "macos_zoom",
    "macos_click",
    "macos_type_text",
    "macos_press_key",
    "macos_scroll",
    "macos_drag",
    "macos_menu",
    "macos_wait",
    "macos_batch",
  ],
  full: undefined,
} as const;
