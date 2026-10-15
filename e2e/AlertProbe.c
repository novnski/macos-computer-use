#include <stdatomic.h>
#include <stdint.h>

/* Test-fixture-only interposition: record an attempted AppKit alert instead of
   playing it on the user's speakers. E2E must assert this counter stays zero. */
extern void NSBeep(void);
static _Atomic unsigned int attempted_beeps = 0;
static void record_beep(void) { atomic_fetch_add(&attempted_beeps, 1); }
unsigned int fixture_beep_count(void) { return atomic_load(&attempted_beeps); }
__attribute__((used, section("__DATA,__interpose")))
static struct { const void *replacement; const void *original; } beep_interpose = {
    (const void *)(uintptr_t)&record_beep, (const void *)(uintptr_t)&NSBeep
};
