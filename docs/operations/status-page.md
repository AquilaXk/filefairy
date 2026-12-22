# Status page and outside probe

FileFairy publishes a public status page at `/status` (localized under every locale, linked from the footer Resources column). It is rendered on each request by `src/app/[locale]/status/page.tsx` from `src/lib/status/public-status.ts`.

## What it shows

| Overall state | Meaning |
| --- | --- |
| All systems operational | Redis and storage answer their probes and at least one live queue worker is registered |
| Some features are degraded | Redis and storage answer, but no live worker is registered, so conversions are down |
| Service unavailable | Redis or storage failed its probe (or the page cannot load because the host is down) |

The three rows are Website (operational while the page is served), Conversions (Redis plus a live worker) and File storage (the storage probe). The page exposes only these coarse states and never a failure reason, address, key or log line. The probes have the same timeouts as `/api/health`; a failed probe becomes a down component rather than a page error.

## Limits and the outside monitor

The page is served by the same host as the service. While the host is down the page is down too, so it does not replace the outside probe:

- The scheduled 15-minute readiness probe (`.github/workflows/uptime.yml`) remains the zero-secret outside check of `/api/health`.
- To page when the whole host is unreachable, add an outside monitor on a host separate from this one (QA-owned account and host change; it is not added to this repository). Point it at `https://convert.aquilaxk.site/api/health`, expect HTTP 200 with `"status":"healthy"`, and send its failures to the same receiver as `ALERTMANAGER_WEBHOOK_URL`. Keep the public `/status` page and the workflow as secondary views; the monitor needs no API key and no secret from this repository.
- When a host-level outage ends, confirm `/status`, `/api/health` and a small conversion before treating the incident as over.

## Verification in the repository

`tests/status-page.test.ts` covers the state mapping, failed-probe handling and the rendered English and Korean pages. `tests/unknown-path-404.test.ts`, `tests/internal-links.test.ts`, `tests/redesign-verification.test.ts`, `tests/a11y-axe.test.ts`, `tests/i18n-messages.test.ts` and `scripts/check-built-statuses.mjs` hold the route, footer link, translations and accessibility of the page.
