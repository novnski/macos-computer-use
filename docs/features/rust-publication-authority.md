# Publication authority

An observation ID is authority to act. A look counts as published only after the server has witnessed its
IDs in a final result. If a look does not reach the caller, its IDs stop working, instead of a result merely
saying `requiresObservation: true`.

Suites: `rust-publication-authority` (real MCP server through a byte-forwarding fault proxy) and
`rust-system-authority-revoke` (real engine socket). Both check an independent fixture counter.

## Contract

**Atomic pair.** `observation_published` takes the AX ID and, when the result also shows it, the capture ID.
They publish in one engine transaction. The registry records the AX look. A capture shown alone publishes only
the capture, never a hidden AX look.

**Exact revocation.** `observation_abandon` retires exactly the named owner-bound families, and rolls back the
session's published look only if it is one of those IDs. It never works by PID, app or session, so a newer look
survives. Foreign, missing and repeated IDs get the same reply and change nothing. It covers a lost image, a lost
ID, a failed commit and a commit whose reply was lost after it applied.

**Intervention stamps.** A look that claims to be clean must still match the input monitor when it
publishes, so an older read cannot acknowledge later input. A look already stamped `requiresRequery` (read
during or after user input) acknowledges nothing, so it publishes normally. Every action re-validates the
stamp and refuses with `user_interaction_active` during the quiet period, then
`user_intervention_requires_observation`. Revoking such a look would turn that guidance into
`stale_observation` (the `rust-intervention` and D2 native intervention regression, 2026-11-07).

**System authority.** `system_authority_revoke` removes one exact system ID owned by the caller. AX IDs live in a
separate store and are unaffected. A system read inserts under admission then store, with the lease phase checked
in the same step, so a closing session cannot insert after cleanup.

**Per-cell JavaScript provenance.** Every ID the engine gives a cell is tracked by cell, before any cancellation
check, so a late reply is still cleaned up. A cell may spend its own IDs or IDs from accepted cells. A failed,
cancelled or reset cell has all of its IDs revoked. A successful cell's IDs stay usable across cells under the
normal one-use, TTL and replacement rules, except publication candidates, which become usable when their commit
succeeds and are revoked if it fails or their output was dropped.

**Reset and cancellation order.** Reset cancels immediately, then waits for the running cell's cleanup and any
admitted commit before reporting completion. If that takes too long it reports `reset_unconfirmed`, never success.
Cleanup uses its own control, because the request's token is usually already cancelled.

**Concurrent recovery.** Revocations enroll in a session-local fence before their first attempt. While anything is
pending, this session's input is refused with `observation_required` and nothing is sent. Each admission first
retries the pending revokes, and only a confirmed revoke clears the fence, so a late read cannot reopen input and
concurrent callers converge. Reads and cleanup requests are never fenced, and other sessions are unaffected. Past
256 pending IDs the fence stays closed until the session ends.

## Failure cases covered

1. A pair shows both IDs, but only one was acknowledged, so guidance could not name the AX look.
2. A commit that fails halfway leaves one alias published.
3. A lost image or a lost commit leaves live IDs that a client can still spend.
4. A commit applies but its reply is lost, so the registry names a look nobody received.
5. A revoke removes a newer look of the same app, or another session's authority.
6. A script keeps a failed cell's ID in a global and spends it in a later cell or a direct tool.
7. A queued cell spends the ID before the failed cell's cleanup has finished.
8. A later failed cell removes an accepted cell's authority.
9. Reset reports success while the running cell's IDs are alive.
10. A failed revoke silently reopens input, or blocks other sessions.
11. A publication failure rewrites a dispatched action's outcome or invites replay.
12. A look read during user input is revoked at publication, so the next action reports `stale_observation`
    instead of the intervention refusal.
13. Output shaping alone, with no transport fault, removes an emitted look's text, so the look stays
    usable as script-held authority although nobody saw it in full.
14. A reset lands after a cell returned, while its commit is in flight, and reports success while
    that look is alive.
15. Past 256 pending revokes the fence reopens, or closes other sessions.

Cases 13–15 were added on 2026-11-08 (W10). Case 13 found a real gap: when the JavaScript layer
removed a witness, the candidate disappeared before the server saw it, so the server's "dropped
output" revoke never ran and the ID was accepted for later cells. A removed witness now leaves the
candidate marked `Dropped`, and the server revokes it like any other unwitnessed look.

## Known limits

- A reply lost in transit means the ID reached nobody, so exact revocation cannot name it. The row expires by TTL,
  is replaced by the same session's next look of that app, and is cleared on disconnect. A look from another
  session never retires it.
- If a reset lands after a cell returned and before its commit took the gate, the candidate's revoke can finish
  just after the reset reports. That cell's result was never returned, and the new generation's ledger cannot
  admit its ID. Nothing outside the server can hold that window, so it is not reproduced end to end. Case 14
  holds the commit's engine request instead, which covers a reset after the gate.
- The handler handoff is the last boundary the server can witness. Client receipt cannot be proven.
- `publication_unconfirmed` leaves revoked IDs in the result body. They are refused, and the notice says to observe.
- `mark_paired_public` in `native_batch_completion.inc.rs` is now redundant with the atomic pair and can be removed
  once batch runs without it.
