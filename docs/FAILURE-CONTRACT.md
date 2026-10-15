# Failure contract, defined before implementation

- Missing Accessibility permission: refuse observation and input with actionable settings guidance.
- Missing Screen Recording permission: refuse screenshots; do not return a blank image as success.
- Missing/terminated app: fail for the exact process; never select a similarly named app.
- Old, foreign, or consumed observation: refuse the action and require a fresh observation.
- Changed UI element: refuse rather than reuse an index against another element.
- Secure text: redact values and refuse text/value manipulation of secure fields.
- App not frontmost: deliver only through the selected background route; explicit foreground mode requires activation. Never silently raise another app.
- Coordinates outside the observed app windows: refuse before emitting input.
- Concurrent actions: serialize per MCP server and use a host process lock during native actions.
- Worker crash/timeout: report an unknown outcome for mutations, close the affected connection, release held input, and never replay. A stuck JavaScript process is terminated.
- Successful native dispatch: report dispatched, not that the user's intended result was achieved.
- After every mutation: invalidate old element references. The caller must observe the result.
- AX traversal stalls/large trees: bound depth, node count, and AX call time; report truncation.
- App screenshots may contain user data: capture only the exact requested app window.
- MCP shutdown: dispose the owned session and close its connection; do not terminate a shared native daemon or other agents' processes.
- Native E2E permission refusal: save a blocked result, never label it a passing UI test.

E2E scenarios: MCP initialize/discover; permissions; running-app inventory; fixture
observation; AX button click and readback; stale-reference refusal; text replacement
and readback; keyboard insertion and readback; invalid app/target refusal; native
screenshot when permission exists; clean client/server/worker shutdown.

## Parity closure regression cases (before implementation)

- A synchronous throw, rejected top-level await, syntax error, or native error must
  return the original error promptly through MCP, not wait for the tool timeout.
- Errors must complete once, preserve already emitted output and allow another
  cell to run without replaying an input action.
- A truly nonterminating cell must still be killed/reset with an uncertain-outcome
  warning. A late error from an old cell must not settle a newer cell.
- Image bytes created inside the JS context must emit correctly across realms;
  PNG dimensions and content are verified against native and browser fixtures.
- An installed worker must have the same designated requirement across rebuilds;
  never silently replace a certificate-signed installation with an ad-hoc build.
- Chrome setup must distinguish extension installation, native-host registration,
  a current live connection, and a stale registry file.
- A drag completion does not imply permission granted. Setup must remain usable
  when Settings fails to open, the user skips, or a required restart is pending.
- Simultaneous GUI and MCP startup must converge on one worker. A losing process
  must never unlink the socket of a running worker. Only the process holding the
  daemon lock may remove an owned, verified-stale socket.
