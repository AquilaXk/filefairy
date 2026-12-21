#!/usr/bin/env bash
# Local pre-push check for CI workflow and setup changes.
#
#   ci-local-check.sh --changed [--base <ref>]   run the checks only when a CI-related file changed (default)
#   ci-local-check.sh --all                      run every check
#   ci-local-check.sh --live                     also probe the pinned download endpoint over HTTPS
#   ci-local-check.sh --no-container             run the isolated setup check on this host (bash 4+ required)
#
# CI-related paths: .github/**, scripts/ci-*.sh, scripts/ci-*.mjs, scripts/install-*.sh.
# The workflow check validates YAML and workflow/action invariants with no external linter binary.
# The isolated setup check runs .github/actions/ci-setup/install-tools.sh in a temporary directory inside a
# container when Docker is available (else under bash 4+ on this host) and exercises task_calibre and task_s3
# with stub binaries for cold fetch/pull, cache hit, retries, size limits, checksums, timeouts, diagnostics and cleanup.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Keep common tool locations reachable when called from a minimal PATH.
for tool_dir in /usr/local/bin /opt/homebrew/bin; do
  if [ -d "$tool_dir" ]; then
    case ":$PATH:" in
      *":$tool_dir:"*) ;;
      *) PATH="$PATH:$tool_dir" ;;
    esac
  fi
done
export PATH

MODE="changed"
BASE="${CI_LOCAL_CHECK_BASE:-}"
USE_CONTAINER="auto"
LIVE=0

usage() {
  sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'
}

fail() {
  printf 'ci-local-check: ERROR: %s\n' "$*" >&2
  exit 1
}

now_seconds() {
  if command -v perl > /dev/null 2>&1; then
    perl -MTime::HiRes=time -e 'printf "%.3f", time'
  else
    date +%s
  fi
}

elapsed_since() {
  awk -v start="$1" -v end="$2" 'BEGIN { printf "%.2f", end - start }'
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --all) MODE="all"; shift ;;
    --changed) MODE="changed"; shift ;;
    --base)
      [ "$#" -ge 2 ] || fail "--base needs a ref"
      BASE="$2"; shift 2 ;;
    --base=*) BASE="${1#--base=}"; shift ;;
    --no-container) USE_CONTAINER="false"; shift ;;
    --container) USE_CONTAINER="true"; shift ;;
    --live) LIVE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) fail "unknown argument '$1' (try --help)" ;;
  esac
done

changed_files() {
  local base="$1"
  {
    if [ -n "$base" ]; then
      git -C "$ROOT" diff --name-only "$base"...HEAD 2> /dev/null || true
    fi
    git -C "$ROOT" diff --name-only HEAD 2> /dev/null || true
    git -C "$ROOT" ls-files --others --exclude-standard 2> /dev/null || true
  } | awk 'NF && !seen[$0]++'
}

resolve_base() {
  if [ -n "$BASE" ]; then
    printf '%s\n' "$BASE"
    return 0
  fi
  local ref merge_base
  for ref in origin/main main; do
    if git -C "$ROOT" rev-parse --verify --quiet "$ref" > /dev/null 2>&1; then
      merge_base="$(git -C "$ROOT" merge-base HEAD "$ref" 2> /dev/null || true)"
      if [ -n "$merge_base" ]; then
        printf '%s\n' "$merge_base"
        return 0
      fi
    fi
  done
  return 0
}

find_bash4() {
  local candidate
  for candidate in "${CI_LOCAL_CHECK_BASH:-}" /opt/homebrew/bin/bash /usr/local/bin/bash "$(command -v bash 2> /dev/null || true)"; do
    [ -n "$candidate" ] && [ -x "$candidate" ] || continue
    if "$candidate" -c '(( BASH_VERSINFO[0] >= 4 ))' > /dev/null 2>&1; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

run_workflow_static() {
  local started ended bash_for_syntax
  started="$(now_seconds)"
  command -v node > /dev/null 2>&1 || fail "node is required for the workflow static check"
  node "$ROOT/scripts/ci-workflow-check.mjs" || fail "workflow static check failed"
  node "$ROOT/scripts/ci-pin-digest-check.mjs" || fail "pin-digest check failed"
  node "$ROOT/scripts/ci-test-shards.mjs" --check || fail "test-durations coverage check failed"

  if bash_for_syntax="$(find_bash4)"; then
    :
  else
    bash_for_syntax="$(command -v bash 2> /dev/null || true)"
  fi
  [ -n "$bash_for_syntax" ] || fail "bash is required for shell syntax checks"
  local shell_file
  for shell_file in "$ROOT"/.github/actions/ci-setup/*.sh "$ROOT"/scripts/ci-local-check.sh "$ROOT"/scripts/ci-setup-isolated-check.sh; do
    [ -f "$shell_file" ] || continue
    "$bash_for_syntax" -n "$shell_file" || fail "shell syntax error in ${shell_file#"$ROOT"/}"
  done
  ended="$(now_seconds)"
  printf 'ci-local-check: workflow static checks passed in %ss\n' "$(elapsed_since "$started" "$ended")"
}

run_setup_isolated() {
  local started ended setup_script container_image container_used
  started="$(now_seconds)"
  setup_script="$ROOT/.github/actions/ci-setup/install-tools.sh"
  [ -f "$setup_script" ] || fail "missing $setup_script"

  container_used=false
  if [ "$USE_CONTAINER" != "false" ]; then
    if command -v docker > /dev/null 2>&1 && docker info > /dev/null 2>&1; then
      container_image="${CI_LOCAL_CHECK_IMAGE:-ubuntu:24.04}"
      if docker image inspect "$container_image" > /dev/null 2>&1 || docker pull "$container_image" > /dev/null 2>&1; then
        if docker run --rm -v "$ROOT:/repo:ro" "$container_image" bash /repo/scripts/ci-setup-isolated-check.sh /repo/.github/actions/ci-setup/install-tools.sh; then
          container_used=true
        else
          fail "isolated setup check failed in container ($container_image)"
        fi
      else
        printf 'ci-local-check: container image %s is unavailable; trying host fallback\n' "$container_image" >&2
      fi
    else
      printf 'ci-local-check: container runtime is unavailable; trying host fallback\n' >&2
    fi
  fi

  if [ "$container_used" = false ]; then
    if [ "$USE_CONTAINER" = "true" ]; then
      fail "--container was requested but no container runtime is available"
    fi
    local host_bash
    host_bash="$(find_bash4)" || fail "no container runtime and no bash 4+ available for the isolated setup check"
    PATH="$PATH:/sbin" "$host_bash" "$ROOT/scripts/ci-setup-isolated-check.sh" "$setup_script" \
      || fail "isolated setup check failed on the host"
    printf 'ci-local-check: setup check ran on the host fallback (no container)\n'
  fi
  ended="$(now_seconds)"
  printf 'ci-local-check: isolated setup checks passed in %ss\n' "$(elapsed_since "$started" "$ended")"
}

run_live_probe() {
  local started ended setup_script version max_factor max_bytes url
  started="$(now_seconds)"
  command -v curl > /dev/null 2>&1 || fail "--live needs curl"
  setup_script="$ROOT/.github/actions/ci-setup/install-tools.sh"
  version="$(sed -n 's/^CALIBRE_VERSION=//p' "$setup_script" | head -n 1 | tr -d '\r')"
  max_factor="$(sed -n 's/^CALIBRE_MAX_DOWNLOAD_BYTES=\$((\([0-9][0-9]*\) \* 1024 \* 1024)).*/\1/p' "$setup_script" | head -n 1)"
  [ -n "$version" ] || fail "could not read CALIBRE_VERSION from install-tools.sh"
  [[ "$max_factor" =~ ^[0-9]+$ ]] || fail "could not read CALIBRE_MAX_DOWNLOAD_BYTES from install-tools.sh"
  max_bytes=$(( max_factor * 1024 * 1024 ))
  url="https://github.com/kovidgoyal/calibre/releases/download/v$version/calibre-$version-x86_64.txz"

  local probe_dir headers body meta status size total code
  probe_dir="$(mktemp -d "${TMPDIR:-/tmp}/ci-local-live.XXXXXX")"
  headers="$probe_dir/headers"
  body="$probe_dir/body"
  meta="$(curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 \
    --connect-timeout 15 --max-time "${CI_LOCAL_LIVE_MAX_TIME:-30}" \
    --speed-limit 10240 --speed-time 20 --max-filesize 2097152 \
    --range 0-1048575 -D "$headers" -o "$body" \
    -w '%{http_code} %{size_download} %{time_total}' "$url")" \
    || { rm -rf "$probe_dir"; fail "live download probe failed for $url"; }
  code="${meta%% *}"
  meta="${meta#* }"
  size="${meta%% *}"
  local curl_time
  curl_time="${meta#* }"
  case "$code" in
    200|206) ;;
    *) rm -rf "$probe_dir"; fail "live download probe returned HTTP $code for $url" ;;
  esac
  total="$(tr -d '\r' < "$headers" | awk 'tolower($1) == "content-range:" { value = $3 } END { if (value != "") { sub(/^.*\//, "", value); print value } }')"
  if [ -z "$total" ]; then
    total="$(tr -d '\r' < "$headers" | awk 'tolower($1) == "content-length:" { value = $2 } END { print value }')"
  fi
  [[ "$total" =~ ^[0-9]+$ ]] || { rm -rf "$probe_dir"; fail "live download probe did not report the archive size for $url"; }
  [[ "$size" =~ ^[0-9]+$ ]] || { rm -rf "$probe_dir"; fail "live download probe did not report downloaded bytes"; }
  if (( total <= 0 || total > max_bytes )); then
    rm -rf "$probe_dir"
    fail "archive size $total exceeds the configured bound $max_bytes"
  fi
  if (( size <= 0 || size > 1048576 )); then
    rm -rf "$probe_dir"
    fail "range probe expected at most 1048576 bytes, got $size"
  fi
  rm -rf "$probe_dir"
  ended="$(now_seconds)"
  printf 'ci-local-check: live download probe passed in %ss (archive %s bytes <= %s byte bound; %s bytes sampled in %ss)\n' \
    "$(elapsed_since "$started" "$ended")" "$total" "$max_bytes" "$size" "$curl_time"
}

run_live_s3_probe() {
  local started ended pin_file pin ref digest repo first_seg registry manifest_url accept_hdr
  local probe_dir headers http_code auth_hdr auth_url token_json token
  started="$(now_seconds)"
  command -v curl > /dev/null 2>&1 || fail "--live needs curl"
  command -v node > /dev/null 2>&1 || fail "--live needs node"
  pin_file="$ROOT/.github/actions/ci-setup/s3-test-server-image.txt"
  [ -f "$pin_file" ] || fail "missing $pin_file"
  pin="$(tr -d '[:space:]' < "$pin_file")"
  [[ "$pin" =~ ^[a-z0-9./_-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$ ]] \
    || fail "invalid S3 image pin in $pin_file: '$pin'"
  ref="${pin%@sha256:*}"
  digest="sha256:${pin#*@sha256:}"
  repo="${ref%:*}"
  first_seg="${repo%%/*}"
  if [[ "$repo" == */* ]] && [[ "$first_seg" == *.* || "$first_seg" == *:* || "$first_seg" == localhost ]]; then
    registry="$first_seg"
    repo="${repo#*/}"
  else
    registry="registry-1.docker.io"
    if [[ "$repo" != */* ]]; then
      repo="library/$repo"
    fi
  fi
  if [ "$registry" = "docker.io" ] || [ "$registry" = "index.docker.io" ]; then
    registry="registry-1.docker.io"
  fi
  manifest_url="https://${registry}/v2/${repo}/manifests/${digest}"
  accept_hdr="application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json"
  probe_dir="$(mktemp -d "${TMPDIR:-/tmp}/ci-local-s3-live.XXXXXX")"
  headers="$probe_dir/headers"
  http_code="$(curl -sS --proto '=https' --proto-redir '=https' --tlsv1.2 \
    --connect-timeout 15 --max-time "${CI_LOCAL_LIVE_MAX_TIME:-30}" \
    -I -D "$headers" -o /dev/null -w '%{http_code}' \
    -H "Accept: $accept_hdr" \
    "$manifest_url")" || { rm -rf "$probe_dir"; fail "live S3 manifest probe failed for $pin"; }
  if [ "$http_code" = "401" ]; then
    auth_hdr="$(tr -d '\r' < "$headers" | awk 'tolower($1) == "www-authenticate:" { sub(/^[^:]*:[[:space:]]*/, ""); print; exit }')"
    auth_url="$(printf '%s' "$auth_hdr" | node -e "
      const hdr = require('fs').readFileSync(0, 'utf8').trim();
      if (!/^Bearer\\s+/i.test(hdr)) process.exit(1);
      const params = {};
      for (const m of hdr.matchAll(/([a-z_]+)=\"([^\"]*)\"/gi)) params[m[1].toLowerCase()] = m[2];
      if (!params.realm || !params.realm.startsWith('https://')) process.exit(1);
      const u = new URL(params.realm);
      if (params.service) u.searchParams.set('service', params.service);
      if (params.scope) u.searchParams.set('scope', params.scope);
      process.stdout.write(u.toString());
    ")" || { rm -rf "$probe_dir"; fail "live S3 registry returned unsupported 401 challenge for $pin"; }
    token_json="$(curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 \
      --connect-timeout 15 --max-time "${CI_LOCAL_LIVE_MAX_TIME:-30}" \
      --max-filesize 65536 "$auth_url")" \
      || { rm -rf "$probe_dir"; fail "live S3 registry token probe failed for $repo"; }
    token="$(printf '%s' "$token_json" | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); process.stdout.write(String(d.token || d.access_token || ''));")" \
      || { rm -rf "$probe_dir"; fail "live S3 registry token response was not valid JSON for $repo"; }
    [ -n "$token" ] || { rm -rf "$probe_dir"; fail "live S3 registry token response was empty for $repo"; }
    http_code="$(curl -sS --proto '=https' --proto-redir '=https' --tlsv1.2 \
      --connect-timeout 15 --max-time "${CI_LOCAL_LIVE_MAX_TIME:-30}" \
      -I -o /dev/null -w '%{http_code}' \
      -H "Authorization: Bearer $token" \
      -H "Accept: $accept_hdr" \
      "$manifest_url")" || { rm -rf "$probe_dir"; fail "live S3 manifest probe failed for $pin"; }
  fi
  rm -rf "$probe_dir"
  [ "$http_code" = "200" ] || fail "live S3 manifest probe returned HTTP $http_code for $pin"
  ended="$(now_seconds)"
  printf 'ci-local-check: live S3 image digest probe passed in %ss (%s -> HTTP %s)\n' \
    "$(elapsed_since "$started" "$ended")" "$pin" "$http_code"
}

TOTAL_STARTED="$(now_seconds)"

if [ "$MODE" = "changed" ]; then
  base_ref="$(resolve_base)"
  files="$(changed_files "$base_ref")"
  changed_count="$(printf '%s\n' "$files" | awk 'NF { count++ } END { print count + 0 }')"
  ci_changed=0
  while IFS= read -r file; do
    [ -n "$file" ] || continue
    case "$file" in
      .github/*|scripts/ci-*.sh|scripts/ci-*.mjs|scripts/install-*.sh) ci_changed=1 ;;
    esac
  done <<EOF
$files
EOF
  if [ "$LIVE" -eq 1 ]; then
    ci_changed=1
  fi
  if [ "$ci_changed" -eq 0 ]; then
    printf 'ci-local-check: no CI-related files changed (%s changed file(s)); skipping. Run --all to force.\n' "$changed_count"
    exit 0
  fi
  printf 'ci-local-check: CI-related changes detected (%s changed file(s)); running checks\n' "$changed_count"
fi

run_workflow_static
run_setup_isolated
if [ "$LIVE" -eq 1 ]; then
  run_live_probe
  run_live_s3_probe
fi
TOTAL_ENDED="$(now_seconds)"
printf 'ci-local-check: ALL PASSED in %ss\n' "$(elapsed_since "$TOTAL_STARTED" "$TOTAL_ENDED")"
