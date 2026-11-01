# Native app and browser policy cache

## Failure inventory (before implementation)

1. Input performs CFPreferences synchronization or Info.plist file reads. Move those reads to one
   demand/active-consumer worker; input may consume only a current validated immutable snapshot.
2. Missing, malformed, oversized or stale data becomes an allow decision. Refuse unknown state;
   missing individual settings retain documented defaults, malformed present values do not.
3. A passive warmup ignores cancellation/deadline or blocks a cache mutex. Bound/cancel waits and
   perform all external reads outside publication locks. Mutations never wait for refresh work.
4. An old worker load overwrites a completed operator save. Fence publication by generation;
   invalidate before operator refresh and publish validated readback before reporting success.
5. A category result belongs to a reused PID, another executable or an app that quit mid-read.
   Bind to PID, launch date, executable, bundle and name; validate before and after bounded file I/O.
6. A cache grows forever or starts a worker per input. Bound category keys and queues, use one
   worker, and never let input trigger unbounded allocations or concurrent preference readers.
7. Idle app polling prevents the process from parking. Park with no queued work/active consumers;
   release consumers on turn end/disconnect/Stop and expire abandoned authority after its TTL.
8. Generic policy caching weakens screenshot exclusions. Keep ConsentApps capture-privacy scans
   and final publication revalidation independent; this cache owns InterfaceSettings only.
9. A background error is hidden by the last permissive value. Failed refresh invalidates authority;
   diagnostics expose actual state, generation, read/wakeup counters and consumer count.

E2E evidence must use real saved preferences and the shipped app-owned engine, preserve action
refusal/fixture receipts, and compare actual read/wakeup counters across a parked idle interval.
