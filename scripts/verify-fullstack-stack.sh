#!/usr/bin/env bash
# Starts hardened Redis, worker, and web containers wired together as in production and drives real HTTP + queued conversion
# requests against the live stack (docs/policy-decisions.md, entry 494).
#
#   scripts/verify-fullstack-stack.sh <web-image> <worker-image>
#
# Environment:
#   FULLSTACK_ATTEMPTS  maximum polling attempts for service readiness (default 60)
set -euo pipefail

WEB_IMAGE="${1:?usage: verify-fullstack-stack.sh <web-image> <worker-image>}"
WORKER_IMAGE="${2:?usage: verify-fullstack-stack.sh <web-image> <worker-image>}"
ATTEMPTS="${FULLSTACK_ATTEMPTS:-60}"
ORIGIN='http://127.0.0.1:3000'
CLIENT_IP='198.51.100.10'
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SECCOMP="$ROOT/docker/seccomp-worker.json"
COMPOSE="$ROOT/docker-compose.prod.yml"
SUFFIX="$$"
NETWORK="easyconvert-fullstack-net-$SUFFIX"
EDGE_NETWORK="easyconvert-fullstack-edge-$SUFFIX"
STORAGE_VOL="easyconvert-fullstack-storage-$SUFFIX"
REDIS_NAME="easyconvert-fullstack-redis-$SUFFIX"
WORKER_NAME="easyconvert-fullstack-worker-$SUFFIX"
WEB_NAME="easyconvert-fullstack-web-$SUFFIX"
STATE_DIR=""

if ! [[ "$ATTEMPTS" =~ ^[1-9][0-9]*$ ]]; then
  echo "fullstack check: FULLSTACK_ATTEMPTS must be a whole number of at least 1, not '$ATTEMPTS'" >&2
  exit 2
fi

REDIS_IMAGE="$(grep -Eo 'redis:[0-9][^[:space:]]*@sha256:[0-9a-f]{64}' "$COMPOSE" | head -n 1 || true)"
if [ -z "$REDIS_IMAGE" ]; then
  echo "fullstack check: $COMPOSE names no digest-pinned redis image" >&2
  exit 2
fi

secret() { openssl rand -hex 32; }

dump_logs() {
  echo "--- redis logs ---" >&2
  docker logs --tail 40 "$REDIS_NAME" >&2 || true
  echo "--- worker logs ---" >&2
  docker logs --tail 60 "$WORKER_NAME" >&2 || true
  echo "--- web logs ---" >&2
  docker logs --tail 60 "$WEB_NAME" >&2 || true
}

cleanup() {
  docker rm -f "$WEB_NAME" "$WORKER_NAME" "$REDIS_NAME" > /dev/null 2>&1 || true
  docker network rm "$NETWORK" "$EDGE_NETWORK" > /dev/null 2>&1 || true
  docker volume rm -f "$STORAGE_VOL" > /dev/null 2>&1 || true
  if [ -n "$STATE_DIR" ]; then rm -rf "${STATE_DIR:?}"; fi
}
trap cleanup EXIT

fail_with_logs() {
  echo "fullstack check: $1" >&2
  dump_logs
  exit 1
}

STATE_DIR="$(mktemp -d)"
chmod 0700 "$STATE_DIR"

redis_password="$(secret)"
jwt_secret="$(secret)"
key_pepper="$(secret)"
webhook_kek="$(secret)"
storage_secret="$(secret)"
job_kek="$(secret)"
redis_url="redis://:$redis_password@redis:6379"

docker network create --internal "$NETWORK" > /dev/null
docker network create --opt com.docker.network.bridge.enable_icc=false "$EDGE_NETWORK" > /dev/null
edge_gw="$(docker network inspect --format '{{(index .IPAM.Config 0).Gateway}}' "$EDGE_NETWORK" 2>/dev/null || true)"
[ -n "$edge_gw" ] || fail_with_logs "could not determine gateway IP for $EDGE_NETWORK"
docker volume create "$STORAGE_VOL" > /dev/null

docker run --detach --name "$REDIS_NAME" --network "$NETWORK" --network-alias redis \
  --read-only --user 999:1000 --cap-drop ALL --security-opt no-new-privileges:true \
  --tmpfs /tmp:size=16m,noexec,nosuid,nodev,uid=999,gid=1000,mode=0700 \
  --env "REDIS_PASSWORD=$redis_password" \
  "$REDIS_IMAGE" sh -c 'umask 077; { printf "requirepass \""; printf "%s" "$REDIS_PASSWORD"; printf "\"\n"; } > /tmp/redis.conf; exec redis-server /tmp/redis.conf --save "" --appendonly no' > /dev/null

redis_ready=false
for ((attempt = 1; attempt <= ATTEMPTS; attempt++)); do
  if [ "$(docker inspect --format '{{.State.Running}}' "$REDIS_NAME")" != true ]; then
    fail_with_logs "Redis exited before answering PING (exit code $(docker inspect --format '{{.State.ExitCode}}' "$REDIS_NAME"))"
  fi
  if [ "$(docker exec --env "REDISCLI_AUTH=$redis_password" "$REDIS_NAME" redis-cli ping 2>/dev/null || true)" = "PONG" ]; then
    redis_ready=true
    break
  fi
  sleep 1
done
[ "$redis_ready" = true ] || fail_with_logs "Redis did not answer PING within $ATTEMPTS attempts"

docker run --detach --name "$WORKER_NAME" --network "$NETWORK" \
  --read-only \
  --cap-drop ALL \
  --user 10001:10001 \
  --security-opt no-new-privileges:true \
  --security-opt "seccomp=$SECCOMP" \
  --tmpfs /tmp:size=512m,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0750 \
  --tmpfs /home/easyconvert:size=512m,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0750 \
  --volume "$STORAGE_VOL:/shared/storage" \
  --env NODE_ENV=production \
  --env APP_URL="$ORIGIN" \
  --env APP_ORIGIN="$ORIGIN" \
  --env STORAGE_DRIVER=local \
  --env EASYCONVERT_STORAGE_DIR=/shared/storage \
  --env STRICT_SANDBOX=true \
  --env MALLOC_ARENA_MAX=2 \
  --env WORKER_HEARTBEAT_FILE=/home/easyconvert/worker-heartbeat.json \
  --env "REDIS_URL=$redis_url" \
  --env "JWT_SECRET=$jwt_secret" \
  --env "KEY_HASH_PEPPER=$key_pepper" \
  --env "WEBHOOK_SECRET_KEK=$webhook_kek" \
  --env "STORAGE_SIGNING_SECRET=$storage_secret" \
  --env "JOB_SECRET_KEK=$job_kek" \
  "$WORKER_IMAGE" > /dev/null

worker_ready=false
for ((attempt = 1; attempt <= ATTEMPTS; attempt++)); do
  if [ "$(docker inspect --format '{{.State.Running}}' "$WORKER_NAME")" != true ]; then
    fail_with_logs "worker exited before listening (exit code $(docker inspect --format '{{.State.ExitCode}}' "$WORKER_NAME"))"
  fi
  if docker exec "$WORKER_NAME" node scripts/worker-healthcheck.js > /dev/null 2>&1 \
    && docker logs "$WORKER_NAME" 2>&1 | grep -q 'Worker daemon online and listening for jobs'; then
    worker_ready=true
    echo "fullstack check: worker online after $attempt attempt(s)"
    break
  fi
  sleep 2
done
[ "$worker_ready" = true ] || fail_with_logs "worker did not become ready within $ATTEMPTS attempts"

docker create --name "$WEB_NAME" --network "$EDGE_NETWORK" \
  --read-only \
  --cap-drop ALL \
  --user 10001:10001 \
  --security-opt no-new-privileges:true \
  --tmpfs /tmp:size=256m,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0750 \
  --tmpfs /home/easyconvert:size=512m,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0750 \
  --tmpfs /app/.next/cache:size=128m,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0750 \
  --volume "$STORAGE_VOL:/shared/storage" \
  --publish 127.0.0.1::3000 \
  --env NODE_ENV=production \
  --env WEB_EXECUTION_MODE=queue-only \
  --env "TRUSTED_PROXIES=127.0.0.1/32,${edge_gw}/32" \
  --env APP_URL="$ORIGIN" \
  --env APP_ORIGIN="$ORIGIN" \
  --env STORAGE_DRIVER=local \
  --env EASYCONVERT_STORAGE_DIR=/shared/storage \
  --env STRICT_SANDBOX=true \
  --env "REDIS_URL=$redis_url" \
  --env "JWT_SECRET=$jwt_secret" \
  --env "KEY_HASH_PEPPER=$key_pepper" \
  --env "WEBHOOK_SECRET_KEK=$webhook_kek" \
  --env "STORAGE_SIGNING_SECRET=$storage_secret" \
  --env "JOB_SECRET_KEK=$job_kek" \
  "$WEB_IMAGE" > /dev/null
docker network connect "$NETWORK" "$WEB_NAME"
docker start "$WEB_NAME" > /dev/null

published="$(docker port "$WEB_NAME" 3000/tcp | head -n 1 || true)"
PORT="${published##*:}"
[ -n "$PORT" ] || fail_with_logs "web published no loopback port"
BASE_URL="http://127.0.0.1:$PORT"

web_ready=false
for ((attempt = 1; attempt <= ATTEMPTS; attempt++)); do
  if [ "$(docker inspect --format '{{.State.Running}}' "$WEB_NAME")" != true ]; then
    fail_with_logs "web exited before serving /api/health (exit code $(docker inspect --format '{{.State.ExitCode}}' "$WEB_NAME"))"
  fi
  status="$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 5 "$BASE_URL/api/health" || true)"
  if [ "$status" = 200 ]; then
    web_ready=true
    echo "fullstack check: web healthy after $attempt attempt(s)"
    break
  fi
  sleep 2
done
[ "$web_ready" = true ] || fail_with_logs "web /api/health did not answer 200 within $ATTEMPTS attempts"

terms_version="$(sed -n "s/^const LEGAL_TEXTS_VERSION = '\([^']*\)';/\1/p" "$ROOT/src/lib/legal/documents.ts" | head -n 1)"
[ -n "$terms_version" ] || terms_version="2026-12-13"

email="fullstack-verify-${SUFFIX}@example.test"
account_password="$(secret)"
login_headers="$STATE_DIR/login.headers"
cookie_cfg="$STATE_DIR/curl-cookie.cfg"
key_file="$STATE_DIR/key.json"
touch "$login_headers" "$cookie_cfg" "$key_file"
chmod 0600 "$login_headers" "$cookie_cfg" "$key_file"

reg_status="$(curl --silent --output "$STATE_DIR/register.json" --write-out '%{http_code}' --max-time 30 \
  -X POST "$BASE_URL/api/auth/register" \
  -H "origin: $ORIGIN" \
  -H "x-forwarded-for: $CLIENT_IP" \
  -H 'content-type: application/json' \
  -d "{\"email\":\"$email\",\"password\":\"$account_password\",\"name\":\"fullstack\",\"acceptedTermsVersion\":\"$terms_version\"}")"
case "$reg_status" in
  200|201|202) ;;
  *) fail_with_logs "register returned HTTP $reg_status" ;;
esac

if ! docker exec "$WORKER_NAME" node dist/confirm-account-email.js --user "$email" --apply > "$STATE_DIR/confirm.log" 2>&1; then
  cat "$STATE_DIR/confirm.log" >&2 || true
  fail_with_logs "confirm-account-email failed"
fi

login_status="$(curl --silent --output "$STATE_DIR/login.json" -D "$login_headers" --write-out '%{http_code}' --max-time 30 \
  -X POST "$BASE_URL/api/auth/login" \
  -H "origin: $ORIGIN" \
  -H "x-forwarded-for: $CLIENT_IP" \
  -H 'content-type: application/json' \
  -d "{\"email\":\"$email\",\"password\":\"$account_password\"}")"
[ "$login_status" = 200 ] || fail_with_logs "login returned HTTP $login_status"

if ! node -e '
  const fs = require("node:fs");
  const raw = fs.readFileSync(process.argv[1], "utf8");
  const lines = raw.split(/\r?\n/);
  const match = lines.find((line) => /^set-cookie:\s*(?:__Host-)?easyconvert_session=/i.test(line));
  if (!match) process.exit(1);
  const pair = match.replace(/^set-cookie:\s*/i, "").split(";")[0].trim();
  if (!pair || /["\r\n]/.test(pair)) process.exit(1);
  fs.writeFileSync(process.argv[2], `header = "Cookie: ${pair}"\n`, { mode: 0o600 });
' "$login_headers" "$cookie_cfg"; then
  fail_with_logs "login did not issue a session cookie"
fi

api_key=""
for ((attempt = 1; attempt <= 5; attempt++)); do
  key_status="$(curl --silent --output "$key_file" --write-out '%{http_code}' --max-time 30 \
    --config "$cookie_cfg" \
    -X POST "$BASE_URL/api/keys" \
    -H "origin: $ORIGIN" \
    -H "x-forwarded-for: $CLIENT_IP" \
    -H 'content-type: application/json' \
    -d "{\"name\":\"fullstack\",\"scopes\":[\"convert:read\",\"convert:write\",\"storage:download\"],\"acceptedTermsVersion\":\"$terms_version\"}")"
  if [ "$key_status" = 200 ] || [ "$key_status" = 201 ]; then
    api_key="$(node -e 'const fs=require("node:fs"); const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(d.secretKey || "");' "$key_file" 2>/dev/null || true)"
    [ -n "$api_key" ] && break
  fi
  sleep 1
done
[ -n "$api_key" ] || fail_with_logs "could not mint API key for full-stack HTTP verification"

if ! FULLSTACK_API_KEY="$api_key" FULLSTACK_ORIGIN="$ORIGIN" FULLSTACK_CLIENT_IP="$CLIENT_IP" \
  node "$ROOT/scripts/verify-fullstack-http.mjs" "$BASE_URL"; then
  fail_with_logs "verify-fullstack-http.mjs failed"
fi
