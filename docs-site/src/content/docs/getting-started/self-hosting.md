---
title: Self-hosting
description: Run FileFairy locally with Docker Compose, see the production stack, and the settings that matter most in production.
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

`docker compose up` starts Redis and a worker that subscribes to every queue. `docker compose --profile split up -d --scale worker=0` starts one worker per resource class instead. For a production build, run `npm run build` and `npm start`.

The production stack (web, worker, Redis, hard limits) is `docker-compose.prod.yml`. See [docs/deploy-oci.md](https://github.com/AquilaXk/filefairy/blob/main/docs/deploy-oci.md).

## Configuration

The server and the worker validate the whole environment at start-up and refuse to run on a malformed value. [docs/configuration.md](https://github.com/AquilaXk/filefairy/blob/main/docs/configuration.md) lists all variables, and [docs/configuration.example.env](https://github.com/AquilaXk/filefairy/blob/main/docs/configuration.example.env) is a starting file.

### Settings that matter most in production

- `KEY_HASH_PEPPER`: server-side secret that stores API key hashes as HMAC-SHA256 instead of plain SHA-256. Use a random value of at least 32 bytes. To rotate without downtime, set the new value and put the old one in `KEY_HASH_PEPPER_PREVIOUS`. A key that matches only the old value is verified and rehashed on first use. Rotating without `KEY_HASH_PEPPER_PREVIOUS` invalidates the existing keys.
- `JOB_SECRET_KEK`: secret that seals the signed URLs and request headers stored in queued job data (AES-256-GCM, bound to the job id). It is required in production for the web app and every worker. Use a value such as `openssl rand -hex 32`, and do not reuse the JWT, vault, or encryption secrets. `docker-compose.prod.yml` refuses to start the workers until it is set. Outside production, a development key is used when it is unset.
- `JOB_SECRET_KEK_PREVIOUS`: optional. During a rotation, set it to the old `JOB_SECRET_KEK` so jobs queued before the change can still be opened, and remove it when those jobs finish. A job sealed under a key that is not configured fails with an unknown-key error.
- `EASYCONVERT_MAX_INPUT_PIXELS`: most pixels a still image (or an image inside a document) may declare. Larger pictures are refused with HTTP 413 from the container header, before any pixel is decoded. The default is 100000000 (100 megapixels), a plain decimal number, and a larger value is lowered to 268402689 (16383 x 16383). A malformed value is reported once in the log and ignored. Tighter built-in budgets apply to in-process per-pixel paths (Oklab and Riemersma palette quantization, camera RAW sensors, Ultra HDR).
- `TRUSTED_PROXIES`: client-IP trust mode, required when `NODE_ENV=production`. Set it to the CIDR list of the proxy hops in front of the server, or to `none` when the server is exposed directly (every client then shares one rate-limit bucket). Without it the edge answers API routes with 503.
- `TRUSTED_CDN`: set to `cloudflare` to honour `CF-Connecting-IP` from verified Cloudflare edge hops.
- `TRUSTED_PROXY_HEADER`: the single forwarding header your proxy maintains, `x-forwarded-for` (default) or `forwarded`.

See also [docs/client-ip-trust.md](https://github.com/AquilaXk/filefairy/blob/main/docs/client-ip-trust.md).

## More in the repository

- [Deploy on OCI](https://github.com/AquilaXk/filefairy/blob/main/docs/deploy-oci.md)
- [Operations](https://github.com/AquilaXk/filefairy/blob/main/docs/operations/README.md)
- [SLO](https://github.com/AquilaXk/filefairy/blob/main/docs/slo.md)
- [Policy decisions](https://github.com/AquilaXk/filefairy/blob/main/docs/policy-decisions.md)
