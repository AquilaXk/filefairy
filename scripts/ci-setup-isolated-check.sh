#!/usr/bin/env bash
# Validates .github/actions/ci-setup/install-tools.sh in an isolated temporary directory.
# It checks syntax, task limits, the pinned calibre and S3 test server bounds, and runs task_calibre
# and task_s3 against stub binaries so retries, size limits, checksum checks, timeouts, diagnostics,
# cleanup and cache reuse are exercised without touching the host or the network.
#
# Usage: ci-setup-isolated-check.sh [install-tools.sh]
set -euo pipefail

if (( BASH_VERSINFO[0] < 4 )); then
  echo "ci-setup-isolated-check: requires bash 4 or newer (found $BASH_VERSION)" >&2
  exit 2
fi

SCRIPT_PATH="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.github/actions/ci-setup/install-tools.sh}"
if [ ! -f "$SCRIPT_PATH" ]; then
  echo "ci-setup-isolated-check: missing $SCRIPT_PATH" >&2
  exit 1
fi
ACTION_DIR="$(cd "$(dirname "$SCRIPT_PATH")" && pwd)"

fail() {
  echo "ci-setup-isolated-check: $*" >&2
  exit 1
}

pass() {
  echo "ci-setup-isolated-check: $*"
}

# Syntax of the setup scripts, also checked by the caller for shell files.
for shell_file in "$SCRIPT_PATH" "$ACTION_DIR/install-apt-tools.sh"; do
  [ -f "$shell_file" ] || continue
  bash -n "$shell_file" || fail "syntax error in $shell_file"
done
pass "syntax ok"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/ci-setup-check.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

export ACTION_PATH="$ACTION_DIR"
export APT_DEBS="$WORK/apt-debs"
export PIP_WHEELS="$WORK/pip-wheels"
export RELEASE_DOWNLOADS="$WORK/release-downloads"
export S3_TEST_SERVER=false
export LIBREOFFICE_SUITE=false
mkdir -p "$APT_DEBS" "$PIP_WHEELS" "$RELEASE_DOWNLOADS"

# shellcheck disable=SC1090
source "$SCRIPT_PATH"

configure || fail "configure failed"
select_tasks || fail "select_tasks failed"

# Every task has a function, a finite positive limit below ten minutes, and is reachable from the task list.
for task in "${!task_limit_seconds[@]}"; do
  declare -F "task_$task" > /dev/null || fail "no task_$task function for limit '$task'"
  limit="${task_limit_seconds[$task]}"
  [[ "$limit" =~ ^[0-9]+$ ]] || fail "task $task has non-integer limit '$limit'"
  (( limit > 0 && limit <= 600 )) || fail "task $task limit '$limit' is outside 1..600 seconds"
done
for task in "${tasks[@]}"; do
  [ -n "${task_limit_seconds[$task]:-}" ] || fail "task $task has no time limit"
  declare -F "task_$task" > /dev/null || fail "task $task has no function"
done
for task in "${tasks[@]}"; do
  [ -n "$task" ] || fail "empty task name in task list"
done
pass "task limits ok (${#task_limit_seconds[@]} tasks, selected ${#tasks[@]}, max ${task_limit_seconds[calibre]}s for calibre)"

# The calibre download must stay bounded well below its task limit.
for name in CALIBRE_MAX_DOWNLOAD_BYTES CALIBRE_FETCH_BUDGET_SECONDS CALIBRE_ATTEMPT_MAX_TIME_SECONDS CALIBRE_FETCH_ATTEMPTS CALIBRE_RETRY_BACKOFF_SECONDS; do
  value="${!name:-}"
  [[ "$value" =~ ^[0-9]+$ ]] || fail "$name must be a positive integer, got '$value'"
  (( value > 0 )) || fail "$name must be positive, got '$value'"
done
(( CALIBRE_MAX_DOWNLOAD_BYTES >= 1024 * 1024 )) || fail "CALIBRE_MAX_DOWNLOAD_BYTES is unexpectedly small: $CALIBRE_MAX_DOWNLOAD_BYTES"
worst_attempts=$(( CALIBRE_FETCH_ATTEMPTS * CALIBRE_ATTEMPT_MAX_TIME_SECONDS + (CALIBRE_FETCH_ATTEMPTS - 1) * CALIBRE_RETRY_BACKOFF_SECONDS ))
worst_budget=$(( CALIBRE_FETCH_BUDGET_SECONDS + CALIBRE_RETRY_BACKOFF_SECONDS ))
worst_fetch=$worst_attempts
(( worst_budget < worst_fetch )) && worst_fetch=$worst_budget
calibre_limit="${task_limit_seconds[calibre]}"
extraction_reserve=$(( calibre_limit - worst_fetch ))
(( extraction_reserve >= 60 )) || fail "calibre worst fetch ${worst_fetch}s leaves only ${extraction_reserve}s of its ${calibre_limit}s limit for checksum and extraction"
pass "calibre budget ok (fetch worst ${worst_fetch}s + reserve ${extraction_reserve}s = ${calibre_limit}s, max bytes ${CALIBRE_MAX_DOWNLOAD_BYTES})"

# The task must use bounded curl options and verify the pinned digest before extraction.
task_body="$(declare -f task_calibre)"
for needle in \
  '--proto =https' \
  '--proto-redir =https' \
  '--max-filesize "$CALIBRE_MAX_DOWNLOAD_BYTES"' \
  '--connect-timeout' \
  '--max-time "$attempt_max"' \
  '--speed-limit' \
  '--speed-time' \
  'RELEASE_DOWNLOADS' \
  'sha256sum -c'; do
  case "$task_body" in
    *"$needle"*) ;;
    *) fail "task_calibre is missing bounded download element: $needle" ;;
  esac
done
if grep -Eq '(^|[^[:alnum:]_])(while|until)([^[:alnum:]_]|$)' "$SCRIPT_PATH"; then
  fail "install-tools.sh contains an open-ended loop"
fi
grep -q 'timeout --kill-after=' "$SCRIPT_PATH" || fail "install-tools.sh does not bound tasks with timeout --kill-after"

STUB_BIN="$WORK/bin"
mkdir -p "$STUB_BIN"

cat > "$STUB_BIN/sudo" <<'EOF'
#!/usr/bin/env bash
printf 'sudo %s\n' "$*" >> "$STUB_LOG"
exit 0
EOF

cat > "$STUB_BIN/ebook-convert" <<'EOF'
#!/usr/bin/env bash
printf 'ebook-convert (stub) %s\n' "$*"
exit 0
EOF

cat > "$STUB_BIN/sleep" <<'EOF'
#!/usr/bin/env bash
printf 'sleep %s\n' "$*" >> "$STUB_LOG"
exit 0
EOF

cat > "$STUB_BIN/curl" <<'EOF'
#!/usr/bin/env bash
printf 'curl %s\n' "$*" >> "$STUB_LOG"
out=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    *) shift ;;
  esac
done
case "${STUB_CURL_MODE:-}" in
  success)
    printf '%s' "$STUB_ARCHIVE_BYTES" > "$out"
    exit 0
    ;;
  fail_once)
    if [ ! -f "$STUB_STATE" ]; then
      : > "$STUB_STATE"
      exit 28
    fi
    printf '%s' "$STUB_ARCHIVE_BYTES" > "$out"
    exit 0
    ;;
  fail_always)
    exit 28
    ;;
  too_large)
    exit 63
    ;;
  wrong_sha)
    printf 'wrong-archive-bytes' > "$out"
    exit 0
    ;;
  *)
    exit 99
    ;;
esac
EOF
chmod 755 "$STUB_BIN/sudo" "$STUB_BIN/ebook-convert" "$STUB_BIN/sleep" "$STUB_BIN/curl"

if ! sha256sum --version 2> /dev/null | grep -q 'GNU coreutils'; then
  if command -v gsha256sum > /dev/null 2>&1; then
    ln -sf "$(command -v gsha256sum)" "$STUB_BIN/sha256sum"
  elif [ -x /opt/homebrew/opt/coreutils/libexec/gnubin/sha256sum ]; then
    ln -sf /opt/homebrew/opt/coreutils/libexec/gnubin/sha256sum "$STUB_BIN/sha256sum"
  elif [ -x /usr/local/opt/coreutils/libexec/gnubin/sha256sum ]; then
    ln -sf /usr/local/opt/coreutils/libexec/gnubin/sha256sum "$STUB_BIN/sha256sum"
  elif command -v shasum > /dev/null 2>&1; then
    cat > "$STUB_BIN/sha256sum" <<'EOF'
#!/usr/bin/env bash
args=()
for arg in "$@"; do
  case "$arg" in
    --check) args+=(-c) ;;
    --status) args+=(-s) ;;
    *) args+=("$arg") ;;
  esac
done
exec shasum -a 256 ${args[@]+"${args[@]}"}
EOF
    chmod 755 "$STUB_BIN/sha256sum"
  fi
fi

if ! timeout --version 2> /dev/null | grep -q 'GNU coreutils'; then
  if command -v gtimeout > /dev/null 2>&1; then
    ln -sf "$(command -v gtimeout)" "$STUB_BIN/timeout"
  elif [ -x /opt/homebrew/opt/coreutils/libexec/gnubin/timeout ]; then
    ln -sf /opt/homebrew/opt/coreutils/libexec/gnubin/timeout "$STUB_BIN/timeout"
  elif [ -x /usr/local/opt/coreutils/libexec/gnubin/timeout ]; then
    ln -sf /usr/local/opt/coreutils/libexec/gnubin/timeout "$STUB_BIN/timeout"
  fi
fi
PATH="$STUB_BIN:$PATH" timeout --kill-after=1s 1s true 2> /dev/null \
  || fail "timeout with --kill-after support is required (install coreutils or run in container)"

sha256_stdin() {
  if command -v sha256sum > /dev/null 2>&1; then
    sha256sum | awk '{print $1}'
  elif command -v shasum > /dev/null 2>&1; then
    shasum -a 256 | awk '{print $1}'
  else
    fail "neither sha256sum nor shasum is available"
  fi
}

FAKE_BYTES="fake-calibre-archive-for-local-check"
FAKE_SHA="$(printf '%s' "$FAKE_BYTES" | sha256_stdin)"
[[ "$FAKE_SHA" =~ ^[0-9a-f]{64}$ ]] || fail "could not compute a test SHA-256"

run_calibre_case() {
  local name="$1" mode="$2" sha="$3" preinstall="$4"
  local case_dir="$WORK/case-$name"
  local release_dir="$case_dir/release"
  local log="$case_dir/calls.log"
  local output="$case_dir/output"
  mkdir -p "$release_dir"
  export RELEASE_DOWNLOADS="$release_dir"
  export CALIBRE_SHA256="$sha"
  export STUB_CURL_MODE="$mode"
  export STUB_LOG="$log"
  export STUB_STATE="$case_dir/state"
  export STUB_ARCHIVE_BYTES="$FAKE_BYTES"
  : > "$log"
  if [ "$preinstall" = valid ]; then
    printf '%s' "$FAKE_BYTES" > "$release_dir/calibre-$CALIBRE_VERSION-x86_64.txz"
  elif [ "$preinstall" = corrupt ]; then
    printf 'corrupt-cached-archive' > "$release_dir/calibre-$CALIBRE_VERSION-x86_64.txz"
  fi
  set +e
  ( PATH="$STUB_BIN:$PATH" task_calibre ) > "$output" 2>&1
  CASE_STATUS=$?
  set -e
  CASE_DIR="$case_dir"
  CASE_LOG="$log"
  CASE_OUTPUT="$output"
  CASE_RELEASE="$release_dir"
  CASE_ARCHIVE="$release_dir/calibre-$CALIBRE_VERSION-x86_64.txz"
}

count_calls() {
  local pattern="$1"
  if [ -f "$CASE_LOG" ]; then
    grep -c -- "$pattern" "$CASE_LOG" || true
  else
    printf '0\n'
  fi
}

# 1. A cold fetch succeeds, keeps the archive in RELEASE_DOWNLOADS, and passes the bounded curl options.
run_calibre_case success success "$FAKE_SHA" none
[ "$CASE_STATUS" -eq 0 ] || fail "cold fetch case failed: $(cat "$CASE_OUTPUT")"
[ "$(count_calls '^curl ')" -eq 1 ] || fail "cold fetch case: expected 1 curl call, got $(count_calls '^curl ')"
[ -f "$CASE_ARCHIVE" ] || fail "cold fetch case: archive was not kept in RELEASE_DOWNLOADS"
for needle in \
  '--proto =https' \
  '--proto-redir =https' \
  '--tlsv1.2' \
  "--max-filesize $CALIBRE_MAX_DOWNLOAD_BYTES" \
  '--connect-timeout 15' \
  "--max-time $CALIBRE_ATTEMPT_MAX_TIME_SECONDS" \
  '--speed-limit 10240' \
  '--speed-time 20' \
  "https://github.com/kovidgoyal/calibre/releases/download/v$CALIBRE_VERSION/calibre-$CALIBRE_VERSION-x86_64.txz"; do
  grep -Fq -- "$needle" "$CASE_LOG" || fail "cold fetch curl call is missing '$needle': $(cat "$CASE_LOG")"
done
grep -Fq 'tar -xJf' "$CASE_LOG" || fail "cold fetch case: extraction was not invoked"
grep -Fq 'ln -sf' "$CASE_LOG" || fail "cold fetch case: link step was not invoked"

# 2. A valid cached archive skips the network.
run_calibre_case cached fail_always "$FAKE_SHA" valid
[ "$CASE_STATUS" -eq 0 ] || fail "cached archive case failed: $(cat "$CASE_OUTPUT")"
[ "$(count_calls '^curl ')" -eq 0 ] || fail "cached archive case fetched over the network"
grep -Fq 'tar -xJf' "$CASE_LOG" || fail "cached archive case: extraction was not invoked"

# 3. A corrupt cached archive is replaced by a fresh fetch.
run_calibre_case corrupt_cache success "$FAKE_SHA" corrupt
[ "$CASE_STATUS" -eq 0 ] || fail "corrupt cached archive case failed: $(cat "$CASE_OUTPUT")"
[ "$(count_calls '^curl ')" -eq 1 ] || fail "corrupt cached archive case did not refetch exactly once"
[ "$(cat "$CASE_ARCHIVE")" = "$FAKE_BYTES" ] || fail "corrupt cached archive case did not replace the archive"

# 4. A failed attempt is retried within the attempt and backoff bounds.
run_calibre_case retry fail_once "$FAKE_SHA" none
[ "$CASE_STATUS" -eq 0 ] || fail "retry case failed: $(cat "$CASE_OUTPUT")"
[ "$(count_calls '^curl ')" -eq 2 ] || fail "retry case: expected 2 curl calls, got $(count_calls '^curl ')"
[ "$(count_calls '^sleep ')" -eq 1 ] || fail "retry case: expected 1 backoff sleep"

# 5. An oversized archive (curl status 63) fails at once without retrying.
run_calibre_case too_large too_large "$FAKE_SHA" none
[ "$CASE_STATUS" -ne 0 ] || fail "too_large case unexpectedly succeeded"
[ "$(count_calls '^curl ')" -eq 1 ] || fail "too_large case retried after status 63"
grep -Fq "exceeds $CALIBRE_MAX_DOWNLOAD_BYTES bytes" "$CASE_OUTPUT" || fail "too_large case did not name its byte bound: $(cat "$CASE_OUTPUT")"
[ ! -e "$CASE_ARCHIVE" ] || fail "too_large case left an archive behind"

# 6. Exhausted attempts use the full attempt count and fail cleanly.
run_calibre_case exhausted fail_always "$FAKE_SHA" none
[ "$CASE_STATUS" -ne 0 ] || fail "exhausted case unexpectedly succeeded"
[ "$(count_calls '^curl ')" -eq "$CALIBRE_FETCH_ATTEMPTS" ] || fail "exhausted case: expected $CALIBRE_FETCH_ATTEMPTS curl calls, got $(count_calls '^curl ')"
[ "$(count_calls '^sleep ')" -eq $(( CALIBRE_FETCH_ATTEMPTS - 1 )) ] || fail "exhausted case: unexpected backoff count $(count_calls '^sleep ')"
grep -Fq "failed to download" "$CASE_OUTPUT" || fail "exhausted case did not explain the failure: $(cat "$CASE_OUTPUT")"
[ ! -e "$CASE_ARCHIVE" ] || fail "exhausted case left an archive behind"

# 7. An archive with the wrong digest is refused before extraction and deleted.
run_calibre_case wrong_sha wrong_sha "$FAKE_SHA" none
[ "$CASE_STATUS" -ne 0 ] || fail "wrong_sha case unexpectedly succeeded"
if grep -Fq 'tar -xJf' "$CASE_LOG"; then fail "wrong_sha case extracted a bad archive"; fi
[ ! -e "$CASE_ARCHIVE" ] || fail "wrong_sha case left a bad archive behind"

# 8. The per-attempt curl timeout is capped by the remaining fetch budget.
saved_budget="$CALIBRE_FETCH_BUDGET_SECONDS"
saved_attempt="$CALIBRE_ATTEMPT_MAX_TIME_SECONDS"
saved_attempts="$CALIBRE_FETCH_ATTEMPTS"
CALIBRE_FETCH_BUDGET_SECONDS=2
CALIBRE_ATTEMPT_MAX_TIME_SECONDS=150
CALIBRE_FETCH_ATTEMPTS=1
run_calibre_case budget success "$FAKE_SHA" none
CALIBRE_FETCH_BUDGET_SECONDS="$saved_budget"
CALIBRE_ATTEMPT_MAX_TIME_SECONDS="$saved_attempt"
CALIBRE_FETCH_ATTEMPTS="$saved_attempts"
[ "$CASE_STATUS" -eq 0 ] || fail "budget case failed: $(cat "$CASE_OUTPUT")"
grep -Fq -- '--max-time 2' "$CASE_LOG" || fail "budget case did not cap --max-time by the remaining budget: $(cat "$CASE_LOG")"

pass "calibre fetch scenarios ok (cold, cache hit, corrupt cache, retry, oversized, exhausted, wrong digest, budget cap)"

# S3 test server pin, limits, exported helpers, and failure-path scenarios.
S3_PIN_FILE="$ACTION_DIR/s3-test-server-image.txt"
[ -f "$S3_PIN_FILE" ] || fail "missing $S3_PIN_FILE"
[ "$(wc -l < "$S3_PIN_FILE" | tr -d '[:space:]')" -eq 1 ] || fail "$S3_PIN_FILE must contain exactly one line"
S3_PIN_VALUE="$(tr -d '[:space:]' < "$S3_PIN_FILE")"
[[ "$S3_PIN_VALUE" =~ ^[a-z0-9./_-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$ ]] \
  || fail "$S3_PIN_FILE must hold one image reference pinned by sha256 digest, got '$S3_PIN_VALUE'"

for name in \
  S3_PULL_ATTEMPTS \
  S3_PULL_TIMEOUT_SECONDS \
  S3_PULL_BACKOFF_SECONDS \
  S3_LOAD_TIMEOUT_SECONDS \
  S3_SAVE_TIMEOUT_SECONDS \
  S3_RUN_TIMEOUT_SECONDS \
  S3_HEALTH_ATTEMPTS \
  S3_HEALTH_INTERVAL_SECONDS \
  S3_HEALTH_CURL_TIMEOUT_SECONDS \
  S3_SIGV4_CURL_TIMEOUT_SECONDS; do
  value="${!name:-}"
  [[ "$value" =~ ^[0-9]+$ ]] || fail "$name must be a positive integer, got '$value'"
  (( value > 0 )) || fail "$name must be positive, got '$value'"
done
(( S3_RUN_TIMEOUT_SECONDS >= 90 )) \
  || fail "S3_RUN_TIMEOUT_SECONDS=${S3_RUN_TIMEOUT_SECONDS}s is too tight for parallel setup I/O contention (minimum 90s)"
(( S3_LOAD_TIMEOUT_SECONDS >= 45 )) \
  || fail "S3_LOAD_TIMEOUT_SECONDS=${S3_LOAD_TIMEOUT_SECONDS}s is too tight for parallel setup I/O contention (minimum 45s)"
(( S3_SAVE_TIMEOUT_SECONDS >= 45 )) \
  || fail "S3_SAVE_TIMEOUT_SECONDS=${S3_SAVE_TIMEOUT_SECONDS}s is too tight for parallel setup I/O contention (minimum 45s)"

s3_backoff=$(( S3_PULL_BACKOFF_SECONDS * S3_PULL_ATTEMPTS * (S3_PULL_ATTEMPTS - 1) / 2 ))
s3_worst_pull=$(( S3_PULL_ATTEMPTS * S3_PULL_TIMEOUT_SECONDS + s3_backoff ))
s3_worst_health=$(( S3_HEALTH_ATTEMPTS * (S3_HEALTH_CURL_TIMEOUT_SECONDS + S3_HEALTH_INTERVAL_SECONDS) ))
s3_worst_sigv4=$(( 2 * S3_SIGV4_CURL_TIMEOUT_SECONDS ))
s3_worst_total=$(( s3_worst_pull + S3_LOAD_TIMEOUT_SECONDS + S3_SAVE_TIMEOUT_SECONDS + S3_RUN_TIMEOUT_SECONDS + s3_worst_health + s3_worst_sigv4 ))
s3_limit="${task_limit_seconds[s3]}"
s3_reserve=$(( s3_limit - s3_worst_total ))
(( s3_reserve >= 15 )) \
  || fail "s3 worst case ${s3_worst_total}s leaves only ${s3_reserve}s of its ${s3_limit}s limit"
pass "s3 budget ok (load ${S3_LOAD_TIMEOUT_SECONDS}s + pull ${s3_worst_pull}s + save ${S3_SAVE_TIMEOUT_SECONDS}s + run ${S3_RUN_TIMEOUT_SECONDS}s + health ${s3_worst_health}s + sigv4 ${s3_worst_sigv4}s = ${s3_worst_total}s, reserve ${s3_reserve}s, limit ${s3_limit}s)"

for fn in task_s3 s3_pull_image s3_obtain_image s3_start_container s3_wait_live s3_sign s3_check_signatures; do
  bash -c "declare -F $fn > /dev/null" || fail "$fn is not exported for the bounded task shell"
done
s3_start_body="$(declare -f s3_start_container)"
for needle in \
  'timeout --kill-after=' \
  '--pull=never' \
  'timed out after' \
  'docker ps -a' \
  'docker logs s3-test-server' \
  'docker rm -f s3-test-server'; do
  case "$s3_start_body" in
    *"$needle"*) ;;
    *) fail "s3_start_container is missing required guard element: $needle" ;;
  esac
done
s3_obtain_body="$(declare -f s3_obtain_image)"
for needle in 'timeout --kill-after=' 'S3_LOAD_TIMEOUT_SECONDS' 'S3_SAVE_TIMEOUT_SECONDS'; do
  case "$s3_obtain_body" in
    *"$needle"*) ;;
    *) fail "s3_obtain_image is missing bounded load/save element: $needle" ;;
  esac
done

S3_STUB_BIN="$WORK/s3-bin"
mkdir -p "$S3_STUB_BIN"
for tool in sha256sum timeout; do
  if [ -e "$STUB_BIN/$tool" ]; then
    ln -sf "$STUB_BIN/$tool" "$S3_STUB_BIN/$tool"
  fi
done
ln -sf "$STUB_BIN/sleep" "$S3_STUB_BIN/sleep"

cat > "$S3_STUB_BIN/docker" <<'EOF'
#!/usr/bin/env bash
printf 'docker %s\n' "$*" >> "$STUB_LOG"
case "$1" in
  pull)
    if [ -n "${STUB_DOCKER_PULL_FAILS:-}" ]; then
      echo "toomanyrequests" >&2
      exit 1
    fi
    exit 0
    ;;
  load)
    if [ "${STUB_DOCKER_LOAD_MODE:-ok}" = timeout ]; then
      exit 124
    elif [ "${STUB_DOCKER_LOAD_MODE:-ok}" = fail ]; then
      echo "load failed" >&2
      exit 1
    fi
    echo "Loaded image: easyconvert-s3-test-server:pinned"
    exit 0
    ;;
  save)
    shift
    out=""
    while [ "$#" -gt 0 ]; do
      if [ "$1" = -o ]; then
        out="$2"
        shift 2
      else
        shift
      fi
    done
    if [ -n "$out" ]; then
      printf 's3-image-tar-bytes' > "$out"
    fi
    if [ "${STUB_DOCKER_SAVE_MODE:-ok}" = timeout ]; then
      exit 124
    fi
    exit 0
    ;;
  image|tag|rm)
    exit 0
    ;;
  ps)
    echo "CONTAINER ID   IMAGE   STATUS   NAMES"
    echo "deadbeef0000   easyconvert-s3-test-server:pinned   Created   s3-test-server"
    exit 0
    ;;
  logs)
    echo "stub s3 container log"
    exit 0
    ;;
  run)
    case "${STUB_DOCKER_RUN_MODE:-ok}" in
      ok)
        echo "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
        exit 0
        ;;
      timeout)
        exit 124
        ;;
      hang)
        /bin/sleep 5
        exit 0
        ;;
      error)
        echo "docker: Error response from daemon: simulated start failure" >&2
        exit 125
        ;;
    esac
    ;;
esac
exit 0
EOF

cat > "$S3_STUB_BIN/curl" <<'EOF'
#!/usr/bin/env bash
printf 'curl %s\n' "$*" >> "$STUB_LOG"
case "$*" in
  *minio/health/live*)
    if [ -n "${STUB_S3_HEALTH_FAILS:-}" ]; then
      exit 22
    fi
    exit 0
    ;;
  *wrong-*)
    printf '%s' "${STUB_S3_WRONG_SECRET_CODE:-403}"
    exit 0
    ;;
  *)
    printf '%s' "${STUB_S3_BUCKET_CODE:-200}"
    exit 0
    ;;
esac
EOF
chmod 755 "$S3_STUB_BIN/docker" "$S3_STUB_BIN/curl"

run_s3_case() {
  local name="$1" cache_mode="$2" load_mode="$3" run_mode="$4" wrong_code="${5:-403}" save_mode="${6:-ok}"
  local case_dir="$WORK/s3-case-$name"
  local cache_dir="$case_dir/image-cache"
  local log="$case_dir/calls.log"
  local output="$case_dir/output"
  mkdir -p "$case_dir"
  : > "$log"
  if [ "$cache_mode" = valid ] || [ "$cache_mode" = corrupt ]; then
    mkdir -p "$cache_dir"
    if [ "$cache_mode" = valid ]; then
      printf 's3-image-tar-bytes' > "$cache_dir/image.tar"
      (cd "$cache_dir" && PATH="$S3_STUB_BIN:$PATH" sha256sum image.tar > image.tar.sha256)
    else
      printf 'truncated-tar' > "$cache_dir/image.tar"
      printf '0000000000000000000000000000000000000000000000000000000000000000  image.tar\n' > "$cache_dir/image.tar.sha256"
    fi
  fi
  set +e
  (
    export PATH="$S3_STUB_BIN:$PATH"
    export S3_TEST_SERVER=true
    export STORAGE_TEST_S3_ENDPOINT=http://127.0.0.1:9000
    export STORAGE_TEST_S3_ACCESS_KEY_ID=test-id
    export STORAGE_TEST_S3_SECRET_ACCESS_KEY=test-secret
    export STORAGE_TEST_S3_BUCKET=test-bucket
    export S3_IMAGE_CACHE_DIR="$cache_dir"
    export STUB_LOG="$log"
    export STUB_DOCKER_LOAD_MODE="$load_mode"
    export STUB_DOCKER_SAVE_MODE="$save_mode"
    export STUB_DOCKER_RUN_MODE="$run_mode"
    export STUB_S3_WRONG_SECRET_CODE="$wrong_code"
    configure && task_s3
  ) > "$output" 2>&1
  CASE_STATUS=$?
  set -e
  CASE_LOG="$log"
  CASE_OUTPUT="$output"
  CASE_CACHE="$cache_dir"
}

# 1. Cold pull caches the image and starts with --pull=never.
run_s3_case cold none ok ok
[ "$CASE_STATUS" -eq 0 ] || fail "s3 cold case failed: $(cat "$CASE_OUTPUT")"
[ "$(count_calls '^docker pull ')" -eq 1 ] || fail "s3 cold case: expected 1 pull, got $(count_calls '^docker pull ')"
grep -Fq -- '--pull=never' "$CASE_LOG" || fail "s3 cold case: docker run did not pass --pull=never"
[ -f "$CASE_CACHE/image.tar" ] && [ -f "$CASE_CACHE/image.tar.sha256" ] || fail "s3 cold case did not write cache artifacts"

# 2. Valid cache skips docker pull and starts from the cached image.
run_s3_case cached valid ok ok
[ "$CASE_STATUS" -eq 0 ] || fail "s3 cached case failed: $(cat "$CASE_OUTPUT")"
[ "$(count_calls '^docker pull ')" -eq 0 ] || fail "s3 cached case pulled from registry on a cache hit"
[ "$(count_calls '^docker load ')" -eq 1 ] || fail "s3 cached case did not load cached tarball"

# 3. Corrupt cached tarball falls back cleanly to a fresh pull.
run_s3_case corrupt_cache corrupt ok ok
[ "$CASE_STATUS" -eq 0 ] || fail "s3 corrupt cache case failed: $(cat "$CASE_OUTPUT")"
grep -Fq 'cached image is unusable' "$CASE_OUTPUT" || fail "s3 corrupt cache case did not log fallback"
[ "$(count_calls '^docker pull ')" -eq 1 ] || fail "s3 corrupt cache case did not re-pull once"

# 4. Stalled/timed-out docker load on a cached tarball logs the timeout and falls back cleanly to a fresh pull.
run_s3_case load_timeout valid timeout ok
[ "$CASE_STATUS" -eq 0 ] || fail "s3 load_timeout case failed: $(cat "$CASE_OUTPUT")"
grep -Fq "docker load for cached S3 image timed out after ${S3_LOAD_TIMEOUT_SECONDS}s" "$CASE_OUTPUT" \
  || fail "s3 load_timeout case missing load timeout diagnostic: $(cat "$CASE_OUTPUT")"
grep -Fq 'cached image is unusable' "$CASE_OUTPUT" || fail "s3 load_timeout case did not fall back on load timeout"
[ "$(count_calls '^docker pull ')" -eq 1 ] || fail "s3 load_timeout case did not re-pull once"

# 5. Stalled/timed-out docker save logs the timeout, removes partial tarball, and fails cleanly.
run_s3_case save_timeout none ok ok 403 timeout
[ "$CASE_STATUS" -eq 1 ] || fail "s3 save_timeout case expected exit 1, got $CASE_STATUS"
grep -Fq "docker save for ${S3_LOCAL_IMAGE_TAG} timed out after ${S3_SAVE_TIMEOUT_SECONDS}s" "$CASE_OUTPUT" \
  || fail "s3 save_timeout case missing save timeout diagnostic: $(cat "$CASE_OUTPUT")"
[ ! -e "$CASE_CACHE/image.tar.partial" ] || fail "s3 save_timeout case left image.tar.partial behind"
[ ! -e "$CASE_CACHE/image.tar" ] || fail "s3 save_timeout case unexpectedly created image.tar"

# 6. docker run timeout prints a clear diagnostic, inspects/cleans container state, and returns 1 (not 124).
run_s3_case run_timeout valid ok timeout
[ "$CASE_STATUS" -eq 1 ] || fail "s3 run_timeout case expected exit 1, got $CASE_STATUS"
grep -Fq "timed out after ${S3_RUN_TIMEOUT_SECONDS}s" "$CASE_OUTPUT" || fail "s3 run_timeout case missing timeout diagnostic: $(cat "$CASE_OUTPUT")"
grep -Fq 'docker ps -a' "$CASE_LOG" || fail "s3 run_timeout case did not inspect docker ps"
grep -Fq 'docker logs s3-test-server' "$CASE_LOG" || fail "s3 run_timeout case did not dump container logs"
grep -Fq 'docker rm -f s3-test-server' "$CASE_LOG" || fail "s3 run_timeout case did not remove leftover container"
[ "$(count_calls '^curl ')" -eq 0 ] || fail "s3 run_timeout case continued into health/signature probes"

# 7. Real hanging docker run under run_bounded s3 is cut by inner timeout and reported as status 1, not outer task limit.
hang_dir="$WORK/s3-case-run-hang-bounded"
hang_cache="$hang_dir/image-cache"
hang_log="$hang_dir/calls.log"
hang_out="$hang_dir/output"
mkdir -p "$hang_cache"
printf 's3-image-tar-bytes' > "$hang_cache/image.tar"
(cd "$hang_cache" && PATH="$S3_STUB_BIN:$PATH" sha256sum image.tar > image.tar.sha256)
: > "$hang_log"
set +e
(
  export PATH="$S3_STUB_BIN:$PATH"
  export S3_TEST_SERVER=true
  export STORAGE_TEST_S3_ENDPOINT=http://127.0.0.1:9000
  export STORAGE_TEST_S3_ACCESS_KEY_ID=test-id
  export STORAGE_TEST_S3_SECRET_ACCESS_KEY=test-secret
  export STORAGE_TEST_S3_BUCKET=test-bucket
  export S3_IMAGE_CACHE_DIR="$hang_cache"
  export S3_RUN_TIMEOUT_SECONDS=1
  export KILL_GRACE_SECONDS=1
  export STUB_LOG="$hang_log"
  export STUB_DOCKER_LOAD_MODE=ok
  export STUB_DOCKER_RUN_MODE=hang
  configure && run_bounded s3
) > "$hang_out" 2>&1
hang_status=$?
set -e
[ "$hang_status" -eq 1 ] || fail "s3 run_hang_bounded expected exit 1, got $hang_status: $(cat "$hang_out")"
grep -Fq 'docker run for s3-test-server timed out after 1s' "$hang_out" \
  || fail "s3 run_hang_bounded missing inner timeout diagnostic: $(cat "$hang_out")"
grep -Fq 'task s3 failed with status 1' "$hang_out" \
  || fail "s3 run_hang_bounded did not report status 1: $(cat "$hang_out")"
if grep -Fq 'exceeded its limit' "$hang_out"; then
  fail "s3 run_hang_bounded misreported inner timeout as outer task limit: $(cat "$hang_out")"
fi
grep -Fq 'docker rm -f s3-test-server' "$hang_log" \
  || fail "s3 run_hang_bounded did not clean up container"

# 8. docker run non-timeout failure reports status and cleans up.
run_s3_case run_error valid ok error
[ "$CASE_STATUS" -eq 1 ] || fail "s3 run_error case expected exit 1, got $CASE_STATUS"
grep -Fq 'failed with status 125' "$CASE_OUTPUT" || fail "s3 run_error case missing error status diagnostic: $(cat "$CASE_OUTPUT")"
grep -Fq 'docker rm -f s3-test-server' "$CASE_LOG" || fail "s3 run_error case did not clean up container"

# 9. An unauthenticated server that accepts a wrong secret fails closed.
run_s3_case sigv4_bypass valid ok ok 200
[ "$CASE_STATUS" -eq 1 ] || fail "s3 sigv4_bypass case unexpectedly succeeded"
grep -Fq 'expected 403' "$CASE_OUTPUT" || fail "s3 sigv4_bypass case did not explain refusal: $(cat "$CASE_OUTPUT")"

pass "s3 setup scenarios ok (cold, cache hit, corrupt cache, load timeout fallback, save timeout cleanup, run timeout diagnostics/cleanup, real-timeout run_bounded, run error cleanup, sigv4 fail-closed)"
