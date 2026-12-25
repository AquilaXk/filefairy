/* Shared Linux Landlock ABI constants, structs, and ruleset helpers for native/pid-init and native/qpdf-runner.
 * Declared directly so builds do not depend on kernel header versions. Supports ABI v2..v6 (including ABI v6
 * LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET and LANDLOCK_SCOPE_SIGNAL on Linux 6.12+). */
#ifndef FILEFAIRY_NATIVE_LANDLOCK_H
#define FILEFAIRY_NATIVE_LANDLOCK_H

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef __NR_landlock_create_ruleset
#define __NR_landlock_create_ruleset 444
#define __NR_landlock_add_rule 445
#define __NR_landlock_restrict_self 446
#endif

#define LANDLOCK_CREATE_RULESET_VERSION (1U << 0)
#define LANDLOCK_ACCESS_FS_EXECUTE (1ULL << 0)
#define LANDLOCK_ACCESS_FS_WRITE_FILE (1ULL << 1)
#define LANDLOCK_ACCESS_FS_READ_FILE (1ULL << 2)
#define LANDLOCK_ACCESS_FS_READ_DIR (1ULL << 3)
#define LANDLOCK_ACCESS_FS_REMOVE_FILE (1ULL << 5)
#define LANDLOCK_ACCESS_FS_MAKE_SOCK (1ULL << 9)
#define LANDLOCK_ACCESS_FS_MAKE_SYM (1ULL << 12)
#define LANDLOCK_ACCESS_FS_REFER (1ULL << 13)
#define LANDLOCK_ACCESS_FS_TRUNCATE (1ULL << 14)

/* Every file right of Landlock version 3 (bits 0 to 14: execute, write, read, list, remove, make, refer, truncate).
 * Intentionally excludes ABI v5 LANDLOCK_ACCESS_FS_IOCTL_DEV so GPU VA-API /dev/dri ioctls remain unaffected. */
#define LANDLOCK_ACCESS_FS_ALL_V3 ((1ULL << 15) - 1)
/* Landlock ABI v4 (Linux 6.7+) TCP network access flags (include/uapi/linux/landlock.h). */
#define LANDLOCK_ACCESS_NET_BIND_TCP (1ULL << 0)
#define LANDLOCK_ACCESS_NET_CONNECT_TCP (1ULL << 1)
#define LANDLOCK_ACCESS_NET_ALL_V4 (LANDLOCK_ACCESS_NET_BIND_TCP | LANDLOCK_ACCESS_NET_CONNECT_TCP)
/* Landlock ABI v6 (Linux 6.12+) IPC scope flags (include/uapi/linux/landlock.h). */
#define LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET (1ULL << 0)
#define LANDLOCK_SCOPE_SIGNAL (1ULL << 1)
#define LANDLOCK_SCOPE_ALL_V6 (LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET | LANDLOCK_SCOPE_SIGNAL)

/* Every write right except symlink creation so confined jobs cannot plant links pointing outside their sandbox. */
#define CONFINE_WRITE_ACCESS (LANDLOCK_ACCESS_FS_ALL_V3 & ~LANDLOCK_ACCESS_FS_MAKE_SYM)
/* Rights valid on a non-directory inode. */
#define LANDLOCK_ACCESS_FS_FILE_RIGHTS \
  (LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_TRUNCATE)
#define CONFINE_READ_ACCESS (LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR)
#define SOCKET_ACCESS (LANDLOCK_ACCESS_FS_MAKE_SOCK | LANDLOCK_ACCESS_FS_REMOVE_FILE)
#define CONFINE_DEVICE_ACCESS \
  (LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_READ_DIR | LANDLOCK_ACCESS_FS_TRUNCATE)
#define LANDLOCK_RULE_PATH_BENEATH 1

/* First descriptor number used for pinned /proc entries in --no-pid-namespace mode. */
#define PIN_FD_FLOOR 200
#define PIN_MAX 1024
#define PIN_BATCH 128

#define NOT_HIDDEN_NOTICE "pid-init: /proc not hidden: "
#define NOT_CONFINED_NOTICE "pid-init: files not confined: "

/* Read-only system trees accessible to confined jobs; /shared, /tmp, /home, /app, /root, /srv, /mnt are excluded. */
static const char *const CONFINE_SYSTEM_PATHS[] = {
    "/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/etc", "/opt", "/sys", "/var/cache", "/var/lib", "/var/spool",
};

struct landlock_ruleset_attr_v1 {
  uint64_t handled_access_fs;
};

struct landlock_ruleset_attr_v6 {
  uint64_t handled_access_fs;
  uint64_t handled_access_net;
  uint64_t scoped;
};

struct landlock_path_beneath_attr_v1 {
  uint64_t allowed_access;
  int32_t parent_fd;
} __attribute__((packed));

/* Last Landlock failure reason, reported in NOT_HIDDEN_NOTICE / NOT_CONFINED_NOTICE. */
static const char *hide_failure = "";
/* Open /proc entries pinned so Landlock inode rules survive dentry reclamation. */
static int pinned[PIN_MAX];
static int pinned_count = 0;

static int allow_below(int ruleset, const char *path, int keep, uint64_t access) {
  int fd = open(path, O_PATH | O_CLOEXEC);
  if (fd < 0) return errno == ENOENT || errno == EACCES || errno == ELOOP || errno == ENOTDIR || errno == ENXIO ? 0 : -1;
  struct landlock_path_beneath_attr_v1 rule = {.allowed_access = access, .parent_fd = fd};
  struct stat st;
  if (fstat(fd, &st) != 0 || !S_ISDIR(st.st_mode)) rule.allowed_access &= LANDLOCK_ACCESS_FS_FILE_RIGHTS;
  int added = (int)syscall(__NR_landlock_add_rule, ruleset, LANDLOCK_RULE_PATH_BENEATH, &rule, 0);
  if (added == 0 && keep && pinned_count < PIN_MAX) {
    pinned[pinned_count++] = fd;
    return 0;
  }
  close(fd);
  return added == 0 && keep ? -1 : added;
}

static int is_number(const char *name) {
  if (*name == '\0') return 0;
  for (; *name; name++) {
    if (*name < '0' || *name > '9') return 0;
  }
  return 1;
}

static int allow_entries(int ruleset, const char *parent, int proc_entries, uint64_t access) {
  DIR *directory = opendir(parent);
  if (directory == NULL) return -1;
  int result = 0;
  struct dirent *entry;
  while ((entry = readdir(directory)) != NULL) {
    const char *name = entry->d_name;
    if (strcmp(name, ".") == 0 || strcmp(name, "..") == 0) continue;
    if (proc_entries ? is_number(name) : strcmp(name, "proc") == 0) continue;
    char path[512];
    if (snprintf(path, sizeof path, "%s/%s", strcmp(parent, "/") == 0 ? "" : parent, name) >= (int)sizeof path) continue;
    if (allow_below(ruleset, path, proc_entries, access) != 0) {
      result = -1;
      break;
    }
  }
  closedir(directory);
  return result;
}

static void release_pinned(void) {
  while (pinned_count > 0) close(pinned[--pinned_count]);
}

/* Queries kernel Landlock ABI version, verifies minimum ABI for `confine_enabled`, and creates a ruleset
 * with ABI v4+ TCP bind/connect denial (when `block_tcp` is non-zero) and ABI v6 IPC scoping
 * (`LANDLOCK_SCOPE_SIGNAL | LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET`) when available. */
static int create_landlock_ruleset(int confine_enabled, int block_tcp) {
  hide_failure = "";
  long abi = syscall(__NR_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
  if (abi < 1) {
    hide_failure = "the kernel has no Landlock";
    return -1;
  }
  if (abi < 2) {
    hide_failure = "Landlock version 1 refuses every move between directories";
    return -1;
  }
  if (confine_enabled && abi < 3) {
    hide_failure = "Landlock version 2 cannot refuse a truncate (Linux 6.2 has version 3)";
    return -1;
  }
  uint64_t everything = confine_enabled
                            ? LANDLOCK_ACCESS_FS_ALL_V3
                            : (LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_REFER);
  struct landlock_ruleset_attr_v6 handled = {
      .handled_access_fs = everything,
      .handled_access_net = (block_tcp && abi >= 4) ? LANDLOCK_ACCESS_NET_ALL_V4 : 0,
      .scoped = abi >= 6 ? LANDLOCK_SCOPE_ALL_V6 : 0,
  };
  size_t attr_size = abi >= 6
                         ? sizeof handled
                         : (abi >= 4 ? offsetof(struct landlock_ruleset_attr_v6, scoped)
                                     : sizeof(struct landlock_ruleset_attr_v1));
  int ruleset = (int)syscall(__NR_landlock_create_ruleset, &handled, attr_size, 0);
  if (ruleset < 0) {
    hide_failure = "landlock_create_ruleset was refused";
    return -1;
  }
  return ruleset;
}

/* Enforces `ruleset` on the calling thread and closes it. Returns 0 on success. */
static int enforce_ruleset(int ruleset) {
  int result = (int)syscall(__NR_landlock_restrict_self, ruleset, 0);
  if (result != 0 && errno == EPERM && prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0) == 0) {
    prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0);
    result = (int)syscall(__NR_landlock_restrict_self, ruleset, 0);
  }
  if (result != 0) hide_failure = "landlock_restrict_self was refused";
  close(ruleset);
  return result;
}

#endif
