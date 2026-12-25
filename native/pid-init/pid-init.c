// pid-init: runs a program in a PID namespace of its own, with the program as PID 2 and this code as PID 1.
//
//   pid-init [--userns-net] [--rlimit <name>=<soft>:<hard>]... [--keep-proc] [--keep-network] [--confine [--require] [--write <dir>]... [--read <dir>]... [--sockets <dir>]...] -- <program> [argument...]
//   pid-init --no-pid-namespace [--userns-net] [--rlimit ...] [--keep-proc] [--keep-network] [--confine ...] -- <program> [argument...]
//   pid-init [--userns-net] [--keep-network] --check [--confine]
//
// It runs inside a user namespace, where it holds the capability to make a PID namespace: either one that `unshare -r -n -- pid-init -- ...`
// made, or, with `--userns-net`, one that it makes itself (see below).
//
// Why not `unshare -p --fork -- <program>`: the program would be PID 1 of the namespace, and the kernel does not deliver to PID 1 a
// signal it has no handler for unless the sender is outside the namespace. The signals a run is judged by are lost that way: SIGXFSZ
// (the file size limit) is ignored and the write fails with EFBIG instead, abort() ends in a fault instead of SIGABRT, and a program
// that signals itself keeps running. Here the program is PID 2, so it dies of its signals as it does anywhere else, and this process
// reports how it ended to the process outside the namespace, which ends in the same way: the caller sees the exit status or the
// signal of the program, not of a wrapper.
//
// Three processes take part:
//   - this one, outside the namespace, which forks PID 1 and waits for the report;
//   - PID 1, which forks the program, reaps every process that is left without a parent in the namespace, and writes the wait status of
//     the program into a pipe when the program has ended (the namespace, with whatever the program left running, ends with it);
//   - the program.
// PID 1 dies with this process (PR_SET_PDEATHSIG), so killing this process, or its process group, ends the program too. The signal is
// asked for after the fork, so a process killed in between would leave PID 1 and the program running unwatched: this process holds the
// write end of a pipe for as long as it lives, and PID 1 looks at the other end once the signal is set (a closed end means this process is
// already gone). A report that never arrives means PID 1 was killed, and this process kills itself the same way.
//
// The program also cannot read what the other runs of the worker have in /proc. A PID namespace hides nothing there: /proc is the container's
// own mount, it shows every process of the container by its number in the outer namespace, and it cannot be mounted again inside the
// namespace (the worker's seccomp profile has no mount call and its AppArmor profile denies mount, and a container's /proc has masked paths
// that make a new mount fail). So the program is started under a Landlock ruleset (no mount, no privilege) that handles reading and writing
// files and allows both below every entry of / except /proc, and below every entry of /proc except the numbered directories of processes.
// /proc/self (and so /proc/thread-self) is among the entries it allows, and it names the directory of the program itself. What is left
// outside the rules is /proc/<number> of every other process: the command line, the status, the OOM score and the rest of another run are
// refused with EACCES, and so are those of a process the program forks, which has a directory of its own that no rule can name beforehand.
// `--no-pid-namespace` does only this and runs the program in place (no fork, no PID 1), for the programs that cannot live in a PID
// namespace; `--keep-proc` leaves /proc as it is; `--check` exits 0 when the ruleset can be made on this host and 3 when it cannot.
// A host that cannot make the ruleset (Landlock off in the kernel, or a profile that denies the calls) runs the program without it, and says
// so on the standard error of the program with one line that starts `pid-init: /proc not hidden:` (the worker takes it off again and logs it).
// The inodes of /proc are made again whenever a directory entry has been dropped from the cache (memory pressure, drop_caches), and a rule
// belongs to the inode it was made for: a rule on /proc/meminfo, /proc/sys or the directory of the program itself would stop matching, and the
// program would lose that file. So every /proc entry a rule names is kept open for as long as the program runs: PID 1 holds the descriptors
// in the PID namespace (the program sends them over a socket before it executes), and with --no-pid-namespace, where nothing stays behind
// the program, they are descriptors of the program itself, numbered 200 and up.
// The ruleset also handles LANDLOCK_ACCESS_FS_REFER where the kernel knows it (Linux 5.19): a ruleset that does not handle it refuses every
// rename and link between directories with EXDEV. On the first Landlock version (Linux 5.13 to 5.18) that cannot be avoided, so the
// ruleset is not made there.
//
// `--confine` puts the program under a second kind of ruleset, which is about the files of the host and not about /proc alone. The program
// then reads the system (the program files, libraries, fonts and settings under /usr, /bin, /sbin, /lib*, /etc, /opt, /sys, /var/cache and
// /var/lib, read-only), uses /dev and its own /proc entries as before, and may read, write, create, remove and truncate files only below
// the directories named with `--write` (the directory of its job, and the directories of its own that it keeps beside it, such as a
// profile). `--read` adds directories it may read and execute. Everything else is refused: the stored files of the other people the worker
// serves, the directories of the other jobs, the application's own files. The ruleset handles every file right of Landlock version 3
// (Linux 6.2: executing, reading, listing, writing, truncating, making and removing entries, moving between directories), because a
// ruleset that handled the reading and writing of file contents alone would leave the other files of the same user free to be created,
// removed and truncated (truncate(2) is not an open for writing). On Linux 6.12 and later (Landlock ABI v6), the ruleset also enables
// LANDLOCK_SCOPE_SIGNAL and LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET so `--no-pid-namespace` runs cannot signal sibling processes and
// keep-network runs cannot connect to abstract UNIX sockets outside their Landlock domain. An older kernel cannot confine the files that way: with `--require` the
// program is not started (125, and `pid-init: cannot confine: <reason>` on the standard error), without it the program runs under the
// /proc ruleset above, after a line that starts `pid-init: files not confined:`. `--check --confine` exits 0 when this host can make and
// enforce that ruleset and 3 when it cannot. `--sockets <dir>` (repeatable) also lets the program make and remove sockets below <dir> (and remove the
// files there, which no right can tell from sockets), for a program that binds a socket at a place it cannot choose.
//
// `--userns-net` is `unshare -r -n` done by this process before anything else: one unshare(2) for a user and a network namespace, then
// "deny" to /proc/self/setgroups and the current user and group mapped to root (uid_map, gid_map), as `unshare -r` does. The program sees root,
// an empty network (loopback only) and no way to regain a supplementary group. `--rlimit <name>=<soft>:<hard>` (as, core, cpu, fsize, nproc;
// a number or `unlimited`) is `prlimit --<name>=<limit>` done by the process that becomes the program, after the rulesets and just before the
// exec, so that PID 1 and the process outside the namespace stay unlimited, as they were with prlimit between pid-init and the program. Both
// replace two programs of the chain `unshare -r -n -- pid-init -- prlimit ... -- <program>` with calls in this one, which is the design of
// nsjail (user namespace maps and resource limits applied by the launcher itself). A host that refuses either is told with
// `pid-init: cannot ...` on the standard error and the status 125; the worker falls back to the chain (see process-sandbox.ts).
//
// The sequence of the maps and the limits follows nsjail (https://github.com/google/nsjail, commit ec259a3edb34c3b138fbad859c09e0e70259ff8b,
// Apache License 2.0, Copyright 2014 Google Inc.): user.cc (setGroupsDeny, uidMapSelf, gidMapSelf: deny setgroups, then write the uid_map and the
// gid_map) and contain.cc (containSetLimits: one setrlimit per resource with the soft and the hard limit given together). The C below is
// written for this program (nsjail is C++ and writes the maps of a child from its parent), not copied.
//
// Exit status: that of the program; 127 when it is not found and 126 when it cannot be run (as a shell and `unshare` say); 125 when the
// namespace cannot be made or, with `--require`, the files cannot be confined.

#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <sched.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>
#include "../common/landlock.h"

#define EXIT_NAMESPACE 125
#define EXIT_CANNOT_RUN 126
#define EXIT_NOT_FOUND 127
#define EXIT_NO_LANDLOCK 3

#define CANNOT_CONFINE_REFUSAL "pid-init: cannot confine: "
/* How many directories --write and --read take each. */
#define CONFINE_DIRS_MAX 16
/* How many --rlimit options are taken. */
#define RLIMITS_MAX 16
/* What is said on the standard error of the program when a namespace or a limit that was asked for cannot be had (the status is EXIT_NAMESPACE). */
#define CANNOT_REFUSAL "pid-init: cannot "

/* The directories a confined program may use (see --confine). */
struct confinement {
  int enabled;
  int required;
  const char *write_dirs[CONFINE_DIRS_MAX];
  int write_count;
  const char *read_dirs[CONFINE_DIRS_MAX];
  int read_count;
  const char *socket_dirs[CONFINE_DIRS_MAX];
  int socket_count;
};
/* The resources --rlimit names, and the limits asked for (applied to the program just before it executes). */
static const struct {
  const char *name;
  int resource;
} RLIMIT_NAMES[] = {{"as", RLIMIT_AS}, {"core", RLIMIT_CORE}, {"cpu", RLIMIT_CPU}, {"fsize", RLIMIT_FSIZE}, {"nproc", RLIMIT_NPROC}};
static struct {
  const char *name;
  int resource;
  struct rlimit limit;
} limits[RLIMITS_MAX];
static int limit_count = 0;

/* Makes the ruleset. Without `confine` it hides /proc from the program and nothing else: reading and writing files below every entry of /
   but /proc, and below every entry of /proc but the process numbers. With it (see --confine) it confines the files: the parts of the system
   read-only, /dev and the entries of /proc that are not process numbers (everything below /proc with `keep_proc`) as the program had them,
   and every right below the directories of `confine`. "self" is a link to the directory of this process, so the entries of /proc that are
   not numbers include its own. Returns its descriptor, or -1 (with hide_failure set) when it cannot be made: no Landlock, or a version
   that is too old (the first refuses every move between directories, the first two cannot refuse a truncate). */
static int make_ruleset(const struct confinement *confine, int keep_proc, int block_tcp) {
  int ruleset = create_landlock_ruleset(confine != NULL, block_tcp);
  if (ruleset < 0) return -1;
  int failed = 0;
  if (confine == NULL) {
    failed = allow_entries(ruleset, "/", 0, LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_REFER) != 0 ||
             allow_entries(ruleset, "/proc", 1, LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_REFER) != 0;
  } else {
    for (size_t i = 0; !failed && i < sizeof CONFINE_SYSTEM_PATHS / sizeof CONFINE_SYSTEM_PATHS[0]; i++)
      failed = allow_below(ruleset, CONFINE_SYSTEM_PATHS[i], 0, CONFINE_READ_ACCESS) != 0;
    failed = failed || allow_below(ruleset, "/dev", 0, CONFINE_DEVICE_ACCESS) != 0;
    failed = failed || (keep_proc ? allow_below(ruleset, "/proc", 0, CONFINE_DEVICE_ACCESS) != 0 : allow_entries(ruleset, "/proc", 1, CONFINE_DEVICE_ACCESS) != 0);
    for (int i = 0; !failed && i < confine->read_count; i++) failed = allow_below(ruleset, confine->read_dirs[i], 0, CONFINE_READ_ACCESS) != 0;
    for (int i = 0; !failed && i < confine->socket_count; i++) failed = allow_below(ruleset, confine->socket_dirs[i], 0, SOCKET_ACCESS) != 0;
    for (int i = 0; !failed && i < confine->write_count; i++) failed = allow_below(ruleset, confine->write_dirs[i], 0, CONFINE_WRITE_ACCESS) != 0;
  }
  if (failed) {
    hide_failure = "a rule could not be added";
    close(ruleset);
    release_pinned();
    return -1;
  }
  return ruleset;
}

/* Reads a limit: digits (no sign, no space, no overflow) or "unlimited". */
static int parse_limit(const char *text, rlim_t *limit) {
  if (strcmp(text, "unlimited") == 0) {
    *limit = RLIM_INFINITY;
    return 0;
  }
  if (*text == '\0') return -1;
  unsigned long long value = 0;
  for (; *text; text++) {
    if (*text < '0' || *text > '9' || value > (ULLONG_MAX - 9) / 10) return -1;
    value = value * 10 + (unsigned)(*text - '0');
  }
  if ((rlim_t)value != value) return -1;
  *limit = (rlim_t)value;
  return 0;
}

/* Takes `<name>=<soft>:<hard>` of an --rlimit option. Returns 0 when it names a resource and two limits, and room is left for it. */
static int add_limit(const char *spec) {
  const char *equals = strchr(spec, '=');
  const char *colon = equals == NULL ? NULL : strchr(equals, ':');
  if (limit_count >= RLIMITS_MAX || equals == NULL || colon == NULL) return -1;
  for (size_t i = 0; i < sizeof RLIMIT_NAMES / sizeof RLIMIT_NAMES[0]; i++) {
    if (strlen(RLIMIT_NAMES[i].name) != (size_t)(equals - spec) || strncmp(spec, RLIMIT_NAMES[i].name, (size_t)(equals - spec)) != 0) continue;
    char soft[32], hard[32];
    size_t soft_len = (size_t)(colon - equals - 1);
    size_t hard_len = strlen(colon + 1);
    if (soft_len >= sizeof soft || hard_len >= sizeof hard) return -1;
    memcpy(soft, equals + 1, soft_len);
    soft[soft_len] = '\0';
    memcpy(hard, colon + 1, hard_len + 1);
    struct rlimit limit;
    if (parse_limit(soft, &limit.rlim_cur) != 0 || parse_limit(hard, &limit.rlim_max) != 0) return -1;
    limits[limit_count].name = RLIMIT_NAMES[i].name;
    limits[limit_count].resource = RLIMIT_NAMES[i].resource;
    limits[limit_count].limit = limit;
    limit_count++;
    return 0;
  }
  return -1;
}

/* Puts the limits that --rlimit named on this process. Returns 0 when all are set. */
static int apply_limits(void) {
  for (int i = 0; i < limit_count; i++) {
    if (setrlimit(limits[i].resource, &limits[i].limit) != 0) {
      fprintf(stderr, CANNOT_REFUSAL "set the %s limit: %s\n", limits[i].name, strerror(errno));
      return -1;
    }
  }
  return 0;
}

/* Writes `text` to a file of /proc/self. Returns 0 when all of it was written. */
static int write_proc_file(const char *path, const char *text) {
  int fd = open(path, O_WRONLY | O_CLOEXEC);
  if (fd < 0) return -1;
  size_t length = strlen(text);
  ssize_t written;
  do {
    written = write(fd, text, length);
  } while (written < 0 && errno == EINTR);
  int closed = close(fd);
  return written == (ssize_t)length && closed == 0 ? 0 : -1;
}

/* `unshare -r -n`: a user and a network namespace, with the user and the group of this process mapped to root in the first. Returns 0 when this
   process is in them with the maps written, and -1 (after saying why) when not. */
static int enter_user_and_net_namespaces(void) {
  uid_t uid = geteuid();
  gid_t gid = getegid();
  if (unshare(CLONE_NEWUSER | CLONE_NEWNET) != 0) {
    fprintf(stderr, CANNOT_REFUSAL "make a user and network namespace: %s\n", strerror(errno));
    return -1;
  }
  /* The files of /proc/self belong to the user of this process only while it is dumpable, and a process that has just entered a user namespace may not be. */
  prctl(PR_SET_DUMPABLE, 1, 0, 0, 0);
  char map[64];
  /* A user that is not root of the namespace may write the gid_map only after setgroups(2) is given up for good. */
  if (write_proc_file("/proc/self/setgroups", "deny") != 0) goto failed;
  snprintf(map, sizeof map, "0 %u 1\n", (unsigned)uid);
  if (write_proc_file("/proc/self/uid_map", map) != 0) goto failed;
  snprintf(map, sizeof map, "0 %u 1\n", (unsigned)gid);
  if (write_proc_file("/proc/self/gid_map", map) != 0) goto failed;
  return 0;
failed:
  fprintf(stderr, CANNOT_REFUSAL "map the user and the group to root: %s\n", strerror(errno));
  return -1;
}

/* Ends this process the way the program ended: by the same signal when it died of one, with the same status when it exited. */
static void end_like(int wstatus) {
  if (WIFSIGNALED(wstatus)) {
    int sig = WTERMSIG(wstatus);
    /* No core file of this process, and the default action of the signal, unblocked. */
    struct rlimit no_core = {0, 0};
    setrlimit(RLIMIT_CORE, &no_core);
    prctl(PR_SET_DUMPABLE, 0, 0, 0, 0);
    signal(sig, SIG_DFL);
    sigset_t only;
    sigemptyset(&only);
    sigaddset(&only, sig);
    sigprocmask(SIG_UNBLOCK, &only, NULL);
    kill(getpid(), sig);
    _exit(128 + sig);
  }
  _exit(WEXITSTATUS(wstatus));
}

/* Sends the open /proc entries to PID 1 on `channel`, which keeps them. Returns 0 when every message went. */
static int send_pinned(int channel) {
  for (int first = 0; first < pinned_count; first += PIN_BATCH) {
    int count = pinned_count - first < PIN_BATCH ? pinned_count - first : PIN_BATCH;
    char data = 'p';
    struct iovec item = {.iov_base = &data, .iov_len = 1};
    union {
      struct cmsghdr header;
      char bytes[CMSG_SPACE(sizeof(int) * PIN_BATCH)];
    } control;
    memset(&control, 0, sizeof control);
    struct msghdr message = {.msg_iov = &item, .msg_iovlen = 1, .msg_control = control.bytes, .msg_controllen = CMSG_SPACE(sizeof(int) * (size_t)count)};
    struct cmsghdr *header = CMSG_FIRSTHDR(&message);
    header->cmsg_level = SOL_SOCKET;
    header->cmsg_type = SCM_RIGHTS;
    header->cmsg_len = CMSG_LEN(sizeof(int) * (size_t)count);
    memcpy(CMSG_DATA(header), pinned + first, sizeof(int) * (size_t)count);
    ssize_t sent;
    do {
      sent = sendmsg(channel, &message, MSG_NOSIGNAL);
    } while (sent < 0 && errno == EINTR);
    if (sent != 1) return -1;
  }
  return 0;
}

/* Receives what the program sends, until it closes its end (it does when it executes). The descriptors stay open in this process. */
static void receive_pinned(int channel) {
  for (;;) {
    char data;
    struct iovec item = {.iov_base = &data, .iov_len = 1};
    union {
      struct cmsghdr header;
      char bytes[CMSG_SPACE(sizeof(int) * PIN_BATCH)];
    } control;
    memset(&control, 0, sizeof control);
    struct msghdr message = {.msg_iov = &item, .msg_iovlen = 1, .msg_control = control.bytes, .msg_controllen = sizeof control.bytes};
    ssize_t got = recvmsg(channel, &message, MSG_CMSG_CLOEXEC);
    if (got < 0 && errno == EINTR) continue;
    if (got <= 0) return;
  }
}

/* Moves the open /proc entries to numbers of PIN_FD_FLOOR and up, where they stay open in the program (no CLOEXEC). Returns 0 when all moved. */
static int move_pinned_up(void) {
  for (int i = 0; i < pinned_count; i++) {
    int moved = fcntl(pinned[i], F_DUPFD, PIN_FD_FLOOR);
    if (moved < 0) return -1;
    close(pinned[i]);
    pinned[i] = moved;
  }
  return 0;
}

/* Makes the ruleset, keeps the open /proc entries it names (with PID 1, or in this process when there is no PID 1) and puts it in force on
   this process. Returns 0 when it is in force and -1, with hide_failure set, when it is not; nothing is put in force unless the entries are
   kept first. */
static int put_ruleset_in_force(const struct confinement *confine, int keep_proc, int block_tcp, int keeper) {
  int ruleset = make_ruleset(confine, keep_proc, block_tcp);
  if (ruleset < 0) return -1;
  int kept = keeper >= 0 ? send_pinned(keeper) : move_pinned_up();
  if (kept != 0) {
    hide_failure = "the open /proc entries could not be kept";
    close(ruleset);
    release_pinned();
    return -1;
  }
  if (enforce_ruleset(ruleset) != 0) {
    release_pinned();
    return -1;
  }
  return 0;
}

/* Puts the program under its rulesets (the files, when asked to confine them, and /proc unless told to keep it), then becomes the program.
   Never returns. `keeper` is the end of the socket to PID 1 that takes the open /proc entries of the ruleset, or -1 when the program stays
   alone (--no-pid-namespace): they then stay open in the program itself, at numbers of 200 and up. A program that must be confined and
   cannot be is not started. */
static void exec_program(char *const *argv, int keep_proc, int block_tcp, int keeper, const struct confinement *confine) {
  int confined = 0;
  if (confine->enabled) {
    if (put_ruleset_in_force(confine, keep_proc, block_tcp, keeper) == 0) {
      confined = 1;
    } else if (confine->required) {
      fprintf(stderr, CANNOT_CONFINE_REFUSAL "%s\n", hide_failure);
      _exit(EXIT_NAMESPACE);
    } else {
      fprintf(stderr, NOT_CONFINED_NOTICE "%s\n", hide_failure);
    }
  }
  /* The ruleset that confines the files hides /proc as well; the one that only hides it is what a host without the first has left. */
  if (!confined && !keep_proc && put_ruleset_in_force(NULL, 0, block_tcp, keeper) != 0) fprintf(stderr, NOT_HIDDEN_NOTICE "%s\n", hide_failure);
  /* What PID 1 holds is closed here; the program does not carry it. */
  if (keeper >= 0) {
    release_pinned();
    close(keeper);
  }
  /* After the rulesets and as the last step before the exec, as `prlimit` was: it ran under them, and nothing but the program carries the limits. */
  if (apply_limits() != 0) _exit(EXIT_NAMESPACE);
  execvp(argv[0], argv);
  /* Said the way `unshare` says it, because the callers read the message of a program that cannot be started. */
  fprintf(stderr, "pid-init: failed to execute %s: %s\n", argv[0], strerror(errno));
  _exit(errno == ENOENT ? EXIT_NOT_FOUND : EXIT_CANNOT_RUN);
}

/* PID 1 of the namespace. Never returns. */
static void run_init(char *const *argv, int keep_proc, int block_tcp, const struct confinement *confine, int report_fd, int unused_fd, int watch_fd, int parent_end_fd) {
  close(unused_fd);
  close(parent_end_fd);
  prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
  /* The parent held its end of the pipe open when it forked us; a hang-up here means it died before the signal above was asked for. */
  struct pollfd parent_alive = {.fd = watch_fd, .events = 0};
  if (poll(&parent_alive, 1, 0) > 0 && (parent_alive.revents & POLLHUP)) _exit(EXIT_NAMESPACE);
  close(watch_fd);
  int keeper[2];
  if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, keeper) != 0) _exit(EXIT_NAMESPACE);
  pid_t program = fork();
  if (program < 0) _exit(EXIT_NAMESPACE);
  if (program == 0) {
    close(report_fd);
    close(keeper[0]);
    exec_program(argv, keep_proc, block_tcp, keeper[1], confine);
  }
  close(keeper[1]);
  /* The program sends the /proc entries the ruleset names before it executes, or closes its end (exec does) when there are none; this process
     keeps them open until it ends, which is when the program has. */
  receive_pinned(keeper[0]);
  close(keeper[0]);
  int wstatus = 0;
  for (;;) {
    pid_t ended = waitpid(-1, &wstatus, 0);
    if (ended == program) break;
    if (ended < 0 && errno != EINTR) _exit(EXIT_NAMESPACE);
  }
  ssize_t written;
  do {
    written = write(report_fd, &wstatus, sizeof wstatus);
  } while (written < 0 && errno == EINTR);
  _exit(0);
}

int main(int argc, char **argv) {
  int keep_proc = 0;
  int block_tcp = 1;
  int own_namespace = 1;
  int check = 0;
  int user_and_net = 0;
  struct confinement confine = {0};
  int first = 1;
  for (; first < argc; first++) {
    if (strcmp(argv[first], "--keep-proc") == 0) keep_proc = 1;
    else if (strcmp(argv[first], "--keep-network") == 0) block_tcp = 0;
    else if (strcmp(argv[first], "--no-pid-namespace") == 0) own_namespace = 0;
    else if (strcmp(argv[first], "--confine") == 0) confine.enabled = 1;
    else if (strcmp(argv[first], "--require") == 0) confine.required = 1;
    else if (strcmp(argv[first], "--check") == 0) check = 1;
    else if (strcmp(argv[first], "--userns-net") == 0) user_and_net = 1;
    else if (strcmp(argv[first], "--rlimit") == 0 && first + 1 < argc) {
      if (add_limit(argv[++first]) != 0) {
        fprintf(stderr, "pid-init: --rlimit takes <as|core|cpu|fsize|nproc>=<soft>:<hard> (a number or unlimited), at most %d of them\n", RLIMITS_MAX);
        return 2;
      }
    }
    else if (strcmp(argv[first], "--write") == 0 && first + 1 < argc && confine.write_count < CONFINE_DIRS_MAX) confine.write_dirs[confine.write_count++] = argv[++first];
    else if (strcmp(argv[first], "--sockets") == 0 && first + 1 < argc && confine.socket_count < CONFINE_DIRS_MAX) confine.socket_dirs[confine.socket_count++] = argv[++first];
    else if (strcmp(argv[first], "--read") == 0 && first + 1 < argc && confine.read_count < CONFINE_DIRS_MAX) confine.read_dirs[confine.read_count++] = argv[++first];
    else break;
  }
  if (check) {
    if (first != argc) {
      fprintf(stderr, "usage: pid-init --check [--confine] [--userns-net] [--keep-network]\n");
      return 2;
    }
    if (user_and_net && enter_user_and_net_namespaces() != 0) return EXIT_NAMESPACE;
    int ruleset = make_ruleset(confine.enabled ? &confine : NULL, 0, block_tcp);
    if (ruleset >= 0 && enforce_ruleset(ruleset) == 0) return 0;
    fprintf(stderr, "%s%s\n", confine.enabled ? NOT_CONFINED_NOTICE : NOT_HIDDEN_NOTICE, hide_failure);
    return EXIT_NO_LANDLOCK;
  }
  if (first + 1 >= argc || strcmp(argv[first], "--") != 0) {
    fprintf(stderr, "usage: pid-init [--userns-net] [--rlimit <name>=<soft>:<hard>]... [--keep-proc] [--keep-network] [--confine [--require] [--write <dir>]... [--read <dir>]...] -- program [argument...]\n");
    return 2;
  }
  char *const *program_argv = argv + first + 1;
  if (user_and_net && enter_user_and_net_namespaces() != 0) return EXIT_NAMESPACE;
  if (!own_namespace) exec_program(program_argv, keep_proc, block_tcp, -1, &confine);
  if (unshare(CLONE_NEWPID) != 0) {
    fprintf(stderr, "pid-init: cannot make a PID namespace: %s\n", strerror(errno));
    return EXIT_NAMESPACE;
  }
  int report[2];
  if (pipe2(report, O_CLOEXEC) != 0) return EXIT_NAMESPACE;
  int alive[2];
  if (pipe2(alive, O_CLOEXEC) != 0) return EXIT_NAMESPACE;
  pid_t init = fork();
  if (init < 0) return EXIT_NAMESPACE;
  if (init == 0) run_init(program_argv, keep_proc, block_tcp, &confine, report[1], report[0], alive[0], alive[1]);
  close(report[1]);
  close(alive[0]);
  int wstatus = 0;
  ssize_t got;
  do {
    got = read(report[0], &wstatus, sizeof wstatus);
  } while (got < 0 && errno == EINTR);
  int init_status = 0;
  while (waitpid(init, &init_status, 0) < 0 && errno == EINTR) {
  }
  if (got == (ssize_t)sizeof wstatus) end_like(wstatus);
  /* PID 1 ended without a report: it was killed, or the namespace could not run the program. */
  if (WIFSIGNALED(init_status)) end_like(init_status);
  return WIFEXITED(init_status) && WEXITSTATUS(init_status) != 0 ? WEXITSTATUS(init_status) : EXIT_NAMESPACE;
}
