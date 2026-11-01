// Immutable legacy public profile names, source d8fe0c541244b411ac20efe93672d0248421c57f.
// Companion schemas/hashes live in fixtures/public-catalog; never derive expectations from Rust.
export const toolProfiles = {
  core: [
    "js",
    "js_reset",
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
  "js-only": ["js", "js_reset", "turn_ended"],
} as const;
