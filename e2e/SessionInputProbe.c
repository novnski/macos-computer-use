// VM-only E2E diagnostic. Public session tap: inspect type/PID/timestamps and return the event.
#include <ApplicationServices/ApplicationServices.h>
#include <CoreFoundation/CoreFoundation.h>
#include <inttypes.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/sysctl.h>
#include <time.h>
#include <unistd.h>

#define MAX_EVENTS 512
#define MAX_TAPS 1024
static const CGEventType types[] = {1,2,3,4,5,6,7,10,11,12,22,23,24,25,26,27};
#define TYPE_COUNT (sizeof(types) / sizeof(types[0]))

typedef struct { uint64_t at; uint32_t all, per[TYPE_COUNT]; } Counters;
typedef struct { uint32_t type; int64_t source; uint64_t event_at, seen_at; } Event;
typedef struct { Event rows[MAX_EVENTS]; unsigned count, dropped, disabled; } Trace;

static uint64_t monotonic_ns(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (uint64_t)ts.tv_sec * UINT64_C(1000000000) + (uint64_t)ts.tv_nsec;
}
static Counters sample(void) {
    Counters c = {0};
    c.at = monotonic_ns();
    c.all = CGEventSourceCounterForEventType(kCGEventSourceStateHIDSystemState, kCGAnyInputEventType);
    for (size_t i = 0; i < TYPE_COUNT; i++)
        c.per[i] = CGEventSourceCounterForEventType(kCGEventSourceStateHIDSystemState, types[i]);
    return c;
}
static CGEventRef passthrough(CGEventTapProxy proxy, CGEventType type, CGEventRef event, void *data) {
    (void)proxy;
    Trace *trace = data;
    if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
        trace->disabled++;
        return event;
    }
    if (!event) { trace->disabled++; return event; }
    if (trace->count == MAX_EVENTS) { trace->dropped++; return event; }
    trace->rows[trace->count++] = (Event){
        .type = (uint32_t)type,
        .source = CGEventGetIntegerValueField(event, kCGEventSourceUnixProcessID),
        .event_at = CGEventGetTimestamp(event),
        .seen_at = monotonic_ns(),
    };
    return event;
}
static bool tap_list(CGEventTapInformation list[MAX_TAPS], uint32_t *count) {
    *count = 0;
    return CGGetEventTapList(MAX_TAPS, list, count) == kCGErrorSuccess && *count < MAX_TAPS;
}
static bool prior_id(const CGEventTapInformation *list, uint32_t n, uint32_t id) {
    for (uint32_t i = 0; i < n; i++) if (list[i].eventTapID == id) return true;
    return false;
}
static bool select_new_tap(const CGEventTapInformation *before, uint32_t bn,
                           const CGEventTapInformation *after, uint32_t an,
                           CGEventTapInformation *selected) {
    unsigned found = 0;
    for (uint32_t i = 0; i < an; i++) {
        const CGEventTapInformation *tap = &after[i];
        if (tap->tappingProcess == getpid() && tap->tapPoint == kCGSessionEventTap &&
            tap->options == kCGEventTapOptionDefault && tap->processBeingTapped == 0 &&
            !prior_id(before, bn, tap->eventTapID)) { *selected = *tap; found++; }
    }
    return found == 1;
}
static bool own_tap(const CGEventTapInformation *list, uint32_t count, uint32_t id,
                    CGEventTapInformation *selected) {
    unsigned found = 0;
    for (uint32_t i = 0; i < count; i++)
        if (list[i].eventTapID == id && list[i].tappingProcess == getpid()) {
            *selected = list[i]; found++;
        }
    return found == 1;
}
static void counters(FILE *out, const Counters *c) {
    fprintf(out, "{\"monotonicNs\":\"%" PRIu64 "\",\"all\":%" PRIu32 ",\"types\":{", c->at, c->all);
    for (size_t i = 0; i < TYPE_COUNT; i++)
        fprintf(out, "%s\"%u\":%" PRIu32, i ? "," : "", (unsigned)types[i], c->per[i]);
    fputs("}}", out);
}
static bool status_file(const char *path, bool ready, const char *reason) {
    char tmp[4096];
    if (snprintf(tmp, sizeof(tmp), "%s.tmp", path) >= (int)sizeof(tmp)) return false;
    FILE *f = fopen(tmp, "w"); if (!f) return false;
    fprintf(f, "{\"ready\":%s,\"reason\":\"%s\"}\n", ready ? "true" : "false", reason);
    if (fclose(f) != 0) return false;
    return rename(tmp, path) == 0;
}
static int fail(const char *ready, const char *result, const char *reason) {
    status_file(result, false, reason);
    status_file(ready, false, reason);
    return 1;
}
int main(int argc, char **argv) {
    if (argc != 7) return 2;
    const char *ready = argv[1], *stop = argv[2], *result = argv[3];
    char *end = NULL;
    long worker = strtol(argv[4], &end, 10); if (*end || worker <= 0) return fail(ready, result, "invalid_worker_pid");
    long target = strtol(argv[5], &end, 10); if (*end || target <= 0) return fail(ready, result, "invalid_target_pid");
    long previous = strtol(argv[6], &end, 10); if (*end || previous <= 0) return fail(ready, result, "invalid_previous_pid");
    int hypervisor = 0; size_t length = sizeof(hypervisor);
    const char *vm = getenv("MACOS_COMPUTER_USE_E2E_VM");
    if (!vm || strcmp(vm, "1") || sysctlbyname("kern.hv_vmm_present", &hypervisor, &length, NULL, 0) || hypervisor != 1)
        return fail(ready, result, "not_verified_vm");
    if (!AXIsProcessTrusted()) return fail(ready, result, "accessibility_not_granted");
    CGEventMask mask = 0;
    for (size_t i = 0; i < TYPE_COUNT; i++) mask |= CGEventMaskBit(types[i]);
    CGEventTapInformation before[MAX_TAPS], after[MAX_TAPS], selected = {0}, final = {0};
    uint32_t bn = 0, an = 0;
    if (!tap_list(before, &bn)) return fail(ready, result, "tap_list_unavailable_before");
    Trace trace = {0};
    CFMachPortRef tap = CGEventTapCreate(kCGSessionEventTap, kCGHeadInsertEventTap,
                                         kCGEventTapOptionDefault, mask, passthrough, &trace);
    if (!tap) return fail(ready, result, "tap_create_failed");
    CFRunLoopSourceRef source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0);
    if (!source) { CFRelease(tap); return fail(ready, result, "runloop_source_failed"); }
    CFRunLoopAddSource(CFRunLoopGetCurrent(), source, kCFRunLoopDefaultMode);
    CGEventTapEnable(tap, true);
    bool listed_initially = tap_list(after, &an);
    bool identified = listed_initially && select_new_tap(before, bn, after, an, &selected);
    bool initial_enabled = CGEventTapIsEnabled(tap), initial_port = CFMachPortIsValid(tap);
    if (!identified || (selected.eventsOfInterest & mask) != mask || !selected.enabled ||
        !initial_enabled || !initial_port) {
        FILE *f = fopen(result, "w");
        if (f) {
            fprintf(f, "{\"ready\":false,\"reason\":\"tap_mask_or_health_unverified\",\"requestedMask\":\"0x%016" PRIx64 "\",\"initialMask\":\"0x%016" PRIx64 "\",\"listedInitially\":%s,\"identified\":%s,\"enabledInitially\":%s,\"portValidInitially\":%s}\n", (uint64_t)mask, (uint64_t)selected.eventsOfInterest, listed_initially ? "true" : "false", identified ? "true" : "false", initial_enabled ? "true" : "false", initial_port ? "true" : "false");
            fclose(f);
        }
        CFRunLoopRemoveSource(CFRunLoopGetCurrent(), source, kCFRunLoopDefaultMode);
        CFMachPortInvalidate(tap); CFRelease(source); CFRelease(tap);
        status_file(ready, false, "tap_mask_or_health_unverified");
        return 1;
    }
    Counters start = sample();
    if (!status_file(ready, true, "ready")) {
        CFRunLoopRemoveSource(CFRunLoopGetCurrent(), source, kCFRunLoopDefaultMode);
        CFMachPortInvalidate(tap); CFRelease(source); CFRelease(tap);
        return fail(ready, result, "ready_write_failed");
    }
    uint64_t deadline = monotonic_ns() + UINT64_C(35000000000);
    while (access(stop, F_OK) != 0 && monotonic_ns() < deadline)
        CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.05, true);
    bool stopped = access(stop, F_OK) == 0;
    // Passive bounded drain records late callbacks; it is not a delivery fence.
    uint64_t drain = monotonic_ns() + UINT64_C(200000000);
    while (stopped && monotonic_ns() < drain)
        CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.02, true);
    Counters finish = sample();
    bool listed = tap_list(after, &an) && own_tap(after, an, selected.eventTapID, &final);
    bool port_valid = CFMachPortIsValid(tap), enabled = CGEventTapIsEnabled(tap);
    bool complete = stopped && listed && (final.eventsOfInterest & mask) == mask && final.enabled &&
                    port_valid && enabled && trace.disabled == 0 && trace.dropped == 0 && start.at && finish.at;
    char tmp[4096];
    if (snprintf(tmp, sizeof(tmp), "%s.tmp", result) >= (int)sizeof(tmp)) return 3;
    FILE *f = fopen(tmp, "w");
    if (!f) return 3;
    fprintf(f, "{\"ready\":true,\"complete\":%s,\"workerPid\":%ld,\"targetFixturePid\":%ld,\"previousFixturePid\":%ld,\"probePid\":%ld,", complete ? "true" : "false", worker, target, previous, (long)getpid());
    fprintf(f, "\"requestedMask\":\"0x%016" PRIx64 "\",\"initialMask\":\"0x%016" PRIx64 "\",\"finalMask\":\"0x%016" PRIx64 "\",\"listedAtEnd\":%s,\"portValidAtEnd\":%s,\"enabledAtEnd\":%s,\"stopObserved\":%s,\"disabled\":%u,\"dropped\":%u,\"drainMs\":200,\"deliveryFence\":false,\"before\":", (uint64_t)mask, (uint64_t)selected.eventsOfInterest, (uint64_t)(listed ? final.eventsOfInterest : 0), listed ? "true" : "false", port_valid ? "true" : "false", enabled ? "true" : "false", stopped ? "true" : "false", trace.disabled, trace.dropped);
    counters(f, &start); fputs(",\"after\":", f); counters(f, &finish); fputs(",\"events\":[", f);
    for (unsigned i = 0; i < trace.count; i++) {
        Event *e = &trace.rows[i];
        fprintf(f, "%s{\"type\":%" PRIu32 ",\"sourcePid\":%" PRId64 ",\"eventTimestampNs\":\"%" PRIu64 "\",\"callbackMonotonicNs\":\"%" PRIu64 "\"}", i ? "," : "", e->type, e->source, e->event_at, e->seen_at);
    }
    fputs("]}\n", f);
    bool written = fclose(f) == 0 && rename(tmp, result) == 0;
    CFRunLoopRemoveSource(CFRunLoopGetCurrent(), source, kCFRunLoopDefaultMode);
    CFMachPortInvalidate(tap); CFRelease(source); CFRelease(tap);
    return written && complete ? 0 : 1;
}
