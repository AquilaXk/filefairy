#!/usr/bin/env bash
# Deploys, rolls back and tends the EasyConvert stack on the shared OCI host (docs/deploy-oci.md). On the self-hosted runner
# labelled easyconvert-production, the unprivileged runner user has no docker group membership and invokes the root-owned
# /opt/easyconvert/bin/deploy.sh via sudo (deploy/oci/easyconvert-deploy.sudoers). The script touches only $EASYCONVERT_HOME
# (default /opt/easyconvert), the EasyConvert containers and images, and the scratch mount. It never runs a prune that reaches
# images or containers it did not create, and it never touches the other service's paths, nginx site or cluster.
#
#   deploy.sh filter-env  < raw-env            keep only the keys of deploy/oci/env-allowlist.txt (dropped lines are named by number on stderr)
#   deploy.sh strip-host-settings < raw-env    remove only the host-pinned keys from an env secret (stderr names line numbers only; write stdout to a private file)
#   deploy.sh budget                           print the per-service limits derived from the two budget knobs
#   deploy.sh stage <checkout-dir>             root-only operator command (refuses easyconvert-deploy): stage deploy scripts and
#                                              host manifests into $EASYCONVERT_HOME/{bin,source} with root:root ownership and safe
#                                              permissions (excluding .env and secrets)
#   deploy.sh check-staged <checkout-dir>      unprivileged preflight: fail closed if staged files under $EASYCONVERT_HOME/{bin,source} differ from checkout
#   deploy.sh guard                            exit 1 and log a warning when the scratch mount is missing or a disk is nearly full
#   deploy.sh sweep                            delete stale top-level /tmp entries across active worker scratch dirs and job staging
#                                              entries older than two hours while keeping live LibreOffice pool profiles intact
#   deploy.sh deploy <image-ref>               pull (using ephemeral GHCR_TOKEN_FILE login when set), pin by digest, read the smoke label, start,
#                                              check health, the smoke (one conversion, and the convert route refusing a request it has parsed)
#                                              and the canonical host of the pages, roll back on failure, prune old images
#                                              (<image-ref> is main or sha-<40 hex characters>)
#   deploy.sh rollback                         start the previous release again
#   deploy.sh reconcile                        start the current release again from its pinned images and check it (the repair after an
#                                              interrupted deploy or a host restart); does nothing while the hold marker exists, and
#                                              does not smoke a release that declares no smoke label (see smoke_conversion)
#   deploy.sh hold | release                   create or remove $EASYCONVERT_HOME/hold, which keeps the hourly reconcile from starting a
#                                              stack that was stopped by hand
#
# Needs bash 4.4 or later: an empty array expands under `set -u` only from 4.4 (`"${profiles[@]}"`, `"${form[@]}"`), and the host runs 5.2.
#
# A job is cancelled by SIGINT, then SIGTERM, and killed seconds later. Bash runs a trap only between commands, so every command that
# can take long runs through child(): in the background, in a process group of its own, waited for with `wait`, which a trapped signal
# interrupts at once. The handler ends that command and starts the release that was running before it returns. A SIGKILL cannot be
# handled: the command that was running goes on, but it holds no lock (child() closes the lock's descriptor), so the next reconcile
# can repair the stack.
set -euo pipefail
set -m

HOME_DIR="${EASYCONVERT_HOME:-/opt/easyconvert}"
HOLD_MARKER="$HOME_DIR/hold"
WORKER_REPO="${WORKER_REPO:-ghcr.io/aquilaxk/easyconvert-worker}"
WEB_REPO="${WEB_REPO:-ghcr.io/aquilaxk/easyconvert-web}"
HEALTH_PATH='/api/health'
SMOKE_PROBE_PATH='/api/health/conversion'
QUEUE_STATS_PATH='/api/queue/stats'
METRICS_PATH='/metrics'
CONVERT_PATH='/api/convert'
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:8090$HEALTH_PATH}"
SMOKE_URL="${SMOKE_URL:-http://127.0.0.1:8090$SMOKE_PROBE_PATH}"
CONVERT_SMOKE_URL="${CONVERT_SMOKE_URL:-http://127.0.0.1:8090$CONVERT_PATH}"
PAGE_URL="${PAGE_URL:-http://127.0.0.1:8090/}"
DATA_ROOT="${DATA_ROOT:-/var/lib/filefairy-data}"
MIN_FREE_GB="${MIN_FREE_GB:-15}"
SCRATCH_WARN_PERCENT="${SCRATCH_WARN_PERCENT:-85}"
HEALTH_ATTEMPTS="${HEALTH_ATTEMPTS:-30}"
HEALTH_INTERVAL="${HEALTH_INTERVAL:-5}"
SCRIPT_DIR="${SCRIPT_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
ALLOWLIST="${ENV_ALLOWLIST:-$SCRIPT_DIR/env-allowlist.txt}"
NGINX_SITE_FILE="${NGINX_SITE_FILE:-/etc/nginx/sites-available/easyconvert}"
KEEP_RELEASES=2
# Settings that shape the host (the scratch bind mount, egress network, metrics address, trusted proxies and published web port)
# come from this script and the root-owned compose file, never from the env secret: the runner user writes ENV_FILE, root runs
# Docker on the result. filter_env drops these keys whatever the allowlist says; host_settings writes the values deploy() uses.
HOST_PINNED_KEYS=(EASYCONVERT_SCRATCH_DIR EASYCONVERT_EGRESS_SUBNET EASYCONVERT_EGRESS_GATEWAY EASYCONVERT_METRICS_HOST EASYCONVERT_TRUSTED_PROXIES EASYCONVERT_WEB_PORT)
# Stale temporary entries across each worker's /tmp and job staging entries older than two hours. Live LibreOffice pool profile
# directories (`libreoffice_*`) keep their inner files untouched when the directory itself or any entry inside it is newer than
# two hours, so the scheduled cron sweep is safe while workers run; deploy.sh still stops the previous workers before sweeping.
TMP_SWEEP='find /tmp -mindepth 1 -maxdepth 1 -mmin +120 \( ! -name '\''libreoffice_*'\'' -o ! -exec sh -c '\''find "$1" -mmin -120 -print -quit 2>/dev/null | grep -q .'\'' _ {} \; \) -exec rm -rf {} +'
STAGING_SWEEP='[ ! -d /shared/storage/.staging ] || find /shared/storage/.staging -mindepth 1 -maxdepth 1 -mmin +120 -exec rm -rf {} +'
SCRATCH_SWEEP="$TMP_SWEEP; $STAGING_SWEEP"
IMAGE_REF_PATTERN='^(main|sha-[0-9a-f]{40})$'
ENV_KEY_PATTERN='^[A-Z_][A-Z0-9_]*$'
APPARMOR_PROFILE='easyconvert'
APPARMOR_INSTALLED="${APPARMOR_INSTALLED:-/etc/apparmor.d/easyconvert}"
WEB_APPARMOR_PROFILE='easyconvert-web'
WEB_APPARMOR_INSTALLED="${WEB_APPARMOR_INSTALLED:-/etc/apparmor.d/easyconvert-web}"
BASE_IMAGE_LABEL='org.opencontainers.image.base.name'
REVISION_LABEL='org.opencontainers.image.revision'
SMOKE_PROBE_LABEL='easyconvert.smoke-probe'
# The options the convert-route check sends: not JSON, so that /api/convert refuses the request with `invalid_options` before it
# converts, whatever is left of the day's credits (see smoke_convert_route).
SMOKE_ROUTE_OPTIONS='not-json'
SMOKE_ROUTE_CODE='invalid_options'
PNG_SIGNATURE='89504e470d0a1a0a'
GHCR_REGISTRY='ghcr.io'
GHCR_USERNAME_PATTERN='^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(\[bot\])?$'
GHCR_TOKEN_MAX_BYTES=4096
BIN_MANIFEST_SPECS=(
  "deploy.sh:0755"
  "env-allowlist.txt:0644"
  "nginx-easyconvert.conf:0644"
)
SOURCE_DATA_MANIFESTS=(
  "docker-compose.prod.yml"
  "docker/seccomp-worker.json"
  "deploy/oci/apparmor-easyconvert"
  "deploy/oci/apparmor-easyconvert-web"
  "deploy/oci/prometheus.yml"
  "deploy/oci/prometheus-alerts.yml"
  "deploy/oci/alertmanager.yml"
  "deploy/oci/nginx-easyconvert.conf"
)
SOURCE_FILE_MANIFESTS=(
  "deploy/oci/redis-backup-offhost.mjs"
)

CHILD=""
SMOKE_DIR=""
PAGE_FILE=""
FILTERED_ENV=""
PENDING_RELEASE=""
DOCKER_CFG_DIR=""
PINNED_IMAGE=""
STAT_GNU=0
stat -c '%u' / > /dev/null 2>&1 && STAT_GNU=1

log() { printf '[deploy] %s\n' "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }
# A value read from an image label or an answer, shell-quoted for the job log: the log is public, and a value may hold a line break
# or a control sequence.
quoted() { printf '%q' "$1"; }

# Leaves nothing of an attempt behind however the script ends: the smoke test's directory, the home page the canonical check read,
# the filtered env temp file, any ephemeral Docker registry config, and a release directory (with its .env) that never became the
# current release, also when the rollback after it failed too.
cleanup_exit() {
  [ -z "$SMOKE_DIR" ] || rm -rf -- "$SMOKE_DIR"
  [ -z "$PAGE_FILE" ] || rm -f -- "$PAGE_FILE"
  [ -z "$FILTERED_ENV" ] || rm -f -- "$FILTERED_ENV"
  [ -z "$DOCKER_CFG_DIR" ] || rm -rf -- "$DOCKER_CFG_DIR"
  [ -z "$PENDING_RELEASE" ] || rm -rf -- "$PENDING_RELEASE"
}

# Ensures SIGINT/SIGTERM before deploy() installs its rollback trap still stops any active child (such as docker pull)
# and triggers cleanup_exit via EXIT so temporary secret files and DOCKER_CFG_DIR are never orphaned in /tmp.
cancelled_early() {
  trap '' INT TERM
  stop_child
  exit 130
}
trap cleanup_exit EXIT
trap cancelled_early INT TERM

is_host_pinned() { # is_host_pinned <key>
  local pinned
  for pinned in "${HOST_PINNED_KEYS[@]}"; do [ "$pinned" != "$1" ] || return 0; done
  return 1
}

# Keys of the allowlist, one per line. A line of the raw env that is not KEY=VALUE for one of them is dropped. The job log is public, so
# a dropped line is named by its number and never by any of its text: a line that looks like a key may be the part of a secret value
# that a line break split off (the padding of base64 is upper case and ends in "=").
filter_env() {
  local line key number=0
  while IFS= read -r line || [ -n "$line" ]; do
    number=$((number + 1))
    line="${line%$'\r'}"
    case "$line" in ''|'#'*) continue ;; esac
    key="${line%%=*}"
    if [ "$key" = "$line" ] || ! [[ "$key" =~ $ENV_KEY_PATTERN ]]; then
      log "dropped a line of the env secret: line $number is not KEY=VALUE"
    elif is_host_pinned "$key"; then
      log "dropped a line of the env secret: line $number sets a host setting that deploy.sh pins"
    elif grep -Fxq -- "$key" "$ALLOWLIST"; then
      printf '%s\n' "$line"
    else
      log "dropped a line of the env secret: line $number is not a key of the allowlist"
    fi
  done
}

# Removes the HOST_PINNED_KEYS from an env secret while keeping every other line as written. Reads stdin, writes the sanitized
# secret to stdout and names only the removed line numbers on stderr, never a key or its value.
strip_host_settings() {
  local line key number=0 removed=0
  while IFS= read -r line || [ -n "$line" ]; do
    number=$((number + 1))
    key="${line%%=*}"
    if [ "$key" != "$line" ] && [[ "$key" =~ $ENV_KEY_PATTERN ]] && is_host_pinned "$key"; then
      log "removed a line of the env secret: line $number sets a host setting that deploy.sh pins"
      removed=$((removed + 1))
    else
      printf '%s\n' "$line"
    fi
  done
  [ "$removed" -eq 0 ] || log "removed $removed host-setting line(s); the sanitized env secret is on stdout"
}

# child <command...>: the command runs in the background with its own process group and no terminal input, and this waits for it. The
# group lets stop_child end everything the command started, a function's docker or curl included. Descriptor 9 (the lock) is closed in
# it, so that a command which outlives a killed deploy.sh does not keep the lock.
child() {
  local status=0
  "$@" < /dev/null 9>&- &
  CHILD=$!
  wait "$CHILD" || status=$?
  CHILD=""
  return "$status"
}

stop_child() {
  [ -n "$CHILD" ] || return 0
  kill -TERM -- "-$CHILD" 2> /dev/null || true
  wait "$CHILD" 2> /dev/null || true
  CHILD=""
}

# One deploy.sh at a time on the host: a deploy, a rollback, a reconcile and the hourly reconcile of cron would otherwise start two
# releases against one Compose project.
acquire_lock() {
  [ ! -L "$HOME_DIR/deploy.lock" ] || die "$HOME_DIR/deploy.lock must not be a symlink"
  if [ "$(id -u)" -eq 0 ]; then
    umask 022
  fi
  exec 9> "$HOME_DIR/deploy.lock" || die "cannot open $HOME_DIR/deploy.lock"
  if [ "$(id -u)" -eq 0 ]; then
    chown root:root "$HOME_DIR/deploy.lock"
    chmod 0644 "$HOME_DIR/deploy.lock"
  fi
  flock -n 9 || die "another deploy.sh is running"
}

env_value() { # env_value <file> <key>
  grep -E "^$2=" "$1" | tail -n 1 | cut -d= -f2- || true
}

# One knob, two numbers: EASYCONVERT_BUDGET_CPUS and EASYCONVERT_BUDGET_MEMORY_GB (the whole stack). The shares follow the launch
# split of 3.5 cpus and 20 GiB: Redis 0.2 cpu and 0.5 GiB, the web 34% of the cpus and 27.5% of the memory, the worker the rest. The
# worker runs one job per 3.4 GiB (the share docker-compose.yml gives each of 3 jobs in 10 GiB, the figure the input limits of
# src/lib/conversions are sized for) and at most two jobs per cpu.
budget() { # budget <cpus> <memory GiB>, empty for the launch default
  local cpus="${1:-3.5}" mem_gib="${2:-20}"
  awk -v c="$cpus" -v m="$mem_gib" 'BEGIN {
    if (c !~ /^[0-9]+(\.[0-9]+)?$/ || m !~ /^[0-9]+(\.[0-9]+)?$/ || c < 1.5 || m < 6) { print "budget needs at least 1.5 cpus and 6 GiB" > "/dev/stderr"; exit 1 }
    redis_cpu = 0.2; web_cpu = int(c * 0.34 * 10 + 0.5) / 10; if (web_cpu < 0.5) web_cpu = 0.5
    worker_cpu = int((c - redis_cpu - web_cpu) * 10 + 0.5) / 10
    total_mib = int(m * 1024)
    redis_mib = 512
    if (m > 20) {
      scaled_redis = int((total_mib * 0.025) / 128) * 128
      if (scaled_redis > 4096) scaled_redis = 4096
      if (scaled_redis > 512) redis_mib = scaled_redis
    }
    redis_maxmem_mb = int(redis_mib / 2)
    web_mib = int(m * 1024 * 0.275); worker_mib = total_mib - redis_mib - web_mib
    jobs = int(worker_mib / 1024 / 3.4); cap = int(worker_cpu * 2 + 0.999); if (cap < jobs) jobs = cap; if (jobs < 1) jobs = 1
    printf "EASYCONVERT_REDIS_CPUS=%.1f\nEASYCONVERT_REDIS_MEMORY=%dm\nEASYCONVERT_REDIS_MAXMEMORY=%dmb\n", redis_cpu, redis_mib, redis_maxmem_mb
    printf "EASYCONVERT_WEB_CPUS=%.1f\nEASYCONVERT_WEB_MEMORY=%dm\n", web_cpu, web_mib
    printf "EASYCONVERT_WORKER_CPUS=%.1f\nEASYCONVERT_WORKER_MEMORY=%dm\nEASYCONVERT_WORKER_CONCURRENCY=%d\n", worker_cpu, worker_mib, jobs
  }'
}

# True when <env-file>'s COMPOSE_PROFILES list contains <profile> after trimming surrounding whitespace.
has_compose_profile() { # has_compose_profile <env-file> <profile>
  local extra_profiles p
  local -a extra_arr
  extra_profiles="$(env_value "$1" COMPOSE_PROFILES)"
  [ -n "$extra_profiles" ] || return 1
  IFS=',' read -ra extra_arr <<< "$extra_profiles"
  for p in "${extra_arr[@]}"; do
    p="${p#"${p%%[![:space:]]*}"}"
    p="${p%"${p##*[![:space:]]}"}"
    [ "$p" = "$2" ] && return 0
  done
  return 1
}

# The settings of HOST_PINNED_KEYS that deploy() writes to the release env after the filtered secret. The scratch directory is the
# mounted loop file system of step 2 in docs/deploy-oci.md under $DATA_ROOT. The metrics address is the backend network when the
# monitoring profile is on and otherwise the compose default (loopback). The egress subnet, gateway, trusted proxies and web port
# are fixed as literals in the compose file.
host_settings() { # host_settings <filtered-env>
  printf 'EASYCONVERT_SCRATCH_DIR=%s/easyconvert/scratch\n' "$DATA_ROOT"
  if [ -n "$(env_value "$1" ALERTMANAGER_WEBHOOK_URL)" ] || has_compose_profile "$1" monitoring; then
    printf 'EASYCONVERT_METRICS_HOST=backend\n'
  fi
}

env_is_true() { # env_is_true <env-file> <key>
  [ "$(env_value "$1" "$2" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')" = true ]
}

env_is_set() { # env_is_set <env-file> <key>
  [ -n "$(env_value "$1" "$2" | tr -d '[:space:]')" ]
}

# The purge deletes accounts whose address stayed unverified for 30 days. It is allowed only where verification mail is
# configured: without SMTP a sign-up makes an account whose address can never be confirmed. The worker has no SMTP_* variables
# to check, so deploy() refuses ENABLED=true without the mail settings the web process reads (docs/policy-decisions.md, entry 364).
check_purge_settings() { # check_purge_settings <filtered-env>
  env_is_true "$1" UNVERIFIED_ACCOUNT_PURGE_ENABLED || return 0
  local key missing=() origin_set=1
  for key in SMTP_HOST SMTP_USER SMTP_PASSWORD; do
    env_is_set "$1" "$key" || missing+=("$key")
  done
  if ! env_is_set "$1" APP_ORIGIN && ! env_is_set "$1" APP_URL; then origin_set=0; fi
  if [ "${#missing[@]}" -gt 0 ] || [ "$origin_set" -eq 0 ]; then
    local list="${missing[*]:-}"
    [ "$origin_set" -eq 1 ] || list="${list:+$list }APP_ORIGIN or APP_URL"
    die "UNVERIFIED_ACCOUNT_PURGE_ENABLED=true requires mail settings (missing: $list); set them or leave the purge off"
  fi
  if [ "$(env_value "$1" UNVERIFIED_ACCOUNT_PURGE_DRY_RUN | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')" = false ]; then
    log "unverified account purge: on (live)"
  else
    log "unverified account purge: on (dry run)"
  fi
}

scratch_dir() {
  local dir="${1:-}"
  [ -n "$dir" ] || die "EASYCONVERT_SCRATCH_DIR is not set in the env file"
  printf '%s' "$dir"
}

avail_gib() { df --output=avail -B1G "$1" | tail -n 1 | tr -d ' '; }
used_percent() { df --output=pcent "$1" | tail -n 1 | tr -d ' %'; }

# Non-privileged advisory check comparing the host nginx site config against the repository copy.
check_nginx_drift() {
  local repo_conf="$SCRIPT_DIR/nginx-easyconvert.conf"
  if [ -r "$NGINX_SITE_FILE" ] && [ -r "$repo_conf" ] && ! cmp -s "$NGINX_SITE_FILE" "$repo_conf"; then
    log "WARNING: $NGINX_SITE_FILE differs from $repo_conf; review nginx site config drift on host"
  fi
  return 0
}

# The scratch directory must be its own mounted file system: an unmounted directory would fill the shared data volume with no cap.
guard() {
  local env_file="${1:-$HOME_DIR/current/.env}" scratch free used
  scratch="$(scratch_dir "$(env_value "$env_file" EASYCONVERT_SCRATCH_DIR)")"
  mountpoint -q "$scratch" || die "$scratch is not a mount point: refusing to run without the capped scratch file system"
  free="$(avail_gib "$DATA_ROOT")"
  [ "$free" -ge "$MIN_FREE_GB" ] || die "only ${free} GiB free under $DATA_ROOT (minimum $MIN_FREE_GB GiB)"
  used="$(used_percent "$scratch")"
  if [ "$used" -ge "$SCRATCH_WARN_PERCENT" ]; then
    log "WARNING: scratch is ${used}% full"
    command -v logger > /dev/null && logger -t easyconvert "scratch is ${used}% full"
  fi
  check_nginx_drift
  log "guard ok: data volume ${free} GiB free, scratch ${used}% used"
}

compose() { # compose <release-dir> <args...>
  local dir="$1"; shift
  local profiles=() has_monitoring=0
  if ! grep -q '^REDIS_URL=' "$dir/.env"; then profiles+=(--profile redis); fi
  if [ -n "$(env_value "$dir/.env" ALERTMANAGER_WEBHOOK_URL)" ]; then
    profiles+=(--profile monitoring)
    has_monitoring=1
  fi
  local extra_profiles
  extra_profiles="$(env_value "$dir/.env" COMPOSE_PROFILES)"
  if [ -n "$extra_profiles" ]; then
    local -a extra_arr
    local p
    IFS=',' read -ra extra_arr <<< "$extra_profiles"
    for p in "${extra_arr[@]}"; do
      p="${p#"${p%%[![:space:]]*}"}"
      p="${p%"${p##*[![:space:]]}"}"
      if [ -n "$p" ]; then
        [[ "$p" =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]] || die "invalid COMPOSE_PROFILES entry"
        if [ "$p" = monitoring ] && [ "$has_monitoring" -eq 1 ]; then continue; fi
        profiles+=(--profile "$p")
      fi
    done
  fi
  docker compose --project-name easyconvert --project-directory "$dir" --env-file "$dir/.env" \
    -f "$dir/docker-compose.prod.yml" "${profiles[@]}" "$@"
}

# Active worker services for a release: always `worker`, plus split/gpu class workers enabled in COMPOSE_PROFILES.
worker_services() { # worker_services <release-dir>
  local env_file="$1/.env" extra_profiles="" p has_split=0 has_gpu=0
  local -a extra_arr
  printf '%s\n' worker
  [ -r "$env_file" ] || return 0
  extra_profiles="$(env_value "$env_file" COMPOSE_PROFILES)"
  [ -n "$extra_profiles" ] || return 0
  IFS=',' read -ra extra_arr <<< "$extra_profiles"
  for p in "${extra_arr[@]}"; do
    p="${p#"${p%%[![:space:]]*}"}"
    p="${p%"${p##*[![:space:]]}"}"
    case "$p" in
      split) has_split=1 ;;
      gpu) has_gpu=1 ;;
    esac
  done
  if [ "$has_split" -eq 1 ]; then
    printf '%s\n' worker-light worker-cpu worker-memory
  fi
  if [ "$has_gpu" -eq 1 ]; then
    printf '%s\n' worker-gpu
  fi
}

sweep_release() { # sweep_release <release-dir> [--best-effort]
  local dir="$1" best_effort="${2:-}" svc first=1 cmd
  while IFS= read -r svc; do
    [ -n "$svc" ] || continue
    if [ "$first" -eq 1 ]; then
      cmd="$SCRATCH_SWEEP"
      first=0
    else
      cmd="$TMP_SWEEP"
    fi
    if [ "$best_effort" = "--best-effort" ]; then
      child compose "$dir" run --rm --no-deps --entrypoint sh "$svc" -c "$cmd" || log "scratch sweep skipped"
    else
      child compose "$dir" run --rm --no-deps --entrypoint sh "$svc" -c "$cmd"
    fi
  done < <(worker_services "$dir")
}

pin() { # pin <repo> <ref>: pull through child() (cancellable) and store repo@digest in PINNED_IMAGE
  local repo="$1" ref="$2" digest
  PINNED_IMAGE=""
  if [ -n "$DOCKER_CFG_DIR" ]; then
    child env DOCKER_CONFIG="$DOCKER_CFG_DIR" docker pull --quiet "$repo:$ref" > /dev/null \
      || die "cannot pull $repo:$ref (the packages are private: pass GHCR_TOKEN_FILE or log in to ghcr.io before this script runs)"
  else
    child docker pull --quiet "$repo:$ref" > /dev/null \
      || die "cannot pull $repo:$ref (the packages are private: pass GHCR_TOKEN_FILE or log in to ghcr.io before this script runs)"
  fi
  digest="$(docker image inspect --format '{{index .RepoDigests 0}}' "$repo:$ref")"
  case "$digest" in "$repo@sha256:"*) PINNED_IMAGE="$digest" ;; *) die "no digest for $repo:$ref" ;; esac
}

# Both images carry the commit they were built from (`org.opencontainers.image.revision`), so a tag that moved for one image
# and not yet for the other is refused before anything starts. When rolling back or deploying older images without revision
# labels, falls back to the legacy `org.opencontainers.image.base.name` check (when web layered directly on WORKER_IMAGE).
check_pair() { # check_pair <web repo@digest> <worker repo@digest>
  local web="$1" worker="$2" web_rev worker_rev base
  web_rev="$(docker image inspect --format "{{ index .Config.Labels \"$REVISION_LABEL\" }}" "$web" 2> /dev/null || true)"
  worker_rev="$(docker image inspect --format "{{ index .Config.Labels \"$REVISION_LABEL\" }}" "$worker" 2> /dev/null || true)"
  if [ -n "$web_rev" ] || [ -n "$worker_rev" ]; then
    [ -n "$web_rev" ] && [ "$web_rev" = "$worker_rev" ] \
      || die "the web image $web (revision $([ -n "$web_rev" ] && quoted "$web_rev" || printf 'none')) does not match the worker image $worker (revision $([ -n "$worker_rev" ] && quoted "$worker_rev" || printf 'none'))"
    return 0
  fi
  base="$(docker image inspect --format "{{ index .Config.Labels \"$BASE_IMAGE_LABEL\" }}" "$web" 2> /dev/null || true)"
  [ "$base" = "$worker" ] || die "the web image $web was built on $([ -n "$base" ] && quoted "$base" || printf 'no recorded image'), not on $worker"
}

# Both AppArmor profile files installed on the host match this checkout: `easyconvert` (userns) for workers and
# `easyconvert-web` (deny userns) for the stateless web container. Reads from `$source_dir/deploy/oci` when available
# so invocations via `/opt/easyconvert/bin/deploy.sh` (sudoers path) compare against the release checkout.
check_profile() { # check_profile [source-dir]
  local profile_dir="$SCRIPT_DIR"
  if [ -n "${1:-}" ] && [ -r "$1/deploy/oci/apparmor-easyconvert" ]; then
    profile_dir="$1/deploy/oci"
  fi
  cmp -s "$profile_dir/apparmor-easyconvert" "$APPARMOR_INSTALLED" \
    || die "$APPARMOR_INSTALLED is missing or differs from deploy/oci/apparmor-easyconvert: install the profile again (docs/deploy-oci.md, first-time setup, step 7)"
  cmp -s "$profile_dir/apparmor-easyconvert-web" "$WEB_APPARMOR_INSTALLED" \
    || die "$WEB_APPARMOR_INSTALLED is missing or differs from deploy/oci/apparmor-easyconvert-web: install the profile again (docs/deploy-oci.md, first-time setup, step 7)"
}

# The host nginx site file is installed by hand outside $HOME_DIR (docs/deploy-oci.md, first-time setup, step 8), so a deploy
# could pass its public smoke checks while keeping an older edge rule that no smoke covers, such as the trailing-slash
# redirect loop on API collection routes. Deploy fails closed when the readable host site file differs from the release copy;
# guard keeps its non-blocking advisory warning for unprivileged runs that may not read /etc/nginx.
check_nginx_site() { # check_nginx_site [source-dir]
  local repo_conf="$SCRIPT_DIR/nginx-easyconvert.conf"
  if [ -n "${1:-}" ] && [ -r "$1/deploy/oci/nginx-easyconvert.conf" ]; then
    repo_conf="$1/deploy/oci/nginx-easyconvert.conf"
  fi
  if [ -L "$NGINX_SITE_FILE" ]; then
    die "$NGINX_SITE_FILE must be a regular file, not a symlink: install deploy/oci/nginx-easyconvert.conf and reload nginx (docs/deploy-oci.md, first-time setup, step 8)"
  fi
  if [ -r "$NGINX_SITE_FILE" ] && [ -r "$repo_conf" ] && ! cmp -s "$NGINX_SITE_FILE" "$repo_conf"; then
    die "$NGINX_SITE_FILE differs from deploy/oci/nginx-easyconvert.conf: install the release site file and reload nginx (docs/deploy-oci.md, first-time setup, step 8)"
  fi
  return 0
}

healthy() {
  local remaining="$HEALTH_ATTEMPTS"
  while [ "$remaining" -gt 0 ]; do
    if child curl --fail --silent --max-time 8 "$HEALTH_URL" > /dev/null; then return 0; fi
    remaining=$((remaining - 1))
    child sleep "$HEALTH_INTERVAL"
  done
  return 1
}

# http_status <directory for the status file> <curl arguments...>: curl through child() sets HTTP_STATUS to the status it got, or to
# "none" when it printed no three-digit status. An answer is read only from a file the caller names with -o, and is never logged.
HTTP_STATUS=""
http_status() {
  local dir="$1"
  shift
  child curl --silent -w '%{http_code}' "$@" > "$dir/status" || true
  HTTP_STATUS="$(cat "$dir/status")"
  [[ "$HTTP_STATUS" =~ ^[0-9]{3}$ ]] || HTTP_STATUS="none"
}

# How the web image of a release is smoked, from its label SMOKE_PROBE_LABEL (policy entry 122): "probe" for the label this script
# knows, "legacy" for an image with no such label (built before #954). An empty label is not an absent one: it is refused, like a
# label this script does not know or one it cannot read. The template prints "=<value>" when the label is there and nothing when it is
# not. The label is read from the image of the release being started, since a rollback or a reconcile starts an older release.
smoke_kind() { # smoke_kind <web repo@digest>
  local label
  label="$(docker image inspect --format '{{ range $key, $value := .Config.Labels }}{{ if eq $key "'"$SMOKE_PROBE_LABEL"'" }}={{ $value }}{{ end }}{{ end }}' "$1" 2> /dev/null)" \
    || { log "the smoke probe of the web image $1 could not be read"; return 1; }
  case "$label" in
    "=$SMOKE_PROBE_PATH") printf 'probe' ;;
    "") printf 'legacy' ;;
    *) log "the web image $1 names the smoke probe $(quoted "${label#=}"), which this deploy.sh does not know"; return 1 ;;
  esac
}

# expect_png <url> [curl arguments...]: true when the answer is 200 with a PNG. The job log is public: only the HTTP status is logged.
expect_png() {
  local url="$1"
  shift
  http_status "$SMOKE_DIR" --fail --max-time 60 -o "$SMOKE_DIR/smoke.png" "$@" "$url"
  if [ "$HTTP_STATUS" != 200 ]; then
    log "the smoke conversion (PPM to PNG at $url) failed: HTTP status $HTTP_STATUS"
  elif [ "$(head -c 8 "$SMOKE_DIR/smoke.png" | od -An -tx1 | tr -d ' \n')" != "$PNG_SIGNATURE" ]; then
    log "the smoke conversion (PPM to PNG at $url) answered HTTP status 200 with something that is not a PNG"
  else
    return 0
  fi
  return 1
}

# The convert route, checked without a conversion and so without a charge. The upload is a valid multipart request whose options
# are not JSON, with its length declared (curl does that for a file). /api/convert reads the caller and applies the burst limit,
# then asks for a credit. With credits left it reserves one, takes a concurrency slot, parses the form and refuses the options
# with 400 and the code SMOKE_ROUTE_CODE before it reads the file's bytes or starts an engine, giving the unit back (only a
# conversion that succeeded is charged, policy entry 15). With the day's credits used up, a small body of declared length is
# read for its options and the same 400 answers, with no credit reserved (policy entry 477), so the check passes whatever the
# quota; it covers the guard, the reservation and its rollback, and the slot only on a day when credits remain. The route has no
# exemption for the check. A request that fails earlier (guard, quota store, burst limit, parser) answers another status or code.
# The engine itself is checked by the probe.
smoke_convert_route() {
  http_status "$SMOKE_DIR" --max-time 60 -o "$SMOKE_DIR/route.json" -F "file=@$SMOKE_DIR/smoke.ppm;filename=smoke.ppm" -F targetFormat=png \
    -F "options=$SMOKE_ROUTE_OPTIONS" "$CONVERT_SMOKE_URL"
  if [ "$HTTP_STATUS" = 400 ] && grep -Fq "\"code\":\"$SMOKE_ROUTE_CODE\"" "$SMOKE_DIR/route.json" 2> /dev/null; then return 0; fi
  log "the check of the convert route ($CONVERT_SMOKE_URL, an upload whose options are not JSON) answered HTTP status $HTTP_STATUS, not the refusal $SMOKE_ROUTE_CODE (400) that shows the route read the upload"
  return 1
}

# The smoke of a release, in the web service: a 1x1 PPM, which ImageMagick decodes in a sandboxed child (`unshare -r -n`), to PNG.
# /api/health starts no child, so this is the check that the host lets the sandbox run (AppArmor profile, seccomp profile). A release
# whose image declares the probe (smoke_kind) is asked for the probe, which converts a PPM of its own, charges no allowance and is
# not forwarded by the host proxy (docs/deploy-oci.md), and then for the check of the convert route (smoke_convert_route).
# For an image built before the label, the smoke is the upload of the PPM to /api/convert it was built for, which spends one unit of
# the anonymous allowance (policy entry 122); a reconcile skips it, since the hourly reconcile would spend the allowance of the day.
# The legacy arm goes once the current and the previous release both declare the probe.
smoke_conversion() { # smoke_conversion <release-dir> [reconcile]
  local web kind ok=0
  web="$(env_value "$1/images.env" EASYCONVERT_WEB_IMAGE)"
  kind="$(smoke_kind "$web")" || return 1
  if [ "$kind" = legacy ] && [ "${2:-}" = reconcile ]; then
    log "the web image $web declares no smoke probe: reconcile does not smoke it, since each upload to $CONVERT_PATH spends one unit of the anonymous allowance"
    return 0
  fi
  SMOKE_DIR="$(mktemp -d)"
  printf 'P6\n1 1\n255\n\377\000\000' > "$SMOKE_DIR/smoke.ppm"
  if [ "$kind" = probe ]; then
    expect_png "$SMOKE_URL" && smoke_convert_route || ok=1
  else
    expect_png "$CONVERT_SMOKE_URL" -F "file=@$SMOKE_DIR/smoke.ppm;filename=smoke.ppm" -F targetFormat=png || ok=1
  fi
  rm -rf -- "$SMOKE_DIR"
  SMOKE_DIR=""
  return "$ok"
}

host_of() { # host_of <absolute URL>: its host, lowercased, without user, port or path
  local rest="${1#*://}"
  rest="${rest%%[/?#]*}"
  rest="${rest##*@}"
  printf '%s' "${rest%:*}" | tr '[:upper:]' '[:lower:]'
}

# The public origin the web server of a release runs with, as Compose resolves `APP_ORIGIN: ${APP_ORIGIN:-${APP_URL}}` from the
# env file (quotes and comments as Compose reads them), from indented or compact JSON; empty when Compose names none. Only
# that key leaves the pipe, and the call fails, with Compose's own error on stderr, when Compose cannot resolve the web service.
release_origin() { # release_origin <release-dir>
  local origin
  origin="$(compose "$1" config --format json web | sed -nE 's/.*"APP_ORIGIN": *"([^"]*)".*/\1/p' | head -n 1)" || return 1
  printf '%s' "$origin"
}

# The home page, saved to PAGE_FILE: tried as often as the health check, since the web may still be warming its pages. curl runs
# through child() without a subshell, so a cancelled job stops it.
fetch_home_page() {
  local remaining="$HEALTH_ATTEMPTS"
  while [ "$remaining" -gt 0 ]; do
    if child curl --fail --silent --max-time 15 -o "$PAGE_FILE" "$PAGE_URL"; then return 0; fi
    remaining=$((remaining - 1))
    [ "$remaining" -eq 0 ] || child sleep "$HEALTH_INTERVAL"
  done
  return 1
}

# The pages are rendered at request time and name the public origin of the server's environment (APP_ORIGIN, else APP_URL) in
# their canonical links. A release whose pages name another host than the origin Compose gives it would point every page at
# another site, so a new release is refused (a rollback or a reconcile starts a release that passed it, or one older
# than the check). Only the two hosts are logged, never the page or the env file.
canonical_host_matches() { # canonical_host_matches <origin the release runs with>
  local expected served="" ok=1 pattern='<link rel="canonical" href="([^"]+)"'
  expected="$(host_of "$1")"
  PAGE_FILE="$(mktemp)"
  if ! fetch_home_page; then
    log "the home page ($PAGE_URL) did not answer"
  else
    [[ "$(cat "$PAGE_FILE")" =~ $pattern ]] && served="$(host_of "${BASH_REMATCH[1]}")"
    if [ -n "$expected" ] && [ "$served" = "$expected" ]; then
      ok=0
    else
      log "the pages name the canonical host '${served:-none}', but the release runs with the origin '${expected:-none}' (APP_ORIGIN, else APP_URL): check APP_ORIGIN in the env file"
    fi
  fi
  rm -f -- "$PAGE_FILE"
  PAGE_FILE=""
  return "$ok"
}

# The public site, asked through the nginx of this host as the CDN asks it, must not forward the smoke probe: a site file installed
# before #954 lacks the block, and the deploy fails closed, whatever the answer is when it is not the 404 of the block. A 404 says
# nothing unless the same request, to the readiness path, is answered 200 (the positive control): a site that is down or answers
# every path with 404 would otherwise pass. The origin certificate is trusted by the CDN only, so its chain is not checked; the
# request goes to the loopback address and only the status is read.
public_probe_refused() { # public_probe_refused <origin the release runs with>
  local host site control path label
  host="$(host_of "$1")"
  site="the public site (https://$host through the nginx of this host)"
  SMOKE_DIR="$(mktemp -d)"
  http_status "$SMOKE_DIR" --insecure --max-time 15 -o /dev/null --resolve "$host:443:127.0.0.1" "https://$host$HEALTH_PATH"
  control="$HTTP_STATUS"
  if [ "$control" != 200 ]; then
    rm -rf -- "$SMOKE_DIR"
    SMOKE_DIR=""
    log "$site answered $HEALTH_PATH with HTTP status $control, not 200, so its answer for the smoke probe proves nothing: check the nginx site, the certificate and the origin of the release"
    return 1
  fi
  for path in "$SMOKE_PROBE_PATH" "$QUEUE_STATS_PATH" "$METRICS_PATH"; do
    http_status "$SMOKE_DIR" --insecure --max-time 15 -o /dev/null --resolve "$host:443:127.0.0.1" "https://$host$path"
    if [ "$HTTP_STATUS" != 404 ]; then
      rm -rf -- "$SMOKE_DIR"
      SMOKE_DIR=""
      if [ "$path" = "$SMOKE_PROBE_PATH" ]; then
        label='the smoke probe'
      else
        label="$path"
      fi
      if [ "$HTTP_STATUS" = 200 ]; then
        log "$site forwarded $label (HTTP status 200): install deploy/oci/nginx-easyconvert.conf again (docs/deploy-oci.md, first-time setup, step 8)"
      else
        log "$site answered $label with HTTP status $HTTP_STATUS, not the 404 of the block: read the nginx site (docs/deploy-oci.md, first-time setup, step 8)"
      fi
      return 1
    fi
  done
  rm -rf -- "$SMOKE_DIR"
  SMOKE_DIR=""
  return 0
}

# Docker names the profile a container was created with; a container created without ours (the compose file edited, the profile
# option dropped) would run under another profile and pass every other check on a host that happens to allow it.
# Worker containers must run under `easyconvert` (userns); the web container must run under `easyconvert-web` (non-userns),
# except when rolling back a legacy release whose compose file still specifies `apparmor=easyconvert` for web.
profiles_applied() { # profiles_applied <release-dir>: every replica; the web needs one, the all-queue worker may have none
  local service id ids profile expected web_expected="$WEB_APPARMOR_PROFILE"
  if [ -r "$1/docker-compose.prod.yml" ] && ! grep -Fq "apparmor=$WEB_APPARMOR_PROFILE" "$1/docker-compose.prod.yml"; then
    web_expected="$APPARMOR_PROFILE"
  fi
  local -a services=(web)
  while IFS= read -r service; do
    [ -n "$service" ] && services+=("$service")
  done < <(worker_services "$1")
  for service in "${services[@]}"; do
    ids="$(compose "$1" ps -q "$service")"
    if [ "$service" = web ] && [ -z "$ids" ]; then log "no web container is running"; return 1; fi
    expected="$APPARMOR_PROFILE"
    [ "$service" = web ] && expected="$web_expected"
    for id in $ids; do
      profile="$(docker inspect --format '{{.AppArmorProfile}}' "$id" 2> /dev/null || true)"
      [ "$profile" = "$expected" ] || { log "a $service container runs under '${profile:-no profile}', not under '$expected'"; return 1; }
    done
  done
}

start_release() { # start_release <release-dir> [reconcile]
  child compose "$1" up -d --wait --wait-timeout 240 --remove-orphans || { log "docker compose up did not bring the stack up"; return 1; }
  profiles_applied "$1" || return 1
  healthy || { log "$HEALTH_URL did not answer"; return 1; }
  smoke_conversion "$1" "${2:-}" || return 1
  [ -z "$(compose "$1" ps -q worker)" ] && return 0
  child compose "$1" exec -T worker unshare -r -n -- true || { log "the worker cannot create its sandbox namespaces (unshare -r -n)"; return 1; }
}

# A cancelled job starts the release that was running before it again, without waiting for it to be healthy, so the stack is not left
# on a release that never passed its checks. The runner sends the second signal while this runs, so signals are ignored from the start.
cancelled() { # cancelled <release to start again, or empty> [<release to stop when there is none>]
  trap '' INT TERM
  stop_child
  log "cancelled: starting the previous release again"
  if [ -d "$1" ]; then
    compose "$1" up -d --remove-orphans || log "could not start $1"
  elif [ -n "${2:-}" ] && [ -f "$2/.env" ]; then
    compose "$2" down || true
  fi
  exit 130
}

cancelled_reconcile() {
  trap '' INT TERM
  stop_child
  log "cancelled during reconcile: run reconcile again"
  exit 130
}

# Removes the EasyConvert images that neither the current nor the previous release names. Only images of the two repositories are
# considered, so another service's images are never touched.
prune_images() {
  local keep repo digest id
  keep="$(cat "$HOME_DIR"/current/images.env "$HOME_DIR"/previous/images.env 2> /dev/null || true)"
  for repo in "$WORKER_REPO" "$WEB_REPO"; do
    docker image ls --digests --no-trunc --format '{{.Repository}} {{.Digest}} {{.ID}}' "$repo" | while read -r name digest id; do
      [ "$name" = "$repo" ] || continue
      if ! printf '%s\n' "$keep" | grep -Fq "$repo@$digest"; then
        log "removing unused image $repo@$digest"
        docker image rm "$id" > /dev/null 2>&1 || log "kept $id (still in use)"
      fi
    done
  done
}

prune_releases() {
  local dir
  # shellcheck disable=SC2012
  ls -1dt "$HOME_DIR"/releases/*/ 2> /dev/null | tail -n +$((KEEP_RELEASES + 1)) | while read -r dir; do
    [ "$(readlink -f "$dir")" = "$(readlink -f "$HOME_DIR/current")" ] && continue
    [ "$(readlink -f "$dir")" = "$(readlink -f "$HOME_DIR/previous")" ] && continue
    log "removing old release $dir"
    rm -rf -- "$dir"
  done
}

# Copies deploy.sh, env-allowlist.txt, and nginx-easyconvert.conf to $HOME_DIR/bin with root:root 0755/0644 when running
# as root (preventing easyconvert-deploy from modifying the sudoers-permitted script). When running unprivileged, preserves
# an existing root-owned read-only copy instead of failing.
install_bin_scripts() {
  local bin_dir="$HOME_DIR/bin" src dst mode spec
  if [ "$(id -u)" -eq 0 ]; then
    [ ! -L "$bin_dir" ] || die "$bin_dir must not be a symlink"
    install -d -o root -g root -m 0755 "$bin_dir"
    for spec in "${BIN_MANIFEST_SPECS[@]}"; do
      src="$SCRIPT_DIR/${spec%%:*}"
      dst="$bin_dir/${spec%%:*}"
      mode="${spec##*:}"
      [ ! -L "$dst" ] || rm -f -- "$dst"
      if [ "$src" -ef "$dst" ]; then
        chown root:root "$dst"
        chmod "$mode" "$dst"
      else
        install -o root -g root -m "$mode" "$src" "$dst"
      fi
    done
    return 0
  fi
  if [ -e "$bin_dir/deploy.sh" ] && [ ! -w "$bin_dir/deploy.sh" ]; then
    log "keeping root-owned $bin_dir/deploy.sh unchanged"
    return 0
  fi
  install -d -m 0755 "$bin_dir"
  for spec in "${BIN_MANIFEST_SPECS[@]}"; do
    src="$SCRIPT_DIR/${spec%%:*}"
    dst="$bin_dir/${spec%%:*}"
    mode="${spec##*:}"
    [ "$src" -ef "$dst" ] || install -m "$mode" "$src" "$dst"
  done
}

is_sudo_root() {
  [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_USER:-}" ]
}

path_owner() {
  if [ "$STAT_GNU" -eq 1 ]; then
    stat -c '%u:%g' "$1"
  else
    stat -f '%u:%g' "$1"
  fi
}

path_owner_perm() {
  if [ "$STAT_GNU" -eq 1 ]; then
    stat -c '%u:%g:%a' "$1"
  else
    stat -f '%u:%g:%Lp' "$1"
  fi
}

path_owner_perm_follow() {
  if [ "$STAT_GNU" -eq 1 ]; then
    stat -L -c '%u:%g:%a' "$1"
  else
    stat -L -f '%u:%g:%Lp' "$1"
  fi
}

path_size_follow() {
  if [ "$STAT_GNU" -eq 1 ]; then
    stat -L -c '%s' "$1"
  else
    stat -L -f '%z' "$1"
  fi
}

sudo_invoking_uid() {
  local uid=""
  if [ -n "${SUDO_UID:-}" ]; then
    uid="$SUDO_UID"
  else
    uid="$(id -u "$SUDO_USER" 2>/dev/null || true)"
  fi
  [[ "$uid" =~ ^[0-9]+$ ]] || die "cannot determine invoking SUDO_UID for caller file ownership check"
  printf '%s' "$uid"
}

normalize_abs_path() {
  local p="$1"
  case "$p" in /*) ;; *) die "$p must be an absolute path" ;; esac
  case "/$p/" in */../*|*/./*) die "$p must not contain dot segments" ;; esac
  while [ "$p" != "/" ] && [ "${p%/}" != "$p" ]; do p="${p%/}"; done
  printf '%s' "$p"
}

# Verifies that <path> exists, is not a symlink (unless kind=symlink), is owned by root:root, and is not group/world writable.
verify_root_owned_path() { # verify_root_owned_path <path> <dir|exec|data|file|symlink>
  local target="$1" kind="$2" meta owner perm
  if [ "$kind" = "symlink" ]; then
    [ -L "$target" ] || die "$target must be a symlink"
    owner="$(path_owner "$target")" || die "cannot inspect $target"
    [ "$owner" = "0:0" ] || die "$target must be owned by root:root (found $owner)"
    return 0
  fi
  if [ -L "$target" ]; then die "$target must not be a symlink"; fi
  case "$kind" in
    dir) [ -d "$target" ] || die "$target must be a directory" ;;
    exec|data|file) [ -f "$target" ] || die "$target must be a regular file" ;;
    *) die "unknown ownership check kind: $kind" ;;
  esac
  meta="$(path_owner_perm "$target")" || die "cannot inspect $target"
  perm="${meta##*:}"
  owner="${meta%:*}"
  [ "$owner" = "0:0" ] || die "$target must be owned by root:root (found $owner)"
  case "$kind" in
    data)
      case "$perm" in
        644|640|600|444|440|400) ;;
        *) die "$target must not be group/world writable or executable/setuid (found mode $perm)" ;;
      esac ;;
    file)
      case "$perm" in
        644|640|600|444|440|400|755|750|700|555|550|500) ;;
        *) die "$target must not be group/world writable or setuid/setgid (found mode $perm)" ;;
      esac ;;
    dir|exec)
      case "$perm" in
        755|750|700|555|550|500) ;;
        *) die "$target must not be group/world writable or setuid/setgid (found mode $perm)" ;;
      esac ;;
  esac
}

# Verifies every parent directory of an absolute path up to / is a non-symlink root-owned non-group/world-writable directory.
verify_root_ancestors() {
  local cur parent
  cur="$(normalize_abs_path "$1")"
  while true; do
    parent="$(dirname "$cur")"
    if [ "$parent" = "$cur" ]; then break; fi
    cur="$parent"
    verify_root_owned_path "$cur" dir
  done
}

verify_sudo_release_link() { # verify_sudo_release_link <link-path> <releases-dir>
  local link="$1" releases_dir="$2" releases_real raw_target candidate target sub rel kind p
  if [ ! -L "$link" ] && [ ! -e "$link" ]; then return 0; fi
  verify_root_owned_path "$link" symlink
  if [ -L "$releases_dir" ] || [ ! -d "$releases_dir" ]; then
    die "$releases_dir must be a directory when $link is present"
  fi
  releases_real="$(readlink -f "$releases_dir")" || die "cannot resolve $releases_dir"
  raw_target="$(readlink "$link" 2>/dev/null || true)"
  [ -n "$raw_target" ] || die "cannot read symlink target of $link"
  case "/$raw_target/" in */../*|*/./*) die "$link target ($raw_target) must not contain dot segments" ;; esac
  case "$raw_target" in
    /*) candidate="$raw_target" ;;
    *) candidate="$(dirname "$link")/$raw_target" ;;
  esac
  while [ "$candidate" != "/" ] && [ "${candidate%/}" != "$candidate" ]; do candidate="${candidate%/}"; done
  if [ -L "$candidate" ]; then
    die "$link target ($raw_target) must not point to another symlink"
  fi
  target="$(readlink -f "$link" 2>/dev/null || true)"
  if [ -z "$target" ] || [ ! -d "$target" ]; then
    die "$link must point to an existing release directory"
  fi
  if [ "$candidate" != "$target" ] || [ "$(dirname "$target")" != "$releases_real" ]; then
    die "$link target ($raw_target) must reside directly under $releases_real without intermediate symlinks"
  fi
  verify_root_owned_path "$target" dir
  verify_root_owned_path "$target/docker-compose.prod.yml" data
  verify_root_owned_path "$target/.env" data
  for sub in "images.env:data" "docker:dir" "docker/seccomp-worker.json:data" "deploy:dir" "deploy/oci:dir" \
    "deploy/oci/prometheus.yml:data" "deploy/oci/prometheus-alerts.yml:data" "deploy/oci/alertmanager.yml:data" \
    "deploy/oci/redis-backup-offhost.mjs:file" "deploy/oci/nginx-easyconvert.conf:data"; do
    rel="${sub%%:*}"
    kind="${sub##*:}"
    p="$target/$rel"
    if [ -L "$p" ]; then die "$p must not be a symlink"; fi
    if [ -e "$p" ]; then verify_root_owned_path "$p" "$kind"; fi
  done
}

# When invoked via sudo, refuse to run unless $HOME_DIR, its ancestors, bin/ (including executing from bin/deploy.sh),
# releases/, current/previous (and their direct release targets), and lock/hold files are all owned by root:root,
# non-symlinks (except current/previous), and not writable by group or others.
verify_sudo_bin_ownership() {
  is_sudo_root || return 0
  unset DOCKER_CONFIG
  local home_norm bin_dir bin_real script_real releases_dir target
  home_norm="$(normalize_abs_path "$HOME_DIR")"
  HOME_DIR="$home_norm"
  HOLD_MARKER="$HOME_DIR/hold"
  verify_root_ancestors "$HOME_DIR"
  verify_root_owned_path "$HOME_DIR" dir
  for target in "$HOME_DIR/deploy.lock" "$HOME_DIR/hold"; do
    if [ -L "$target" ]; then die "$target must not be a symlink"; fi
    if [ -e "$target" ]; then verify_root_owned_path "$target" data; fi
  done
  bin_dir="$HOME_DIR/bin"
  verify_root_owned_path "$bin_dir" dir
  verify_root_owned_path "$bin_dir/deploy.sh" exec
  verify_root_owned_path "$bin_dir/env-allowlist.txt" data
  if [ -L "$bin_dir/nginx-easyconvert.conf" ]; then die "$bin_dir/nginx-easyconvert.conf must not be a symlink"; fi
  if [ -e "$bin_dir/nginx-easyconvert.conf" ]; then verify_root_owned_path "$bin_dir/nginx-easyconvert.conf" data; fi
  script_real="$(readlink -f "${BASH_SOURCE[0]}" 2>/dev/null || true)"
  bin_real="$(readlink -f "$bin_dir" 2>/dev/null || true)"
  if [ -z "$script_real" ] || [ -z "$bin_real" ] || [ "$script_real" != "$bin_real/deploy.sh" ]; then
    die "under sudo, deploy.sh must be executed from $bin_dir/deploy.sh"
  fi
  SCRIPT_DIR="$bin_dir"
  ALLOWLIST="$bin_dir/env-allowlist.txt"
  releases_dir="$HOME_DIR/releases"
  if [ -L "$releases_dir" ]; then die "$releases_dir must not be a symlink"; fi
  if [ -e "$releases_dir" ]; then verify_root_owned_path "$releases_dir" dir; fi
  verify_sudo_release_link "$HOME_DIR/current" "$releases_dir"
  verify_sudo_release_link "$HOME_DIR/previous" "$releases_dir"
}

# When invoked via sudo, refuse any untrusted SOURCE_DIR: the directory, every ancestor up to /,
# its docker/ and deploy/oci/ subdirectories, and every copied or compared manifest must exist,
# must not be symlinks, must be owned by root:root, and must not be group/world writable.
verify_sudo_source_dir() {
  is_sudo_root || return 0
  local src rel
  src="$(normalize_abs_path "$1")"
  verify_root_ancestors "$src"
  verify_root_owned_path "$src" dir
  verify_root_owned_path "$src/docker" dir
  verify_root_owned_path "$src/deploy" dir
  verify_root_owned_path "$src/deploy/oci" dir
  for rel in "${SOURCE_DATA_MANIFESTS[@]}"; do
    verify_root_owned_path "$src/$rel" data
  done
  for rel in "${SOURCE_FILE_MANIFESTS[@]}"; do
    verify_root_owned_path "$src/$rel" file
  done
}

# Verifies a caller-supplied secret file (ENV_FILE or GHCR_TOKEN_FILE) is a readable regular non-symlink file;
# under sudo, also requires a canonical absolute path without ancestor symlinks, ownership matching SUDO_UID,
# and mode 0600/0400 so root never reads root-only or shared files on behalf of an unprivileged caller.
verify_caller_file() { # verify_caller_file <path> <label> [require_private_mode]
  local target="$1" label="$2" require_private="${3:-0}" norm resolved expected_uid meta owner_uid perm
  if [ -L "$target" ]; then die "$label must not be a symlink"; fi
  if [ ! -f "$target" ] || [ ! -r "$target" ]; then die "$label must be a readable regular file"; fi
  if is_sudo_root; then
    norm="$(normalize_abs_path "$target")"
    resolved="$(readlink -f "$norm" 2>/dev/null || true)"
    if [ -z "$resolved" ] || [ "$resolved" != "$norm" ]; then
      die "$label must not traverse symlinks under sudo"
    fi
    expected_uid="$(sudo_invoking_uid)"
    meta="$(path_owner_perm "$norm")" || die "cannot inspect $norm"
    owner_uid="${meta%%:*}"
    perm="${meta##*:}"
    if [ "$owner_uid" != "$expected_uid" ]; then
      die "$label must be owned by the invoking user (uid $expected_uid, found uid $owner_uid)"
    fi
    if [ "$require_private" -eq 1 ]; then
      case "$perm" in
        600|400) ;;
        *) die "$label must not be group/world readable or writable under sudo (found mode $perm)" ;;
      esac
    fi
  fi
}

verify_env_file() { # verify_env_file <path>
  verify_caller_file "$1" "ENV_FILE" 1
}

open_verified_caller_fd8() { # open_verified_caller_fd8 <path> <label> [require_private_mode]
  local src="$1" label="$2" require_private="${3:-1}" invoking_uid="" fd_meta fd_owner fd_perm
  if is_sudo_root; then
    src="$(normalize_abs_path "$src")"
    invoking_uid="$(sudo_invoking_uid)"
  fi
  exec 8< "$src"
  if is_sudo_root && [ -e /proc/self/fd/8 ]; then
    if [ ! -f /proc/self/fd/8 ]; then
      exec 8<&-
      die "$label must be a readable regular file"
    fi
    fd_meta="$(path_owner_perm_follow /proc/self/fd/8)" || { exec 8<&-; die "cannot inspect opened $label"; }
    fd_owner="${fd_meta%%:*}"
    fd_perm="${fd_meta##*:}"
    if [ "$fd_owner" != "$invoking_uid" ]; then
      exec 8<&-
      die "$label ownership changed before read (expected uid $invoking_uid, found uid $fd_owner)"
    fi
    if [ "$require_private" -eq 1 ]; then
      case "$fd_perm" in
        600|400) ;;
        *)
          exec 8<&-
          die "$label permissions changed before read (found mode $fd_perm)"
          ;;
      esac
    fi
  fi
}

# Logs in to ghcr.io using an ephemeral root-owned DOCKER_CONFIG directory when GHCR_TOKEN_FILE is supplied.
# Under sudo, never reads caller-supplied DOCKER_CONFIG and deletes the temp config immediately after pulling.
ghcr_login_begin() {
  local token_file="${GHCR_TOKEN_FILE:-}" ghcr_user="${GHCR_USERNAME:-x-access-token}" token="" extra=""
  local size_target file_size read_rc=0 token_bytes=0
  [ -n "$token_file" ] || return 0
  [[ "$ghcr_user" =~ $GHCR_USERNAME_PATTERN ]] || die "GHCR_USERNAME is invalid"
  verify_caller_file "$token_file" "GHCR_TOKEN_FILE" 1
  open_verified_caller_fd8 "$token_file" "GHCR_TOKEN_FILE" 1
  size_target="$token_file"
  [ -e /proc/self/fd/8 ] && size_target="/proc/self/fd/8"
  file_size="$(path_size_follow "$size_target")" || { exec 8<&-; die "cannot inspect GHCR_TOKEN_FILE size"; }
  if ! [[ "$file_size" =~ ^[0-9]+$ ]] || [ "$file_size" -gt $((GHCR_TOKEN_MAX_BYTES + 2)) ]; then
    exec 8<&-
    die "GHCR_TOKEN_FILE must contain a valid non-empty registry token"
  fi
  IFS= read -r -n $((GHCR_TOKEN_MAX_BYTES + 3)) token <&8 || read_rc=$?
  if IFS= read -r -n 1 extra <&8 || [ -n "$extra" ]; then
    exec 8<&-
    die "GHCR_TOKEN_FILE must contain a single-line token"
  fi
  exec 8<&-
  local LC_ALL=C
  token_bytes="${#token}"
  if [ "$read_rc" -eq 0 ]; then
    [ $((token_bytes + 1)) -eq "$file_size" ] || die "GHCR_TOKEN_FILE must contain a valid non-empty registry token"
  else
    [ "$token_bytes" -eq "$file_size" ] || die "GHCR_TOKEN_FILE must contain a valid non-empty registry token"
  fi
  token="${token%$'\r'}"
  if [ -z "$token" ] || [ "${#token}" -gt "$GHCR_TOKEN_MAX_BYTES" ] || ! [[ "$token" =~ ^[[:graph:]]+$ ]]; then
    die "GHCR_TOKEN_FILE must contain a valid non-empty registry token"
  fi
  DOCKER_CFG_DIR="$(umask 077 && mktemp -d)"
  if ! printf '%s\n' "$token" | DOCKER_CONFIG="$DOCKER_CFG_DIR" docker login "$GHCR_REGISTRY" --username "$ghcr_user" --password-stdin > /dev/null; then
    token=""
    die "cannot log in to $GHCR_REGISTRY"
  fi
  token=""
}

ghcr_login_end() {
  [ -n "$DOCKER_CFG_DIR" ] || return 0
  DOCKER_CONFIG="$DOCKER_CFG_DIR" docker logout "$GHCR_REGISTRY" > /dev/null 2>&1 || true
  rm -rf -- "$DOCKER_CFG_DIR"
  DOCKER_CFG_DIR=""
}

# Root-only operator staging: installs deploy scripts into $HOME_DIR/bin and host manifests into $HOME_DIR/source with
# root:root ownership and non-group/world-writable modes (never touching .env, secrets, or release directories). The runner
# user easyconvert-deploy is refused on purpose: it owns its checkout, so letting it stage would overwrite the
# sudoers-permitted $HOME_DIR/bin/deploy.sh with root-owned attacker content and turn a runner compromise into root code
# execution. The workflow's check-staged guard fails closed until an operator stages the approved commit as root.
stage_manifests() { # stage_manifests <checkout-dir>
  local src="${1:-}" spec name mode rel src_file dst_file dir
  [ "$(id -u)" -eq 0 ] || die "stage must be run as root"
  [ "${SUDO_USER:-}" != "easyconvert-deploy" ] || die "easyconvert-deploy is not permitted to stage root-owned manifests"
  [ -n "$src" ] && [ -d "$src" ] || die "checkout directory $src must exist"
  for spec in "${BIN_MANIFEST_SPECS[@]}"; do
    name="${spec%%:*}"
    src_file="$src/deploy/oci/$name"
    [ ! -L "$src_file" ] && [ -f "$src_file" ] || die "missing or symlinked checkout file: $src_file"
  done
  for rel in "${SOURCE_DATA_MANIFESTS[@]}" "${SOURCE_FILE_MANIFESTS[@]}"; do
    src_file="$src/$rel"
    [ ! -L "$src_file" ] && [ -f "$src_file" ] || die "missing or symlinked checkout file: $src_file"
  done
  for dir in "$HOME_DIR" "$HOME_DIR/bin" "$HOME_DIR/releases" "$HOME_DIR/source" \
    "$HOME_DIR/source/docker" "$HOME_DIR/source/deploy" "$HOME_DIR/source/deploy/oci"; do
    [ ! -L "$dir" ] || die "$dir must not be a symlink"
  done
  umask 022
  install -d -o root -g root -m 0755 \
    "$HOME_DIR" "$HOME_DIR/bin" "$HOME_DIR/releases" \
    "$HOME_DIR/source" "$HOME_DIR/source/docker" "$HOME_DIR/source/deploy" "$HOME_DIR/source/deploy/oci"
  for spec in "${BIN_MANIFEST_SPECS[@]}"; do
    name="${spec%%:*}"
    mode="${spec##*:}"
    src_file="$src/deploy/oci/$name"
    dst_file="$HOME_DIR/bin/$name"
    [ ! -L "$dst_file" ] || rm -f -- "$dst_file"
    if [ "$src_file" -ef "$dst_file" ]; then
      chown root:root "$dst_file"
      chmod "$mode" "$dst_file"
    else
      install -o root -g root -m "$mode" "$src_file" "$dst_file"
    fi
  done
  for rel in "${SOURCE_DATA_MANIFESTS[@]}" "${SOURCE_FILE_MANIFESTS[@]}"; do
    src_file="$src/$rel"
    dst_file="$HOME_DIR/source/$rel"
    [ ! -L "$dst_file" ] || rm -f -- "$dst_file"
    if [ "$src_file" -ef "$dst_file" ]; then
      chown root:root "$dst_file"
      chmod 0644 "$dst_file"
    else
      install -o root -g root -m 0644 "$src_file" "$dst_file"
    fi
  done
  chown -hR root:root "$HOME_DIR"
  chmod -R go-w "$HOME_DIR"
  chmod 0755 "$HOME_DIR" "$HOME_DIR/bin" "$HOME_DIR/releases" \
    "$HOME_DIR/source" "$HOME_DIR/source/docker" "$HOME_DIR/source/deploy" "$HOME_DIR/source/deploy/oci"
  log "staged root-owned deploy scripts and manifests into $HOME_DIR"
}

# Unprivileged read-only preflight: fails closed if any file under $HOME_DIR/{bin,source} is missing,
# symlinked, or differs from the checked-out commit approved by the CI gate.
check_staged_manifests() { # check_staged_manifests <checkout-dir>
  local src="${1:-}" spec name rel src_file dst_file dir drifted=0
  [ -n "$src" ] && [ -d "$src" ] || die "checkout directory $src must exist"
  for dir in "$HOME_DIR" "$HOME_DIR/bin" "$HOME_DIR/source"; do
    if [ -L "$dir" ]; then
      log "staged manifest drift: $dir must not be a symlink"
      drifted=1
    fi
  done
  for spec in "${BIN_MANIFEST_SPECS[@]}"; do
    name="${spec%%:*}"
    src_file="$src/deploy/oci/$name"
    dst_file="$HOME_DIR/bin/$name"
    if [ -L "$dst_file" ] || [ ! -f "$dst_file" ] || ! cmp -s "$src_file" "$dst_file"; then
      log "staged manifest drift: $dst_file differs from $src_file"
      drifted=1
    fi
  done
  for rel in "${SOURCE_DATA_MANIFESTS[@]}" "${SOURCE_FILE_MANIFESTS[@]}"; do
    src_file="$src/$rel"
    dst_file="$HOME_DIR/source/$rel"
    if [ -L "$dst_file" ] || [ ! -f "$dst_file" ] || ! cmp -s "$src_file" "$dst_file"; then
      log "staged manifest drift: $dst_file differs from $src_file"
      drifted=1
    fi
  done
  if [ "$drifted" -ne 0 ]; then
    die "staged host manifests under $HOME_DIR differ from the release checkout; stage the approved commit as root (sudo bash deploy/oci/deploy.sh stage <checkout-dir>) before deploying"
  fi
  log "staged manifests under $HOME_DIR match checkout"
}

deploy() {
  local ref="${1:-}" source_dir raw_env="${ENV_FILE:?ENV_FILE (the filtered env)}"
  local release worker web previous budget_env origin
  verify_sudo_bin_ownership
  if is_sudo_root; then
    source_dir="$(normalize_abs_path "${SOURCE_DIR:-$HOME_DIR/source}")"
    verify_sudo_source_dir "$source_dir"
    ALLOWLIST="$HOME_DIR/bin/env-allowlist.txt"
  else
    source_dir="${SOURCE_DIR:?SOURCE_DIR (the checkout)}"
  fi
  [[ "$ref" =~ $IMAGE_REF_PATTERN ]] || die "the image ref must be main or sha-<40 hex characters>"
  [[ "${ANONYMOUS_DAILY_LIMIT:-}" =~ ^[0-9]*$ ]] || die "ANONYMOUS_DAILY_LIMIT must be digits only (or empty for the default), as it is written into the env file"
  verify_env_file "$raw_env"
  if [ -L "$ALLOWLIST" ] || [ ! -f "$ALLOWLIST" ] || [ ! -r "$ALLOWLIST" ]; then
    die "allowlist $ALLOWLIST must be a readable regular non-symlink file"
  fi
  FILTERED_ENV="$(umask 077 && mktemp)"
  open_verified_caller_fd8 "$raw_env" "ENV_FILE"
  filter_env <&8 > "$FILTERED_ENV"
  exec 8<&-
  host_settings "$FILTERED_ENV" >> "$FILTERED_ENV"
  check_purge_settings "$FILTERED_ENV"
  guard "$FILTERED_ENV"
  check_profile "$source_dir"
  check_nginx_site "$source_dir"
  budget_env="$(budget "$(env_value "$FILTERED_ENV" EASYCONVERT_BUDGET_CPUS)" "$(env_value "$FILTERED_ENV" EASYCONVERT_BUDGET_MEMORY_GB)")" \
    || die "the budget in the env secret cannot be used"
  [ -n "$(env_value "$FILTERED_ENV" REDIS_URL)" ] || [ -n "$(env_value "$FILTERED_ENV" REDIS_PASSWORD)" ] \
    || die "the env secret sets neither REDIS_PASSWORD (the Redis of this stack) nor REDIS_URL (another Redis)"

  ghcr_login_begin
  pin "$WORKER_REPO" "$ref"; worker="$PINNED_IMAGE"
  pin "$WEB_REPO" "$ref"; web="$PINNED_IMAGE"
  ghcr_login_end
  check_pair "$web" "$worker"
  smoke_kind "$web" > /dev/null || die "the smoke of the web image $web is not one this deploy.sh runs: refused before anything starts"
  previous="$(readlink -f "$HOME_DIR/current" 2> /dev/null || true)"
  [ -d "$previous" ] || previous=""
  release="$HOME_DIR/releases/$(date -u +%Y%m%dT%H%M%SZ)-$ref"
  if [ -e "$release" ]; then
    release="${release}-$$"
  fi
  [ ! -e "$release" ] || die "release directory $release already exists"
  PENDING_RELEASE="$release"
  trap 'cancelled "$previous" "$release"' INT TERM
  if [ "$(id -u)" -eq 0 ]; then
    install -d -o root -g root -m 0755 "$HOME_DIR/releases" "$release" "$release/docker" "$release/deploy" "$release/deploy/oci"
  else
    mkdir -p "$release/docker" "$release/deploy/oci"
  fi
  cp -P "$source_dir/docker-compose.prod.yml" "$release/"
  cp -P "$source_dir/docker/seccomp-worker.json" "$release/docker/"
  cp -P "$source_dir/deploy/oci/prometheus.yml" "$source_dir/deploy/oci/prometheus-alerts.yml" "$source_dir/deploy/oci/alertmanager.yml" \
    "$source_dir/deploy/oci/redis-backup-offhost.mjs" "$source_dir/deploy/oci/nginx-easyconvert.conf" "$release/deploy/oci/"
  if [ "$(id -u)" -eq 0 ]; then
    chown root:root "$release/docker-compose.prod.yml" "$release/docker/seccomp-worker.json" \
      "$release/deploy/oci/prometheus.yml" "$release/deploy/oci/prometheus-alerts.yml" "$release/deploy/oci/alertmanager.yml" \
      "$release/deploy/oci/redis-backup-offhost.mjs" "$release/deploy/oci/nginx-easyconvert.conf"
    chmod 0644 "$release/docker-compose.prod.yml" "$release/docker/seccomp-worker.json" \
      "$release/deploy/oci/prometheus.yml" "$release/deploy/oci/prometheus-alerts.yml" "$release/deploy/oci/alertmanager.yml" \
      "$release/deploy/oci/redis-backup-offhost.mjs" "$release/deploy/oci/nginx-easyconvert.conf"
  fi
  printf 'EASYCONVERT_WORKER_IMAGE=%s\nEASYCONVERT_WEB_IMAGE=%s\n' "$worker" "$web" > "$release/images.env"
  if [ "$(id -u)" -eq 0 ]; then chown root:root "$release/images.env"; fi
  chmod 0644 "$release/images.env"

  (
    umask 077
    cat "$FILTERED_ENV" > "$release/.env"
    local line key
    while IFS= read -r line; do
      key="${line%%=*}"
      grep -q "^$key=" "$FILTERED_ENV" || printf '%s\n' "$line" >> "$release/.env"
    done <<< "$budget_env"
    cat "$release/images.env" >> "$release/.env"
    printf 'ANONYMOUS_DAILY_LIMIT=%s\n' "${ANONYMOUS_DAILY_LIMIT:-}" >> "$release/.env"
  )
  if [ "$(id -u)" -eq 0 ]; then chown root:root "$release/.env"; fi
  chmod 600 "$release/.env"

  compose "$release" config --quiet || die "the compose file does not accept this env secret"
  origin="$(release_origin "$release")" || die "Compose could not resolve the origin of the web service"
  # Stop previous worker services before sweeping their per-service /tmp mounts and /shared/storage/.staging, so dead profiles from
  # the previous release are pruned cleanly before starting the new release.
  local -a prev_workers=()
  local prev_svc
  if [ -n "$previous" ]; then
    while IFS= read -r prev_svc; do
      [ -n "$prev_svc" ] && prev_workers+=("$prev_svc")
    done < <(worker_services "$previous")
  fi
  if [ -z "$previous" ] || child compose "$previous" stop "${prev_workers[@]}"; then
    sweep_release "$release" --best-effort
  else
    log "the worker of the previous release did not stop: scratch sweep skipped"
  fi

  if start_release "$release" && canonical_host_matches "$origin" && public_probe_refused "$origin"; then
    trap '' INT TERM
    PENDING_RELEASE=""
    [ -z "$previous" ] || ln -sfn "$previous" "$HOME_DIR/previous"
    ln -sfn "$release" "$HOME_DIR/current"
    install_bin_scripts
    trap - INT TERM
    prune_releases
    prune_images
    log "deployed $worker and $web"
    return 0
  fi

  log "the new release failed its checks: rolling back"
  compose "$release" logs --no-color --tail 80 web worker >&2 || true
  if [ -n "$previous" ]; then
    start_release "$previous" || die "rollback to $previous also failed; run reconcile after fixing the cause, or deploy again"
    log "rolled back to $(basename "$previous")"
  else
    compose "$release" down || true
    log "no previous release to roll back to; the stack is stopped"
  fi
  trap - INT TERM
  return 1
}

rollback() {
  local previous current
  verify_sudo_bin_ownership
  previous="$(readlink -f "$HOME_DIR/previous" 2> /dev/null || true)"
  [ -n "$previous" ] && [ -d "$previous" ] || die "there is no previous release"
  current="$(readlink -f "$HOME_DIR/current" 2> /dev/null || true)"
  guard "$HOME_DIR/current/.env"
  trap 'cancelled "$current"' INT TERM
  start_release "$previous" || die "the previous release did not become healthy; run reconcile to start the current release again"
  trap '' INT TERM
  ln -sfn "$current" "$HOME_DIR/previous"
  ln -sfn "$previous" "$HOME_DIR/current"
  trap - INT TERM
  log "now running $(basename "$previous")"
}

# Brings the current release up again from the digests its images.env pins, and runs the checks of a deploy. A deploy of the ref the
# release was built from would not do: a release of the ref main has no fixed name to deploy again.
reconcile() {
  local current
  verify_sudo_bin_ownership
  if [ -e "$HOLD_MARKER" ]; then log "the stack is held ($HOLD_MARKER exists): reconcile does nothing; deploy.sh release removes the hold"; return 0; fi
  current="$(readlink -f "$HOME_DIR/current" 2> /dev/null || true)"
  [ -n "$current" ] && [ -d "$current" ] || die "there is no current release"
  guard "$current/.env"
  trap 'cancelled_reconcile' INT TERM
  start_release "$current" reconcile || die "the current release did not become healthy"
  trap - INT TERM
  log "now running $(basename "$current")"
}

hold() {
  verify_sudo_bin_ownership
  if [ "$(id -u)" -eq 0 ]; then
    umask 022
    install -d -o root -g root -m 0755 "$HOME_DIR"
    [ ! -L "$HOLD_MARKER" ] || die "$HOLD_MARKER must not be a symlink"
    : > "$HOLD_MARKER"
    chown root:root "$HOLD_MARKER"
    chmod 0644 "$HOLD_MARKER"
  else
    mkdir -p "$HOME_DIR"
    : > "$HOLD_MARKER"
  fi
  log "hold set: reconcile does nothing until deploy.sh release"
}

release_hold() {
  verify_sudo_bin_ownership
  rm -f -- "$HOLD_MARKER"
  log "hold removed"
}

sweep() {
  verify_sudo_bin_ownership
  sweep_release "$HOME_DIR/current"
}

case "${1:-}" in
  filter-env) filter_env ;;
  strip-host-settings) strip_host_settings ;;
  budget) budget "${EASYCONVERT_BUDGET_CPUS:-3.5}" "${EASYCONVERT_BUDGET_MEMORY_GB:-20}" ;;
  stage) [ "$#" -eq 2 ] || die "usage: deploy.sh stage <checkout-dir>"; stage_manifests "${2:-}" ;;
  check-staged) [ "$#" -eq 2 ] || die "usage: deploy.sh check-staged <checkout-dir>"; check_staged_manifests "${2:-}" ;;
  guard) [ "$#" -le 2 ] || die "usage: deploy.sh guard [env-file]"; verify_sudo_bin_ownership; guard "${2:-$HOME_DIR/current/.env}" ;;
  sweep) [ "$#" -eq 1 ] || die "usage: deploy.sh sweep"; sweep ;;
  deploy) [ "$#" -eq 2 ] || die "usage: deploy.sh deploy <image-ref>"; verify_sudo_bin_ownership; acquire_lock; deploy "${2:-}" ;;
  rollback) [ "$#" -eq 1 ] || die "usage: deploy.sh rollback"; verify_sudo_bin_ownership; acquire_lock; rollback ;;
  reconcile) [ "$#" -eq 1 ] || die "usage: deploy.sh reconcile"; verify_sudo_bin_ownership; acquire_lock; reconcile ;;
  hold) [ "$#" -eq 1 ] || die "usage: deploy.sh hold"; hold ;;
  release) [ "$#" -eq 1 ] || die "usage: deploy.sh release"; release_hold ;;
  *) die "usage: deploy.sh filter-env | strip-host-settings | budget | stage <checkout-dir> | check-staged <checkout-dir> | guard | sweep | deploy <image-ref> | rollback | reconcile | hold | release" ;;
esac
