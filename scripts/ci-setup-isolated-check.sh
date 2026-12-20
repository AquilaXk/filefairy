#!/usr/bin/env bash
# Validates .github/actions/ci-setup/install-tools.sh in an isolated temporary directory.
# It checks syntax, task limits, the pinned calibre download bounds, and runs task_calibre against stub
# curl/sudo/sleep/ebook-convert programs so retries, size limits, checksum checks and cache reuse are exercised
# without touching the host or the network.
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

if ! command -v sha256sum > /dev/null 2>&1 && command -v shasum > /dev/null 2>&1; then
  cat > "$STUB_BIN/sha256sum" <<'EOF'
#!/usr/bin/env bash
exec shasum -a 256 "$@"
EOF
  chmod 755 "$STUB_BIN/sha256sum"
fi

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
