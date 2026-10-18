// The setup UI preview (e2e/setup-ui.ts preview) compiles the shipped AppKit scenes with
// e2e/SetupPreview.swift, which stubs the worker types those files name but the preview does not
// build. The list lives here so `bun run check` typechecks the same build
// (scripts/check-setup-preview.ts): a native file that starts using another type fails the
// check, not the next preview run in the VM (gate of eadeafa: ForegroundPolicy.swift named
// FrontApp).
export const previewTarget = `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos14.2`;
export const previewSwiftcArgs = [
  "-target",
  previewTarget,
  "-swift-version",
  "5",
  "-parse-as-library",
  "-framework",
  "AppKit",
  "-framework",
  "ApplicationServices",
  "native/Permissions.swift",
  "native/Browsers.swift",
  "native/Feedback.swift",
  "native/Capture.swift",
  "native/PrivacyStatus.swift",
  "native/ForegroundPolicy.swift",
  "native/SetupScenes.swift",
  "native/InterfaceKit.swift",
  "native/InterfaceArt.swift",
  "native/MenuBarArt.swift",
  "e2e/SetupPreview.swift",
];
