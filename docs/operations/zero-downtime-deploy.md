# Zero-downtime deploy design

The current production deploy starts one release by stopping the old workers, replacing the single web container on `127.0.0.1:8090` and sweeping the scratch space before the new worker starts (`deploy/oci/deploy.sh`). That is safe on failure (it rolls back), but every deploy has a short 502/503 gap while web restarts and a short pause while the old worker drains. This page is the blue/green design and the host cutover helper. Host installation stays manual and needs QA approval, like the nginx site, AppArmor profiles and systemd timers.

## Web: two loopback ports behind one upstream

1. **Two web slots on the host.** Run the candidate web container beside the current one: the active slot listens on `127.0.0.1:8090` and the idle slot on `127.0.0.1:8091` (the sibling service does not bind either port). Both use the same release image, env file, scratch mounts, AppArmor `easyconvert-web` profile and limits, and both talk only to Redis and the shared storage. The Compose shape that makes this a release-level choice is a follow-up host manifest change:
   - replace the fixed `container_name: easyconvert-web` and single published port with a slot service that takes `EASYCONVERT_WEB_PORT` (8090 or 8091) and a slot name;
   - run the candidate slot with `docker compose ... up -d --wait --wait-timeout 240 --no-deps web-<slot>` against the new release directory, without touching the active slot;
   - after the candidate passes health, profile and smoke checks, point nginx at its port with the script below.
2. **nginx upstream file.** The host site file includes one generated file:
   ```nginx
   upstream easyconvert_web {
       include /etc/nginx/easyconvert-upstream.conf;
   }
   ```
   (or an `include` at http level that defines the whole `upstream easyconvert_web`). The generated file holds one `server 127.0.0.1:<port>;` line and `keepalive 16;`. Because the current site file in the repository has the upstream inline, install this include form on the host together with the script; `deploy/oci/deploy.sh` checks host nginx drift against the repository file, so update that file in the same reviewed commit before changing the host.
3. **Atomic cutover (`deploy/oci/nginx-switch-upstream.sh <port>`).** The script:
   - verifies `http://127.0.0.1:<port>/api/health` answers 200 before changing anything;
   - writes the candidate upstream file in the same directory and atomically replaces `/etc/nginx/easyconvert-upstream.conf` (mode 0644);
   - runs `nginx -t` and `nginx -s reload`, then checks health again;
   - on any failure restores the previous file, reloads nginx and exits non-zero, so the old slot keeps answering.
4. **Retire the old slot after a grace window.** Keep both slots until the new release has served successful requests and the previous slot's connections have drained (nginx keepalive is 16 connections; a minute is enough). Stop and remove the old slot only after that. On rollback, switch the upstream back to the previous slot, which is still healthy and does not need a pull.
5. **State that crosses the cutover.** Web is stateless except for Redis and the shared storage directory: sessions, quotas, upload sessions and job records live in Redis, and in-flight files live on the shared scratch mount. Both slots use the same mount, so a visitor sent to either slot sees the same upload or job. A request that started on the old slot finishes there before that slot is retired.

## Workers: start new, then drain old

The worker already drains cleanly on `SIGTERM` (`drainWorker` in `src/worker/index.ts`, `stop_grace_period: 120s` in `docker-compose.prod.yml`) and the queue's per-account fairness keeps the batch and class workers from starving one another. To avoid the old stop-before-start pause:

1. Start the new release's worker containers first while the old release's workers keep taking jobs. The queue allows several consumers of the same queue; in-flight jobs of the old workers keep their slots and reservations.
2. Wait until the new workers register a heartbeat in `easyconvert:{workers:live}` and pass the in-container `unshare -r -n` check.
3. Send `SIGTERM` to the old worker containers and wait up to `120s` for them to exit; a job that ignored its abort is recycled at its deadline and the stalled-job sweep retries or fails it exactly as in a normal restart.
4. Only after the old workers have exited, run the scratch sweep (`deploy/oci/deploy.sh sweep` logic) over their `/tmp` and staging entries, so live LibreOffice profiles of the new workers are untouched.

## Rollback order

If the candidate fails any check before cutover, stop only the candidate and leave the active slot and old workers running. If a failure appears after cutover, run `nginx-switch-upstream.sh <old-port>` first (the old slot is still warm), then start workers of the previous release if they were already drained, and finally stop the failed candidate. `deploy/oci/deploy.sh rollback` remains the full fallback when both slots are in doubt.

## Verification and remaining host steps

The helper is covered by `tests/nginx-switch-upstream.test.ts`: healthy cutover, unhealthy candidate refused before any nginx change, restore on reload failure, and argument validation. The design itself requires these host-owned changes before a deploy can use it:

- update the host nginx site file to the include form and install `nginx-switch-upstream.sh` under `/opt/easyconvert/bin/` as root;
- split the web service into two slot services in `docker-compose.prod.yml` (or a staged override) bound to 8090 and 8091 and remove the fixed container name;
- change `deploy/oci/deploy.sh` to start the candidate slot and new workers before stopping the old ones, then call the cutover script;
- rehearse a deploy and a rollback on the host during a QA-approved window and confirm no 5xx gap in the edge log.

Until then the current deploy keeps its stop-then-start order and its automatic rollback.
