#include <sys/types.h>
#include <sys/sysctl.h>
#include <errno.h>
#include <stdint.h>
#include <stdlib.h>

// Darwin's SDK owns the kinfo_proc layout. Deliver ancestry and birth time
// from the same kernel table, including intermediate processes that exit later.
int mcu_process_snapshot(void *context,
                         void (*visit)(void *, pid_t, pid_t, uint64_t, uint64_t)) {
    int mib[] = {CTL_KERN, KERN_PROC, KERN_PROC_ALL, 0};
    for (int attempt = 0; attempt < 4; ++attempt) {
        size_t size = 0;
        if (sysctl(mib, 4, NULL, &size, NULL, 0) < 0)
            return errno;
        // Allow for new processes between the size query and the table read.
        size += 64 * sizeof(struct kinfo_proc);
        struct kinfo_proc *table = malloc(size);
        if (!table)
            return ENOMEM;
        if (sysctl(mib, 4, table, &size, NULL, 0) == 0) {
            for (size_t n = 0; n < size / sizeof(*table); ++n) {
                const struct kinfo_proc *p = &table[n];
                visit(context, p->kp_proc.p_pid, p->kp_eproc.e_ppid,
                      p->kp_proc.p_starttime.tv_sec, p->kp_proc.p_starttime.tv_usec);
            }
            free(table);
            return 0;
        }
        int error = errno;
        free(table);
        if (error != ENOMEM)
            return error;
    }
    return ENOMEM;
}
