# Rust distribution acceptance

Failure inventory recorded before implementation (RM-062/RM-063):

- An installer overwrites another application's bundle or changes its designated requirement.
- A partial copy replaces a valid installation, or an interrupted update loses its rollback copy.
- Concurrent installers race; a busy worker is killed or two workers accept the same socket.
- An upgrade or rollback repeats a request whose delivery is uncertain.
- A packaged command launches Node/Bun/Swift, or discovers a sibling checkout at runtime.
- Client configuration loses unrelated servers, comments, environment or exact backup bytes.
- An invalid, foreign or symlinked target is silently overwritten; dry-run writes anything.
- Browser registration points into a transient build or replaces another host without consent.
- Doctor prompts for permission, treats missing evidence as a grant, or hides signature failures.
- A scripts helper inherits the worker's grants or sends Apple Events to an undeclared target.
- Signing seals the outer bundle before nested executables; universal slices are incomplete.
- Uninstall removes user configuration/data or an unrelated executable named `mcu`.

The Rust candidate is staged separately from the current default. Its executable layout is
`Contents/MacOS/mcu-app`, `Contents/Resources/bin/{mcu,mcu-server,mcu-gateway,mcu-browser,
mcu-substitution-guard}` and `Contents/Resources/mcp/{extension,skills}`. The worker bundle
identifier remains `dev.novnski.macos-computer-use.worker`. Scripts stay in their own nested
application, with their existing separate identifier and Automation description.

The VM acceptance artifact must record the candidate's signature, binary dependencies, installed
build identity, doctor reports, client/skill/browser create/update/unchanged/refusal cases, a real
native-host hello, direct fixture commands, refused busy upgrade, successful idle upgrade,
restart, rollback and uninstall. Capture exact command lines and exit codes; no permission
prompts or installations run on the host. Build and VM gates are run by the integration owner.
