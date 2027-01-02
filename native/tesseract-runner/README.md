# tesseract-runner

Persistent, self-isolating C11 helper that loads `libtesseract` once via `dlopen` (`RTLD_NOW | RTLD_LOCAL`) with `OMP_THREAD_LIMIT=1` and serves OCR recognition and orientation/script detection (OSD) requests over a big-endian binary frame protocol on `stdin`/`stdout`.

No compile-time `libtesseract-dev` headers are required and only `libc` and `libdl` are linked. On Linux, each runner self-isolates into its own user, network, and PID namespace (running as PID 2), enforces a read-only Landlock ruleset (system library paths + explicit `--tessdata-dir` paths, zero writable directories), sets `PR_SET_NO_NEW_PRIVS`, `PR_SET_DUMPABLE=0`, `PR_SET_PDEATHSIG=SIGKILL`, and applies `RLIMIT_CORE=0`, `RLIMIT_FSIZE=0`, and optional `RLIMIT_AS`/`RLIMIT_CPU` before calling `dlopen` or reading any frame.

## Usage

- `tesseract-runner --check [--lib <path>]`: loads `libtesseract`, prints `TessVersion()`, and exits `0`.
- `tesseract-runner --self-test [--lib <path>] [--confine] [--require] [--tessdata-dir <abs-path>]`: runs built-in bounds, overflow, 1-bit PBM polarity, and library load self-tests (plus namespace/Landlock check when `--confine` is set) and prints `self-test ok`.
- `tesseract-runner [--lib <path>] [--tessdata-dir <abs-path> ...] [--confine] [--require] [--max-jobs <N>] [--rlimit-as-mb <N>] [--rlimit-cpu <N>]`: serves binary frames on `stdin`/`stdout`.
- `build.sh <output>`: builds with `-std=gnu11 -O2 -D_FORTIFY_SOURCE=2 -fstack-protector-strong -Wall -Wextra -Werror` (plus `-fPIE -pie -Wl,-z,relro,-z,now` on Linux).
- `fuzz-frames.py <runs> <seed>`: builds the runner and an in-process stub library with ASan/UBSan and feeds mutated and random frames.

## Hard Ceilings

Every ceiling is checked before allocation with 64-bit overflow guards:

| Limit | Constant | Value |
| --- | --- | --- |
| Maximum frame payload length | `MAX_FRAME_BYTES` | `64 MiB` (`67,108,864` bytes) |
| Maximum image side | `MAX_IMAGE_DIM` | `32,768` px |
| Maximum image pixel count | `MAX_IMAGE_PIXELS` | `50,000,000` pixels |
| Maximum string field length | `MAX_STRING_BYTES` | `4,096` bytes (no embedded NUL) |
| Maximum combined output (`utf8 + tsv + markup`) | `MAX_OUTPUT_BYTES` | `32 MiB` (`33,554,432` bytes) |
| Maximum cached `TessBaseAPI*` sessions | `MAX_CACHED_SESSIONS` | `3` (LRU by `tessdata_dir, lang, oem`) |
| Maximum `--tessdata-dir` CLI entries | `MAX_TESSDATA_DIRS` | `4` |
| Maximum DPI override | `MAX_DPI` | `10,000` |
| Host worker pool size | `TESSERACT_RUNNER_MAX_WORKERS` | `min(availableCpus, floor(availableMemoryBytes / 512 MiB), 8)` |
| Host worker job recycle limit | `TESSERACT_RUNNER_DEFAULT_MAX_JOBS` | `50` (override via `TESSERACT_RUNNER_MAX_JOBS`) |
| Host worker RSS ceiling | `TESSERACT_RUNNER_MAX_RSS_MB` | `512` MiB |
| Host worker idle TTL | `TESSERACT_RUNNER_IDLE_TTL_MS` | `60,000` ms |

## Binary Frame Protocol (Big-Endian)

Envelope: `u32 frame_len | u8 type | u32 id | body` (`frame_len = 5 + body.length`). Strings are `u32 byte_len | utf8_bytes`.

- `FRAME_RECOGNIZE (1)`: `u32 timeout_ms | u32 psm | u32 oem | u32 dpi | u32 flags (bit0=hocr, bit1=alto) | str tessdata_dir | str lang | u32 width | u32 height | u8 pixel_format (0=1bit PBM P4 1=black, 1=gray8, 3=rgb24) | u32 stride | u32 pixel_bytes | pixels`
- `FRAME_OSD (2)`: `u32 timeout_ms | str tessdata_dir | u32 width | u32 height | u8 pixel_format | u32 stride | u32 pixel_bytes | pixels`
- `FRAME_READY (10)` (`id=0`): `str tesseract_version | u32 pid`
- `FRAME_RESULT (11)`: `u32 kind | i32 mean_conf | u32 utf8_len | u32 tsv_len | u32 markup_len | u32 err_len | utf8 | tsv | markup | err`
- `FRAME_OSD_RESULT (12)`: `u32 kind | i32 orient_deg | f32 orient_conf | f32 script_conf | str script_name | str err`

Result `kind` values: `0 = KIND_OK`, `1 = KIND_TIMEOUT`, `2 = KIND_OUTPUT_LIMIT`, `3 = KIND_TOO_FEW_CHARS`, `4 = KIND_ENGINE_ERROR`, `5 = KIND_REJECTED`, `6 = KIND_INIT_FAILED`.

## Refusal Table

| Condition | Code / Exit | Host handling | Test |
| --- | --- | --- | --- |
| Unknown CLI flag, missing argument value, invalid integer, non-absolute `--tessdata-dir`, or `> MAX_TESSDATA_DIRS` | Exit `2` | Backoff 30 s, fall back to WASM/CLI | `tests/tesseract-runner.test.ts` |
| `dlopen(libtesseract)` or required `dlsym` symbol missing | Exit `3` | Backoff 30 s, fall back to WASM/CLI | `tests/tesseract-runner.test.ts` |
| Namespace, PID 2, Landlock, or `rlimit` setup failed with `--require` (including macOS with `--require`) | Exit `125` | Under `STRICT_SANDBOX`, propagate `SandboxUnavailableError`; otherwise backoff 30 s and fall back | `tests/tesseract-runner.test.ts` |
| Frame length `< 5` or truncated mid-frame EOF | Exit `2` | Kill/retire worker, fail active job -> fallback | `tests/tesseract-runner.test.ts` + `fuzz-frames.py` |
| Frame length `> MAX_FRAME_BYTES` or unknown frame type | `KIND_REJECTED (5)` (frame dropped) | Reject/fallback job, keep worker alive | `tests/tesseract-runner.test.ts` + `fuzz-frames.py` |
| `width == 0`, `height == 0`, side `> MAX_IMAGE_DIM`, `width * height > MAX_IMAGE_PIXELS`, `stride * height != pixel_bytes`, invalid `psm`/`oem`/`dpi`/`flags`/`pixel_format`, non-absolute `tessdata_dir`, invalid `lang`, NUL in string, or trailing bytes | `KIND_REJECTED (5)` | Reject/fallback job, keep worker alive | `tests/tesseract-runner.test.ts` + `fuzz-frames.py` |
| `TessBaseAPIInit2` fails (missing or corrupt `.traineddata`) | `KIND_INIT_FAILED (6)` | Surface `OcrEngineUnavailableError` | `tests/tesseract-runner.test.ts` |
| `TessMonitor` deadline exceeded or host wall-clock timeout / abort | `KIND_TIMEOUT (1)` / `SIGKILL` | Kill worker process group, retire slot, surface timeout / abort | `tests/tesseract-runner.test.ts` |
| Combined output (`utf8 + tsv + markup`) `> MAX_OUTPUT_BYTES` | `KIND_OUTPUT_LIMIT (2)` | Fail job with `OcrEngineUnavailableError` (output limit) | `tests/tesseract-runner.test.ts` |
| OSD finds too few characters (`TessBaseAPIDetectOrientationScript` returns `0`) | `KIND_TOO_FEW_CHARS (3)` | Return `null` OSD reading | `tests/tesseract-runner.test.ts` |
| `TessBaseAPIRecognize` error or missing optional markup/OSD symbol | `KIND_ENGINE_ERROR (4)` | Fail/fallback job | `tests/tesseract-runner.test.ts` |
