#!/usr/bin/env bash
# Starts a built web image the way production runs it and requires `next start` to answer HTTP (docs/policy-decisions.md, entry 141).
# The deploy workflow runs it on the image it just built, before it pushes any tag, so an image that cannot start in the production
# container is never deployable.
#
#   scripts/boot-web-image.sh <image>
#
# The flags are those of the web service in docker-compose.prod.yml: read-only root, no capabilities, uid 10001, no new privileges,
# Docker's default seccomp profile (no unshare/userns), and noexec tmpfs where production mounts its scratch (/tmp and /home/easyconvert)
# and the build cache. The AppArmor profile is left out: it is loaded on the production host only. The secrets are random values made
# for this run, the storage is local, and there is no Redis, so WEB_EXECUTION_MODE=hybrid is passed here (production runs queue-only,
# which verify-fullstack-stack.sh tests against Redis and a live worker): this check proves that the server starts and serves pages.
# Once the home page answers 200, scripts/check-built-statuses.mjs asks the same server for pages that exist and paths that do not,
# and requires 404 with noindex for each of the latter (entry 145). It then runs scripts/check-served-alternates.mjs, which reads the home
# page, a converter, the API docs, the legal text and pricing in both languages and requires one canonical URL and hreflang alternates,
# x-default included, as absolute URLs on the origin the container was given (BOOT_ORIGIN): the pages render per request (entry 370), so
# the build no longer holds them.
# The published loopback port has no reverse proxy in front, so the container declares direct exposure with TRUSTED_PROXIES=none:
# without a declared trust mode the production edge answers API requests with 503, and /api/keys must answer 401. Forwarding headers
# are never trusted and the production compose file keeps its own pinned proxy list.
# Docker picks a free port on the loopback address, so the check never collides with another server on the runner.
set -euo pipefail

IMAGE="${1:?usage: boot-web-image.sh <image>}"
NAME="easyconvert-boot-check-$$"
ATTEMPTS="${BOOT_CHECK_ATTEMPTS:-60}"
BOOT_ORIGIN='https://boot-check.example.test'
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

if ! [[ "$ATTEMPTS" =~ ^[1-9][0-9]*$ ]]; then
  echo "boot check: BOOT_CHECK_ATTEMPTS must be a whole number of at least 1, not '$ATTEMPTS'" >&2
  exit 2
fi

secret() { openssl rand -hex 32; }

cleanup() { docker rm -f "$NAME" > /dev/null 2>&1 || true; }
trap cleanup EXIT

docker run --detach --name "$NAME" \
  --read-only \
  --cap-drop ALL \
  --user 10001:10001 \
  --security-opt no-new-privileges:true \
  --tmpfs /tmp:size=256m,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0750 \
  --tmpfs /home/easyconvert:size=512m,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0750 \
  --tmpfs /app/.next/cache:size=128m,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0750 \
  --tmpfs /shared/storage:size=64m,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0750 \
  --publish 127.0.0.1::3000 \
  --env NODE_ENV=production \
  --env WEB_EXECUTION_MODE=hybrid \
  --env APP_URL=http://127.0.0.1:3000 \
  --env "APP_ORIGIN=$BOOT_ORIGIN" \
  --env TRUSTED_PROXIES=none \
  --env STORAGE_DRIVER=local \
  --env EASYCONVERT_STORAGE_DIR=/shared/storage \
  --env STRICT_SANDBOX=true \
  --env "JWT_SECRET=$(secret)" \
  --env "KEY_HASH_PEPPER=$(secret)" \
  --env "WEBHOOK_SECRET_KEK=$(secret)" \
  --env "STORAGE_SIGNING_SECRET=$(secret)" \
  --env "JOB_SECRET_KEK=$(secret)" \
  "$IMAGE" > /dev/null
published="$(docker port "$NAME" 3000/tcp | head -n 1 || true)"
PORT="${published##*:}"

for ((attempt = 1; attempt <= ATTEMPTS; attempt++)); do
  if [ "$(docker inspect --format '{{.State.Running}}' "$NAME")" != true ]; then
    echo "boot check: the web server exited before it answered (exit code $(docker inspect --format '{{.State.ExitCode}}' "$NAME"))" >&2
    docker logs --tail 40 "$NAME" >&2
    exit 1
  fi
  status="$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 5 "http://127.0.0.1:$PORT/" || true)"
  if [ "$status" = 200 ]; then
    echo "boot check: the home page answered 200 after $attempt attempt(s)"
    if ! node "$ROOT/scripts/check-built-statuses.mjs" "http://127.0.0.1:$PORT"; then
      echo "boot check: the server answered a path wrongly; its last output follows" >&2
      docker logs --tail 40 "$NAME" >&2
      exit 1
    fi
    if ! APP_ORIGIN="$BOOT_ORIGIN" node "$ROOT/scripts/check-served-alternates.mjs" "http://127.0.0.1:$PORT"; then
      echo "boot check: a page did not name absolute canonical and hreflang URLs on $BOOT_ORIGIN; the last output of the server follows" >&2
      docker logs --tail 40 "$NAME" >&2
      exit 1
    fi
    exit 0
  fi
  sleep 2
done

echo "boot check: the home page did not answer 200 within $ATTEMPTS attempts (last status $status)" >&2
docker logs --tail 40 "$NAME" >&2
exit 1
