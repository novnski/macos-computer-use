// Objective-C exceptions cannot be caught in Swift. AppKit catches one raised on the main thread
// inside a run loop callout and carries on, so a request whose handler raised never replied and
// its Swift cleanups never ran (System Settings on macOS 15.6.1, BENCHMARK item 100;
// docs/features/worker-health.md, item 17). Requests run inside this catch instead.
#import <Foundation/Foundation.h>

/// Runs `block`; returns the Objective-C exception it raised, or nil.
static inline NSException *_Nullable MCUCatchException(void (NS_NOESCAPE ^_Nonnull block)(void)) {
    @try {
        block();
        return nil;
    } @catch (NSException *exception) {
        return exception;
    }
}
