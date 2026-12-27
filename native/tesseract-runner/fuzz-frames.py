#!/usr/bin/env python3
"""Feeds mutated and random frames to tesseract-runner under ASan/UBSan and reports any crash, hang, or sanitizer finding.

  fuzz-frames.py <runs> <seed>

Compiles native/tesseract-runner/tesseract-runner.c with AddressSanitizer + UndefinedBehaviorSanitizer
and a minimal stub libtesseract shared library in a private temporary directory, then streams mutated
RECOGNIZE, OSD, oversized, and random frames into the runner. Clean exits (0) and protocol refusals (2)
are expected; any signal, timeout, or sanitizer diagnostic fails with exit status 1.
"""
import atexit
import os
import platform
import random
import shutil
import struct
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
COMPILER = os.environ.get("CC", "cc")
N = int(sys.argv[1]) if len(sys.argv) > 1 else 200
SEED = int(sys.argv[2]) if len(sys.argv) > 2 else 1
rng = random.Random(SEED)  # NOSONAR deterministic fuzzer seed

BUILD_ROOT = os.path.join(HERE, ".fuzz-build")
os.makedirs(BUILD_ROOT, exist_ok=True)
WORK_DIR = tempfile.mkdtemp(prefix="tesseract-runner-fuzz-", dir=BUILD_ROOT)
BIN = os.path.join(WORK_DIR, "tesseract-runner-asan")
LIB_EXT = ".dylib" if platform.system() == "Darwin" else ".so"
LIB = os.path.join(WORK_DIR, "stub-tesseract" + LIB_EXT)
STUB_C = os.path.join(WORK_DIR, "stub-tesseract.c")

STUB_SOURCE = r"""
#include <stdlib.h>
#include <string.h>

typedef struct TessBaseAPI { int w; int h; int psm; } TessBaseAPI;
typedef struct ETEXT_DESC { int deadline_ms; } ETEXT_DESC;

const char *TessVersion(void) { return "5.5.0-stub"; }
TessBaseAPI *TessBaseAPICreate(void) { return (TessBaseAPI *)calloc(1, sizeof(TessBaseAPI)); }
void TessBaseAPIDelete(TessBaseAPI *api) { free(api); }
int TessBaseAPIInit2(TessBaseAPI *api, const char *dp, const char *lang, int oem) {
  (void)oem;
  if (!api || !dp || !lang || strcmp(lang, "badlang") == 0) return -1;
  return 0;
}
int TessBaseAPISetVariable(TessBaseAPI *api, const char *k, const char *v) { (void)api; (void)k; (void)v; return 1; }
void TessBaseAPISetPageSegMode(TessBaseAPI *api, int psm) { if (api) api->psm = psm; }
void TessBaseAPISetImage(TessBaseAPI *api, const unsigned char *data, int w, int h, int bpp, int bpl) {
  (void)data; (void)bpp; (void)bpl;
  if (api) { api->w = w; api->h = h; }
}
void TessBaseAPISetSourceResolution(TessBaseAPI *api, int ppi) { (void)api; (void)ppi; }
int TessBaseAPIRecognize(TessBaseAPI *api, ETEXT_DESC *mon) { (void)api; (void)mon; return 0; }
static char *dup_str(const char *s) {
  size_t n = strlen(s) + 1;
  char *out = (char *)malloc(n);
  if (out) memcpy(out, s, n);
  return out;
}
char *TessBaseAPIGetUTF8Text(TessBaseAPI *api) { (void)api; return dup_str("hello\n"); }
char *TessBaseAPIGetTsvText(TessBaseAPI *api, int page) {
  (void)api; (void)page;
  return dup_str("1\t1\t0\t0\t0\t0\t0\t0\t8\t8\t-1\t\n5\t1\t1\t1\t1\t1\t0\t0\t8\t8\t95.0\thello\n");
}
char *TessBaseAPIGetHOCRText(TessBaseAPI *api, int page) { (void)api; (void)page; return dup_str("<div class='ocr_page'/>"); }
char *TessBaseAPIGetAltoText(TessBaseAPI *api, int page) { (void)api; (void)page; return dup_str("<Page/>"); }
int TessBaseAPIMeanTextConf(TessBaseAPI *api) { (void)api; return 95; }
void TessBaseAPIClear(TessBaseAPI *api) { (void)api; }
void TessBaseAPIEnd(TessBaseAPI *api) { (void)api; }
void TessDeleteText(const char *text) { free((void *)text); }
ETEXT_DESC *TessMonitorCreate(void) { return (ETEXT_DESC *)calloc(1, sizeof(ETEXT_DESC)); }
void TessMonitorDelete(ETEXT_DESC *m) { free(m); }
void TessMonitorSetDeadlineMSecs(ETEXT_DESC *m, int d) { if (m) m->deadline_ms = d; }
int TessMonitorGetProgress(ETEXT_DESC *m) { (void)m; return 100; }
int TessBaseAPIDetectOrientationScript(TessBaseAPI *api, int *deg, float *oconf, const char **script, float *sconf) {
  (void)api;
  if (deg) *deg = 90;
  if (oconf) *oconf = 12.5f;
  if (script) *script = dup_str("Latin");
  if (sconf) *sconf = 4.2f;
  return 1;
}
"""


def cleanup_build_dirs():
    shutil.rmtree(WORK_DIR, ignore_errors=True)
    try:
        os.rmdir(BUILD_ROOT)
    except OSError:
        pass


atexit.register(cleanup_build_dirs)


def build():
    with open(STUB_C, "w", encoding="utf-8") as f:
        f.write(STUB_SOURCE)
    sanitize = [
        "-std=gnu11",
        "-O1",
        "-g",
        "-fno-omit-frame-pointer",
        "-fsanitize=address,undefined",
        "-fno-sanitize-recover=undefined",
        "-Wall",
        "-Wextra",
        "-Werror",
    ]
    runner_cmd = [COMPILER, *sanitize, "-o", BIN, os.path.join(HERE, "tesseract-runner.c"), "-ldl"]
    stub_cmd = [COMPILER, "-std=gnu11", "-shared", "-fPIC", "-Wall", "-Wextra", "-Werror", "-o", LIB, STUB_C]
    for cmd in (runner_cmd, stub_cmd):
        if subprocess.run(cmd, check=False).returncode != 0:
            cleanup_build_dirs()
            sys.exit("fuzz build failed")


def pack_str(b: bytes) -> bytes:
    return struct.pack(">I", len(b)) + b


def recognize_frame(frame_id: int, fmt: int = 1, w: int = 8, h: int = 4, lang: bytes = b"eng", flags: int = 0) -> bytes:
    if fmt == 0:
        stride = (w + 7) // 8
    elif fmt == 1:
        stride = w
    else:
        stride = w * 3
    pixels = bytes([0xAA] * (stride * h))
    body = (
        struct.pack(">IIIII", 1000, 3, 1, 300, flags)
        + pack_str(b"/usr/share/tessdata")
        + pack_str(lang)
        + struct.pack(">IIBII", w, h, fmt, stride, len(pixels))
        + pixels
    )
    return struct.pack(">IBI", 5 + len(body), 1, frame_id) + body


def osd_frame(frame_id: int, w: int = 8, h: int = 4) -> bytes:
    pixels = bytes([0xFF] * (w * h))
    body = (
        struct.pack(">I", 1000)
        + pack_str(b"/usr/share/tessdata")
        + struct.pack(">IIBII", w, h, 1, w, len(pixels))
        + pixels
    )
    return struct.pack(">IBI", 5 + len(body), 2, frame_id) + body


def mutate(b: bytes) -> bytes:
    buf = bytearray(b)
    for _ in range(rng.randint(1, 6)):
        k = rng.random()
        if k < 0.45 and buf:
            buf[rng.randrange(len(buf))] ^= 1 << rng.randrange(8)
        elif k < 0.65 and buf:
            buf[rng.randrange(len(buf))] = rng.choice([0, 1, 0x7F, 0x80, 0xFF])
        elif k < 0.85:
            del buf[rng.randrange(len(buf) + 1) :]
        else:
            buf += rng.randbytes(rng.randint(1, 48))
    return bytes(buf)


def main():
    build()
    env = os.environ.copy()
    env["ASAN_OPTIONS"] = "detect_leaks=0:abort_on_error=1:halt_on_error=1"
    env["UBSAN_OPTIONS"] = "print_stacktrace=1:halt_on_error=1"

    bad = 0
    statuses = {}
    t0 = time.time()

    for n in range(N):
        choice = rng.random()
        if choice < 0.65:
            base = (
                recognize_frame(n * 3 + 1, fmt=0, w=9, h=3)
                + recognize_frame(n * 3 + 2, fmt=1, w=8, h=4, flags=rng.choice([0, 1, 2]))
                + osd_frame(n * 3 + 3)
            )
            data = mutate(base)
        elif choice < 0.85:
            # Explicit oversized/boundary headers followed by valid frame or EOF
            oversized = struct.pack(">IBI", 64 * 1024 * 1024 + 1, 1, n + 1) + b"abcd"
            data = oversized if rng.random() < 0.5 else struct.pack(">IBI", rng.choice([0, 1, 4, 0xFFFFFFFF]), 99, n + 1)
        else:
            data = rng.randbytes(rng.randint(1, 512))

        proc = subprocess.Popen(
            [BIN, "--lib", LIB],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
        )
        try:
            _out, err = proc.communicate(data, timeout=8)
        except subprocess.TimeoutExpired:
            proc.kill()
            _out, _err = proc.communicate()
            print("HANG", data.hex()[:200])
            bad += 1
            continue
        statuses[proc.returncode] = statuses.get(proc.returncode, 0) + 1
        if proc.returncode not in (0, 2) or b"Sanitizer" in err or b"runtime error" in err:
            bad += 1
            print("BAD", proc.returncode, err[:300], data.hex()[:200])

    cleanup_build_dirs()
    print("runs", N, "seed", SEED, "statuses", statuses, "problems", bad, "seconds", round(time.time() - t0, 2))
    if bad:
        sys.exit(1)


if __name__ == "__main__":
    main()
