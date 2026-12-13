#!/usr/bin/env bash
# Runs scripts/verify-worker-container.sh inside a built worker image with the production hardening flags of docker-compose.prod.yml
# (read-only root, no capabilities, uid 10001, no new privileges, worker seccomp profile, noexec scratch tmpfs) against a throwaway
# Redis container on an isolated Docker network (docs/policy-decisions.md, entry 493).
#
#   scripts/verify-worker-image-hardening.sh <image>
#
# Environment:
#   VERIFY_ATTEMPTS     maximum Redis ping polling attempts before failing (default 30)
#   VERIFY_LIBREOFFICE  passed as VERIFY_LIBREOFFICE to verify-worker-container.sh (default 1)
set -euo pipefail

IMAGE="${1:?usage: verify-worker-image-hardening.sh <image>}"
SUFFIX="$$"
NETWORK="easyconvert-worker-verify-$SUFFIX"
REDIS_NAME="easyconvert-worker-verify-redis-$SUFFIX"
ATTEMPTS="${VERIFY_ATTEMPTS:-30}"
VERIFY_LIBREOFFICE="${VERIFY_LIBREOFFICE:-1}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SECCOMP="$ROOT/docker/seccomp-worker.json"
COMPOSE="$ROOT/docker-compose.prod.yml"

if ! [[ "$ATTEMPTS" =~ ^[1-9][0-9]*$ ]]; then
  echo "worker hardening check: VERIFY_ATTEMPTS must be a whole number of at least 1, not '$ATTEMPTS'" >&2
  exit 2
fi
if [ "$VERIFY_LIBREOFFICE" != "0" ] && [ "$VERIFY_LIBREOFFICE" != "1" ]; then
  echo "worker hardening check: VERIFY_LIBREOFFICE must be 0 or 1, not '$VERIFY_LIBREOFFICE'" >&2
  exit 2
fi

REDIS_IMAGE="$(grep -Eo 'redis:[0-9][^[:space:]]*@sha256:[0-9a-f]{64}' "$COMPOSE" | head -n 1 || true)"
if [ -z "$REDIS_IMAGE" ]; then
  echo "worker hardening check: $COMPOSE names no digest-pinned redis image" >&2
  exit 2
fi

secret() { openssl rand -hex 32; }

cleanup() {
  docker rm -f "$REDIS_NAME" > /dev/null 2>&1 || true
  docker network rm "$NETWORK" > /dev/null 2>&1 || true
}
trap cleanup EXIT

redis_password="$(secret)"
docker network create --internal "$NETWORK" > /dev/null
docker run --detach --name "$REDIS_NAME" --network "$NETWORK" --network-alias redis \
  --read-only --user 999:1000 --cap-drop ALL --security-opt no-new-privileges:true \
  --tmpfs /tmp:size=16m,noexec,nosuid,nodev,uid=999,gid=1000,mode=0700 \
  --env "REDIS_PASSWORD=$redis_password" \
  "$REDIS_IMAGE" sh -c 'umask 077; { printf "requirepass \""; printf "%s" "$REDIS_PASSWORD"; printf "\"\n"; } > /tmp/redis.conf; exec redis-server /tmp/redis.conf --save "" --appendonly no' > /dev/null

ready=false
for ((attempt = 1; attempt <= ATTEMPTS; attempt++)); do
  if [ "$(docker inspect --format '{{.State.Running}}' "$REDIS_NAME")" != true ]; then
    echo "worker hardening check: Redis exited before answering PING (exit code $(docker inspect --format '{{.State.ExitCode}}' "$REDIS_NAME"))" >&2
    docker logs --tail 60 "$REDIS_NAME" >&2 || true
    exit 1
  fi
  if [ "$(docker exec --env "REDISCLI_AUTH=$redis_password" "$REDIS_NAME" redis-cli ping 2>/dev/null || true)" = "PONG" ]; then
    ready=true
    break
  fi
  sleep 1
done
if [ "$ready" != true ]; then
  echo "worker hardening check: Redis did not answer PING within $ATTEMPTS attempts" >&2
  docker logs --tail 60 "$REDIS_NAME" >&2 || true
  exit 1
fi

redis_ip="$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$REDIS_NAME")"
if [ -z "$redis_ip" ]; then
  echo "worker hardening check: could not inspect Redis IP on network $NETWORK" >&2
  exit 1
fi

docker run --rm --network "$NETWORK" \
  --read-only \
  --cap-drop ALL \
  --user 10001:10001 \
  --security-opt no-new-privileges:true \
  --security-opt "seccomp=$SECCOMP" \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=1g,uid=10001,gid=10001,mode=0750 \
  --tmpfs /home/easyconvert:rw,noexec,nosuid,nodev,size=512m,uid=10001,gid=10001,mode=0750 \
  --env "VERIFY_REDIS_HOST=$redis_ip" \
  --env VERIFY_REDIS_PORT=6379 \
  --env "VERIFY_LIBREOFFICE=$VERIFY_LIBREOFFICE" \
  --volume "$ROOT/scripts/verify-worker-container.sh:/verify.sh:ro" \
  --entrypoint /bin/bash \
  "$IMAGE" /verify.sh
