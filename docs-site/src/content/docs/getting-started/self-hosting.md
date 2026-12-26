---
title: Self-hosting
description: Run FileFairy locally with Docker Compose, inspect the production stack, and configure security, Redis, and sandbox settings.
---

Requirements: Node.js 24 or newer, npm 10 or newer, and Docker with Compose for the worker.

## Quick start

```bash
git clone https://github.com/AquilaXk/filefairy.git
cd filefairy
npm install
docker compose up -d   # Redis and one worker, local storage, no cloud setting or secret needed
npm run dev            # web app at http://localhost:3000
```

`docker compose up` starts Redis and one worker for every queue. Run `docker compose --profile split up -d --scale worker=0` to start one worker per resource class instead. For a production build, run `npm run build` and `npm start`.

The production stack (web, worker, Redis, and resource limits) lives in `docker-compose.prod.yml`. See [docs/deploy-oci.md](https://github.com/AquilaXk/filefairy/blob/main/docs/deploy-oci.md).

## Configuration

The web server and every worker validate the environment at startup and refuse to run on any malformed value. [docs/configuration.md](https://github.com/AquilaXk/filefairy/blob/main/docs/configuration.md) lists all variables, and [docs/configuration.example.env](https://github.com/AquilaXk/filefairy/blob/main/docs/configuration.example.env) provides a template.

### Secrets and key rotation

- `KEY_HASH_PEPPER`: server-side secret that hashes API keys with HMAC-SHA256 instead of plain SHA-256. Use at least 32 random bytes. To rotate without downtime, set the new value here and move the previous value to `KEY_HASH_PEPPER_PREVIOUS`. Keys matching the previous value rehash on first use. Rotating without `KEY_HASH_PEPPER_PREVIOUS` invalidates existing keys.
- `JOB_SECRET_KEK`: dedicated AES-256-GCM key that seals signed URLs and request headers inside queued job data (bound to the job ID). Required in production for the web app and all workers. Generate a fresh value such as `openssl rand -hex 32` and never reuse JWT, vault, or encryption secrets. `docker-compose.prod.yml` refuses to start workers until it is set.
- `JOB_SECRET_KEK_PREVIOUS`: optional rotation key so jobs queued before a key change can finish cleanly. Remove it once in-flight jobs complete.

### Redis split and logging

- `REDIS_STATE_URL`: optional Redis URL (`redis://` or `rediss://`) for persistent control-plane state. Stores accounts, subscriptions, API keys, credits, credentials, webhooks, presets, signed URLs, watched sources, and retention records. Falls back to `REDIS_URL`.
- `REDIS_QUEUE_URL`: optional Redis URL (`redis://` or `rediss://`) dedicated to volatile queues, DAG scheduling, idempotency locks, and tus upload staging. Falls back to `REDIS_URL`.
- `LOG_LEVEL`: minimum severity for the structured JSON server logger (`debug`, `info`, `warn`, `error`, or `silent`; defaults to `info`). `debug` and `info` write to stdout; `warn` and `error` write to stderr.

### Sandbox, limits, and proxy trust

- `STRICT_SANDBOX`: set `true` to refuse running native CLI tools without user/PID/network namespaces and `pid-init` Landlock file and `/proc` confinement. Any run the host cannot confine fails closed with HTTP `503`.
- `PID_INIT_PATH`: path to the `pid-init` binary (`native/pid-init`) that isolates each native tool in its own PID namespace and applies Linux Landlock rulesets. Searched in standard paths when unset.
- `CAPTURE_WEBSITE_ENABLED`: toggles `capture.website` (on by default). Set `false` on both web and worker processes to disable website capture (jobs return `422 capture_unavailable`).
- `DEPLOYMENT_REGION`: optional deployment region identifier (for example `us-east-1` or `eu-frankfurt-1`). Exposed in `X-FileFairy-Region` and `/api/health`, and enforced fail-closed when callers declare a target region.
- `EASYCONVERT_MAX_INPUT_PIXELS`: maximum pixels a still image (or embedded document image) may declare. Larger images fail with HTTP `413` from the header before decoding. Defaults to `100000000` (100 MP, decimal integer); values above `268402689` (`16383 x 16383`) are capped to that ceiling. A malformed value fails startup schema validation with `ConfigurationError`.
- `TRUSTED_PROXIES` or `TRUSTED_CDN`: production requires at least one of these settings, or edge middleware answers API routes with `503`. Set `TRUSTED_PROXIES` to the reverse-proxy CIDR list (or `none` when directly exposed), or set `TRUSTED_CDN=cloudflare` to honor `CF-Connecting-IP` from verified Cloudflare edge hops.
- `TRUSTED_PROXY_HEADER`: forwarding header maintained by your proxy, either `x-forwarded-for` (default) or `forwarded`.

See [docs/client-ip-trust.md](https://github.com/AquilaXk/filefairy/blob/main/docs/client-ip-trust.md) for proxy configuration examples.

## More in the repository

- [Deploy on OCI](https://github.com/AquilaXk/filefairy/blob/main/docs/deploy-oci.md)
- [Operations](https://github.com/AquilaXk/filefairy/blob/main/docs/operations/README.md)
- [SLO](https://github.com/AquilaXk/filefairy/blob/main/docs/slo.md)
- [Policy decisions](https://github.com/AquilaXk/filefairy/blob/main/docs/policy-decisions.md)
