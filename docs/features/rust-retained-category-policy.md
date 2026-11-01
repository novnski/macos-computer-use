# Retained lifecycle category policy

Failure inventory before implementation:

- A direct PID inventory miss must not erase finance/developer category evidence available from
  the request's retained `NSRunningApplication`; no category check may rediscover another process.
- A valid Info.plist with no category is different from an absent, unreadable, malformed or oversized
  plist, or a category with the wrong type. An enabled category policy must refuse unavailable
  metadata, while a valid absent category remains allowed.
- Explicit app, password-manager and hardcoded category blocks must retain priority. Disabling both
  category policies must not make lifecycle operations depend on category metadata availability.
- Pre-dispatch policy refusal must preserve authority and dispatch nothing. The legacy policy
  lookup and its one-second settings refresh retain their behavior outside the retained path.
- VM coverage must preserve private policy/native-state receipts on failure and restore fixture
  metadata and its isolated settings domain. It cannot claim a forced inventory miss without a
  shipped observable boundary, and no product test hook may manufacture one.

The retained path reads the exact handle's bundle URL and a fresh regular Info.plist, capped at one
MiB, through public CoreFoundation property-list parsing. `Ok(None)` means a valid dictionary has
no category; read/parse/type/budget failures are unavailable evidence. Enabled finance/developer
rules refuse unavailable evidence as `policy_category_unavailable`; known blocked categories
return the policy refusal `consent_denied`. Known explicit/hardcoded blocks run first, and both
category rules disabled skip metadata reads. The legacy lookup retains its existing optional
category semantics. The shared cache's domain and one-second refresh behavior are unchanged; its
implementation is extracted from `native_base.inc.rs` to stay under the authored-file size limit.

`rust-system-lifecycle` uses an isolated settings domain and exercises finance/developer categories,
wrong-type/malformed/missing metadata, valid absence under enabled rules, disabled-rule absence and
explicit blocks. Failed native actions must leave fixture state and authority unchanged. Private
`category-policy.json` and ordinary receipts preserve the matrix even on failure. Fixture Info.plist
and the domain are restored in cleanup. These checks are folded into the existing 24-scenario
suite; `rust-blocklist` remains the legacy policy/cache regression. No inventory miss is injected.

Central must build the exact candidate and run both suites through the VM lock. Implementation
verification is static only; logs are `/tmp/rm044-retained-policy-*.log`. No runtime pass is claimed.
