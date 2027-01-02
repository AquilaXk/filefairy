// tesseract-runner: persistent, self-isolating Tesseract C-API helper process.
//
// Usage:
//   tesseract-runner --check [--lib <soname-or-path>]
//   tesseract-runner --self-test [--lib <soname-or-path>] [--confine] [--require] [--tessdata-dir <abs-path>]
//   tesseract-runner [--lib <soname-or-path>] [--tessdata-dir <abs-path> ...]
//                    [--confine] [--require] [--max-jobs <N>] [--rlimit-as-mb <N>] [--rlimit-cpu <N>]
//
// Clean-room C11 implementation linking only libc and libdl. libtesseract is opened at runtime
// via dlopen(RTLD_NOW | RTLD_LOCAL) after setting OMP_THREAD_LIMIT=1; no compile-time
// libtesseract headers or link-time library dependencies are required.
//
// Hard ceilings (all enforced BEFORE allocation with overflow guards):
//   MAX_FRAME_BYTES     = 64 MiB  (67,108,864 bytes)
//   MAX_IMAGE_DIM       = 32,768  (pixels per side)
//   MAX_IMAGE_PIXELS    = 50,000,000
//   MAX_STRING_BYTES    = 4,096
//   MAX_OUTPUT_BYTES    = 32 MiB  (33,554,432 bytes, utf8 + tsv + markup)
//   MAX_CACHED_SESSIONS = 3       (in-process LRU of TessBaseAPI* keyed by tessdata_dir, lang, oem)
//   MAX_TESSDATA_DIRS   = 4
//   MAX_DPI             = 10,000
//
// Binary frame protocol (big-endian): u32 frame_len | u8 type | u32 id | body
//   frame_len = 5 + body_len. Lengths < 5 end the runner with exit status 2.
//   Lengths > MAX_FRAME_BYTES reply KIND_REJECTED (5), stream-drop the oversized body, and continue.
//
//   Host -> Runner:
//     FRAME_RECOGNIZE (1):
//       u32 timeout_ms | u32 psm | u32 oem | u32 dpi | u32 flags (bit0=hocr, bit1=alto, bit2=binary_metrics)
//       | str tessdata_dir | str lang | u32 width | u32 height | u8 pixel_format (0=pbm1, 1=gray8, 3=rgb24)
//       | u32 stride | u32 pixel_bytes | u8 pixels[pixel_bytes]
//     FRAME_OSD (2):
//       u32 timeout_ms | str tessdata_dir | u32 width | u32 height | u8 pixel_format
//       | u32 stride | u32 pixel_bytes | u8 pixels[pixel_bytes]
//
//   Runner -> Host:
//     FRAME_READY (10) [id=0]:
//       str tesseract_version | u32 pid
//     FRAME_RESULT (11):
//       u32 kind | i32 mean_conf | u32 utf8_len | u32 tsv_len | u32 markup_len | u32 err_len
//       | utf8 | tsv | markup | err
//     FRAME_OSD_RESULT (12):
//       u32 kind | i32 orient_deg | f32 orient_conf | f32 script_conf | str script_name | str err
//
// Result kinds:
//   0 = KIND_OK, 1 = KIND_TIMEOUT, 2 = KIND_OUTPUT_LIMIT, 3 = KIND_TOO_FEW_CHARS,
//   4 = KIND_ENGINE_ERROR, 5 = KIND_REJECTED, 6 = KIND_INIT_FAILED.
//
// Exit statuses:
//   0   clean exit (EOF on stdin, --check, --self-test, or --max-jobs reached)
//   2   CLI usage error or fatal unframed protocol length (< 5)
//   3   dlopen(libtesseract) or required dlsym missing
//   125 self-isolation (namespace / Landlock / rlimit) failed with --require

#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#ifdef __linux__
#include <sched.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include "../common/landlock.h"
#endif

/* ---------------------------------------------------------------------------------------------------------------------------
 * Hard Ceilings & Protocol Constants
 * ------------------------------------------------------------------------------------------------------------------------ */

#define MAX_FRAME_BYTES (64u * 1024u * 1024u)
#define MAX_IMAGE_DIM 32768u
#define MAX_IMAGE_PIXELS 50000000ULL
#define MAX_STRING_BYTES 4096u
#define MAX_OUTPUT_BYTES (32u * 1024u * 1024u)
#define MAX_CACHED_SESSIONS 3
#define MAX_TESSDATA_DIRS 4
#define MAX_DPI 10000u
#define MAX_METRICS_LINES 65536u
#define SKIP_CHUNK_BYTES (64u * 1024u)
#define MAX_RLIMIT_AS_MB (1024ULL * 1024ULL)

enum {
  FRAME_RECOGNIZE = 1,
  FRAME_OSD = 2,
  FRAME_READY = 10,
  FRAME_RESULT = 11,
  FRAME_OSD_RESULT = 12,
};

enum {
  KIND_OK = 0,
  KIND_TIMEOUT = 1,
  KIND_OUTPUT_LIMIT = 2,
  KIND_TOO_FEW_CHARS = 3,
  KIND_ENGINE_ERROR = 4,
  KIND_REJECTED = 5,
  KIND_INIT_FAILED = 6,
};

enum {
  FLAG_HOCR = 1u << 0,
  FLAG_ALTO = 1u << 1,
  FLAG_METRICS = 1u << 2,
  FLAGS_VALID_MASK = FLAG_HOCR | FLAG_ALTO | FLAG_METRICS,
};

enum {
  METRICS_REC_HAS_BASELINE = 1u << 0,
  METRICS_REC_HAS_ROW_ATTRS = 1u << 1,
};

enum {
  TESS_RIL_TEXTLINE = 2,
};

enum {
  PIXEL_FMT_PBM_1BIT = 0,
  PIXEL_FMT_GRAY8 = 1,
  PIXEL_FMT_RGB24 = 3,
};

enum {
  TESS_PSM_OSD_ONLY = 0,
  TESS_PSM_COUNT = 14,
  TESS_OEM_TESSERACT_ONLY = 0,
  TESS_OEM_COUNT = 4,
};

#define EXIT_USAGE 2
#define EXIT_LIB_LOAD 3
#define EXIT_CONFINE_FAILED 125

/* ---------------------------------------------------------------------------------------------------------------------------
 * Dynamic libtesseract C API Function Table
 * ------------------------------------------------------------------------------------------------------------------------ */

typedef struct TessBaseAPI TessBaseAPI;
typedef struct ETEXT_DESC ETEXT_DESC;
typedef struct TessResultIterator TessResultIterator;
typedef struct TessPageIterator TessPageIterator;

typedef const char *(*tess_version_fn)(void);
typedef TessBaseAPI *(*tess_create_fn)(void);
typedef void (*tess_delete_fn)(TessBaseAPI *);
typedef int (*tess_init2_fn)(TessBaseAPI *, const char *, const char *, int);
typedef int (*tess_set_variable_fn)(TessBaseAPI *, const char *, const char *);
typedef void (*tess_set_psm_fn)(TessBaseAPI *, int);
typedef void (*tess_set_image_fn)(TessBaseAPI *, const unsigned char *, int, int, int, int);
typedef void (*tess_set_source_res_fn)(TessBaseAPI *, int);
typedef int (*tess_recognize_fn)(TessBaseAPI *, ETEXT_DESC *);
typedef char *(*tess_get_utf8_fn)(TessBaseAPI *);
typedef char *(*tess_get_tsv_fn)(TessBaseAPI *, int);
typedef int (*tess_mean_conf_fn)(TessBaseAPI *);
typedef void (*tess_clear_fn)(TessBaseAPI *);
typedef void (*tess_end_fn)(TessBaseAPI *);
typedef void (*tess_delete_text_fn)(const char *);

/* Optional symbols */
typedef ETEXT_DESC *(*tess_monitor_create_fn)(void);
typedef void (*tess_monitor_delete_fn)(ETEXT_DESC *);
typedef void (*tess_monitor_set_deadline_fn)(ETEXT_DESC *, int);
typedef int (*tess_monitor_get_progress_fn)(ETEXT_DESC *);
typedef char *(*tess_get_hocr_fn)(TessBaseAPI *, int);
typedef char *(*tess_get_alto_fn)(TessBaseAPI *, int);
typedef int (*tess_detect_osd_fn)(TessBaseAPI *, int *, float *, const char **, float *);
typedef TessResultIterator *(*tess_get_iterator_fn)(TessBaseAPI *);
typedef void (*tess_ri_delete_fn)(TessResultIterator *);
typedef TessPageIterator *(*tess_ri_get_pi_fn)(TessResultIterator *);
typedef int (*tess_pi_next_fn)(TessPageIterator *, int);
typedef int (*tess_pi_bbox_fn)(const TessPageIterator *, int, int *, int *, int *, int *);
typedef int (*tess_pi_baseline_fn)(const TessPageIterator *, int, int *, int *, int *, int *);
typedef void (*tess_pi_row_attrs_fn)(const TessPageIterator *, float *, float *, float *);

typedef struct {
  void *dl_handle;
  tess_version_fn version;
  tess_create_fn create;
  tess_delete_fn del;
  tess_init2_fn init2;
  tess_set_variable_fn set_variable;
  tess_set_psm_fn set_psm;
  tess_set_image_fn set_image;
  tess_set_source_res_fn set_source_res;
  tess_recognize_fn recognize;
  tess_get_utf8_fn get_utf8;
  tess_get_tsv_fn get_tsv;
  tess_mean_conf_fn mean_conf;
  tess_clear_fn clear;
  tess_end_fn end;
  tess_delete_text_fn delete_text;
  /* Optional */
  tess_monitor_create_fn monitor_create;
  tess_monitor_delete_fn monitor_delete;
  tess_monitor_set_deadline_fn monitor_set_deadline;
  tess_monitor_get_progress_fn monitor_get_progress;
  tess_get_hocr_fn get_hocr;
  tess_get_alto_fn get_alto;
  tess_detect_osd_fn detect_osd;
  tess_get_iterator_fn get_iterator;
  tess_ri_delete_fn ri_delete;
  tess_ri_get_pi_fn ri_get_pi;
  tess_pi_next_fn pi_next;
  tess_pi_bbox_fn pi_bbox;
  tess_pi_baseline_fn pi_baseline;
  tess_pi_row_attrs_fn pi_row_attrs;
} TessApi;

static TessApi tess;

/* ---------------------------------------------------------------------------------------------------------------------------
 * Memory Utilities & MADV_DONTFORK Private Buffers
 * ------------------------------------------------------------------------------------------------------------------------ */

static void wipe_mem(void *ptr, size_t n) {
  if (ptr == NULL || n == 0) return;
#if defined(__linux__) && defined(_GNU_SOURCE)
  explicit_bzero(ptr, n);
#else
  volatile uint8_t *p = (volatile uint8_t *)ptr;
  while (n--) *p++ = 0;
#endif
}

static void write_stderr(const char *msg) {
  static const char prefix[] = "tesseract-runner: ";
  (void)!write(STDERR_FILENO, prefix, sizeof prefix - 1);
  (void)!write(STDERR_FILENO, msg, strlen(msg));
  (void)!write(STDERR_FILENO, "\n", 1);
}

static void die_code(int code, const char *msg) {
  write_stderr(msg);
  _exit(code);
}

static size_t page_size(void) {
  static size_t cached = 0;
  if (cached == 0) {
    long sz = sysconf(_SC_PAGESIZE);
    cached = sz > 0 ? (size_t)sz : 4096u;
  }
  return cached;
}

static size_t round_up_page(size_t n) {
  size_t ps = page_size();
  if (n == 0) return ps;
  if (n > SIZE_MAX - ps) die_code(EXIT_USAGE, "allocation size overflow");
  return ((n + ps - 1u) / ps) * ps;
}

typedef struct {
  uint8_t *data;
  size_t len;
  size_t cap;
} PrivateBuf;

static void *map_private(size_t bytes) {
  void *p = mmap(NULL, bytes, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (p == MAP_FAILED) die_code(EXIT_USAGE, "out of memory");
#ifdef MADV_DONTFORK
  (void)madvise(p, bytes, MADV_DONTFORK);
#endif
  return p;
}

static void buf_reserve(PrivateBuf *b, size_t want) {
  if (want <= b->cap) return;
  size_t cap = round_up_page(want);
  if (b->data == NULL) {
    b->data = (uint8_t *)map_private(cap);
  } else {
#ifdef __linux__
    void *moved = mremap(b->data, b->cap, cap, MREMAP_MAYMOVE);
    if (moved == MAP_FAILED) die_code(EXIT_USAGE, "out of memory");
    b->data = (uint8_t *)moved;
#ifdef MADV_DONTFORK
    (void)madvise(b->data, cap, MADV_DONTFORK);
#endif
#else
    uint8_t *fresh = (uint8_t *)map_private(cap);
    if (b->len > 0) memcpy(fresh, b->data, b->len);
    wipe_mem(b->data, b->cap);
    munmap(b->data, b->cap);
    b->data = fresh;
#endif
  }
  b->cap = cap;
}

static void buf_append(PrivateBuf *b, const void *src, size_t n) {
  if (n == 0) return;
  if (n > SIZE_MAX - b->len) die_code(EXIT_USAGE, "buffer overflow");
  buf_reserve(b, b->len + n);
  memcpy(b->data + b->len, src, n);
  b->len += n;
}

static void buf_release(PrivateBuf *b) {
  if (b->data != NULL) {
    wipe_mem(b->data, b->cap);
    munmap(b->data, b->cap);
  }
  b->data = NULL;
  b->len = 0;
  b->cap = 0;
}

/* ---------------------------------------------------------------------------------------------------------------------------
 * Time & Big-Endian Serialization
 * ------------------------------------------------------------------------------------------------------------------------ */

static int64_t now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (int64_t)t.tv_sec * 1000 + (int64_t)(t.tv_nsec / 1000000L);
}

static uint32_t read_be32(const uint8_t *p) {
  return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | (uint32_t)p[3];
}

static void write_be32(uint8_t *at, uint32_t v) {
  at[0] = (uint8_t)(v >> 24);
  at[1] = (uint8_t)(v >> 16);
  at[2] = (uint8_t)(v >> 8);
  at[3] = (uint8_t)v;
}

static void put_u32(PrivateBuf *b, uint32_t v) {
  uint8_t raw[4];
  write_be32(raw, v);
  buf_append(b, raw, 4);
}

static void put_i32(PrivateBuf *b, int32_t v) { put_u32(b, (uint32_t)v); }

static void put_f32(PrivateBuf *b, float v) {
  uint32_t bits = 0;
  memcpy(&bits, &v, sizeof bits);
  put_u32(b, bits);
}

static void put_str(PrivateBuf *b, const char *s, size_t n) {
  put_u32(b, (uint32_t)n);
  if (n > 0) buf_append(b, s, n);
}

typedef struct {
  const uint8_t *p;
  size_t left;
  bool bad;
} Cursor;

static const uint8_t *cursor_take(Cursor *c, size_t n) {
  if (c->bad || n > c->left) {
    c->bad = true;
    return NULL;
  }
  const uint8_t *out = c->p;
  c->p += n;
  c->left -= n;
  return out;
}

static uint8_t cursor_u8(Cursor *c) {
  const uint8_t *p = cursor_take(c, 1);
  return p ? p[0] : 0;
}

static uint32_t cursor_u32(Cursor *c) {
  const uint8_t *p = cursor_take(c, 4);
  return p ? read_be32(p) : 0;
}

static bool cursor_string(Cursor *c, char *dst, size_t dst_cap, size_t *out_len) {
  uint32_t n = cursor_u32(c);
  if (c->bad || n > MAX_STRING_BYTES || (size_t)n >= dst_cap) {
    c->bad = true;
    return false;
  }
  const uint8_t *bytes = cursor_take(c, n);
  if (c->bad) return false;
  for (uint32_t i = 0; i < n; i++) {
    if (bytes[i] == 0) {
      c->bad = true;
      return false;
    }
  }
  if (n > 0) memcpy(dst, bytes, n);
  dst[n] = '\0';
  if (out_len) *out_len = n;
  return true;
}

/* ---------------------------------------------------------------------------------------------------------------------------
 * Input Validation & 1-Bit PBM Polarity Inversion
 * ------------------------------------------------------------------------------------------------------------------------ */

static bool valid_abs_path(const char *s, size_t len) {
  return len > 0 && len <= MAX_STRING_BYTES && s[0] == '/';
}

static bool valid_lang_token(const char *s, size_t len) {
  if (len == 0 || len > MAX_STRING_BYTES) return false;
  for (size_t i = 0; i < len; i++) {
    unsigned char ch = (unsigned char)s[i];
    bool ok = (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') ||
              ch == '_' || ch == '+' || ch == '-';
    if (!ok) return false;
  }
  return true;
}

typedef struct {
  uint32_t width;
  uint32_t height;
  uint8_t pixel_format;
  uint32_t stride;
  uint32_t pixel_bytes;
  const uint8_t *pixels;
} ImageSpec;

static bool validate_image_spec(const ImageSpec *img, const char **reason) {
  if (img->width == 0 || img->height == 0) {
    *reason = "image width and height must be positive";
    return false;
  }
  if (img->width > MAX_IMAGE_DIM || img->height > MAX_IMAGE_DIM) {
    *reason = "image dimension exceeds MAX_IMAGE_DIM";
    return false;
  }
  uint64_t pixels = (uint64_t)img->width * (uint64_t)img->height;
  if (pixels > MAX_IMAGE_PIXELS) {
    *reason = "image pixel count exceeds MAX_IMAGE_PIXELS";
    return false;
  }
  uint64_t min_stride = 0;
  if (img->pixel_format == PIXEL_FMT_PBM_1BIT) {
    min_stride = ((uint64_t)img->width + 7ULL) / 8ULL;
  } else if (img->pixel_format == PIXEL_FMT_GRAY8) {
    min_stride = (uint64_t)img->width;
  } else if (img->pixel_format == PIXEL_FMT_RGB24) {
    min_stride = (uint64_t)img->width * 3ULL;
  } else {
    *reason = "unsupported pixel_format";
    return false;
  }
  if ((uint64_t)img->stride < min_stride) {
    *reason = "stride is smaller than minimum row bytes";
    return false;
  }
  uint64_t expected_bytes = (uint64_t)img->stride * (uint64_t)img->height;
  if (expected_bytes > MAX_FRAME_BYTES || expected_bytes != (uint64_t)img->pixel_bytes) {
    *reason = "stride * height does not match pixel_bytes";
    return false;
  }
  return true;
}

/* Converts Netpbm P4 (1=black, 0=white, MSB-first) to Tesseract 1-bit polarity (1=white, 0=black).
 * Trailing padding bits past `width` on each row are normalized to 1 (white). */
static void invert_pbm_to_tesseract_1bit(const uint8_t *src, uint8_t *dst, uint32_t width, uint32_t height, uint32_t stride) {
  uint32_t rem = width & 7u;
  uint8_t pad_mask = rem == 0 ? 0u : (uint8_t)(0xffu >> rem);
  uint32_t last_byte_idx = (width - 1u) >> 3u;
  for (uint32_t y = 0; y < height; y++) {
    const uint8_t *srow = src + (size_t)y * stride;
    uint8_t *drow = dst + (size_t)y * stride;
    for (uint32_t x = 0; x < stride; x++) {
      drow[x] = (uint8_t)(~srow[x]);
    }
    if (pad_mask != 0 && last_byte_idx < stride) {
      drow[last_byte_idx] |= pad_mask;
    }
    for (uint32_t x = last_byte_idx + 1u; x < stride; x++) {
      drow[x] = 0xffu;
    }
  }
}

/* ---------------------------------------------------------------------------------------------------------------------------
 * Blocking Pipe I/O
 * ------------------------------------------------------------------------------------------------------------------------ */

/* Reads exactly n bytes. Returns 1 on full read, 0 on clean EOF at offset 0, -1 on truncated EOF or I/O error. */
static int read_exact(int fd, uint8_t *dst, size_t n) {
  size_t got = 0;
  while (got < n) {
    ssize_t r = read(fd, dst + got, n - got);
    if (r < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (r == 0) return got == 0 ? 0 : -1;
    got += (size_t)r;
  }
  return 1;
}

static bool skip_exact(int fd, uint64_t n) {
  uint8_t trash[SKIP_CHUNK_BYTES];
  while (n > 0) {
    size_t want = n < sizeof trash ? (size_t)n : sizeof trash;
    ssize_t r = read(fd, trash, want);
    if (r < 0) {
      if (errno == EINTR) continue;
      wipe_mem(trash, sizeof trash);
      return false;
    }
    if (r == 0) {
      wipe_mem(trash, sizeof trash);
      return false;
    }
    n -= (uint64_t)r;
  }
  wipe_mem(trash, sizeof trash);
  return true;
}

static bool write_all(int fd, const uint8_t *src, size_t n) {
  size_t sent = 0;
  while (sent < n) {
    ssize_t w = write(fd, src + sent, n - sent);
    if (w < 0) {
      if (errno == EINTR) continue;
      return false;
    }
    sent += (size_t)w;
  }
  return true;
}

static bool send_frame(uint8_t type, uint32_t id, const PrivateBuf *body) {
  uint8_t head[9];
  write_be32(head, (uint32_t)(5u + body->len));
  head[4] = type;
  write_be32(head + 5, id);
  if (!write_all(STDOUT_FILENO, head, sizeof head)) return false;
  if (body->len > 0 && !write_all(STDOUT_FILENO, body->data, body->len)) return false;
  return true;
}

static bool send_result(uint32_t id, uint32_t kind, int32_t mean_conf,
                        const char *utf8, size_t utf8_len,
                        const char *tsv, size_t tsv_len,
                        const char *markup, size_t markup_len,
                        const char *err, size_t err_len) {
  PrivateBuf reply = {0};
  size_t total = 24u + utf8_len + tsv_len + markup_len + err_len;
  buf_reserve(&reply, total);
  put_u32(&reply, kind);
  put_i32(&reply, mean_conf);
  put_u32(&reply, (uint32_t)utf8_len);
  put_u32(&reply, (uint32_t)tsv_len);
  put_u32(&reply, (uint32_t)markup_len);
  put_u32(&reply, (uint32_t)err_len);
  if (utf8_len > 0) buf_append(&reply, utf8, utf8_len);
  if (tsv_len > 0) buf_append(&reply, tsv, tsv_len);
  if (markup_len > 0) buf_append(&reply, markup, markup_len);
  if (err_len > 0) buf_append(&reply, err, err_len);
  bool ok = send_frame(FRAME_RESULT, id, &reply);
  buf_release(&reply);
  return ok;
}

static bool send_osd_result(uint32_t id, uint32_t kind, int32_t orient_deg,
                            float orient_conf, float script_conf,
                            const char *script_name, const char *err) {
  PrivateBuf reply = {0};
  size_t script_len = script_name ? strlen(script_name) : 0;
  size_t err_len = err ? strlen(err) : 0;
  buf_reserve(&reply, 24u + script_len + err_len);
  put_u32(&reply, kind);
  put_i32(&reply, orient_deg);
  put_f32(&reply, orient_conf);
  put_f32(&reply, script_conf);
  put_str(&reply, script_name ? script_name : "", script_len);
  put_str(&reply, err ? err : "", err_len);
  bool ok = send_frame(FRAME_OSD_RESULT, id, &reply);
  buf_release(&reply);
  return ok;
}

/* ---------------------------------------------------------------------------------------------------------------------------
 * In-Process LRU Session Cache (MAX_CACHED_SESSIONS = 3)
 * ------------------------------------------------------------------------------------------------------------------------ */

typedef struct {
  bool used;
  uint64_t last_used;
  char tessdata_dir[MAX_STRING_BYTES + 1];
  char lang[MAX_STRING_BYTES + 1];
  uint32_t oem;
  TessBaseAPI *api;
} CachedSession;

static CachedSession sessions[MAX_CACHED_SESSIONS];
static uint64_t lru_clock = 0;

static void close_all_sessions(void) {
  for (int i = 0; i < MAX_CACHED_SESSIONS; i++) {
    if (sessions[i].used && sessions[i].api != NULL) {
      tess.end(sessions[i].api);
      tess.del(sessions[i].api);
    }
    wipe_mem(&sessions[i], sizeof sessions[i]);
  }
}

static TessBaseAPI *acquire_session(const char *tessdata_dir, const char *lang, uint32_t oem) {
  for (int i = 0; i < MAX_CACHED_SESSIONS; i++) {
    if (sessions[i].used && sessions[i].oem == oem &&
        strcmp(sessions[i].tessdata_dir, tessdata_dir) == 0 &&
        strcmp(sessions[i].lang, lang) == 0) {
      sessions[i].last_used = ++lru_clock;
      return sessions[i].api;
    }
  }
  int slot = -1;
  for (int i = 0; i < MAX_CACHED_SESSIONS; i++) {
    if (!sessions[i].used) {
      slot = i;
      break;
    }
    if (slot < 0 || sessions[i].last_used < sessions[slot].last_used) {
      slot = i;
    }
  }
  if (sessions[slot].used && sessions[slot].api != NULL) {
    tess.end(sessions[slot].api);
    tess.del(sessions[slot].api);
    wipe_mem(&sessions[slot], sizeof sessions[slot]);
  }
  TessBaseAPI *api = tess.create();
  if (api == NULL) return NULL;
  if (tess.init2(api, tessdata_dir, lang, (int)oem) != 0) {
    tess.del(api);
    return NULL;
  }
  (void)tess.set_variable(api, "debug_file", "/dev/null");
  sessions[slot].used = true;
  sessions[slot].last_used = ++lru_clock;
  strncpy(sessions[slot].tessdata_dir, tessdata_dir, MAX_STRING_BYTES);
  sessions[slot].tessdata_dir[MAX_STRING_BYTES] = '\0';
  strncpy(sessions[slot].lang, lang, MAX_STRING_BYTES);
  sessions[slot].lang[MAX_STRING_BYTES] = '\0';
  sessions[slot].oem = oem;
  sessions[slot].api = api;
  return api;
}

/* ---------------------------------------------------------------------------------------------------------------------------
 * Image Preparation & Recognition / OSD Handlers
 * ------------------------------------------------------------------------------------------------------------------------ */

static void set_api_image(TessBaseAPI *api, const ImageSpec *img, PrivateBuf *pbm_scratch) {
  if (img->pixel_format == PIXEL_FMT_PBM_1BIT) {
    buf_reserve(pbm_scratch, img->pixel_bytes);
    invert_pbm_to_tesseract_1bit(img->pixels, pbm_scratch->data, img->width, img->height, img->stride);
    pbm_scratch->len = img->pixel_bytes;
    tess.set_image(api, pbm_scratch->data, (int)img->width, (int)img->height, 0, (int)img->stride);
  } else {
    int bpp = img->pixel_format == PIXEL_FMT_GRAY8 ? 1 : 3;
    tess.set_image(api, img->pixels, (int)img->width, (int)img->height, bpp, (int)img->stride);
  }
}

static bool has_binary_metrics_api(void) {
  return tess.get_iterator != NULL &&
         tess.ri_delete != NULL &&
         tess.ri_get_pi != NULL &&
         tess.pi_next != NULL &&
         tess.pi_bbox != NULL &&
         tess.pi_baseline != NULL &&
         tess.pi_row_attrs != NULL;
}

/*
 * Serializes per-line bounding box, baseline endpoints, and row attributes (x_size, descenders,
 * ascenders) directly from Tesseract's ResultIterator/PageIterator without invoking GetHOCRText
 * or allocating XHTML markup. Record format (big-endian):
 *   Header (8 B): "LM01" | u32 count
 *   Record (48 B each): i32 left, top, right, bottom | u32 rec_flags
 *                       | i32 bl_x1, bl_y1, bl_x2, bl_y2 | f32 row_height, descenders, ascenders
 */
static void collect_line_metrics(TessBaseAPI *api, PrivateBuf *out) {
  static const uint8_t magic[4] = {'L', 'M', '0', '1'};
  buf_reserve(out, 8u + 48u * 16u);
  buf_append(out, magic, sizeof magic);
  put_u32(out, 0u);
  uint32_t count = 0;

  TessResultIterator *ri = tess.get_iterator(api);
  if (ri != NULL) {
    TessPageIterator *pi = tess.ri_get_pi(ri);
    if (pi != NULL) {
      do {
        int left = 0, top = 0, right = 0, bottom = 0;
        if (!tess.pi_bbox(pi, TESS_RIL_TEXTLINE, &left, &top, &right, &bottom)) continue;
        int x1 = 0, y1 = 0, x2 = 0, y2 = 0;
        uint32_t rec_flags = METRICS_REC_HAS_ROW_ATTRS;
        if (tess.pi_baseline(pi, TESS_RIL_TEXTLINE, &x1, &y1, &x2, &y2)) {
          rec_flags |= METRICS_REC_HAS_BASELINE;
        }
        float row_h = 0.0f, desc = 0.0f, asc = 0.0f;
        tess.pi_row_attrs(pi, &row_h, &desc, &asc);
        put_i32(out, (int32_t)left);
        put_i32(out, (int32_t)top);
        put_i32(out, (int32_t)right);
        put_i32(out, (int32_t)bottom);
        put_u32(out, rec_flags);
        put_i32(out, (int32_t)x1);
        put_i32(out, (int32_t)y1);
        put_i32(out, (int32_t)x2);
        put_i32(out, (int32_t)y2);
        put_f32(out, row_h);
        put_f32(out, desc);
        put_f32(out, asc);
        count++;
      } while (count < MAX_METRICS_LINES && tess.pi_next(pi, TESS_RIL_TEXTLINE));
    }
    tess.ri_delete(ri);
  }
  write_be32(out->data + 4, count);
}

static bool handle_recognize(uint32_t id, const uint8_t *body, size_t len, bool *counted_job) {
  Cursor c = {body, len, false};
  uint32_t timeout_ms = cursor_u32(&c);
  uint32_t psm = cursor_u32(&c);
  uint32_t oem = cursor_u32(&c);
  uint32_t dpi = cursor_u32(&c);
  uint32_t flags = cursor_u32(&c);

  char tessdata_dir[MAX_STRING_BYTES + 1];
  char lang[MAX_STRING_BYTES + 1];
  size_t dir_len = 0;
  size_t lang_len = 0;
  if (!cursor_string(&c, tessdata_dir, sizeof tessdata_dir, &dir_len) ||
      !cursor_string(&c, lang, sizeof lang, &lang_len)) {
    const char *msg = "malformed tessdata_dir or lang string";
    return send_result(id, KIND_REJECTED, -1, NULL, 0, NULL, 0, NULL, 0, msg, strlen(msg));
  }

  ImageSpec img;
  img.width = cursor_u32(&c);
  img.height = cursor_u32(&c);
  img.pixel_format = cursor_u8(&c);
  img.stride = cursor_u32(&c);
  img.pixel_bytes = cursor_u32(&c);
  img.pixels = cursor_take(&c, img.pixel_bytes);

  if (c.bad || c.left != 0) {
    const char *msg = "malformed or truncated recognize frame";
    return send_result(id, KIND_REJECTED, -1, NULL, 0, NULL, 0, NULL, 0, msg, strlen(msg));
  }
  if (psm >= TESS_PSM_COUNT) {
    const char *msg = "psm out of range";
    return send_result(id, KIND_REJECTED, -1, NULL, 0, NULL, 0, NULL, 0, msg, strlen(msg));
  }
  if (oem >= TESS_OEM_COUNT) {
    const char *msg = "oem out of range";
    return send_result(id, KIND_REJECTED, -1, NULL, 0, NULL, 0, NULL, 0, msg, strlen(msg));
  }
  if (dpi > MAX_DPI) {
    const char *msg = "dpi exceeds MAX_DPI";
    return send_result(id, KIND_REJECTED, -1, NULL, 0, NULL, 0, NULL, 0, msg, strlen(msg));
  }
  if ((flags & ~FLAGS_VALID_MASK) != 0 || (flags & (flags - 1u)) != 0) {
    const char *msg = "invalid markup flags";
    return send_result(id, KIND_REJECTED, -1, NULL, 0, NULL, 0, NULL, 0, msg, strlen(msg));
  }
  if (!valid_abs_path(tessdata_dir, dir_len)) {
    const char *msg = "tessdata_dir must be a non-empty absolute path";
    return send_result(id, KIND_REJECTED, -1, NULL, 0, NULL, 0, NULL, 0, msg, strlen(msg));
  }
  if (!valid_lang_token(lang, lang_len)) {
    const char *msg = "invalid lang identifier";
    return send_result(id, KIND_REJECTED, -1, NULL, 0, NULL, 0, NULL, 0, msg, strlen(msg));
  }
  const char *img_reason = NULL;
  if (!validate_image_spec(&img, &img_reason)) {
    return send_result(id, KIND_REJECTED, -1, NULL, 0, NULL, 0, NULL, 0, img_reason, strlen(img_reason));
  }
  bool use_binary_metrics = (flags & FLAG_METRICS) != 0 && has_binary_metrics_api();
  bool need_hocr = (flags & FLAG_HOCR) != 0 || ((flags & FLAG_METRICS) != 0 && !use_binary_metrics);
  if (need_hocr && tess.get_hocr == NULL) {
    const char *msg = "libtesseract does not export TessBaseAPIGetHOCRText";
    return send_result(id, KIND_ENGINE_ERROR, -1, NULL, 0, NULL, 0, NULL, 0, msg, strlen(msg));
  }
  if ((flags & FLAG_ALTO) && tess.get_alto == NULL) {
    const char *msg = "libtesseract does not export TessBaseAPIGetAltoText";
    return send_result(id, KIND_ENGINE_ERROR, -1, NULL, 0, NULL, 0, NULL, 0, msg, strlen(msg));
  }

  TessBaseAPI *api = acquire_session(tessdata_dir, lang, oem);
  if (api == NULL) {
    const char *msg = "TessBaseAPIInit2 failed";
    return send_result(id, KIND_INIT_FAILED, -1, NULL, 0, NULL, 0, NULL, 0, msg, strlen(msg));
  }

  *counted_job = true;
  tess.set_psm(api, (int)psm);

  PrivateBuf pbm_scratch = {0};
  set_api_image(api, &img, &pbm_scratch);
  if (dpi > 0) tess.set_source_res(api, (int)dpi);

  ETEXT_DESC *monitor = NULL;
  if (timeout_ms > 0 && tess.monitor_create && tess.monitor_delete && tess.monitor_set_deadline) {
    monitor = tess.monitor_create();
    if (monitor != NULL) {
      int clamped = timeout_ms > (uint32_t)INT_MAX ? INT_MAX : (int)timeout_ms;
      tess.monitor_set_deadline(monitor, clamped);
    }
  }

  int64_t started = now_ms();
  int rec_rc = tess.recognize(api, monitor);
  int64_t elapsed = now_ms() - started;

  bool timed_out = false;
  if (monitor != NULL) {
    int progress = tess.monitor_get_progress ? tess.monitor_get_progress(monitor) : 100;
    if (elapsed >= (int64_t)timeout_ms && (rec_rc != 0 || progress < 100)) {
      timed_out = true;
    }
    tess.monitor_delete(monitor);
  }

  buf_release(&pbm_scratch);

  if (timed_out) {
    tess.clear(api);
    const char *msg = "recognition deadline exceeded";
    return send_result(id, KIND_TIMEOUT, -1, NULL, 0, NULL, 0, NULL, 0, msg, strlen(msg));
  }
  if (rec_rc != 0) {
    tess.clear(api);
    const char *msg = "TessBaseAPIRecognize failed";
    return send_result(id, KIND_ENGINE_ERROR, -1, NULL, 0, NULL, 0, NULL, 0, msg, strlen(msg));
  }

  char *utf8 = tess.get_utf8(api);
  char *tsv = tess.get_tsv(api, 0);
  char *markup = NULL;
  PrivateBuf metrics_buf = {0};
  const char *markup_ptr = NULL;
  size_t markup_len = 0;
  if (use_binary_metrics) {
    collect_line_metrics(api, &metrics_buf);
    markup_ptr = (const char *)metrics_buf.data;
    markup_len = metrics_buf.len;
  } else if (need_hocr) {
    markup = tess.get_hocr(api, 0);
    markup_ptr = markup;
    markup_len = markup ? strlen(markup) : 0;
  } else if (flags & FLAG_ALTO) {
    markup = tess.get_alto(api, 0);
    markup_ptr = markup;
    markup_len = markup ? strlen(markup) : 0;
  }
  int mean_conf = tess.mean_conf(api);

  size_t utf8_len = utf8 ? strlen(utf8) : 0;
  size_t tsv_len = tsv ? strlen(tsv) : 0;

  bool over_limit = utf8_len > MAX_OUTPUT_BYTES || tsv_len > MAX_OUTPUT_BYTES - utf8_len ||
                    markup_len > MAX_OUTPUT_BYTES - utf8_len - tsv_len;

  bool ok;
  if (over_limit) {
    const char *msg = "output exceeds MAX_OUTPUT_BYTES";
    ok = send_result(id, KIND_OUTPUT_LIMIT, -1, NULL, 0, NULL, 0, NULL, 0, msg, strlen(msg));
  } else if (utf8 == NULL || tsv == NULL || ((need_hocr || (flags & FLAG_ALTO)) && markup == NULL)) {
    const char *msg = "libtesseract returned null text output";
    ok = send_result(id, KIND_ENGINE_ERROR, -1, NULL, 0, NULL, 0, NULL, 0, msg, strlen(msg));
  } else {
    ok = send_result(id, KIND_OK, (int32_t)mean_conf, utf8, utf8_len, tsv, tsv_len, markup_ptr, markup_len, NULL, 0);
  }

  buf_release(&metrics_buf);
  if (utf8) tess.delete_text(utf8);
  if (tsv) tess.delete_text(tsv);
  if (markup) tess.delete_text(markup);
  tess.clear(api);
  return ok;
}

static bool handle_osd(uint32_t id, const uint8_t *body, size_t len, bool *counted_job) {
  Cursor c = {body, len, false};
  uint32_t timeout_ms = cursor_u32(&c);
  (void)timeout_ms;

  char tessdata_dir[MAX_STRING_BYTES + 1];
  size_t dir_len = 0;
  if (!cursor_string(&c, tessdata_dir, sizeof tessdata_dir, &dir_len)) {
    return send_osd_result(id, KIND_REJECTED, 0, 0.0f, 0.0f, "", "malformed tessdata_dir string");
  }

  ImageSpec img;
  img.width = cursor_u32(&c);
  img.height = cursor_u32(&c);
  img.pixel_format = cursor_u8(&c);
  img.stride = cursor_u32(&c);
  img.pixel_bytes = cursor_u32(&c);
  img.pixels = cursor_take(&c, img.pixel_bytes);

  if (c.bad || c.left != 0) {
    return send_osd_result(id, KIND_REJECTED, 0, 0.0f, 0.0f, "", "malformed or truncated OSD frame");
  }
  if (!valid_abs_path(tessdata_dir, dir_len)) {
    return send_osd_result(id, KIND_REJECTED, 0, 0.0f, 0.0f, "", "tessdata_dir must be a non-empty absolute path");
  }
  const char *img_reason = NULL;
  if (!validate_image_spec(&img, &img_reason)) {
    return send_osd_result(id, KIND_REJECTED, 0, 0.0f, 0.0f, "", img_reason);
  }
  if (tess.detect_osd == NULL) {
    return send_osd_result(id, KIND_ENGINE_ERROR, 0, 0.0f, 0.0f, "", "libtesseract does not export TessBaseAPIDetectOrientationScript");
  }

  TessBaseAPI *api = acquire_session(tessdata_dir, "osd", TESS_OEM_TESSERACT_ONLY);
  if (api == NULL) {
    return send_osd_result(id, KIND_INIT_FAILED, 0, 0.0f, 0.0f, "", "TessBaseAPIInit2(osd) failed");
  }

  *counted_job = true;
  tess.set_psm(api, TESS_PSM_OSD_ONLY);
  PrivateBuf pbm_scratch = {0};
  set_api_image(api, &img, &pbm_scratch);

  int orient_deg = 0;
  float orient_conf = 0.0f;
  const char *script_name = NULL;
  float script_conf = 0.0f;
  int detected = tess.detect_osd(api, &orient_deg, &orient_conf, &script_name, &script_conf);
  buf_release(&pbm_scratch);

  bool ok;
  if (!detected || script_name == NULL || script_name[0] == '\0') {
    ok = send_osd_result(id, KIND_TOO_FEW_CHARS, 0, 0.0f, 0.0f, "", "too few characters for orientation detection");
  } else {
    /*
     * Do NOT call TessDeleteText(script_name): TessBaseAPIDetectOrientationScript forwards directly to
     * TessBaseAPI::DetectOrientationScript (src/api/capi.cpp), which assigns a borrowed pointer into
     * api->unicharset's internal script table (unicharset.get_script_from_script_id). Freeing it
     * corrupts the persistent session's unicharset and triggers UAF/double-free on the next OSD call.
     */
    char safe_script[MAX_STRING_BYTES + 1];
    strncpy(safe_script, script_name, MAX_STRING_BYTES);
    safe_script[MAX_STRING_BYTES] = '\0';
    ok = send_osd_result(id, KIND_OK, (int32_t)orient_deg, orient_conf, script_conf, safe_script, "");
  }
  tess.clear(api);
  return ok;
}

/* ---------------------------------------------------------------------------------------------------------------------------
 * Library Loading
 * ------------------------------------------------------------------------------------------------------------------------ */

static void *open_tesseract_library(const char *requested) {
  if (requested != NULL) {
    return dlopen(requested, RTLD_NOW | RTLD_LOCAL);
  }
#ifdef __APPLE__
  static const char *const candidates[] = {
      "libtesseract.5.dylib",
      "/opt/homebrew/opt/tesseract/lib/libtesseract.5.dylib",
      "/usr/local/opt/tesseract/lib/libtesseract.5.dylib",
      "libtesseract.dylib",
  };
#else
  static const char *const candidates[] = {
      "libtesseract.so.5",
      "libtesseract.so",
  };
#endif
  for (size_t i = 0; i < sizeof candidates / sizeof candidates[0]; i++) {
    void *h = dlopen(candidates[i], RTLD_NOW | RTLD_LOCAL);
    if (h != NULL) return h;
  }
  return NULL;
}

static bool load_symbol_required(void *handle, const char *name, void **out) {
  *out = dlsym(handle, name);
  if (*out == NULL) {
    fprintf(stderr, "tesseract-runner: missing required symbol %s\n", name);
    return false;
  }
  return true;
}

static bool load_tesseract(const char *requested) {
  memset(&tess, 0, sizeof tess);
  void *h = open_tesseract_library(requested);
  if (h == NULL) {
    const char *err = dlerror();
    fprintf(stderr, "tesseract-runner: cannot load libtesseract: %s\n", err ? err : "unknown error");
    return false;
  }
  tess.dl_handle = h;
  bool ok = true;
  ok = ok && load_symbol_required(h, "TessVersion", (void **)&tess.version);
  ok = ok && load_symbol_required(h, "TessBaseAPICreate", (void **)&tess.create);
  ok = ok && load_symbol_required(h, "TessBaseAPIDelete", (void **)&tess.del);
  ok = ok && load_symbol_required(h, "TessBaseAPIInit2", (void **)&tess.init2);
  ok = ok && load_symbol_required(h, "TessBaseAPISetVariable", (void **)&tess.set_variable);
  ok = ok && load_symbol_required(h, "TessBaseAPISetPageSegMode", (void **)&tess.set_psm);
  ok = ok && load_symbol_required(h, "TessBaseAPISetImage", (void **)&tess.set_image);
  ok = ok && load_symbol_required(h, "TessBaseAPISetSourceResolution", (void **)&tess.set_source_res);
  ok = ok && load_symbol_required(h, "TessBaseAPIRecognize", (void **)&tess.recognize);
  ok = ok && load_symbol_required(h, "TessBaseAPIGetUTF8Text", (void **)&tess.get_utf8);
  ok = ok && load_symbol_required(h, "TessBaseAPIGetTsvText", (void **)&tess.get_tsv);
  ok = ok && load_symbol_required(h, "TessBaseAPIMeanTextConf", (void **)&tess.mean_conf);
  ok = ok && load_symbol_required(h, "TessBaseAPIClear", (void **)&tess.clear);
  ok = ok && load_symbol_required(h, "TessBaseAPIEnd", (void **)&tess.end);
  ok = ok && load_symbol_required(h, "TessDeleteText", (void **)&tess.delete_text);
  if (!ok) return false;

  /* Optional symbols */
  *(void **)(&tess.monitor_create) = dlsym(h, "TessMonitorCreate");
  *(void **)(&tess.monitor_delete) = dlsym(h, "TessMonitorDelete");
  *(void **)(&tess.monitor_set_deadline) = dlsym(h, "TessMonitorSetDeadlineMSecs");
  *(void **)(&tess.monitor_get_progress) = dlsym(h, "TessMonitorGetProgress");
  *(void **)(&tess.get_hocr) = dlsym(h, "TessBaseAPIGetHOCRText");
  *(void **)(&tess.get_alto) = dlsym(h, "TessBaseAPIGetAltoText");
  *(void **)(&tess.detect_osd) = dlsym(h, "TessBaseAPIDetectOrientationScript");
  *(void **)(&tess.get_iterator) = dlsym(h, "TessBaseAPIGetIterator");
  *(void **)(&tess.ri_delete) = dlsym(h, "TessResultIteratorDelete");
  *(void **)(&tess.ri_get_pi) = dlsym(h, "TessResultIteratorGetPageIterator");
  *(void **)(&tess.pi_next) = dlsym(h, "TessPageIteratorNext");
  *(void **)(&tess.pi_bbox) = dlsym(h, "TessPageIteratorBoundingBox");
  *(void **)(&tess.pi_baseline) = dlsym(h, "TessPageIteratorBaseline");
  *(void **)(&tess.pi_row_attrs) = dlsym(h, "_ZNK9tesseract12PageIterator13RowAttributesEPfS1_S1_");
  return true;
}

/* ---------------------------------------------------------------------------------------------------------------------------
 * Self-Isolation (Linux user/net/PID namespaces + PID 2 + Landlock + prctl + rlimits)
 * ------------------------------------------------------------------------------------------------------------------------ */

typedef struct {
  const char *lib_path;
  const char *tessdata_dirs[MAX_TESSDATA_DIRS];
  int tessdata_count;
  bool confine;
  bool require_confine;
  uint64_t max_jobs;
  uint64_t rlimit_as_mb;
  uint64_t rlimit_cpu;
  bool check_only;
  bool self_test;
} Config;

static bool apply_rlimits(const Config *cfg) {
  struct rlimit zero = {0, 0};
  if (setrlimit(RLIMIT_CORE, &zero) != 0) return false;
  if (cfg->confine) {
    if (setrlimit(RLIMIT_FSIZE, &zero) != 0) return false;
  }
  if (cfg->rlimit_as_mb > 0) {
    uint64_t bytes = cfg->rlimit_as_mb * 1024ULL * 1024ULL;
    struct rlimit lim = {(rlim_t)bytes, (rlim_t)bytes};
    if (setrlimit(RLIMIT_AS, &lim) != 0) return false;
  }
  if (cfg->rlimit_cpu > 0) {
    struct rlimit lim = {(rlim_t)cfg->rlimit_cpu, (rlim_t)cfg->rlimit_cpu};
    if (setrlimit(RLIMIT_CPU, &lim) != 0) return false;
  }
  return true;
}

#ifdef __linux__

static bool write_proc_file(const char *path, const char *text) {
  int fd = open(path, O_WRONLY | O_CLOEXEC);
  if (fd < 0) return false;
  size_t n = strlen(text);
  ssize_t w = write(fd, text, n);
  close(fd);
  return w == (ssize_t)n;
}

static bool enter_linux_namespaces(void) {
  uid_t uid = geteuid();
  gid_t gid = getegid();
  if (unshare(CLONE_NEWUSER | CLONE_NEWNET | CLONE_NEWPID) != 0) return false;
  prctl(PR_SET_DUMPABLE, 1, 0, 0, 0);
  if (!write_proc_file("/proc/self/setgroups", "deny")) return false;
  char map[64];
  snprintf(map, sizeof map, "0 %u 1", (unsigned)uid);
  if (!write_proc_file("/proc/self/uid_map", map)) return false;
  snprintf(map, sizeof map, "0 %u 1", (unsigned)gid);
  if (!write_proc_file("/proc/self/gid_map", map)) return false;
  return geteuid() == 0;
}

static void end_like_status(int wstatus) {
  if (WIFSIGNALED(wstatus)) {
    int sig = WTERMSIG(wstatus);
    struct rlimit zero = {0, 0};
    (void)setrlimit(RLIMIT_CORE, &zero);
    signal(sig, SIG_DFL);
    raise(sig);
    _exit(128 + sig);
  }
  _exit(WIFEXITED(wstatus) ? WEXITSTATUS(wstatus) : EXIT_CONFINE_FAILED);
}

/* Forks into PID 1 (minimal reaper) -> PID 2 (the actual runner process) inside the new PID namespace.
 * Returns only in PID 2; outer monitor and PID 1 close stdin/stdout so pipe EOF propagates immediately. */
static bool enter_pid2_process(void) {
  int report[2];
  if (pipe2(report, O_CLOEXEC) != 0) return false;
  pid_t init = fork();
  if (init < 0) {
    close(report[0]);
    close(report[1]);
    return false;
  }
  if (init == 0) {
    prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
    pid_t worker = fork();
    if (worker < 0) _exit(EXIT_CONFINE_FAILED);
    if (worker == 0) {
      close(report[0]);
      close(report[1]);
      prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
      return true;
    }
    close(report[0]);
    close(STDIN_FILENO);
    close(STDOUT_FILENO);
    int wstatus = 0;
    for (;;) {
      pid_t ended = waitpid(-1, &wstatus, 0);
      if (ended == worker) break;
      if (ended < 0 && errno != EINTR) _exit(EXIT_CONFINE_FAILED);
    }
    ssize_t w;
    do {
      w = write(report[1], &wstatus, sizeof wstatus);
    } while (w < 0 && errno == EINTR);
    _exit(0);
  }
  close(report[1]);
  close(STDIN_FILENO);
  close(STDOUT_FILENO);
  int wstatus = 0;
  ssize_t got;
  do {
    got = read(report[0], &wstatus, sizeof wstatus);
  } while (got < 0 && errno == EINTR);
  close(report[0]);
  int init_status = 0;
  while (waitpid(init, &init_status, 0) < 0 && errno == EINTR) {
  }
  if (got == (ssize_t)sizeof wstatus) end_like_status(wstatus);
  if (WIFSIGNALED(init_status)) end_like_status(init_status);
  _exit(WIFEXITED(init_status) ? WEXITSTATUS(init_status) : EXIT_CONFINE_FAILED);
}

/* Applies read-only Landlock ruleset: system paths + /dev + /proc (excluding numbered PID dirs) +
 * explicit --tessdata-dir paths + optional absolute --lib path, with ZERO writable directories. */
static bool apply_landlock_confinement(const Config *cfg) {
  int ruleset = create_landlock_ruleset(1, 1);
  if (ruleset < 0) return false;
  int failed = 0;
  for (size_t i = 0; !failed && i < sizeof CONFINE_SYSTEM_PATHS / sizeof CONFINE_SYSTEM_PATHS[0]; i++) {
    failed = allow_below(ruleset, CONFINE_SYSTEM_PATHS[i], 0, CONFINE_READ_ACCESS) != 0;
  }
  failed = failed || allow_below(ruleset, "/dev", 0, CONFINE_DEVICE_ACCESS) != 0;
  failed = failed || allow_entries(ruleset, "/proc", 1, CONFINE_DEVICE_ACCESS) != 0;
  for (int i = 0; !failed && i < cfg->tessdata_count; i++) {
    failed = allow_below(ruleset, cfg->tessdata_dirs[i], 0, CONFINE_READ_ACCESS) != 0;
  }
  if (!failed && cfg->lib_path != NULL && cfg->lib_path[0] == '/') {
    failed = allow_below(ruleset, cfg->lib_path, 0, CONFINE_READ_ACCESS) != 0;
  }
  if (failed) {
    hide_failure = "a Landlock rule could not be added";
    close(ruleset);
    release_pinned();
    return false;
  }
  if (enforce_ruleset(ruleset) != 0) {
    release_pinned();
    return false;
  }
  return true;
}

static void isolate_self(const Config *cfg) {
  pid_t original_ppid = getppid();
  prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
  if (getppid() != original_ppid) _exit(EXIT_CONFINE_FAILED);

  if (cfg->confine) {
    if (enter_linux_namespaces()) {
      prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0);
      prctl(PR_SET_DUMPABLE, 0, 0, 0, 0);
      if (!enter_pid2_process()) {
        if (cfg->require_confine) die_code(EXIT_CONFINE_FAILED, "failed to enter PID 2 process");
        write_stderr("warning: failed to enter PID 2 process");
      }
    } else if (cfg->require_confine) {
      die_code(EXIT_CONFINE_FAILED, "cannot create user/net/pid namespaces");
    } else {
      write_stderr("warning: user/net/pid namespaces unavailable");
    }

    prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0);
    if (!apply_landlock_confinement(cfg)) {
      if (cfg->require_confine) {
        fprintf(stderr, "tesseract-runner: cannot confine: %s\n", hide_failure[0] ? hide_failure : "Landlock unavailable");
        _exit(EXIT_CONFINE_FAILED);
      }
      fprintf(stderr, "tesseract-runner: warning: Landlock unavailable: %s\n", hide_failure[0] ? hide_failure : "unsupported");
    }
  }

  prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0);
  prctl(PR_SET_DUMPABLE, 0, 0, 0, 0);
  if (!apply_rlimits(cfg)) {
    if (cfg->require_confine) die_code(EXIT_CONFINE_FAILED, "cannot apply resource limits");
    write_stderr("warning: cannot apply resource limits");
  }
}

#else

static void isolate_self(const Config *cfg) {
  if (cfg->require_confine) {
    die_code(EXIT_CONFINE_FAILED, "Linux namespace and Landlock confinement is not available on this platform");
  }
  (void)apply_rlimits(cfg);
}

#endif

/* ---------------------------------------------------------------------------------------------------------------------------
 * Built-in Self-Test (Bounds, Overflow, 1-Bit Polarity, and Optional Confinement)
 * ------------------------------------------------------------------------------------------------------------------------ */

static int run_protocol_unit_self_test(void) {
  /* 1. Validate image boundary & overflow checks */
  const char *reason = NULL;
  ImageSpec spec = {0};

  spec = (ImageSpec){.width = 0, .height = 10, .pixel_format = PIXEL_FMT_GRAY8, .stride = 1, .pixel_bytes = 10};
  if (validate_image_spec(&spec, &reason)) {
    write_stderr("self-test failed: accepted width=0");
    return 1;
  }
  spec = (ImageSpec){.width = MAX_IMAGE_DIM + 1u, .height = 1, .pixel_format = PIXEL_FMT_GRAY8, .stride = MAX_IMAGE_DIM + 1u, .pixel_bytes = MAX_IMAGE_DIM + 1u};
  if (validate_image_spec(&spec, &reason)) {
    write_stderr("self-test failed: accepted width > MAX_IMAGE_DIM");
    return 1;
  }
  spec = (ImageSpec){.width = 10000, .height = 5001, .pixel_format = PIXEL_FMT_GRAY8, .stride = 10000, .pixel_bytes = 50010000};
  if (validate_image_spec(&spec, &reason)) {
    write_stderr("self-test failed: accepted pixels > MAX_IMAGE_PIXELS");
    return 1;
  }
  spec = (ImageSpec){.width = 8, .height = 2, .pixel_format = PIXEL_FMT_GRAY8, .stride = 8, .pixel_bytes = 15};
  if (validate_image_spec(&spec, &reason)) {
    write_stderr("self-test failed: accepted stride * height != pixel_bytes");
    return 1;
  }
  spec = (ImageSpec){.width = 8, .height = 2, .pixel_format = 2, .stride = 16, .pixel_bytes = 32};
  if (validate_image_spec(&spec, &reason)) {
    write_stderr("self-test failed: accepted unsupported pixel_format=2");
    return 1;
  }
  spec = (ImageSpec){.width = 9, .height = 2, .pixel_format = PIXEL_FMT_PBM_1BIT, .stride = 2, .pixel_bytes = 4};
  if (!validate_image_spec(&spec, &reason)) {
    write_stderr("self-test failed: rejected valid 9x2 1-bit PBM");
    return 1;
  }

  /* 2. Validate 1-bit PBM polarity inversion and non-byte-aligned padding bits (width=5, stride=1) */
  uint8_t pbm_src[2] = {0xA0u, 0x00u}; /* row0: 10100_000 (black,white,black,white,white); row1: all white */
  uint8_t tess_dst[2] = {0, 0};
  invert_pbm_to_tesseract_1bit(pbm_src, tess_dst, 5, 2, 1);
  /* Expected: row0 = ~(0xA0) | 0x07 = 0x5F (01011_111); row1 = 0xFF */
  if (tess_dst[0] != 0x5Fu || tess_dst[1] != 0xFFu) {
    fprintf(stderr, "tesseract-runner: self-test failed: PBM inversion got 0x%02x 0x%02x\n", tess_dst[0], tess_dst[1]);
    return 1;
  }

  /* 3. Validate path & language token checks */
  if (valid_abs_path("relative/path", 13) || !valid_abs_path("/usr/share/tessdata", 19)) {
    write_stderr("self-test failed: abs path validator");
    return 1;
  }
  if (valid_lang_token("../eng", 6) || !valid_lang_token("eng+kor_vert", 12)) {
    write_stderr("self-test failed: lang token validator");
    return 1;
  }
  return 0;
}

static int run_self_test(const Config *cfg) {
  if (run_protocol_unit_self_test() != 0) return 1;

  /* Verify confinement (if requested) + dlopen in an isolated child process. */
  pid_t pid = fork();
  if (pid < 0) {
    write_stderr("self-test: fork failed");
    return 1;
  }
  if (pid == 0) {
    if (cfg->confine || cfg->require_confine) {
      isolate_self(cfg);
    }
    if (!load_tesseract(cfg->lib_path)) _exit(EXIT_LIB_LOAD);
    const char *ver = tess.version();
    if (ver == NULL || ver[0] == '\0') _exit(1);
    _exit(0);
  }
  int wstatus = 0;
  while (waitpid(pid, &wstatus, 0) < 0 && errno == EINTR) {
  }
  if (!WIFEXITED(wstatus)) {
    fprintf(stderr, "tesseract-runner: self-test child terminated by signal %d\n", WIFSIGNALED(wstatus) ? WTERMSIG(wstatus) : -1);
    return 1;
  }
  int code = WEXITSTATUS(wstatus);
  if (code != 0) return code;
  puts("self-test ok");
  return 0;
}

/* ---------------------------------------------------------------------------------------------------------------------------
 * Main Protocol Loop
 * ------------------------------------------------------------------------------------------------------------------------ */

static int serve_frames(const Config *cfg) {
  const char *ver = tess.version();
  if (ver == NULL) ver = "unknown";
  PrivateBuf hello = {0};
  put_str(&hello, ver, strlen(ver));
  put_u32(&hello, (uint32_t)getpid());
  bool sent = send_frame(FRAME_READY, 0, &hello);
  buf_release(&hello);
  if (!sent) return 0;

  PrivateBuf frame_buf = {0};
  uint64_t jobs_done = 0;

  for (;;) {
    uint8_t len_raw[4];
    int got = read_exact(STDIN_FILENO, len_raw, 4);
    if (got == 0) break; /* Clean EOF on stdin */
    if (got < 0) {
      buf_release(&frame_buf);
      close_all_sessions();
      return EXIT_USAGE;
    }

    uint32_t frame_len = read_be32(len_raw);
    if (frame_len < 5u) {
      buf_release(&frame_buf);
      close_all_sessions();
      die_code(EXIT_USAGE, "frame length below minimum header size (5)");
    }

    uint8_t meta[5];
    if (read_exact(STDIN_FILENO, meta, 5) != 1) {
      buf_release(&frame_buf);
      close_all_sessions();
      return EXIT_USAGE;
    }
    uint8_t type = meta[0];
    uint32_t id = read_be32(meta + 1);
    uint32_t body_len = frame_len - 5u;

    if (frame_len > MAX_FRAME_BYTES) {
      const char *msg = "frame length exceeds MAX_FRAME_BYTES";
      bool replied = type == FRAME_OSD
                         ? send_osd_result(id, KIND_REJECTED, 0, 0.0f, 0.0f, "", msg)
                         : send_result(id, KIND_REJECTED, -1, NULL, 0, NULL, 0, NULL, 0, msg, strlen(msg));
      if (!replied || !skip_exact(STDIN_FILENO, body_len)) break;
      continue;
    }

    if (body_len > 0) {
      buf_reserve(&frame_buf, body_len);
      if (read_exact(STDIN_FILENO, frame_buf.data, body_len) != 1) {
        buf_release(&frame_buf);
        close_all_sessions();
        return EXIT_USAGE;
      }
      frame_buf.len = body_len;
    } else {
      frame_buf.len = 0;
    }

    bool counted = false;
    bool ok;
    if (type == FRAME_RECOGNIZE) {
      ok = handle_recognize(id, frame_buf.data, frame_buf.len, &counted);
    } else if (type == FRAME_OSD) {
      ok = handle_osd(id, frame_buf.data, frame_buf.len, &counted);
    } else {
      const char *msg = "unknown frame type";
      ok = send_result(id, KIND_REJECTED, -1, NULL, 0, NULL, 0, NULL, 0, msg, strlen(msg));
    }

    /* Wipe request payload immediately after handling (zero residual page pixels). */
    if (frame_buf.data != NULL && frame_buf.len > 0) {
      wipe_mem(frame_buf.data, frame_buf.len);
      frame_buf.len = 0;
    }
    if (frame_buf.cap > 4u * 1024u * 1024u) {
      buf_release(&frame_buf);
    }

    if (!ok) break;
    if (counted) {
      jobs_done++;
      if (cfg->max_jobs > 0 && jobs_done >= cfg->max_jobs) break;
    }
  }

  buf_release(&frame_buf);
  close_all_sessions();
  return 0;
}

/* ---------------------------------------------------------------------------------------------------------------------------
 * CLI Parsing & Entry Point
 * ------------------------------------------------------------------------------------------------------------------------ */

static bool parse_u64_arg(const char *raw, uint64_t max_val, uint64_t *out) {
  if (raw == NULL || raw[0] == '\0' || raw[0] == '-') return false;
  errno = 0;
  char *end = NULL;
  unsigned long long v = strtoull(raw, &end, 10);
  if (errno != 0 || end == raw || *end != '\0' || (uint64_t)v > max_val) return false;
  *out = (uint64_t)v;
  return true;
}

static void print_usage(void) {
  fputs(
      "usage: tesseract-runner [--check | --self-test] [--lib <path>] [--tessdata-dir <abs-path>]\n"
      "                        [--confine] [--require] [--max-jobs <N>] [--rlimit-as-mb <N>] [--rlimit-cpu <N>]\n",
      stderr);
}

int main(int argc, char **argv) {
  Config cfg;
  memset(&cfg, 0, sizeof cfg);

  for (int i = 1; i < argc; i++) {
    const char *arg = argv[i];
    if (strcmp(arg, "--check") == 0) {
      cfg.check_only = true;
    } else if (strcmp(arg, "--self-test") == 0) {
      cfg.self_test = true;
    } else if (strcmp(arg, "--confine") == 0) {
      cfg.confine = true;
    } else if (strcmp(arg, "--require") == 0) {
      cfg.require_confine = true;
      cfg.confine = true;
    } else if (strcmp(arg, "--lib") == 0 && i + 1 < argc) {
      cfg.lib_path = argv[++i];
      if (cfg.lib_path[0] == '\0') {
        print_usage();
        return EXIT_USAGE;
      }
    } else if (strcmp(arg, "--tessdata-dir") == 0 && i + 1 < argc) {
      const char *dir = argv[++i];
      if (cfg.tessdata_count >= MAX_TESSDATA_DIRS || !valid_abs_path(dir, strlen(dir))) {
        fprintf(stderr, "tesseract-runner: invalid or too many --tessdata-dir entries (max %d)\n", MAX_TESSDATA_DIRS);
        return EXIT_USAGE;
      }
      cfg.tessdata_dirs[cfg.tessdata_count++] = dir;
    } else if (strcmp(arg, "--max-jobs") == 0 && i + 1 < argc) {
      if (!parse_u64_arg(argv[++i], UINT64_MAX, &cfg.max_jobs)) {
        print_usage();
        return EXIT_USAGE;
      }
    } else if (strcmp(arg, "--rlimit-as-mb") == 0 && i + 1 < argc) {
      if (!parse_u64_arg(argv[++i], MAX_RLIMIT_AS_MB, &cfg.rlimit_as_mb)) {
        print_usage();
        return EXIT_USAGE;
      }
    } else if (strcmp(arg, "--rlimit-cpu") == 0 && i + 1 < argc) {
      if (!parse_u64_arg(argv[++i], UINT32_MAX, &cfg.rlimit_cpu)) {
        print_usage();
        return EXIT_USAGE;
      }
    } else {
      fprintf(stderr, "tesseract-runner: unrecognized argument %s\n", arg);
      print_usage();
      return EXIT_USAGE;
    }
  }

  if (cfg.check_only && cfg.self_test) {
    print_usage();
    return EXIT_USAGE;
  }

  /* Must be set BEFORE dlopen("libtesseract.so.5") so OpenMP initializes single-threaded. */
  setenv("OMP_THREAD_LIMIT", "1", 1);
  signal(SIGPIPE, SIG_IGN);

  if (cfg.check_only) {
    if (!load_tesseract(cfg.lib_path)) return EXIT_LIB_LOAD;
    const char *ver = tess.version();
    printf("%s\n", ver ? ver : "unknown");
    return 0;
  }

  if (cfg.self_test) {
    return run_self_test(&cfg);
  }

  /* Self-isolate BEFORE dlopen and BEFORE reading any frame so libtesseract / OpenMP initialize
   * strictly inside the confined PID-2 namespace with zero writable directories. */
  isolate_self(&cfg);

  if (!load_tesseract(cfg.lib_path)) return EXIT_LIB_LOAD;
  return serve_frames(&cfg);
}
