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

#include <libproc.h>
#include <sys/proc_info.h>
#include <sys/stat.h>
#include <mach-o/dyld.h>
#include <string.h>
#include <stdlib.h>
#include <unistd.h>

// Query the vnode of the mapped main Mach-O, not merely the pathname currently on disk.
// A recorded header address is meaningful only with the separately verified PID birth time.
int32_t mcu_loaded_executable(int32_t pid, uint64_t *address, uint64_t *device,
                            uint64_t *inode, char *path, uint32_t capacity) {
    if (!address || !device || !inode || !path || capacity == 0) return 0;
    if (*address == 0) {
        if (pid != getpid()) return 0;
        *address = (uint64_t)(uintptr_t)_dyld_get_image_header(0);
    }
    struct proc_regionwithpathinfo region = {0};
    if (proc_pidinfo(pid, PROC_PIDREGIONPATHINFO, *address, &region, sizeof(region)) != sizeof(region)) return 0;
    if (*address < region.prp_prinfo.pri_address ||
        *address - region.prp_prinfo.pri_address >= region.prp_prinfo.pri_size ||
        region.prp_vip.vip_vi.vi_stat.vst_ino == 0) return 0;
    char executable[PROC_PIDPATHINFO_MAXSIZE] = {0};
    char resolved[PROC_PIDPATHINFO_MAXSIZE] = {0};
    char mapped[PROC_PIDPATHINFO_MAXSIZE] = {0};
    region.prp_vip.vip_path[sizeof(region.prp_vip.vip_path)-1] = 0;
    if (proc_pidpath(pid, executable, sizeof(executable)) <= 0 ||
        !realpath(executable, resolved) || !realpath(region.prp_vip.vip_path, mapped) ||
        strcmp(resolved, mapped) != 0 || strlen(resolved) >= capacity) return 0;
    struct stat current = {0};
    if (stat(resolved, &current) != 0 || !S_ISREG(current.st_mode) ||
        (uint32_t)current.st_dev != (uint32_t)region.prp_vip.vip_vi.vi_stat.vst_dev ||
        current.st_ino != region.prp_vip.vip_vi.vi_stat.vst_ino) return 0;
    *device = (uint32_t)region.prp_vip.vip_vi.vi_stat.vst_dev;
    *inode = region.prp_vip.vip_vi.vi_stat.vst_ino;
    memcpy(path, resolved, strlen(resolved) + 1);
    return 1;
}

// Fixed passive inventory operations: no Rust callback or retained ObjC object crosses the
// exception frame. Strings and PID arrays have explicit bounds; unknown data fails closed.
typedef struct {
    int32_t raised;
    char name[128];
    char reason[512];
} MCUInventoryException;

typedef struct {
    int32_t pid, policy, terminated, active;
    int32_t hasName, hasBundle, hasPath;
    char name[4097], bundle[2049], path[4097];
} MCUInventoryApp;

static void mcu_inventory_exception(MCUInventoryException *out, NSException *exception) {
    if (!out) return;
    out->raised = 1;
    // Avoid a second exception escaping while formatting a first one.
    @try {
        snprintf(out->name, sizeof(out->name), "%s", exception.name.UTF8String ?: "NSException");
        snprintf(out->reason, sizeof(out->reason), "%s", exception.reason.UTF8String ?: "");
    } @catch (__unused NSException *nested) {
        snprintf(out->name, sizeof(out->name), "%s", "NSException");
        out->reason[0] = 0;
    }
}

static int mcu_inventory_string(NSString *value, char *output, size_t capacity, int32_t *present) {
    *present = value != nil;
    output[0] = 0;
    if (!value) return 1;
    NSUInteger encodedLength = [value lengthOfBytesUsingEncoding:NSUTF8StringEncoding];
    if (encodedLength >= capacity) return 0;
    const char *utf8 = value.UTF8String;
    if (!utf8) return 0;
    size_t count = strnlen(utf8, capacity);
    if (count != encodedLength) return 0; // Includes embedded NUL and truncated encodings.
    memcpy(output, utf8, count + 1);
    return 1;
}

static int mcu_inventory_copy(NSRunningApplication *app, MCUInventoryApp *out) {
    memset(out, 0, sizeof(*out));
    out->pid = app.processIdentifier;
    out->policy = (int32_t)app.activationPolicy;
    out->active = app.isActive;
    out->terminated = app.isTerminated;
    NSString *name = app.localizedName;
    NSString *bundle = app.bundleIdentifier;
    NSString *path = app.bundleURL.path;
    if (!mcu_inventory_string(name, out->name, sizeof(out->name), &out->hasName) ||
        !mcu_inventory_string(bundle, out->bundle, sizeof(out->bundle), &out->hasBundle) ||
        !mcu_inventory_string(path, out->path, sizeof(out->path), &out->hasPath)) return 0;
    out->terminated = app.isTerminated;
    return 1;
}

// Returns 1 on success, 0 for a missing PID, -1 for incomplete data and -2 for exception.
int32_t mcu_inventory_pid(int32_t pid, MCUInventoryApp *out, int32_t inject,
                          MCUInventoryException *error) {
    if (!out || !error || pid <= 0) return -1;
    memset(out, 0, sizeof(*out)); memset(error, 0, sizeof(*error));
    @autoreleasepool {
        @try {
            NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
            if (inject) [NSException raise:NSInvalidArgumentException format:@"inventory_pid_e2e"];
            if (!app) return 0;
            return mcu_inventory_copy(app, out) ? 1 : -1;
        } @catch (NSException *exception) {
            mcu_inventory_exception(error, exception);
            return -2;
        }
    }
    return -1;
}

int32_t mcu_inventory_workspace(int32_t *pids, uint32_t capacity, uint32_t *count,
                                int32_t *front, int32_t requested, MCUInventoryApp *raw,
                                uint32_t *rawCount, int32_t inject, MCUInventoryException *error) {
    if (!pids || !count || !front || !raw || !rawCount || !error) return -1;
    *count = 0; *front = 0; *rawCount = 0; memset(raw, 0, sizeof(*raw)); memset(error, 0, sizeof(*error));
    @autoreleasepool {
        @try {
            NSWorkspace *workspace = NSWorkspace.sharedWorkspace;
            NSArray<NSRunningApplication *> *apps = workspace.runningApplications;
            if (inject) [NSException raise:NSInvalidArgumentException format:@"inventory_workspace_e2e"];
            if (!apps || apps.count > capacity) return -1;
            for (NSRunningApplication *app in apps) {
                int32_t pid = app.processIdentifier;
                if (pid <= 0) continue;
                pids[(*count)++] = pid;
                if (pid == requested) {
                    (*rawCount)++;
                    if (*rawCount == 1 && !mcu_inventory_copy(app, raw)) return -1;
                }
            }
            NSRunningApplication *frontmost = workspace.frontmostApplication;
            if (frontmost && !frontmost.isTerminated) *front = frontmost.processIdentifier;
            return 1;
        } @catch (NSException *exception) {
            mcu_inventory_exception(error, exception);
            return -2;
        }
    }
    return -1;
}

int32_t mcu_inventory_bundle(const char *bundle, int32_t *pids, uint32_t capacity,
                             uint32_t *count, int32_t inject, MCUInventoryException *error) {
    if (!bundle || !pids || !count || !error) return -1;
    *count = 0; memset(error, 0, sizeof(*error));
    @autoreleasepool {
        @try {
            NSString *identifier = [NSString stringWithUTF8String:bundle];
            if (!identifier) return -1;
            NSArray<NSRunningApplication *> *apps = [NSRunningApplication runningApplicationsWithBundleIdentifier:identifier];
            if (inject) [NSException raise:NSInvalidArgumentException format:@"inventory_bundle_e2e"];
            if (!apps || apps.count > capacity) return -1;
            for (NSRunningApplication *app in apps) {
                int32_t pid = app.processIdentifier;
                if (pid > 0) pids[(*count)++] = pid;
            }
            return 1;
        } @catch (NSException *exception) {
            mcu_inventory_exception(error, exception);
            return -2;
        }
    }
    return -1;
}
