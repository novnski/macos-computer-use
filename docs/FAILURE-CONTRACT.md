# Failure contract, defined before implementation

- Missing Accessibility permission: refuse observation and input with actionable settings guidance.
- Missing Screen Recording permission: refuse screenshots; do not return a blank image as success.
- Missing/terminated app: fail for the exact process; never select a similarly named app.
- Old, foreign, or consumed observation: refuse the action and require a fresh observation.
- Changed UI element: refuse rather than reuse an index against another element.
- Secure text: redact values and refuse text/value manipulation of secure fields.
- App not frontmost: refuse coordinate/keyboard/scroll input; activation is a separate explicit tool.
- Coordinates outside the observed app windows: refuse before emitting input.
- Concurrent actions: serialize per MCP server and use a host process lock during native actions.
- Worker crash/timeout: report an unknown outcome for mutations, terminate the worker, and never replay.
- Successful native dispatch: report dispatched, not that the user's intended result was achieved.
- After every mutation: invalidate old element references. The caller must observe the result.
- AX traversal stalls/large trees: bound depth, node count, and AX call time; report truncation.
- App screenshots may contain user data: capture only the exact requested app window.
- MCP shutdown: stop the owned worker; do not terminate other agents' processes.
- Native E2E permission refusal: save a blocked result, never label it a passing UI test.

E2E scenarios: MCP initialize/discover; permissions; running-app inventory; fixture
observation; AX button click and readback; stale-reference refusal; text replacement
and readback; keyboard insertion and readback; invalid app/target refusal; native
screenshot when permission exists; clean client/server/worker shutdown.
