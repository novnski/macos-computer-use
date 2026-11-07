// VM-only independent public SDK ABI, flock and suspended-exec fixture. No product hooks.
#define _DARWIN_C_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <mach-o/loader.h>
#include <mach/machine.h>
#include <signal.h>
#include <spawn.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/proc_info.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static void require(int ok, const char *message) {
    if (!ok) { fprintf(stderr, "%s (errno %d)\n", message, errno); exit(1); }
}
static void vm_only(void) {
    int present = 0;
    size_t bytes = sizeof(present);
    const char *guard = getenv("MACOS_COMPUTER_USE_E2E_VM");
    require(guard && !strcmp(guard, "1") &&
            sysctlbyname("kern.hv_vmm_present", &present, &bytes, NULL, 0) == 0 &&
            present == 1, "startup admission fixture is VM only");
}
static void layout(void) {
    const struct mach_header *header = _dyld_get_image_header(0);
    require(header != NULL, "loaded main image missing");
    uint64_t address = (uint64_t)(uintptr_t)header;
    require(header->magic == MH_MAGIC_64, "unsupported loaded Mach-O main header");
    size_t header_bytes = sizeof(struct mach_header_64);
    struct proc_regionwithpathinfo info = {0};
    int count = proc_pidinfo(getpid(), PROC_PIDREGIONPATHINFO, address, &info, sizeof(info));
    require(count == (int)sizeof(info), "public SDK region result size differs");
    require(address >= info.prp_prinfo.pri_address &&
            info.prp_prinfo.pri_size >= header_bytes &&
            address - info.prp_prinfo.pri_address <= info.prp_prinfo.pri_size - header_bytes,
            "queried region does not contain loaded image header");
    char path[PROC_PIDPATHINFO_MAXSIZE] = {0};
    require(proc_pidpath(getpid(), path, sizeof(path)) > 0, "loaded process path missing");
    int fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    struct stat pinned;
    require(fd >= 0 && fstat(fd, &pinned) == 0, "cannot pin helper executable");
    require((uint32_t)pinned.st_dev == info.prp_vip.vip_vi.vi_stat.vst_dev &&
            pinned.st_ino == info.prp_vip.vip_vi.vi_stat.vst_ino,
            "mapped vnode does not match opened executable");
    printf("{\"kernelReplyBytes\":%d,\"expectedStructBytes\":%zu,"
           "\"regionInfoBytes\":%zu,\"vnodeInfoBytes\":%zu,\"vnodeInfoPathBytes\":%zu,"
           "\"vnodeStatBytes\":%zu,\"vnodeOffset\":%zu,\"vnodePathOffset\":%zu,"
           "\"regionContainsHeader\":true,\"loadedHeaderBytes\":%zu,\"mappedDevice\":%u,\"mappedInode\":%llu,"
           "\"pinnedDevice\":%u,\"pinnedInode\":%llu}\n",
           count, sizeof(info), sizeof(struct proc_regioninfo), sizeof(struct vnode_info),
           sizeof(struct vnode_info_path), sizeof(struct vinfo_stat),
           offsetof(struct proc_regionwithpathinfo, prp_vip),
           offsetof(struct vnode_info_path, vip_path),
           header_bytes,
           info.prp_vip.vip_vi.vi_stat.vst_dev,
           (unsigned long long)info.prp_vip.vip_vi.vi_stat.vst_ino,
           (uint32_t)pinned.st_dev, (unsigned long long)pinned.st_ino);
    close(fd);
}
static void lock_file(const char *path, int hold) {
    int fd = open(path, O_RDWR | O_NOFOLLOW | O_CLOEXEC | (hold ? O_CREAT : 0), 0600);
    struct stat opened, current;
    require(fd >= 0 && fstat(fd, &opened) == 0 && lstat(path, &current) == 0,
            "cannot open permanent lock");
    require(S_ISREG(opened.st_mode) && opened.st_uid == geteuid() &&
            (opened.st_mode & 07777) == 0600 && opened.st_nlink == 1 &&
            opened.st_dev == current.st_dev && opened.st_ino == current.st_ino,
            "unsafe permanent lock");
    int result = flock(fd, LOCK_EX | LOCK_NB);
    if (!hold) {
        require(result == 0 || errno == EWOULDBLOCK || errno == EAGAIN, "unexpected lock probe error");
        printf("{\"acquired\":%s,\"inode\":%llu}\n", result == 0 ? "true" : "false",
               (unsigned long long)opened.st_ino);
        close(fd);
        return;
    }
    require(result == 0, "cannot acquire exclusive fixture lock");
    printf("{\"phase\":\"locked\",\"pid\":%d,\"device\":%u,\"inode\":%llu,"
           "\"uid\":%u,\"mode\":%u,\"links\":%u}\n", getpid(),
           (uint32_t)opened.st_dev, (unsigned long long)opened.st_ino,
           opened.st_uid, (unsigned)(opened.st_mode & 07777), (unsigned)opened.st_nlink);
    fflush(stdout);
    char command[32];
    require(fgets(command, sizeof(command), stdin) && !strcmp(command, "release\n"),
            "lock release command missing");
    require(flock(fd, LOCK_UN) == 0, "cannot release own fixture lock");
    close(fd);
    require(lstat(path, &current) == 0 && current.st_ino == opened.st_ino &&
            current.st_dev == opened.st_dev && current.st_nlink == 1,
            "permanent lock replaced or unlinked");
    puts("{\"phase\":\"released\",\"permanentLockPreserved\":true}");
}
static void lock_descriptor(const char *pid_text, const char *path) {
    char *end = NULL;
    long parsed = strtol(pid_text, &end, 10);
    require(end && !*end && parsed > 0 && parsed <= INT_MAX, "invalid owned pid");
    struct stat target;
    require(lstat(path, &target) == 0 && S_ISREG(target.st_mode), "target lock missing");
    int bytes = proc_pidinfo((int)parsed, PROC_PIDLISTFDS, 0, NULL, 0);
    require(bytes > 0 && bytes <= 1024 * 1024, "cannot bound child descriptor inventory");
    struct proc_fdinfo *fds = calloc(1, (size_t)bytes);
    require(fds != NULL, "cannot allocate child descriptor inventory");
    int received = proc_pidinfo((int)parsed, PROC_PIDLISTFDS, 0, fds, bytes);
    require(received > 0 && received <= bytes && received % sizeof(*fds) == 0,
            "cannot read exact child descriptor inventory");
    int found = 0;
    for (size_t i = 0; i < (size_t)received / sizeof(*fds); i++) {
        if (fds[i].proc_fdtype != PROX_FDTYPE_VNODE) continue;
        struct vnode_fdinfowithpath vnode = {0};
        int got = proc_pidfdinfo((int)parsed, fds[i].proc_fd, PROC_PIDFDVNODEPATHINFO,
                                &vnode, sizeof(vnode));
        if (got == (int)sizeof(vnode) &&
            vnode.pvip.vip_vi.vi_stat.vst_ino == target.st_ino &&
            vnode.pvip.vip_vi.vi_stat.vst_dev == (uint32_t)target.st_dev) { found = 1; break; }
    }
    free(fds);
    printf("{\"found\":%s,\"pid\":%ld,\"device\":%u,\"inode\":%llu}\n",
           found ? "true" : "false", parsed, (uint32_t)target.st_dev,
           (unsigned long long)target.st_ino);
}
static void suspended(int argc, char **argv) {
    require(argc >= 6, "suspend requires executable stdout stderr architecture and optional args");
    posix_spawnattr_t attr;
    posix_spawn_file_actions_t actions;
    require(posix_spawnattr_init(&attr) == 0 && posix_spawn_file_actions_init(&actions) == 0,
            "cannot initialize suspended spawn");
    require(posix_spawnattr_setflags(&attr, POSIX_SPAWN_START_SUSPENDED | POSIX_SPAWN_SETPGROUP) == 0 &&
            posix_spawnattr_setpgroup(&attr, 0) == 0, "cannot set owned suspended spawn flags");
    if (!strcmp(argv[5], "x86_64")) {
        cpu_type_t cpu = CPU_TYPE_X86_64;
        size_t selected = 0;
        require(posix_spawnattr_setbinpref_np(&attr, 1, &cpu, &selected) == 0 && selected == 1,
                "cannot select x86_64 image");
    } else require(!strcmp(argv[5], "native"), "unknown spawn architecture");
    require(posix_spawn_file_actions_addopen(&actions, STDIN_FILENO, "/dev/null", O_RDONLY, 0) == 0 &&
            posix_spawn_file_actions_addopen(&actions, STDOUT_FILENO, argv[3], O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0600) == 0 &&
            posix_spawn_file_actions_addopen(&actions, STDERR_FILENO, argv[4], O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0600) == 0,
            "cannot capture owned process output");
    char **child_argv = calloc((size_t)argc - 4, sizeof(char *));
    require(child_argv != NULL, "cannot allocate child args");
    child_argv[0] = argv[2];
    for (int i = 6; i < argc; i++) child_argv[i - 5] = argv[i];
    pid_t child = 0;
    int result = posix_spawn(&child, argv[2], &actions, &attr, child_argv, environ);
    free(child_argv);
    posix_spawn_file_actions_destroy(&actions);
    posix_spawnattr_destroy(&attr);
    errno = result;
    require(result == 0 && child > 0, "cannot spawn suspended owned app");
    printf("{\"phase\":\"spawned\",\"pid\":%d,\"suspended\":true}\n", child);
    fflush(stdout);
    char command[32];
    // On a disconnected harness, resume our own child so it cannot remain suspended forever.
    (void)fgets(command, sizeof(command), stdin);
    require(kill(child, SIGCONT) == 0, "cannot resume own suspended app");
    puts("{\"phase\":\"resumed\"}");
    fflush(stdout);
    int status = 0;
    while (waitpid(child, &status, 0) < 0) require(errno == EINTR, "cannot reap owned app");
    printf("{\"phase\":\"exited\",\"exitCode\":%d,\"signal\":%d}\n",
           WIFEXITED(status) ? WEXITSTATUS(status) : -1,
           WIFSIGNALED(status) ? WTERMSIG(status) : 0);
}
int main(int argc, char **argv) {
    vm_only();
    require(argc >= 2, "fixture command missing");
    if (!strcmp(argv[1], "layout")) layout();
    else if (!strcmp(argv[1], "hold")) { require(argc == 3, "lock path missing"); lock_file(argv[2], 1); }
    else if (!strcmp(argv[1], "probe")) { require(argc == 3, "lock path missing"); lock_file(argv[2], 0); }
    else if (!strcmp(argv[1], "lockfd")) { require(argc == 4, "pid and lock path missing"); lock_descriptor(argv[2], argv[3]); }
    else if (!strcmp(argv[1], "suspend")) suspended(argc, argv);
    else require(0, "unknown fixture command");
    return 0;
}
