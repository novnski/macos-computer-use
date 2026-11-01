// VM-only passive-data diagnostic. The public active session tap always returns its event intact.
#include <ApplicationServices/ApplicationServices.h>
#include <CoreFoundation/CoreFoundation.h>
#include <inttypes.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/sysctl.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#define MAX_EVENTS 512
#define MAX_TICKS 128
#define MAX_TAPS 1024
#define POLL_INTERVAL_NS UINT64_C(10000000)
// 0..28 are from the public SDK CGEventType, NSEventType and IOLLEvent/NX headers;
// 21 is not declared in those headers. Non-CGEventType values are exploratory inputs
// to CGEventSourceCounterForEventType; Apple does not document their counter semantics.
static const uint32_t types[] = {0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,22,23,24,25,26,27,28};
#define TYPE_COUNT (sizeof(types) / sizeof(types[0]))
typedef struct { uint64_t begin, end; uint32_t all_before, all_after, per[TYPE_COUNT]; bool sampled; } Counters;
typedef struct {
    uint32_t type; int64_t source; uint64_t event_time, entry, exit;
    uint32_t all_before, type_before, type_after, all_after; bool has_event, has_type_counter;
    unsigned phase;
} Event;
typedef struct { uint64_t poll_begin, poll_end; uint32_t previous, detected; unsigned phase; Counters sample; } Tick;
typedef struct {
    Event events[MAX_EVENTS]; Tick ticks[MAX_TICKS];
    unsigned count, dropped, tick_count, ticks_dropped, disabled_timeout, disabled_user, null_callbacks;
    unsigned phase; uint32_t last_all; uint64_t last_poll, max_callback_ns; bool health_lost, clock_failed;
    CFMachPortRef tap;
} Trace;

static uint64_t monotonic_ns(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (uint64_t)ts.tv_sec * UINT64_C(1000000000) + (uint64_t)ts.tv_nsec;
}
static uint32_t hid(uint32_t type) {
    return CGEventSourceCounterForEventType(kCGEventSourceStateHIDSystemState, (CGEventType)type);
}
static bool counter_type(uint32_t type) {
    for (size_t i = 0; i < TYPE_COUNT; i++) if (types[i] == type) return true;
    return false;
}
static Counters sample(void) {
    Counters result = {0}; result.sampled = true;
    result.begin = monotonic_ns(); result.all_before = hid((uint32_t)kCGAnyInputEventType);
    for (size_t i = 0; i < TYPE_COUNT; i++) result.per[i] = hid(types[i]);
    result.all_after = hid((uint32_t)kCGAnyInputEventType); result.end = monotonic_ns();
    return result;
}
static CGEventRef passthrough(CGEventTapProxy proxy, CGEventType type, CGEventRef event, void *data) {
    (void)proxy; Trace *trace = data;
    uint64_t entry = monotonic_ns();
    if (!entry) trace->clock_failed = true;
    if (type == kCGEventTapDisabledByTimeout) trace->disabled_timeout++;
    else if (type == kCGEventTapDisabledByUserInput) trace->disabled_user++;
    else if (!event) trace->null_callbacks++;
    if (trace->count == MAX_EVENTS) { trace->dropped++; return event; }
    Event *row = &trace->events[trace->count++];
    row->type = (uint32_t)type; row->entry = entry; row->phase = trace->phase;
    row->all_before = hid((uint32_t)kCGAnyInputEventType);
    if (event && type != kCGEventTapDisabledByTimeout && type != kCGEventTapDisabledByUserInput) {
        row->has_event = true;
        if (counter_type((uint32_t)type)) {
            row->has_type_counter = true; row->type_before = hid((uint32_t)type);
        }
        row->source = CGEventGetIntegerValueField(event, kCGEventSourceUnixProcessID);
        row->event_time = CGEventGetTimestamp(event);
        if (row->has_type_counter) row->type_after = hid((uint32_t)type);
    }
    row->all_after = hid((uint32_t)kCGAnyInputEventType); row->exit = monotonic_ns();
    if (!row->exit || row->exit < row->entry) trace->clock_failed = true;
    else if (row->exit - row->entry > trace->max_callback_ns) trace->max_callback_ns = row->exit - row->entry;
    return event;
}
static void poll_counters(Trace *trace) {
    uint64_t now = monotonic_ns();
    if (!now || now < trace->last_poll) { trace->clock_failed = true; return; }
    if (now - trace->last_poll < POLL_INTERVAL_NS) return;
    trace->last_poll = now;
    if (!CFMachPortIsValid(trace->tap) || !CGEventTapIsEnabled(trace->tap)) trace->health_lost = true;
    uint32_t current = hid((uint32_t)kCGAnyInputEventType);
    uint64_t poll_end = monotonic_ns();
    if (!poll_end || poll_end < now) trace->clock_failed = true;
    if (current == trace->last_all) return;
    if (trace->tick_count == MAX_TICKS) { trace->ticks_dropped++; trace->last_all = current; return; }
    Tick *tick = &trace->ticks[trace->tick_count++];
    tick->poll_begin = now; tick->poll_end = poll_end; tick->previous = trace->last_all; tick->detected = current; tick->phase = trace->phase;
    tick->sample = sample();
    if (!tick->sample.begin || tick->sample.end < tick->sample.begin) trace->clock_failed = true;
    trace->last_all = tick->sample.all_after;
}
static bool tap_list(CGEventTapInformation list[MAX_TAPS], uint32_t *count) {
    *count = 0;
    return CGGetEventTapList(MAX_TAPS, list, count) == kCGErrorSuccess && *count < MAX_TAPS;
}
static bool prior_id(const CGEventTapInformation *list, uint32_t n, uint32_t id) {
    for (uint32_t i = 0; i < n; i++) if (list[i].eventTapID == id) return true;
    return false;
}
static bool select_new(const CGEventTapInformation *before, uint32_t bn,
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
        if (list[i].eventTapID == id && list[i].tappingProcess == getpid() &&
            list[i].tapPoint == kCGSessionEventTap && list[i].options == kCGEventTapOptionDefault &&
            list[i].processBeingTapped == 0) { *selected = list[i]; found++; }
    return found == 1;
}
static bool status_file(const char *path, bool ready, const char *reason, uint64_t effective, bool identified) {
    char temporary[4096];
    if (snprintf(temporary, sizeof(temporary), "%s.tmp", path) >= (int)sizeof(temporary)) return false;
    FILE *out = fopen(temporary, "w"); if (!out) return false;
    fprintf(out, "{\"ready\":%s,\"reason\":\"%s\",\"effectiveMask\":\"0x%016" PRIx64 "\",\"identified\":%s}\n",
            ready ? "true" : "false", reason, effective, identified ? "true" : "false");
    if (fclose(out) != 0) return false;
    return rename(temporary, path) == 0;
}
static int fail(const char *ready, const char *result, const char *reason, uint64_t effective, bool identified) {
    status_file(result, false, reason, effective, identified);
    status_file(ready, false, reason, effective, identified);
    return 1;
}
#include "AllEventSessionProbeOutput.h"

static void counters(FILE *out, const Counters *value) {
    if (!value->sampled) { fputs("null", out); return; }
    fputs("{\"beginNs\":", out); optional_ns(out, value->begin);
    fputs(",\"endNs\":", out); optional_ns(out, value->end);
    fprintf(out, ",\"allBefore\":%" PRIu32 ",\"allAfter\":%" PRIu32 ",\"types\":{", value->all_before, value->all_after);
    for (size_t i = 0; i < TYPE_COUNT; i++) fprintf(out, "%s\"%" PRIu32 "\":%" PRIu32, i ? "," : "", types[i], value->per[i]);
    fputs("}}", out);
}
int main(int argc, char **argv) {
    if (argc != 9) return 2;
    const char *ready = argv[1], *arm = argv[2], *armed = argv[3], *stop = argv[4], *result = argv[5];
    int hypervisor = 0; size_t length = sizeof(hypervisor); const char *vm = getenv("MACOS_COMPUTER_USE_E2E_VM");
    // Refuse outside the guest before any file write, trust query, tap or input interaction.
    if (!vm || strcmp(vm, "1") || sysctlbyname("kern.hv_vmm_present", &hypervisor, &length, NULL, 0) || hypervisor != 1)
        return 2;
    umask(0077);
    char *end = NULL;
    long worker = strtol(argv[6], &end, 10); if (*end || worker <= 0) return fail(ready, result, "invalid_worker_pid", 0, false);
    long target = strtol(argv[7], &end, 10); if (*end || target <= 0) return fail(ready, result, "invalid_target_pid", 0, false);
    long previous = strtol(argv[8], &end, 10); if (*end || previous <= 0) return fail(ready, result, "invalid_previous_pid", 0, false);
    if (!AXIsProcessTrusted()) return fail(ready, result, "accessibility_not_granted", 0, false);
    const CGEventMask requested = kCGEventMaskForAllEvents;
    CGEventTapInformation before[MAX_TAPS], after[MAX_TAPS], selected = {0}, at_arm = {0}, at_stop = {0}, final = {0};
    uint32_t before_count = 0, after_count = 0;
    if (!tap_list(before, &before_count)) return fail(ready, result, "tap_list_unavailable_before", 0, false);
    Trace trace = {0};
    CFMachPortRef tap = CGEventTapCreate(kCGSessionEventTap, kCGHeadInsertEventTap,
                                         kCGEventTapOptionDefault, requested, passthrough, &trace);
    if (!tap) return fail(ready, result, "tap_create_failed", 0, false);
    trace.tap = tap;
    CFRunLoopSourceRef source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0);
    if (!source) { CFRelease(tap); return fail(ready, result, "runloop_source_failed", 0, false); }
    CFRunLoopAddSource(CFRunLoopGetCurrent(), source, kCFRunLoopDefaultMode);
    CGEventTapEnable(tap, true);
    bool listed_initially = tap_list(after, &after_count);
    bool identified = listed_initially && select_new(before, before_count, after, after_count, &selected);
    bool initial_enabled = CGEventTapIsEnabled(tap), initial_port = CFMachPortIsValid(tap);
    if (!identified || !selected.enabled || !initial_enabled || !initial_port) {
        bool detail_written = mask_failure_file(result, listed_initially, identified, selected.enabled,
                                                initial_enabled, initial_port, (uint64_t)selected.eventsOfInterest);
        CFRunLoopRemoveSource(CFRunLoopGetCurrent(), source, kCFRunLoopDefaultMode);
        CFMachPortInvalidate(tap); CFRelease(source); CFRelease(tap);
        if (!detail_written) status_file(result, false, "tap_failure_readback_write_failed", 0, false);
        status_file(ready, false, "tap_identity_or_health_unverified", (uint64_t)selected.eventsOfInterest, identified);
        return 1;
    }
    Counters ready_sample = sample();
    if (!ready_sample.begin || ready_sample.end < ready_sample.begin || !status_file(ready, true, "ready", (uint64_t)selected.eventsOfInterest, true)) {
        CFRunLoopRemoveSource(CFRunLoopGetCurrent(), source, kCFRunLoopDefaultMode);
        CFMachPortInvalidate(tap); CFRelease(source); CFRelease(tap);
        return fail(ready, result, "ready_or_clock_failed", (uint64_t)selected.eventsOfInterest, true);
    }
    uint64_t deadline = monotonic_ns() + UINT64_C(35000000000);
    while (access(arm, F_OK) != 0 && monotonic_ns() < deadline)
        CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.01, true);
    bool arm_seen = access(arm, F_OK) == 0;
    uint64_t arm_seen_ns = arm_seen ? monotonic_ns() : 0, arm_ack_ns = 0, stop_seen_ns = 0;
    Counters start = {0}, finish = {0}, final_sample = {0};
    bool arm_ack = false, stopped = false, listed_arm = false, listed_stop = false;
    bool arm_enabled = false, arm_port = false, stop_enabled = false, stop_port = false;
    if (arm_seen) {
        listed_arm = tap_list(after, &after_count) && own_tap(after, after_count, selected.eventTapID, &at_arm);
        arm_enabled = CGEventTapIsEnabled(tap); arm_port = CFMachPortIsValid(tap);
        if (listed_arm && at_arm.enabled && arm_enabled && arm_port) {
            start = sample(); trace.phase = 1; trace.last_all = start.all_after; trace.last_poll = monotonic_ns();
            if (!trace.last_poll) trace.clock_failed = true;
            arm_ack = !trace.clock_failed && start.begin && start.end >= start.begin && status_file(armed, true, "armed", (uint64_t)at_arm.eventsOfInterest, true);
        }
        if (arm_ack) { arm_ack_ns = monotonic_ns();
            if (!arm_ack_ns) trace.clock_failed = true;
            while (access(stop, F_OK) != 0 && monotonic_ns() < deadline) {
                CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.005, true);
                poll_counters(&trace);
            }
            stopped = access(stop, F_OK) == 0;
            stop_seen_ns = stopped ? monotonic_ns() : 0;
            if (stopped && !stop_seen_ns) trace.clock_failed = true;
            listed_stop = tap_list(after, &after_count) && own_tap(after, after_count, selected.eventTapID, &at_stop);
            stop_enabled = CGEventTapIsEnabled(tap); stop_port = CFMachPortIsValid(tap);
            finish = sample(); trace.phase = 2;
            uint64_t drain = monotonic_ns() + UINT64_C(200000000);
            while (stopped && monotonic_ns() < drain) {
                CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.005, true);
                poll_counters(&trace);
            }
            final_sample = sample();
        }
    }
    bool listed_final = tap_list(after, &after_count) && own_tap(after, after_count, selected.eventTapID, &final);
    bool port_valid = CFMachPortIsValid(tap), enabled = CGEventTapIsEnabled(tap);
    bool stable = listed_arm && listed_stop && listed_final &&
        at_arm.eventsOfInterest == selected.eventsOfInterest && at_stop.eventsOfInterest == selected.eventsOfInterest &&
        final.eventsOfInterest == selected.eventsOfInterest;
    bool healthy = arm_ack && stopped && stable && at_arm.enabled && arm_enabled && arm_port &&
        at_stop.enabled && stop_enabled && stop_port && final.enabled && port_valid && enabled && !trace.health_lost &&
        !trace.disabled_timeout && !trace.disabled_user && !trace.null_callbacks && !trace.dropped && !trace.ticks_dropped &&
        !trace.clock_failed && arm_seen_ns && arm_ack_ns && stop_seen_ns &&
        start.begin && start.end >= start.begin && finish.begin && finish.end >= finish.begin &&
        final_sample.begin && final_sample.end >= final_sample.begin;
    bool all_granted = stable && selected.eventsOfInterest == requested;
    bool complete = healthy && all_granted;
    // Release the active filter before serializing the bounded receipt.
    CFRunLoopRemoveSource(CFRunLoopGetCurrent(), source, kCFRunLoopDefaultMode);
    CFMachPortInvalidate(tap); CFRelease(source); CFRelease(tap);
    char temporary[4096];
    if (snprintf(temporary, sizeof(temporary), "%s.tmp", result) >= (int)sizeof(temporary)) return 3;
    FILE *out = fopen(temporary, "w"); if (!out) return 3;
    fprintf(out, "{\"ready\":true,\"complete\":%s,\"healthy\":%s,\"allMaskGranted\":%s,\"workerPid\":%ld,\"targetFixturePid\":%ld,\"previousFixturePid\":%ld,\"probePid\":%ld,",
            complete ? "true" : "false", healthy ? "true" : "false", all_granted ? "true" : "false", worker, target, previous, (long)getpid());
    fprintf(out, "\"requestedMask\":\"0x%016" PRIx64 "\",\"maskReadbacks\":{", (uint64_t)requested);
    mask_object(out, "initial", true, identified, &selected, initial_enabled, initial_port); fputc(',', out);
    mask_object(out, "arm", arm_seen, listed_arm, &at_arm, arm_enabled, arm_port); fputc(',', out);
    mask_object(out, "stop", arm_ack, listed_stop, &at_stop, stop_enabled, stop_port); fputc(',', out);
    mask_object(out, "final", true, listed_final, &final, enabled, port_valid);
    fprintf(out, "},\"identified\":%s,\"maskStable\":%s,\"healthLostDuringPoll\":%s,\"clockFailed\":%s,",
            identified ? "true" : "false", stable ? "true" : "false", trace.health_lost ? "true" : "false", trace.clock_failed ? "true" : "false");
    fprintf(out, "\"armSeen\":%s,\"armAcknowledged\":%s,\"stopObserved\":%s,\"armSeenNs\":",
            arm_seen ? "true" : "false", arm_ack ? "true" : "false", stopped ? "true" : "false");
    optional_ns(out, arm_seen_ns); fputs(",\"armAckWrittenNs\":", out); optional_ns(out, arm_ack_ns);
    fputs(",\"stopSeenNs\":", out); optional_ns(out, stop_seen_ns);
    fputs(",\"maxCallbackNs\":", out); optional_ns(out, trace.max_callback_ns);
    fprintf(out, ",\"disabledTimeout\":%u,\"disabledUser\":%u,\"nullCallbacks\":%u,\"droppedEvents\":%u,\"droppedTicks\":%u,\"drainMs\":200,\"deliveryFence\":false,\"clock\":\"CLOCK_MONOTONIC\",",
            trace.disabled_timeout, trace.disabled_user, trace.null_callbacks, trace.dropped, trace.ticks_dropped);
    fputs("\"phaseMeaning\":{\"0\":\"before_arm\",\"1\":\"armed_until_stop_observed\",\"2\":\"after_stop_drain\"},\"pollIntervalMs\":10,\"counterScope\":\"0-20 and 22-28; other callback types have null type counters\",\"counterSemantics\":\"raw HID; values not in CGEventType are exploratory; samples are non-atomic\",\"exploratoryTypes\":[8,9,13,14,15,16,17,18,19,20,28],\"readySample\":", out);
    counters(out, &ready_sample); fputs(",\"startSample\":", out); counters(out, &start);
    fputs(",\"endSample\":", out); counters(out, &finish); fputs(",\"finalSample\":", out); counters(out, &final_sample);
    fputs(",\"ticks\":[", out);
    for (unsigned i = 0; i < trace.tick_count; i++) {
        Tick *tick = &trace.ticks[i];
        fprintf(out, "%s{\"pollBeginNs\":", i ? "," : ""); optional_ns(out, tick->poll_begin);
        fputs(",\"pollEndNs\":", out); optional_ns(out, tick->poll_end);
        fprintf(out, ",\"previousAll\":%" PRIu32 ",\"detectedAll\":%" PRIu32 ",\"phase\":%u,\"sample\":", tick->previous, tick->detected, tick->phase);
        counters(out, &tick->sample); fputc('}', out);
    }
    fputs("],\"events\":[", out);
    for (unsigned i = 0; i < trace.count; i++) {
        Event *event = &trace.events[i];
        fprintf(out, "%s{\"type\":%" PRIu32 ",\"phase\":%u,\"entryNs\":", i ? "," : "", event->type, event->phase);
        optional_ns(out, event->entry); fputs(",\"exitNs\":", out); optional_ns(out, event->exit);
        fprintf(out, ",\"allBefore\":%" PRIu32 ",\"allAfter\":%" PRIu32 ",\"sourcePid\":", event->all_before, event->all_after);
        if (event->has_event) fprintf(out, "%" PRId64 ",\"eventTimestampNs\":\"%" PRIu64 "\"", event->source, event->event_time);
        else fputs("null,\"eventTimestampNs\":null", out);
        fputs(",\"typeBefore\":", out);
        if (event->has_type_counter) fprintf(out, "%" PRIu32, event->type_before); else fputs("null", out);
        fputs(",\"typeAfter\":", out);
        if (event->has_type_counter) fprintf(out, "%" PRIu32, event->type_after); else fputs("null", out);
        fputc('}', out);
    }
    fputs("]}\n", out);
    bool written = fclose(out) == 0 && rename(temporary, result) == 0;
    return written && healthy ? 0 : 1;
}
