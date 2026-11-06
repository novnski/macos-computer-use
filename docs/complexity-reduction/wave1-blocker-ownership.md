# Wave 1 blocker ownership and continuous execution

> **Historical (2026-11-06).** The chats, branch and owners below no longer exist. Work now runs from `main` with one owner and the macOS 27 VM. Current status is in [the tracker](../RUST-MIGRATION-TASKS.md).

User direction on 1 November 2026: finish all remaining Wave 1 blockers, make the failing E2Es green, then proceed directly through Wave 2 without another launch confirmation. Use GPT-6.1 Terra at max reasoning for coding chats; additional chats are authorized. Push, publication, host UI tests and new VMs remain outside this authorization.

The existing shared checkout is `codex/simplicity-first-wave1`, based on `faf66681`. Preserve the uncommitted integrated C1/C4 work. The previous focused passes and unresolved gates are recorded in `artifacts/simplicity-wave1-20261101/SUMMARY.md`; they are a starting checkpoint, not the new completion criterion.

## Owners

| Chat | Owned work | Thread ID |
| --- | --- | --- |
| Existing C1 | Runtime lifecycle E2E migration; mcu-js evaluator lifecycle | 01a19734-9065-7c40-bcc5-bc4810399e37 |
| Existing C4 | Batch/workflows and their engine/JS owners; preserve set-value proof | 01a19734-5bca-7890-aec3-7334ab03172c |
| Existing C5 | Native/CLI; input, substitution and explicit crash recovery | 01a19734-cdd8-7230-94b4-7e950ecc33b2 |
| Browser | Authenticated content connection; browser API suite | 01a197e5-23d7-7812-ba31-c7e9fc6084fd |
| Perception | AX/pixel coherence and protocol/OCR | 01a197e5-2669-7fc2-ade7-a34ff3ec8395 |
| Activity | Native app presentation and feedback; Activity UI suite | 01a197e5-2844-73f3-92a3-682d187d57cf |
| Browser lifecycle E2E | Independent real lease/disconnect/crash oracles | 01a197e9-8c04-7d22-91ec-4022f10730c7 |
| Native observation fairness | Bounded fair child traversal; coordinate perception oracle | 01a197eb-dd83-7172-9df4-6eb8ffc0b0ee |
| Coordinator | Shared store/observation integration, registration/catalog/build scripts, tracker, Git and VM lane | 01a1972c-501a-76c2-8594-ee286825fd32 |

All coding chats use `gpt-6.1-terra`, reasoning `max`, host `local`. Files outside an owner's scope require an explicit transfer or a proposed patch for the coordinator. No chat may revert another owner's work. Do not add unit tests or weaken an independent oracle merely to make a result green.

## Integration sequence

1. Workers record failure cases and implement disjoint corrections. Source/static investigation can overlap. They report ownership expansions and ready/frozen handoffs directly to the coordinator.
2. The coordinator reviews actual changes, freezes all owners, runs source checks, guarded Rust lint/build and compiled catalog checks, then one macOS 27 workflow with the failing suites and affected passing regressions.
3. Retain each immutable receipt, including failed attempts. Route failures back to their owner; observe uncertain results before deciding and never replay an uncertain action automatically.
4. Wave 1 is green only when the declared blocker suites pass with independent production-path effects and correct safety/lifecycle coverage. Record limitations separately; a legacy oracle needs a real Rust replacement, not a skip.
5. Immediately assign Wave 2 C2 capture artifacts, C3 native search projection and C5 complete packaging from the accepted integrated source, retaining disjoint ownership and the same guarded build/VM lane.

Only the four existing version VMs are permitted, at most one running. Never run native fixtures, installation, UI activation or E2Es on the host. Leave all guests stopped at completion. Use the repository's versioned workflow and preserve evidence, recovery tools and the user's VPN.
