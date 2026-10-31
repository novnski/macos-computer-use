# Passive capability report: failure inventory before implementation

- A platform-only object lacks the retained schema, OS/build/architecture metadata,
  named entries, or the available/unavailable partition. Preserve that public report.
- Inferring support from the OS alone can claim an absent class, symbol or selector.
  Check runtime metadata; absence is unavailable, not permission denied.
- Private symbols may be missing or move between images. Perform presence-only
  lookups in loaded images; never invoke them or load a framework for a private probe.
- A public framework may not be linked, or a Swift-only API may lack an Objective-C
  class. Report what the runtime can establish and explain unavailable evidence;
  do not advertise the Rust OCR implementation as Apple's distinct document API.
- A Pasteboard availability check might accidentally instantiate the general
  pasteboard, read its content/types or request permission. Inspect class/selector
  metadata only; leave actual privacy-setting readback with native input.
- OS patch/build, hardware architecture or Rosetta status may be misreported.
  Read native process/sysctl metadata; do not parse localized description text.
- Repeated permission reads may reorder or change rows. Cache one passive report
  per process, with explicit per-entry provenance and stable partitions.
- A simulated permission fixture must not simulate capability presence. Compare
  actual provider output with the independently launched retained permission oracle.

Retained permission E2Es must compare real symbol, class and selector evidence,
verify the report's schema/partition/stability and cross-check pasteboard availability
with its passive setting readback. No UI, privacy prompt, pixel capture or clipboard
content read belongs to capability detection.
