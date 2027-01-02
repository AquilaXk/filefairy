---
title: Self-hosting
description: Run FileFairy as a self-hosted conversion server with Docker Compose, size worker classes, lock down air-gapped networks, and configure security and Redis.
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

## Worker resource classes and sizing

The default `worker` service subscribes to all four queues (`light`, `cpu`, `memory`, and `gpu`). For heavier workloads, isolate each queue with the `split` Compose profile and scale the default worker down to zero:

```bash
docker compose --profile split up -d --scale worker=0
```

Add `--profile gpu` on hosts that expose `/dev/dri` for VA-API hardware transcoding. Local limits come from `docker-compose.yml` and production defaults come from `docker-compose.prod.yml`.

| Service | `WORKER_QUEUES` / role | Jobs (L / P) | Local limit | Prod limit |
| --- | --- | --- | --- | --- |
| `worker` | All queues (default) | `3` / `4` | `2.5` CPU, `10G` | `2.1` CPU, `14g` |
| `worker-light` | `light` (`split`) | `6` / `6` | `2.0` CPU, `4G` | `2.0` CPU, `4g` |
| `worker-cpu` | `cpu` (`split`) | `3` / `3` | `2.5` CPU, `10G` | `2.5` CPU, `12g` |
| `worker-memory` | `memory` (`split`) | `1` / `1` | `2.0` CPU, `14G` | `2.0` CPU, `14g` |
| `worker-gpu` | `gpu` (`/dev/dri`) | `3` / `3` | `4.0` CPU, `12G` | `4.0` CPU, `12g` |
| `web` | `queue-only` (prod) | N/A | `npm run dev` | `1.2` CPU, `5632m` |
| `redis` | Durable state (`redis`) | N/A | `0.5` CPU, `512M` | `0.2` CPU, `512m` |
| `redis-queue` | Volatile (`redis-queue`) | N/A | Optional | `0.2` CPU, `768m` |

In production, `worker` recycles at `WORKER_MAX_RSS_MB=4096` and `worker-memory` recycles at `12288`. `web` binds `127.0.0.1:8090`, `redis` runs AOF with `maxmemory 256mb`, and `redis-queue` disables AOF with `maxmemory 512mb`.

### Queue routing rules

FileFairy assigns each job to a resource class based on format, options, and payload size (`src/lib/queue/resource-class.ts`):

- `light`: plain text, markup, data, subtitles, fonts, small web images, and `svg`/`svgz` up to `10 MB`. Pure I/O import and export nodes also route here.
- `cpu`: video, audio, Office, PDF, HWP, ebooks, archives, `psd`/`psb`/`xcf`/`ai`/`eps`/`exr`, raster-to-SVG tracing, or payloads over `10 MB`. Software video transcoding always routes here so GPU-less split hosts never stall.
- `memory`: OCR, high-DPI rendering or redaction (`>= 300` DPI), website capture, CAD/3D, camera RAW sensors, or payloads over `50 MB`. `WORKER_MAX_RSS_MB=12288` recycles `worker-memory` cleanly near its limit.
- `gpu`: explicit `hwaccel` (or `gpuAcceleration` / `useWebGpu`) VA-API jobs only.

### Shared worker container hardening

Every worker container inherits the same runtime lock-down in both Compose stacks:

- `read_only: true`, `cap_drop: [ALL]`, and `no-new-privileges:true`.
- `docker/seccomp-worker.json`, which allows only the namespace syscalls needed by the per-job sandbox while blocking `ptrace` and `io_uring_*`.
- `pids_limit: 256` and `MALLOC_ARENA_MAX=2` to cap thread heap growth.
- `noexec,nosuid,nodev` scratch mounts: `/tmp` (`8 GB` tmpfs locally, or a capped host bind mount in production) and `/home/easyconvert` (`512 MB` tmpfs).

## Air-gapped and internal networks

By default, every native tool runs inside a loopback-only network namespace (`pid-init --userns-net`) with Linux Landlock ABI v4+ TCP denial. For HTML-to-PDF, only the short-lived `html-image-fetch-child` helper opens public HTTP/HTTPS connections on ports 80 and 443. That helper starts with a stripped environment and refuses private, loopback, link-local, and non-global IPv6 addresses on initial resolution and every redirect.

Follow this checklist for a zero-egress deployment:

1. Set `HTML_IMAGE_FETCH=off` on workers. Workers skip external images with a warning and reject `requireResources` requests with HTTP `400`.
2. Set `CAPTURE_WEBSITE_ENABLED=false` on both web and worker containers. Website capture requests fail with HTTP `422`.
3. Keep `STRICT_SANDBOX=true`. If the host blocks unprivileged user namespaces, native conversions fail closed with HTTP `503`.
4. Restrict worker egress in your Kubernetes `NetworkPolicy` to Redis (TCP `6379`) and your internal object storage endpoint only.

See [docker/AIRGAP.md](https://github.com/AquilaXk/filefairy/blob/main/docker/AIRGAP.md) for the complete Kubernetes `Pod` and `NetworkPolicy` manifest and Decision D12 (`seccomp-worker.json`).

## Configuration

The web server and every worker validate the environment at startup and refuse to run on any malformed value. [docs/configuration.md](https://github.com/AquilaXk/filefairy/blob/main/docs/configuration.md) lists all variables, and [docs/configuration.example.env](https://github.com/AquilaXk/filefairy/blob/main/docs/configuration.example.env) provides a template.

### Secrets and key rotation

- `KEY_HASH_PEPPER`: server-side secret that hashes API keys with HMAC-SHA256 instead of plain SHA-256. Use at least 32 random bytes. To rotate without downtime, set the new value here and move the previous value to `KEY_HASH_PEPPER_PREVIOUS`. Keys matching the previous value rehash on first use. Rotating without `KEY_HASH_PEPPER_PREVIOUS` invalidates existing keys.
- `JOB_SECRET_KEK`: dedicated AES-256-GCM key that seals signed URLs and request headers inside queued job data (bound to the job ID). Required in production for the web app and all workers. Generate a fresh value such as `openssl rand -hex 32` and never reuse JWT, vault, or encryption secrets. `docker-compose.prod.yml` refuses to start workers until it is set.
- `JOB_SECRET_KEK_PREVIOUS`: optional rotation key so jobs queued before a key change can finish cleanly. Remove it once in-flight jobs complete.

### Redis split and logging

- `REDIS_STATE_URL`: optional Redis URL (`redis://` or `rediss://`) for persistent control-plane state. Stores accounts, passkeys, API keys, credentials, webhooks, presets, signed URLs, watched sources, and retention records (plus parked billing state if `PRICING_ENABLED=true`). Falls back to `REDIS_URL`.
- `REDIS_QUEUE_URL`: optional Redis URL (`redis://` or `rediss://`) dedicated to volatile queues, DAG scheduling, idempotency locks, and tus upload staging. Falls back to `REDIS_URL`.
- `LOG_LEVEL`: minimum severity for the structured JSON server logger (`debug`, `info`, `warn`, `error`, or `silent`; defaults to `info`). `debug` and `info` write to stdout; `warn` and `error` write to stderr.

### Sandbox, limits, and proxy trust

- `PRICING_ENABLED`: boolean (default `false`). When `false`, paid plans are suspended, `/pricing` returns `404`, billing routes return `503`, and conversions run without daily credit caps while burst, file size, concurrency, and fairness safety bounds stay active.
- `STRICT_SANDBOX`: set `true` to refuse running native CLI tools without user/PID/network namespaces and `pid-init` Landlock file and `/proc` confinement. Any run the host cannot confine fails closed with HTTP `503`.
- `PID_INIT_PATH`: path to the `pid-init` binary (`native/pid-init`) that isolates each native tool in its own PID namespace and applies Linux Landlock rulesets. Searched in standard paths when unset.
- `CAPTURE_WEBSITE_ENABLED`: toggles `capture.website` (on by default). Set `false` on both web and worker processes to disable website capture (jobs return `422 capture_unavailable`).
- `DEPLOYMENT_REGION`: optional deployment region identifier (for example `us-east-1` or `eu-frankfurt-1`). Exposed in `X-FileFairy-Region` and `/api/health`, and enforced fail-closed when callers declare a target region.
- `EASYCONVERT_MAX_INPUT_PIXELS`: maximum pixels a still image (or embedded document image) may declare. Larger images fail with HTTP `413` from the header before decoding. Defaults to `100000000` (100 MP, decimal integer); values above `268402689` (`16383 x 16383`) are capped to that ceiling. A malformed value fails startup schema validation with `ConfigurationError`.
- `TRUSTED_PROXIES` or `TRUSTED_CDN`: production requires at least one of these settings, or edge middleware answers API routes with `503`. Set `TRUSTED_PROXIES` to the reverse-proxy CIDR list (or `none` when directly exposed), or set `TRUSTED_CDN=cloudflare` to honor `CF-Connecting-IP` from verified Cloudflare edge hops.
- `TRUSTED_PROXY_HEADER`: forwarding header maintained by your proxy, either `x-forwarded-for` (default) or `forwarded`.
- `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`: optional credentials that enable GitHub OAuth sign-in alongside Google OAuth and WebAuthn passkeys.

See [docs/client-ip-trust.md](https://github.com/AquilaXk/filefairy/blob/main/docs/client-ip-trust.md) for proxy configuration examples.

## More in the repository

- [Air-gap hardening](https://github.com/AquilaXk/filefairy/blob/main/docker/AIRGAP.md)
- [Deploy on OCI](https://github.com/AquilaXk/filefairy/blob/main/docs/deploy-oci.md)
- [Operations](https://github.com/AquilaXk/filefairy/blob/main/docs/operations/README.md)
- [SLO](https://github.com/AquilaXk/filefairy/blob/main/docs/slo.md)
- [Policy decisions](https://github.com/AquilaXk/filefairy/blob/main/docs/policy-decisions.md)
