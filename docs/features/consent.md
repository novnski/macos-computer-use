# Approval status and retained privacy controls

The app-approval layer was removed on 2026-10-17 at the user's request. See
[Approval ownership](approval-model.md) for the researched contract and failure inventory.

The MCP host owns approval decisions. There are no server app prompts, session grants, tiers,
category-based permission defaults, dangerous-input approval rules or elicitation requests.
Legacy ConsentEnforced and per-app decision/tier keys are ignored, even when present on disk.

`macos_consent` remains a read-only compatibility tool reporting `approvalAuthority: "harness"`,
`harnessMode: "unknown"`, no pending prompts or grants, explicit user blocklists, capture
exclusions and the abort hotkey. Its `classify` option describes categories and privacy settings;
it does not assign permission tiers.

macOS privacy permissions, Stop/Pause, per-target stop, explicit user blocklists, protected
worker/system UI, stale-target checks and capture redaction remain in effect. Capture Privacy…
replaces the former Apps approval panel. The legacy test flag `--e2e-test-grants` now selects an
isolated test defaults domain; it grants no application permission and reads no fixture category
metadata. The E2E password-manager fixture therefore uses a bundle ID from the engine's default list.
In the verified private VM app, the legacy `consent_open_apps` wire method opens the Capture Privacy
page (AX identifier `consent-apps`). `consent_wait` and `consent_answer` refuse with
`consent_not_supported`.

The former implementation and its historical test evidence remain available in Git history.
Current E2E coverage is `bun run e2e:consent`, using real MCP clients and native fixtures.
