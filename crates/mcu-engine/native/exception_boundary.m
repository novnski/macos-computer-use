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
