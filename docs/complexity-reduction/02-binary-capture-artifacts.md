# Proposal 2 Keep capture data binary until the final client boundary

Prepared 1 November 2026 against `main` at `c7bb87d2`. This is a proposed implementation plan. Verify the current production runtime and file ownership before starting.

Read the [overview and shared verification workflow](../COMPLEXITY-REDUCTION-IMPLEMENTATION-BRIEF.md) alongside this proposal. Preserve all capabilities and unrelated work; write failure cases and native-fixture E2E scenarios before implementation. Run E2Es only in the existing VM workflow, add no unit tests, and do not replay uncertain actions. Benchmarks require the authorization and cost cap described in the overview.


## Existing behavior and opportunity

[native/ImageOutput.swift](../../native/ImageOutput.swift) encodes screenshot bytes into base64 strings in result dictionaries. [src/result-shape.ts](../../src/result-shape.ts) decodes image content back into bytes when producing files for clients that need file output. JavaScript image handling also involves [src/images.ts](../../src/images.ts) and the evaluator/service bridge.

This makes a capture pass through multiple representations. Base64 itself expands byte length by roughly one third. The total cost additionally includes strings, JSON parsing, buffer allocation, and repeated validation. Reducing these conversions can preserve the exact encoded image bytes.

## Proposed design

Introduce a session-owned capture artifact at the layer that produces the already-redacted, encoded image. Give it an opaque identifier and immutable metadata. Keep transport metadata separate from the binary body.

Illustrative internal descriptor:

```ts
type CaptureArtifact = {
  artifactId: string;
  mimeType: "image/png" | "image/jpeg";
  byteLength: number;
  pixelWidth: number;
  pixelHeight: number;
  capturedAt: string;
  expiresAt: string;
  captureId: string;
  // Existing window, point/pixel transform, crop, and redaction metadata.
};
```

An artifact ID identifies readable image data. A capture or observation ID carries action authority. Reading an artifact must never renew consumed or stale action authority. Display captures must retain their existing authority restrictions.

For the first implementation, prefer a private immutable file managed by an artifact store over adding a second general-purpose streaming protocol. Use bounded retention and per-session ownership. Return opaque IDs internally; resolve paths through the store, not from caller-supplied paths. A later binary framing implementation is justified only if measurement shows file I/O is a bottleneck.

Create files exclusively with mode `0600` beneath an owned `0700` directory. Validate the stored file identity when resolving a descriptor. Track artifact count and total encoded bytes per session and globally; choose limits from existing image/output budgets and reject admission before exceeding them. Pin artifacts while a reader is active, mark expired records unavailable to new readers, and unlink after the last reader releases them. Session disposal removes its internal handles; public result files retain their documented output lifetime. Cleanup failures should be observable without changing whether an earlier action was dispatched.

At the output boundary, an inline MCP client gets one base64 encoding. A file client gets a verified private file. JavaScript APIs that promise bytes still return bytes; read the artifact when those APIs require it. Crops and zooms may produce derived immutable artifacts with explicit geometry rather than overwriting the original.

## Implementation sequence

1. Trace one screenshot through native output, native transport, service/evaluator bridge, MCP shaping, and gateway output. Count actual encoding and copying sites before adding a new abstraction.
2. Define a bounded store with create, resolve/read, expire, and session-dispose operations. Preserve existing returned-file retention expectations; do not expire a public file merely because an internal temporary handle was released.
3. Add a capability such as `captureArtifactV1` to the internal handshake. New callers explicitly request it; mixed-version peers use the existing inline form. Never recover a failed action response by reissuing the action.
4. Implement one native screenshot path that creates the artifact after privacy processing and returns metadata. Verify bytes, dimensions, MIME type, and byte limits before exposure.
5. Teach the server and JavaScript bridge to consume descriptors. Delay encoding until the client-facing inline adapter; let the file adapter reuse or safely materialize the verified bytes.
6. Extend to paired captures, action-result screenshots, batches, crops, and browser screenshots one path at a time. Share the representation while preserving each provider's capture and authority rules.
7. Measure temporary-file growth and cleanup as well as latency. Remove redundant encode/decode paths only after all supported output modes pass.

Likely owners: `native/ImageOutput.swift`, `native/CaptureObservation.swift`, native session ownership and protocol handling, `src/native.ts`, `src/images.ts`, `src/cua.ts`, `src/service-worker.ts`, `src/repl-worker.ts`, and `src/result-shape.ts`. If Rust is now production, apply the design at the current capture and transport owners instead of maintaining another legacy path.

## Failure cases to capture before coding

- A handle from another session resolves, or a caller can substitute an arbitrary path or symlink.
- Cleanup expires a file during a read, or leaves unbounded artifacts after crash/disconnect.
- Failed writes produce a descriptor that points to an incomplete image.
- Stored metadata describes a different image, window, crop, or display scale.
- Reading the same image restores consumed action authority or bypasses intervention checks.
- A privacy-policy change allows an old artifact to expose content that should now be unavailable.
- A mixed-version worker returns a descriptor the client treats as a successful inline screenshot.
- An output or artifact failure after input dispatch is reported as if no input was sent.
- The file strategy increases latency for small captures or slow storage, outweighing serialization savings.

## E2E acceptance and evidence

Use the native fixture and existing `perception`, `coherence`, `capture-privacy`, `marks`, `runtime`, and `gateway` suites as applicable. Cover inline/file output, JavaScript byte access, PNG/JPEG, crops, resize, mixed-density geometry supported by the VM, secure fields, expiry, reset/disconnect, and independent sessions. Include an action followed by an intentionally failed result-image delivery; assert that no second action is dispatched.

For transport equivalence, compare the same encoded artifact through both output adapters: its hash and dimensions must agree. Independently captured frames may differ naturally, so two fresh screenshots are not a valid byte-equivalence test.

Retain output descriptors, artifact hashes, privacy-safe fixture screenshots, decode checks, ownership/expiry outcomes, and final fixture state. Under an explicitly approved performance plan, measure capture latency, output latency, IPC bytes, peak memory, encoding count, and artifact storage for identical image dimensions and formats.

## First deliverable and rollback

Support artifact transport for ordinary native screenshots and both final output adapters. Preserve negotiated inline fallback for older peers. Do not expand to video or generic file transfer in the first slice. Roll back by disabling descriptor negotiation; already-dispatched actions retain their recorded outcomes.
