#!/usr/bin/env bash
# Atomically points the host nginx upstream easyconvert_web at a healthy loopback web port and reloads nginx
# (docs/operations/zero-downtime-deploy.md). It is the cutover half of the blue/green web design and runs as root on the host.
#
#   nginx-switch-upstream.sh <port>
#
# Before touching the site it asks http://127.0.0.1:<port>/api/health for HTTP 200. It writes the same upstream block into
# /etc/nginx/easyconvert-upstream.conf (mode 0644), checks `nginx -t`, and reloads nginx. If the check, reload or the post-reload
# health check fails, it restores the previous file, reloads again and exits non-zero. Nothing is printed from the answer body.
#
# Environment: UPSTREAM_NAME (easyconvert_web), UPSTREAM_FILE (/etc/nginx/easyconvert-upstream.conf), NGINX_BIN (nginx),
# HEALTH_URL, HEALTH_ATTEMPTS (20), HEALTH_INTERVAL (1). The caller must install the nginx site file that includes UPSTREAM_FILE.
set -euo pipefail

PORT="${1:-}"
UPSTREAM_NAME="${UPSTREAM_NAME:-easyconvert_web}"
UPSTREAM_FILE="${UPSTREAM_FILE:-/etc/nginx/easyconvert-upstream.conf}"
NGINX_BIN="${NGINX_BIN:-nginx}"
HEALTH_ATTEMPTS="${HEALTH_ATTEMPTS:-20}"
HEALTH_INTERVAL="${HEALTH_INTERVAL:-1}"
HEALTH_PATH="${HEALTH_PATH:-/api/health}"

log() { printf '[nginx-switch] %s\n' "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }

[[ "$PORT" =~ ^[0-9]+$ ]] && [ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || die "port must be an integer from 1 to 65535"
[[ "$UPSTREAM_NAME" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || die "invalid upstream name"
[[ "$HEALTH_ATTEMPTS" =~ ^[0-9]+$ ]] && [ "$HEALTH_ATTEMPTS" -ge 1 ] || die "HEALTH_ATTEMPTS must be a whole number of at least 1"
[[ "$HEALTH_INTERVAL" =~ ^[0-9]+$ ]] || die "HEALTH_INTERVAL must be a whole number of seconds"
case "$UPSTREAM_FILE" in /*) ;; *) die "UPSTREAM_FILE must be an absolute path" ;; esac
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:$PORT$HEALTH_PATH}"

healthy() {
  local remaining="$HEALTH_ATTEMPTS"
  while [ "$remaining" -gt 0 ]; do
    if curl --fail --silent --max-time 5 -o /dev/null "$HEALTH_URL"; then return 0; fi
    remaining=$((remaining - 1))
    [ "$remaining" -eq 0 ] || sleep "$HEALTH_INTERVAL"
  done
  return 1
}

reload_nginx() {
  "$NGINX_BIN" -t >/dev/null 2>&1 || return 1
  "$NGINX_BIN" -s reload >/dev/null 2>&1 || return 1
}

TMP_FILE=""
BACKUP_FILE=""

cleanup() {
  rm -f -- "${TMP_FILE:-}" "${BACKUP_FILE:-}"
}

main() {
  local dir
  dir="$(dirname "$UPSTREAM_FILE")"
  mkdir -p -- "$dir"
  healthy || die "the candidate on port $PORT is not healthy at $HEALTH_URL; upstream left unchanged"

  TMP_FILE="$dir/.$(basename "$UPSTREAM_FILE").$$"
  trap cleanup EXIT
  if [ -f "$UPSTREAM_FILE" ]; then
    BACKUP_FILE="$dir/.$(basename "$UPSTREAM_FILE").$$.previous"
    cp -p -- "$UPSTREAM_FILE" "$BACKUP_FILE"
  fi

  {
    printf 'upstream %s {\n' "$UPSTREAM_NAME"
    printf '    server 127.0.0.1:%s;\n' "$PORT"
    printf '    keepalive 16;\n'
    printf '}\n'
  } > "$TMP_FILE"
  chmod 0644 "$TMP_FILE"
  mv -f -- "$TMP_FILE" "$UPSTREAM_FILE"

  if reload_nginx && healthy; then
    log "upstream $UPSTREAM_NAME now points at 127.0.0.1:$PORT"
    return 0
  fi

  log "switch to port $PORT failed; restoring the previous upstream"
  if [ -n "$BACKUP_FILE" ] && [ -f "$BACKUP_FILE" ]; then
    mv -f -- "$BACKUP_FILE" "$UPSTREAM_FILE"
  else
    rm -f -- "$UPSTREAM_FILE"
  fi
  reload_nginx || log "WARNING: nginx reload after restore failed; run nginx -t and reload by hand"
  return 1
}

main "$@"
