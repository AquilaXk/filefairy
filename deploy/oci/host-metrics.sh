#!/usr/bin/env bash
# Writes the host disk usage of the boot volume and the capped scratch file system as a Prometheus textfile metric
# (docs/operations/alerts.md, alert-host-disk). The monitoring profile mounts /var/lib/filefairy-data/easyconvert/redis-backup-metrics
# read-only into the node-exporter textfile collector, so the same directory holds the Redis backup metric and host-metrics.prom.
#
#   host-metrics.sh
#
# Runs as root from easyconvert-host-metrics.timer every minute. It reads no secret, touches no container and writes one
# atomic file (mode 0644) that holds only mount paths and percentages. A failed df leaves the previous file untouched and
# exits non-zero so the unit shows the failure in the journal.
set -euo pipefail

METRICS_FILE="${HOST_METRICS_FILE:-/var/lib/filefairy-data/easyconvert/redis-backup-metrics/host-metrics.prom}"
DATA_ROOT="${DATA_ROOT:-/var/lib/filefairy-data}"
SCRATCH_DIR="${SCRATCH_DIR:-$DATA_ROOT/easyconvert/scratch}"
ROOT_MOUNT="${ROOT_MOUNT:-/}"

log() { printf '[host-metrics] %s\n' "$*" >&2; }

used_percent() { # used_percent <mount>
  local value
  value="$(df --output=pcent "$1" 2>/dev/null | tail -n 1 | tr -d ' %[:space:]')"
  case "$value" in '' | *[!0-9]*) log "cannot read disk usage of $1"; return 1 ;; esac
  if [ "$value" -gt 100 ]; then log "disk usage of $1 is out of range: $value"; return 1; fi
  printf '%s' "$value"
}

escape_label() { # escape_label <value>: quotes, backslashes and newlines stay out of the Prometheus label
  local value="$1"
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  printf '%s' "${value//$'\n'/ }"
}

TMP_FILE=""
cleanup() { rm -f -- "${TMP_FILE:-}"; }

main() {
  local root_used scratch_used dir
  root_used="$(used_percent "$ROOT_MOUNT")" || return 1
  scratch_used="$(used_percent "$SCRATCH_DIR")" || return 1
  dir="$(dirname "$METRICS_FILE")"
  mkdir -p -- "$dir"
  chmod 0755 "$dir" 2>/dev/null || true
  TMP_FILE="$dir/.$(basename "$METRICS_FILE").$$"
  {
    printf '# HELP easyconvert_host_disk_used_percent Disk usage of the host mount as a percentage (0-100).\n'
    printf '# TYPE easyconvert_host_disk_used_percent gauge\n'
    printf 'easyconvert_host_disk_used_percent{mount="%s"} %s\n' "$(escape_label "$ROOT_MOUNT")" "$root_used"
    printf 'easyconvert_host_disk_used_percent{mount="%s"} %s\n' "$(escape_label "$SCRATCH_DIR")" "$scratch_used"
  } > "$TMP_FILE"
  chmod 0644 "$TMP_FILE"
  mv -f -- "$TMP_FILE" "$METRICS_FILE"
}

trap cleanup EXIT
main
