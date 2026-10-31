#import <AppKit/AppKit.h>
#include <stdint.h>
#include <stdio.h>

typedef struct {
    void *applications;
    void *frontmost;
    int32_t raised;
    char name[128];
    char reason[512];
} MCUExceptionResult;

// No Rust callback runs inside this frame. An Objective-C exception is born and caught here;
// it can never skip a Rust destructor. These fixed operations accept no selector or source.
MCUExceptionResult mcu_exception_boundary(int32_t operation) {
    MCUExceptionResult result = {0};
    @autoreleasepool {
    @try {
        if (operation == 1) {
            NSWorkspace *workspace = NSWorkspace.sharedWorkspace;
            NSArray<NSRunningApplication *> *apps = workspace.runningApplications;
            NSRunningApplication *front = workspace.frontmostApplication;
            result.applications = (__bridge_retained void *)apps;
            result.frontmost = (__bridge_retained void *)front;
        } else if (operation == 2) {
            [NSException raise:NSInvalidArgumentException format:@"e2e_raise"];
        }
    } @catch (NSException *exception) {
        result.raised = 1;
        snprintf(result.name, sizeof(result.name), "%s", exception.name.UTF8String ?: "NSException");
        snprintf(result.reason, sizeof(result.reason), "%s", exception.reason.UTF8String ?: "");
    }
    }
    return result;
}
