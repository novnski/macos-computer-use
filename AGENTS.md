# macOS Computer Use MCP

Independent macOS computer-use server. Never depend on Codex, ChatGPT, Luna,
their binaries, private sockets, credentials, or JavaScript packages at runtime.
Research artifacts stay outside the distributable implementation.

Use Bun, TypeScript, the official MCP SDK, and a Swift worker. Prefer public macOS APIs;
isolate any undocumented behavior with provenance and explicit runtime/E2E coverage.
Run `bun run build`, `bun run check`, and `bun run e2e` after changes.
Use end-to-end tests against the included native fixture; do not add unit tests.
UI verification requires Accessibility permission; report blocked verification honestly.
Do not replay actions after uncertain results. Observe again before deciding what to do.
Do not push, publish, or change another repository without authorization.
