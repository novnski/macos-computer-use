// Passive VM-only census: no app activation, UI/input, prompts, window content, or app strings.
#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#include <errno.h>
#include <libproc.h>
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <sys/proc_info.h>
#include <sys/sysctl.h>
#include <time.h>
#include <unistd.h>

static uint64_t mono_ns(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (uint64_t)ts.tv_sec * UINT64_C(1000000000) + (uint64_t)ts.tv_nsec;
}
static id number_or_null(BOOL present, uint64_t value) {
    if (!present) return [NSNull null];
    return @(value);
}
static BOOL system_ui(NSString *bundle) {
    if (!bundle) return NO;
    return [@[@"com.apple.controlcenter", @"com.apple.systemuiserver", @"com.apple.notificationcenterui",
              @"com.apple.dock", @"com.apple.WindowManager", @"com.apple.Spotlight",
              @"com.apple.MenuBarAgent", @"com.apple.TextInputMenuAgent"] containsObject:bundle];
}
static NSDictionary *app_flags(NSRunningApplication *app) {
    if (!app) return @{ @"present":@NO };
    @try {
        NSString *bundle = app.bundleIdentifier;
        NSURL *url = app.bundleURL;
        return @{ @"present":@YES, @"pid":@(app.processIdentifier), @"policy":@(app.activationPolicy),
                  @"terminated":@(app.isTerminated), @"hasBundleId":@(bundle.length > 0),
                  @"hasBundlePath":@(url.path.length > 0), @"recognizedSystemUi":@(system_ui(bundle)) };
    } @catch (__unused NSException *exception) {
        return @{ @"present":@YES, @"readFailed":@YES };
    }
}
static BOOL candidate(NSDictionary *flags) {
    NSNumber *policy = flags[@"policy"];
    return policy && (policy.intValue == 0 || policy.intValue == 1 || [flags[@"recognizedSystemUi"] boolValue]);
}
static void bump(NSMutableDictionary *counters, NSString *key) {
    counters[key] = @([counters[key] unsignedIntegerValue] + 1);
}
static void append_limited(NSMutableArray *array, NSDictionary *record, NSUInteger max, NSUInteger *dropped) {
    if (array.count < max) [array addObject:record]; else (*dropped)++;
}
static void sample(pid_t pid, NSString *source, NSRunningApplication *workspaceApp,
                   NSMutableDictionary *counts, NSMutableArray *workspaceRows,
                   NSMutableArray *eligibleRows, NSMutableArray *otherRows, NSUInteger *dropped) {
    NSRunningApplication *direct = nil; BOOL lookupFailed = NO;
    @try { direct = [NSRunningApplication runningApplicationWithProcessIdentifier:pid]; }
    @catch (__unused NSException *exception) { lookupFailed = YES; bump(counts, @"appkitLookupExceptions"); }
    NSDictionary *directFlags = lookupFailed ? @{ @"lookupFailed":@YES } : app_flags(direct);
    NSDictionary *workspaceFlags = app_flags(workspaceApp);
    if ([directFlags[@"readFailed"] boolValue] || [workspaceFlags[@"readFailed"] boolValue])
        bump(counts, @"appkitScalarExceptions");
    BOOL isWorkspace = [source isEqualToString:@"workspace"];
    BOOL isCandidate = candidate(directFlags) || candidate(workspaceFlags);
    bump(counts, isWorkspace ? @"sampledWorkspace" : @"sampledCensusOnly");
    if ([directFlags[@"present"] boolValue]) bump(counts, @"directAppkitPresent");
    else if (!lookupFailed) bump(counts, @"directAppkitAbsent");
    if (isCandidate) bump(counts, @"candidateSamples");

    struct proc_bsdinfo bsd = {0};
    errno = 0;
    int bsdRet = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &bsd, (int)sizeof(bsd));
    int bsdErrno = bsdRet <= 0 ? errno : 0;
    BOOL complete = bsdRet == (int)sizeof(bsd);
    BOOL exactPid = complete && bsd.pbi_pid == (uint32_t)pid;
    BOOL birthValid = complete && bsd.pbi_start_tvsec <= UINT64_MAX / UINT64_C(1000000) &&
        bsd.pbi_start_tvusec <= UINT64_MAX - bsd.pbi_start_tvsec * UINT64_C(1000000) &&
        bsd.pbi_start_tvsec * UINT64_C(1000000) + bsd.pbi_start_tvusec > 0;
    if (complete && exactPid && birthValid) { bump(counts, @"kernelBirthReadable"); return; }
    bump(counts, @"kernelBirthUnavailable");
    if (isWorkspace || [directFlags[@"present"] boolValue]) bump(counts, @"unavailableWouldEnterCurrentInventory");
    if (isWorkspace) bump(counts, @"unavailableWorkspace");
    else if (isCandidate) bump(counts, @"unavailableCensusCandidate");
    else if (!lookupFailed && ![directFlags[@"present"] boolValue]) bump(counts, @"unavailableCensusNoAppkit");
    else bump(counts, @"unavailableCensusOtherAppkit");

    struct proc_bsdshortinfo shortInfo = {0}; errno = 0;
    int shortRet = proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, &shortInfo, (int)sizeof(shortInfo));
    int shortErrno = shortRet <= 0 ? errno : 0;
    struct proc_taskallinfo task = {0}; errno = 0;
    int taskRet = proc_pidinfo(pid, PROC_PIDTASKALLINFO, 0, &task, (int)sizeof(task));
    int taskErrno = taskRet <= 0 ? errno : 0;
    errno = 0; int killRet = kill(pid, 0); int killErrno = killRet != 0 ? errno : 0;
    NSMutableDictionary *row = [@{ @"source":source, @"pid":@(pid), @"directAppkit":directFlags,
        @"workspaceAppkit":workspaceFlags, @"possiblePublicCandidate":@(isCandidate),
        @"wouldEnterCurrentInventory":@(isWorkspace || [directFlags[@"present"] boolValue]),
        @"bsd":@{@"returnedBytes":@(bsdRet),@"expectedBytes":@(sizeof(bsd)),@"errno":number_or_null(bsdRet <= 0, (uint64_t)bsdErrno),
                  @"returnedPid":number_or_null(complete, bsd.pbi_pid),@"status":number_or_null(complete, bsd.pbi_status),
                  @"startSeconds":number_or_null(complete, bsd.pbi_start_tvsec),@"startMicroseconds":number_or_null(complete, bsd.pbi_start_tvusec)},
        @"shortBsd":@{@"returnedBytes":@(shortRet),@"expectedBytes":@(sizeof(shortInfo)),@"errno":number_or_null(shortRet <= 0, (uint64_t)shortErrno),
                       @"returnedPid":number_or_null(shortRet == (int)sizeof(shortInfo), shortInfo.pbsi_pid),
                       @"effectiveUid":number_or_null(shortRet == (int)sizeof(shortInfo), shortInfo.pbsi_uid),
                       @"status":number_or_null(shortRet == (int)sizeof(shortInfo), shortInfo.pbsi_status),
                       @"flags":number_or_null(shortRet == (int)sizeof(shortInfo), shortInfo.pbsi_flags)},
        @"taskAll":@{@"returnedBytes":@(taskRet),@"expectedBytes":@(sizeof(task)),@"errno":number_or_null(taskRet <= 0, (uint64_t)taskErrno),
                      @"returnedPid":number_or_null(taskRet == (int)sizeof(task), task.pbsd.pbi_pid),
                      @"startSeconds":number_or_null(taskRet == (int)sizeof(task), task.pbsd.pbi_start_tvsec),
                      @"startMicroseconds":number_or_null(taskRet == (int)sizeof(task), task.pbsd.pbi_start_tvusec)},
        @"killZero":@{@"result":@(killRet),@"errno":number_or_null(killRet != 0, (uint64_t)killErrno)} } mutableCopy];
    if (isWorkspace) append_limited(workspaceRows, row, 24, dropped);
    else if (isCandidate) append_limited(eligibleRows, row, 24, dropped);
    else append_limited(otherRows, row, 1024, dropped);
}
int main(void) {
    @autoreleasepool {
        int hypervisor = 0; size_t length = sizeof(hypervisor);
        const char *vm = getenv("MACOS_COMPUTER_USE_E2E_VM");
        if (!vm || strcmp(vm, "1") || sysctlbyname("kern.hv_vmm_present", &hypervisor, &length, NULL, 0) || hypervisor != 1) {
            fputs("{\"outcome\":\"blocked\",\"reason\":\"not_verified_vm\"}\n", stdout); return 2;
        }
        uint64_t start = mono_ns(), deadline = start + UINT64_C(10000000000);
        NSMutableDictionary *counts = [NSMutableDictionary dictionary];
        NSMutableArray *workspaceRows = [NSMutableArray array], *eligibleRows = [NSMutableArray array], *otherRows = [NSMutableArray array];
        NSMutableDictionary *workspace = [NSMutableDictionary dictionary];
        NSMutableArray *ordered = [NSMutableArray array];
        NSUInteger dropped = 0; BOOL complete = start != 0;
        @try {
            NSArray<NSRunningApplication *> *apps = NSWorkspace.sharedWorkspace.runningApplications;
            if (!apps || apps.count > 4096) complete = NO;
            else for (NSRunningApplication *app in apps) {
                pid_t pid = app.processIdentifier;
                if (pid > 0 && !workspace[@(pid)]) { workspace[@(pid)] = app; [ordered addObject:@(pid)]; }
            }
            for (NSNumber *number in ordered) {
                if (mono_ns() >= deadline) { complete = NO; break; }
                sample(number.intValue, @"workspace", workspace[number], counts, workspaceRows, eligibleRows, otherRows, &dropped);
            }
            int pids[16384] = {0}; errno = 0;
            int bytes = proc_listpids(PROC_ALL_PIDS, 0, pids, (int)sizeof(pids));
            int listErrno = bytes <= 0 ? errno : 0;
            counts[@"procListReturnedBytes"] = @(bytes); counts[@"procListErrno"] = number_or_null(bytes <= 0, (uint64_t)listErrno);
            counts[@"workspaceSnapshotCount"] = @(ordered.count);
            if (bytes <= 0 || (size_t)bytes >= sizeof(pids) || bytes % (int)sizeof(pid_t) != 0) complete = NO;
            else for (int index = 0; index < bytes / (int)sizeof(pid_t); index++) {
                pid_t pid = pids[index]; if (pid <= 0 || workspace[@(pid)]) continue;
                if (mono_ns() >= deadline) { complete = NO; break; }
                sample(pid, @"census_only", nil, counts, workspaceRows, eligibleRows, otherRows, &dropped);
            }
        } @catch (__unused NSException *exception) {
            bump(counts, @"topLevelAppkitException"); complete = NO;
        }
        if (dropped || [counts[@"appkitLookupExceptions"] unsignedIntegerValue] ||
            [counts[@"appkitScalarExceptions"] unsignedIntegerValue]) complete = NO;
        NSDictionary *result = @{ @"outcome":complete ? @"complete" : @"incomplete", @"observerPid":@(getpid()),
            @"observerEffectiveUid":@(geteuid()), @"separateProcess":@YES, @"durationNs":@(mono_ns() - start),
            @"abi":@{@"bsdBytes":@(sizeof(struct proc_bsdinfo)),@"bsdPidOffset":@(offsetof(struct proc_bsdinfo, pbi_pid)),
                      @"bsdStartSecondsOffset":@(offsetof(struct proc_bsdinfo, pbi_start_tvsec)),
                      @"bsdStartMicrosecondsOffset":@(offsetof(struct proc_bsdinfo, pbi_start_tvusec)),
                      @"shortBytes":@(sizeof(struct proc_bsdshortinfo)),@"taskAllBytes":@(sizeof(struct proc_taskallinfo)),
                      @"bsdFlavor":@(PROC_PIDTBSDINFO),@"shortFlavor":@(PROC_PIDT_SHORTBSDINFO),@"taskAllFlavor":@(PROC_PIDTASKALLINFO)},
            @"candidateMeaning":@"regular_or_accessory_or_recognized_system_ui_before_protected_filter", @"counts":counts, @"failureRowsDropped":@(dropped), @"workspaceFailures":workspaceRows,
            @"censusCandidateFailures":eligibleRows, @"censusOtherFailures":otherRows };
        NSError *error = nil; NSData *encoded = [NSJSONSerialization dataWithJSONObject:result options:NSJSONWritingSortedKeys error:&error];
        if (!encoded) { fputs("{\"outcome\":\"incomplete\",\"reason\":\"json_encoding_failed\"}\n", stdout); return 1; }
        fwrite(encoded.bytes, 1, encoded.length, stdout); fputc('\n', stdout);
        return complete ? 0 : 1;
    }
}
