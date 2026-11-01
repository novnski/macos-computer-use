#ifndef MCU_ALL_EVENT_SESSION_PROBE_OUTPUT_H
#define MCU_ALL_EVENT_SESSION_PROBE_OUTPUT_H

static bool mask_failure_file(const char *path, bool listed, bool identified,
                              bool list_enabled, bool enabled, bool port_valid, uint64_t effective) {
    char temporary[4096];
    if (snprintf(temporary, sizeof(temporary), "%s.tmp", path) >= (int)sizeof(temporary)) return false;
    FILE *out = fopen(temporary, "w"); if (!out) return false;
    fprintf(out, "{\"ready\":false,\"reason\":\"tap_identity_or_health_unverified\",\"requestedMask\":\"0xffffffffffffffff\",\"listedInitially\":%s,\"identified\":%s,\"tapListEnabled\":",
            listed ? "true" : "false", identified ? "true" : "false");
    if (identified) fprintf(out, "%s,\"initialMask\":\"0x%016" PRIx64 "\",\"initialMissingMask\":\"0x%016" PRIx64 "\"", list_enabled ? "true" : "false", effective, ~effective);
    else fputs("null,\"initialMask\":null,\"initialMissingMask\":null", out);
    fprintf(out, ",\"initialEnabled\":%s,\"initialPortValid\":%s}\n", enabled ? "true" : "false", port_valid ? "true" : "false");
    if (fclose(out) != 0) return false;
    return rename(temporary, path) == 0;
}
static void mask_object(FILE *out, const char *name, bool sampled, bool listed, const CGEventTapInformation *info,
                        bool enabled, bool port_valid) {
    fprintf(out, "\"%s\":{\"listed\":%s,\"mask\":", name, listed ? "true" : "false");
    if (listed) fprintf(out, "\"0x%016" PRIx64 "\",\"missingMask\":\"0x%016" PRIx64 "\",\"listEnabled\":%s",
                        (uint64_t)info->eventsOfInterest, ~(uint64_t)info->eventsOfInterest, info->enabled ? "true" : "false");
    else fputs("null,\"missingMask\":null,\"listEnabled\":null", out);
    fprintf(out, ",\"portEnabled\":%s,\"portValid\":%s}",
            sampled ? (enabled ? "true" : "false") : "null", sampled ? (port_valid ? "true" : "false") : "null");
}
static void optional_ns(FILE *out, uint64_t value) {
    if (value) fprintf(out, "\"%" PRIu64 "\"", value); else fputs("null", out);
}
#endif
