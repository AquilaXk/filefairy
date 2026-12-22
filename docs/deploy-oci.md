# Deploying FileFairy on the shared OCI host

This page is the operations guide for the launch deployment. It covers the first-time setup, the capacity budget, how files are deleted, how to deploy and roll back, and how to grow later. The reasons for each choice are in `docs/policy-decisions.md`, entry 122. It belongs to the operations runbook of issue #900 and uses the configuration check of issue #564 (`docs/configuration.md`). Backups, the restore, the incident procedure and the alert runbook are in [docs/operations/](operations/README.md).

## What runs

One host, one Compose project named `easyconvert`, started only by the deploy workflow.

| Service | Image | Port | Role |
| --- | --- | --- | --- |
| `web` | `ghcr.io/aquilaxk/easyconvert-web@sha256:...` (`webslim`) | `127.0.0.1:8090` | Stateless Next.js server and API (`WEB_EXECUTION_MODE=queue-only`, no native conversion engines, non-userns AppArmor `easyconvert-web` + default seccomp) |
| `worker` | `ghcr.io/aquilaxk/easyconvert-worker@sha256:...` | none | Queue worker for every queue, 4 jobs at a time (`apparmor=easyconvert` + `seccomp-worker.json` for per-job `unshare -r -n` sandboxing) |
| `redis` | `redis:7.4-alpine@sha256:...` | none | Queue, users, API keys, quotas. Password (in a 0600 file on the container's tmpfs, not in argv), internal network |
| `prometheus` | `prom/prometheus:v3.16.0@sha256:...` | none | Optional (`--profile monitoring`, enabled when `ALERTMANAGER_WEBHOOK_URL` is set). Scrapes `web:9464`, `worker:9465` and `redis-backup-metrics:9100` on the internal `backend` network and evaluates `deploy/oci/prometheus-alerts.yml` |
| `alertmanager` | `prom/alertmanager:v0.35.1@sha256:...` | none | Optional (`--profile monitoring`). Listens only on `127.0.0.1:9093` and its internal `backend` IP (never `egress`), and routes `severity=page` alerts to `ALERTMANAGER_WEBHOOK_URL` (written to a 0600 file on tmpfs, not in argv) |
| `redis-backup-metrics` | `prom/node-exporter:v1.13.1@sha256:...` | none | Optional (`--profile monitoring`). Reads the Redis backup textfile metric from `/var/lib/filefairy-data/easyconvert/redis-backup-metrics` (read-only mount) on the internal `backend` network for `easyconvert-prometheus` |

The host nginx terminates TLS for `convert.aquilaxk.site` and proxies to `127.0.0.1:8090`. The CDN in front of the origin is the only client the firewall lets reach port 443.

| File | Purpose |
| --- | --- |
| `Dockerfile.web` | The stateless web image (`--target webslim`: Node.js + Next.js, no native engines) |
| `docker-compose.prod.yml` | The stack, with hard limits, `egress` `enable_icc: false`, narrowed `TRUSTED_PROXIES`, and loopback ports |
| `deploy/oci/nginx-easyconvert.conf` | nginx site for the domain |
| `deploy/oci/apparmor-easyconvert` | AppArmor profile of the worker containers (`userns` allowed for per-job sandboxes) |
| `deploy/oci/apparmor-easyconvert-web` | AppArmor profile of the web container (`deny userns`, stateless control plane) |
| `deploy/oci/docker-user-firewall.sh` | Host `DOCKER-USER` iptables rules dropping OCI IMDS (`169.254.169.254/32`) and cross-bridge traffic to sibling services, and `INPUT` rules dropping new connections from containers to the host itself (entry 514) |
| `deploy/oci/deploy.sh` | Deploy, rollback, reconcile, guard and sweep, run by the workflow (needs bash 4.4 or later; the host has 5.2) |
| `deploy/oci/env-allowlist.txt` | The keys the env secret may carry |
| `deploy/oci/prometheus.yml` | Internal Prometheus scrape and alerting config for `web:9464`, `worker:9465` and `redis-backup-metrics:9100` |
| `deploy/oci/alertmanager.yml` | Alertmanager routing config for `deploy/oci/prometheus-alerts.yml` |
| `.github/workflows/deploy-oci.yml` | Image build on main, the promotion of a build whose CI passed, and the manual deploy |
| `CHANGELOG.md` | The changelog; each deploy gets a short hand-written release note ("Releases" below) |

Nothing here touches sibling service paths on the shared host, including other nginx sites, clusters, or runners.

## First-time setup

Do these once per host, in this order. No step needs a secret value written in this repository. Steps 1 to 4 were done on 2026-10-30 and stay here so the host can be rebuilt; steps 5 to 8 remain for QA.

1. **Deploy user, root-owned `/opt/easyconvert`, and least-privilege `sudoers` (#761)** (done).
   ```
   sudo useradd --create-home --shell /bin/bash easyconvert-deploy
   sudo bash deploy/oci/deploy.sh stage .
   sudo install -m 0440 deploy/oci/easyconvert-deploy.sudoers /etc/sudoers.d/easyconvert-deploy
   sudo visudo -cf /etc/sudoers.d/easyconvert-deploy
   ```
   The runner account `easyconvert-deploy` has **no** `docker` group membership. The runner takes only jobs that ask for its one label, `easyconvert-production` (step 3). In this repository only the deploy job asks for it, and that job runs only when started by hand on `main`, in the environment of step 4, after QA approves it. Any workflow file can name the label, though, including one on another branch or in a pull request from a fork. The fork setting of step 4 holds every workflow run of an outside contributor's pull request until it is approved, so read the workflow files of such a pull request before approving its run.

   **Residual trust and runner least privilege (#761, `easyconvert-deploy.sudoers`).** `deploy/oci/easyconvert-deploy.sudoers` grants `easyconvert-deploy` `NOPASSWD` permission for only three commands: `/opt/easyconvert/bin/deploy.sh deploy *`, `/opt/easyconvert/bin/deploy.sh rollback`, and `/opt/easyconvert/bin/deploy.sh reconcile`, with `!setenv`, `env_reset`, `always_set_home`, and `env_keep="ENV_FILE ANONYMOUS_DAILY_LIMIT GHCR_TOKEN_FILE GHCR_USERNAME"`. Both `SOURCE_DIR` and `DOCKER_CONFIG` are omitted from `env_keep`, and `always_set_home` resets `HOME` to `/root` so Docker never reads `~/.docker/config.json` from the runner home directory. Under `sudo`, `deploy.sh` unsets `DOCKER_CONFIG`, defaults `SOURCE_DIR` to `/opt/easyconvert/source`, requires execution from `/opt/easyconvert/bin/deploy.sh` with exact argument counts, and verifies `root:root` non-symlink non-writable ownership on `$HOME_DIR`, its ancestors, `bin`, `releases`, `current`, `previous` (direct targets under `releases` without intermediate symlinks), and `$source_dir` (and every manifest file). `ENV_FILE` and `GHCR_TOKEN_FILE` must be canonical regular non-symlink mode `0600`/`0400` files owned by the invoking `SUDO_UID` (re-checked on the open descriptor on Linux). `deploy.sh` re-filters `ENV_FILE` through `/opt/easyconvert/bin/env-allowlist.txt` inside `deploy()` (and overrides the host-shaping keys it pins, see step 4) and logs in to `ghcr.io` inside an ephemeral root-owned `DOCKER_CONFIG` directory deleted right after pulling. `stage` is a root-only operator command and is deliberately absent from the sudoers grants: `deploy.sh` refuses `SUDO_USER=easyconvert-deploy` for `stage`, because the runner user owns its checkout, so letting it stage would let it overwrite the sudoers-permitted `/opt/easyconvert/bin/deploy.sh` with root-owned attacker content and run it as root. Gating the checkout commit and approving the deployment environment do not stop a local call to `sudo`, so host manifest updates stay on the manual root path. For both `deploy` and `rollback`, the workflow runs `bash deploy/oci/deploy.sh check-staged "$GITHUB_WORKSPACE"` before touching secrets or Docker and fails closed when `/opt/easyconvert/{bin,source}` differ from the checked-out commit; before deploying a commit that modifies host manifests (`deploy/oci/*`, `docker-compose.prod.yml`, `docker/seccomp-worker.json`), the host operator runs `sudo bash deploy/oci/deploy.sh stage <checkout-dir>` as `root` (copying only the fixed manifest list, never `.env` or secrets). Host files outside `/opt/easyconvert` (`/etc/apparmor.d/easyconvert*`, `/etc/nginx/sites-available/easyconvert`, `/etc/sudoers.d/easyconvert-deploy`) still require manual root installation when changed. `deploy.sh` refuses to deploy when the loaded AppArmor profiles or the readable host nginx site file differ from the checkout (`check_profile`, `check_nginx_site`), so a stale site file fails before any image is pulled. Whoever can approve a deploy workflow on `main` can still trigger a deploy of a CI-gated digest using the staged manifests; today that is the owner alone. On an existing host migrating off the `docker` group, run:
   ```
   sudo bash deploy/oci/deploy.sh stage .
   sudo chown -hR root:root /opt/easyconvert
   sudo chmod -R go-w /opt/easyconvert
   sudo install -m 0440 deploy/oci/easyconvert-deploy.sudoers /etc/sudoers.d/easyconvert-deploy
   sudo visudo -cf /etc/sudoers.d/easyconvert-deploy
   sudo gpasswd -d easyconvert-deploy docker
   ```
   Restart the runner service (`sudo systemctl restart actions.runner.*`) so the runner process drops its cached `docker` supplementary group, and verify `sudo -u easyconvert-deploy id -Gn` no longer lists `docker`. `deploy/oci/easyconvert-redis-backup.service` needs the Docker socket and read access to `/opt/easyconvert/current/.env`, so it runs as `root`.
2. **Scratch file system** (done). Uploads, results and every temporary file live on one file system of a fixed size, so a full scratch gives "no space left" to FileFairy and never to the host. It is a file on the existing data volume, reserved up front:
   ```
   base=/var/lib/filefairy-data/easyconvert
   sudo install -d -m 0755 "$base" "$base/scratch"
   sudo fallocate -l 12G "$base/scratch.img"
   sudo mkfs.ext4 -q -F -m 0 -L ecscratch "$base/scratch.img"
   echo "$base/scratch.img $base/scratch ext4 loop,nosuid,nodev,noexec,nofail 0 2" | sudo tee -a /etc/fstab
   sudo mount "$base/scratch"
   sudo install -d -o 10001 -g 10001 -m 0750 "$base/scratch/storage" "$base/scratch/tmp-web" "$base/scratch/tmp-worker" "$base/scratch/tmp-worker-light" "$base/scratch/tmp-worker-cpu" "$base/scratch/tmp-worker-memory" "$base/scratch/tmp-worker-gpu"
   df -h /var/lib/filefairy-data "$base/scratch"
   ```
   The images of this stack take about twice the size of one worker image while two releases exist, and the other service's data shares the volume. `deploy.sh` stops a deploy that would leave less than 15 GiB free. The cap is 12 GiB; raise it only after reading the `df` output.
3. **Runner** (done). A self-hosted Linux ARM64 runner, installed as the user `easyconvert-deploy` in `/home/easyconvert-deploy/actions-runner` as a service of its own, registered without the default labels so that `easyconvert-production` is its only label:
   ```
   ./config.sh --url https://github.com/AquilaXk/filefairy --token <registration token from the settings page> --no-default-labels --labels easyconvert-production
   sudo ./svc.sh install easyconvert-deploy && sudo ./svc.sh start
   ```
   The registration token is shown once and expires within the hour. The runner of the other service keeps its own label and is not touched.
4. **Environment, secret and fork setting** (done).
   - The GitHub environment `easyconvert-production` allows deployments from `main` only and requires QA as reviewer.
   - The repository holds every workflow run of a pull request from an outside contributor's fork until it is approved. Check it with `gh api repos/AquilaXk/filefairy/actions/permissions/fork-pr-contributor-approval --jq .approval_policy`, which must print `all_external_contributors`.
   - The environment has one secret, `EASYCONVERT_ENV`, a file of `KEY=VALUE` lines. Every secret in it is generated with `openssl rand -hex 32` (the password with `openssl rand -hex 24`). The keys, by name:

   | Key | Meaning |
   | --- | --- |
   | `APP_URL` | `https://convert.aquilaxk.site` |
   | `APP_ORIGIN` | Optional. The origin of sign-in redirects, `APP_URL` when absent |
      | `REDIS_PASSWORD` | Hex password of the stack's Redis |
   | `STORAGE_SIGNING_SECRET`, `JOB_SECRET_KEK`, `JWT_SECRET`, `KEY_HASH_PEPPER`, `WEBHOOK_SECRET_KEK` | Required secrets, 32 bytes or more each (`docs/configuration.md`) |
   | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Only if sign-in with Google is enabled |
| `SMTP_HOST`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_PORT`, `MAIL_FROM` | Only if password reset and email verification are enabled: the host, the full account address, an application password, the port (587 by default) and the sender (the account by default) |
   | `EASYCONVERT_BUDGET_CPUS`, `EASYCONVERT_BUDGET_MEMORY_GB` | Optional budget, defaults 3.5 and 20 |
   | `ALERTMANAGER_WEBHOOK_URL` | Optional. Webhook URL receiving paging alerts from `deploy/oci/prometheus-alerts.yml`; setting it enables `--profile monitoring` (`easyconvert-prometheus`, `easyconvert-alertmanager` and `easyconvert-redis-backup-metrics`). The backup metrics directory `/var/lib/filefairy-data/easyconvert/redis-backup-metrics` must exist (`0755`, root) before the profile starts |
   | `STORAGE_DRIVER`, `S3_*`, `OCI_*`, `REDIS_URL` | Left out at launch. See "Scaling later" |

   The workflow keeps only the keys listed in `deploy/oci/env-allowlist.txt`. The job log is public. A dropped line is named there by its line number and never by any of its text, because a line that looks like a key can be the tail of a secret that a line break split off (the padding of a base64 value is upper case and ends in `=`). The image variables are not on the list, so the secret cannot replace the digests that the deploy pins.

   **Settings that shape the host are not in the secret.** `EASYCONVERT_SCRATCH_DIR`, `EASYCONVERT_EGRESS_SUBNET`, `EASYCONVERT_EGRESS_GATEWAY`, `EASYCONVERT_METRICS_HOST`, `EASYCONVERT_TRUSTED_PROXIES` and `EASYCONVERT_WEB_PORT` are absent from the allowlist. `filter_env` drops them by name even if an allowlist lists them, logging only the line number ("sets a host setting that deploy.sh pins"). Root runs Docker on the release `.env`, while the runner user writes `ENV_FILE`. Allowing those keys there would let the runner choose the scratch bind mount, egress network, metrics address, trusted proxies or published loopback port. `deploy()` writes the dynamic host values after the filtered secret: `$DATA_ROOT/easyconvert/scratch` (`/var/lib/filefairy-data/easyconvert/scratch`, the loop file system of step 2), and `EASYCONVERT_METRICS_HOST=backend` when `ALERTMANAGER_WEBHOOK_URL` is set (otherwise loopback). `docker-compose.prod.yml` fixes the egress subnet (`172.30.240.0/24`), gateway (`172.30.240.1`), `TRUSTED_PROXIES` (`127.0.0.1/32,172.30.240.1/32`) and web loopback port (`127.0.0.1:8090:3000`) as literals. `deploy/oci/docker-user-firewall.sh` also fixes `172.30.240.0/24` as a literal so the firewall matches Compose. A secret that still carries these lines deploys: they are dropped and logged. To remove them from `EASYCONVERT_ENV` (a secret change needs QA approval), pipe a private copy of the secret through `deploy/oci/deploy.sh strip-host-settings`, redirect stdout to a mode 0600 file, and update the secret from that file; stderr names only the removed line numbers and never a value. Never print either file:
   ```
   (umask 077; bash deploy/oci/deploy.sh strip-host-settings < current.env > cleaned.env)
   ```
   A host with another scratch path or host port changes the script and manifests in a reviewed commit and stages them again.
5. **DNS** (QA). In the CDN dashboard add a proxied record for `convert.aquilaxk.site` that points at the public address of the instance, as the other site's record does. Set the SSL mode of the zone, or of this host name, to Full (strict).
6. **Origin certificate** (QA). In the CDN dashboard create an origin certificate for the host name. Port 80 is closed, so HTTP-01 cannot work, and DNS-01 would keep a DNS API token on the host. An origin certificate needs neither and is valid for up to 15 years. On the host:
   ```
   sudo install -d -m 0750 /etc/ssl/easyconvert
   sudo install -m 0644 origin.pem /etc/ssl/easyconvert/origin.pem
   sudo install -m 0600 origin.key /etc/ssl/easyconvert/origin.key
   ```
7. **AppArmor profiles and host `DOCKER-USER` firewall** (QA). Ubuntu 24.04 sets `kernel.apparmor_restrict_unprivileged_userns=1`, which refuses an unprivileged user namespace to a program under an AppArmor profile that does not grant one. Docker's default profile (`docker-default`) is written for AppArmor ABI 3.0, which does not mediate user namespaces, and `unshare -r -n` works in a container under both `docker-default` and `easyconvert` (measured on the host on 2026-10-30). Worker containers therefore run under `easyconvert` (ABI 4.0 with explicit `userns` so per-job `unshare -r -n` sandboxes work), while the stateless `web` container (`webslim`, `WEB_EXECUTION_MODE=queue-only`) runs under `easyconvert-web` (ABI 4.0 with explicit `deny userns`) and Docker's default seccomp profile. Docker refuses to start a container whose profile is not loaded, so install both profiles before deploying. On the host, from a checkout of this repository:
   ```
   sudo install -m 0644 deploy/oci/apparmor-easyconvert /etc/apparmor.d/easyconvert
   sudo install -m 0644 deploy/oci/apparmor-easyconvert-web /etc/apparmor.d/easyconvert-web
   sudo apparmor_parser -r -W /etc/apparmor.d/easyconvert /etc/apparmor.d/easyconvert-web
   sudo aa-status | grep -E '\beasyconvert(-web)?\b'
   sudo docker run --rm --user 10001:10001 --cap-drop ALL --security-opt no-new-privileges:true \
     --security-opt seccomp=docker/seccomp-worker.json --security-opt apparmor=easyconvert ubuntu:24.04 unshare -r -n -- echo ok
   ```
   `aa-status` must list both `easyconvert` and `easyconvert-web` in enforce mode, and the worker check must print `ok`. AppArmor loads the profiles of `/etc/apparmor.d` again at every boot. Install the files again whenever `deploy/oci/apparmor-easyconvert` or `deploy/oci/apparmor-easyconvert-web` changes: a deploy compares both with `/etc/apparmor.d/` (`cmp -s`) and stops, before it pulls anything, when either differs. After `up`, the deploy reads `docker inspect --format '{{.AppArmorProfile}}'` on every container (`easyconvert-web` on `web`, `easyconvert` on all workers) and runs `unshare -r -n` in the worker; a failure rolls the release back.

   **Host `DOCKER-USER` firewall and bridge cutover.** Enforce host-level isolation in `DOCKER-USER` so no container can reach the OCI instance metadata service (`169.254.169.254/32`) or sibling Docker bridges on the shared host:
   ```
   sudo bash deploy/oci/docker-user-firewall.sh --apply
   sudo bash deploy/oci/docker-user-firewall.sh --check
   sudo netfilter-persistent save
   ```
   On an existing host upgrading to `egress` `enable_icc: false` and the pinned `172.30.240.0/24` gateway subnet (matching `TRUSTED_PROXIES=127.0.0.1/32,172.30.240.1/32`), recreate `easyconvert_egress` once during a maintenance window (`docker compose -p easyconvert down` followed by `docker network rm easyconvert_egress` if still present) before deploying.

   What ABI 4.0 mediates that ABI 3.0 does not (the difference of `/etc/apparmor.d/abi/3.0` and `abi/4.0` of AppArmor 4.0.1 on Ubuntu 24.04.5, read on 2026-10-30): the creation of user namespaces (`namespaces` with `userns_create`, which the profile grants), POSIX message queues (`ipc` with `posix_mqueue`: create, read, write, open, delete, setattr, getattr), the capability `checkpoint_restore`, the network family `mctp`, and policy-format features (`permstable32`, `v9`, `outofband`). The profile grants every capability and network family except the ones it denies, so only the first two matter: the profile grants no rule for POSIX message queues, so they are denied. No engine of the stack is known to use them, and the smoke conversion exercises ImageMagick only; a conversion that fails with a permission error in a message-queue call is the sign to add a rule.
8. **nginx** (QA). On the host, from a checkout of this repository (or from `/opt/easyconvert/current/deploy/oci/nginx-easyconvert.conf` on a deployed host):
   ```
   sudo install -m 0644 deploy/oci/nginx-easyconvert.conf /etc/nginx/sites-available/easyconvert
   sudo ln -s /etc/nginx/sites-available/easyconvert /etc/nginx/sites-enabled/easyconvert
   sudo nginx -t && sudo systemctl reload nginx
   ```
   If an update changes the key expression of a `limit_req_zone` directive (for example switching from `$binary_remote_addr` to `$easyconvert_convert_post_key`), `nginx -t` succeeds but `systemctl reload nginx` rejects the live reload with `[emerg] limit_req "..." uses the "..." key while previously it used the "..." key`, leaving the old configuration active in memory; run `sudo systemctl restart nginx` in that case and verify `/var/log/nginx/error.log`. The site file also carries dedicated per-IP rate and connection zones for `/api/v1/signed-urls`, `/api/v1/watched-sources`, `/api/storage/byos/`, `/api/storage/multipart`, `/api/auth/`, and `/api/og` (policy entry 587). Because it is a staged host manifest, stage the release with `sudo bash deploy/oci/deploy.sh stage <checkout-dir>` before the next deploy, then install `/etc/nginx/sites-available/easyconvert` from the staged or release copy, run `sudo nginx -t && sudo systemctl reload nginx`, and confirm the rules are live before traffic depends on them. A deploy refuses to start while the readable host site file differs from the release copy; `deploy.sh guard` still logs the drift as a non-blocking warning.
   The site file defines the `convert.aquilaxk.site` virtual host plus a `:443 ssl default_server` block (`ssl_reject_handshake on; return 444;`) so direct origin-IP HTTPS requests and unknown `Host` headers are rejected before reaching `127.0.0.1:8090`. Only one enabled site file on the shared host may declare `default_server` on port 443 (`nginx -t` fails on duplicates). There is no listener on port 80. It forwards `/api/health` but nothing under `/api/health/`: the deploy's smoke probe answers on the loopback port only. A host that installed the site file before #954 installs it again with the commands above. It also answers 404 for `/metrics` and `/api/metrics`: the metrics of each process are on ports 9464 (web) and 9465 (worker) that neither the compose file nor this site publishes (`docs/slo.md`); a host that installed the site file before #899 installs it again for that refusal, which is a second guard and not what keeps the metrics private. All its zone and log names start with `easyconvert_`. Its edge log, `/var/log/nginx/easyconvert-edge.log`, is rotated by the distribution's `/etc/logrotate.d/nginx`, which covers `/var/log/nginx/*.log`. Do not add a stanza of its own: logrotate reports a log that two stanzas name as a duplicate and skips one of them, which can stop the rotation of the other site's logs. The distribution's stanza rotates by time and sets no size limit (read it with `cat /etc/logrotate.d/nginx`), and `/var/log` is watched neither by the scratch cap nor by the guard of `deploy.sh`, so a burst of requests can grow the log between two rotations. Look at `du -h /var/log/nginx/easyconvert-edge.log` when the free space of the boot volume shrinks.
9. **First deploy.** Run the workflow `deploy-oci` by hand (Actions, Run workflow) on `main` with action `deploy` and image_ref `main`, after a push to main has built the images and its CI has passed. The job log ends with the two digests that are now running.
10. **Hourly guard and repair.** Stage updates via `sudo bash deploy/oci/deploy.sh stage <checkout-dir>` keep `/opt/easyconvert/bin/` (`deploy.sh`, `env-allowlist.txt`, `nginx-easyconvert.conf`) and `/opt/easyconvert/source/` owned by `root:root`. To get a warning in the system log when the scratch or the volume fills, and to start the current release again when a cancelled job or a host restart left the stack down, install the three timers, which run `deploy.sh guard` at minute 0 of every hour, `deploy.sh reconcile` at minute 15 and `deploy.sh sweep` at 04:30 UTC (temporary files of the worker and job directories in the staging folder of the storage directory, older than two hours), each as root through `easyconvert-ops@.service`: `sudo install -m 0644 deploy/oci/easyconvert-ops@.service deploy/oci/easyconvert-guard.timer deploy/oci/easyconvert-reconcile.timer deploy/oci/easyconvert-sweep.timer /etc/systemd/system/`, `sudo systemctl daemon-reload`, `sudo systemctl enable --now easyconvert-guard.timer easyconvert-reconcile.timer easyconvert-sweep.timer`. `systemctl list-timers 'easyconvert-*'` shows the next runs, and `journalctl -u 'easyconvert-ops@*'` the output of each run. The host image has no cron, so the units take the place of root's crontab. A deploy runs the guard and the sweep every time. `deploy`, `rollback` and `reconcile` take a lock (`/opt/easyconvert/deploy.lock`), so the hourly reconcile stops with "another deploy.sh is running" while a deploy is under way. The reconcile also starts the stack again after you stopped it by hand, so to keep it down run `sudo /opt/easyconvert/bin/deploy.sh hold` first (it creates `/opt/easyconvert/hold`; the reconcile then logs that the stack is held and exits 0) and `sudo /opt/easyconvert/bin/deploy.sh release` to let the reconcile act again. A deploy and a rollback ignore the hold. If the script is killed with SIGKILL, the command it was running keeps going (it holds no lock, because the lock is closed in every child) and the next reconcile repairs the stack.
    **Host disk metrics (install once for the disk alert).** Copy the host metrics script and install its timer so the monitoring profile writes `easyconvert_host_disk_used_percent` every minute for `/` and the scratch mount (the same textfile directory as the Redis backup metric): `sudo install -m 0755 deploy/oci/host-metrics.sh /opt/easyconvert/bin/host-metrics.sh`, `sudo install -m 0644 deploy/oci/easyconvert-host-metrics.service deploy/oci/easyconvert-host-metrics.timer /etc/systemd/system/`, `sudo systemctl daemon-reload`, `sudo systemctl enable --now easyconvert-host-metrics.timer`. Confirm with `systemctl list-timers easyconvert-host-metrics.timer` and `sudo cat /var/lib/filefairy-data/easyconvert/redis-backup-metrics/host-metrics.prom`. The deployment does not install this timer or copy the script; see [docs/operations/alerts.md](operations/alerts.md#alert-host-disk). The public `/status` page is part of the application; adding an outside monitor on another host is a QA-owned change described in [docs/operations/status-page.md](operations/status-page.md). The blue/green design and cutover helper are in [docs/operations/zero-downtime-deploy.md](operations/zero-downtime-deploy.md).

## Capacity budget

The stack gets 3.5 OCPU and 20 GiB out of the instance's 4 OCPU and 24 GB. The other service is in development at launch and needs little. The limits are hard, so neither side can exhaust the host.

Measured on `oci-a1` over the last 7 days (OCI monitoring, hourly aggregates, read only):

| Metric | Mean | 95th percentile | Maximum |
| --- | --- | --- | --- |
| CPU, hourly mean | 4.7% | | 5.4% |
| CPU, hourly maximum | 13% | 23% | 47% |
| Memory, hourly maximum | 15.7% | 16.1% | 19.5% |

On 4 OCPU and 24 GB that is about 0.2 OCPU on average, peaks near 1.9 OCPU, and at most about 4.7 GB of memory.

| Service | CPU limit | Memory limit | Why |
| --- | --- | --- | --- |
| `worker` | 2.1 | 14 GiB | 4 jobs. The input limits are sized for about 3.4 GiB per job (a memory-class worker in `docker-compose.yml` has 14 GiB), so office, video and large raster jobs fit. At most 2 jobs per cpu |
| `web` | 1.2 | 5.5 GiB | Page SSR, multipart uploads and synchronous conversions run in this process (up to 100 MiB per request) |
| `redis` | 0.2 | 512 MiB | `maxmemory 256mb`, no eviction, plus the append-only rewrite |
| Total | 3.5 | 20 GiB | Leaves 0.5 OCPU and 4 GiB for the other service and the system |

Every container also has `memswap_limit` equal to its memory limit (no swap) and `cpu_shares: 512` against the default 1024, so the other service wins under contention and this stack uses idle cores otherwise. Every container has `oom_score_adj: 500`, which the kernel adds to its size-based score when the host as a whole runs out of memory. If the other service runs as Kubernetes pods, 500 ranks this stack above Guaranteed pods (-997) and above Burstable pods that request more than half of the host's memory, and below BestEffort pods (1000) and Burstable pods that request less than half (the score of a Burstable pod falls as its memory request grows; Kubernetes, "Node out-of-memory behavior"). The score only decides who goes first in a host-wide shortage. What protects the other service are the hard limits above. `pids_limit` caps the processes of each container. The per-user `nproc` limit is 4096: it counts every process of uid 10001 on the host, and the web and every worker run as that uid. A large file waits in the queue instead of being given more capacity. If four heavy jobs run together and pass 14 GiB, the kernel kills one process of the container and that job fails; raise the budget when the logs show it.

**One knob.** `EASYCONVERT_BUDGET_CPUS` and `EASYCONVERT_BUDGET_MEMORY_GB` in the env secret size the whole stack. `deploy/oci/deploy.sh budget` prints what they give, for example:

```
EASYCONVERT_BUDGET_CPUS=3.5 EASYCONVERT_BUDGET_MEMORY_GB=20 bash deploy/oci/deploy.sh budget
```

A per-service key in the secret (`EASYCONVERT_WORKER_CONCURRENCY` and the others in the allowlist) wins over the derived value. Re-measure the host after the first weeks of traffic and revisit the budget when the other service goes to production.

**Scratch and disk.** The scratch file system is 12 GiB (step 2). Logs are rotated at 5 MB, 3 files per container. The nginx edge log follows the distribution's rotation, which has no size limit (step 8). Only the current and the previous release of the images stay on disk.

## Delete on delivery

- Files are on host disk only (`STORAGE_DRIVER=local`). No bucket, no cloud copy.
- Each stored object has a time to live, 1 hour by default, and the local store sweeps expired objects every minute (`src/lib/storage/local-fs-storage.ts`). The synchronous routes `/api/convert` and `/api/convert/batch` keep nothing; they convert in memory and answer in the response.
- **Retention is set by five keys of the env secret.** `RESULT_UNDELIVERED_TTL_SECONDS` (3600) is how long a result that nobody downloaded stays, and `RESULT_DELIVERED_GRACE_SECONDS` (600) how long a delivered result stays for a retry or a range request. `RESULT_DISK_HIGH_PERCENT` (85) is the use of the data disk above which results are deleted before their time, delivered ones first; `RESULT_DISK_LOW_PERCENT` (80) is where that stops; above `RESULT_DISK_REFUSE_PERCENT` (95) new uploads and conversions answer 503 with `Retry-After` when the early deletion did not bring the disk under it. All five are passed through to the application, whose schema holds the defaults, and the compose file sets none. The application reads them since PR #919 (the retention policy, policy entry 125). The rules, their reasons and the open points are in the retention policy entry of `docs/policy-decisions.md` (entry 125, issue #665). The 12 GiB scratch cap bounds the worst case.
- `deploy.sh sweep` removes stale top-level entries in `/tmp` across the enabled worker scratch directories and stale job directories and outputs in `/shared/storage/.staging` older than two hours (`-maxdepth 1 -mmin +120`), skipping live `libreoffice_*` pool profile directories whose modification time is refreshed every minute by a running worker (`touchOwnedWorkerSandboxDirs`) or whose inner files were modified within two hours (`-mmin -120`), so the scheduled cron sweep stays safe while workers run. A deploy still stops the previous release's worker services before sweeping so dead leftover profiles from that release are pruned cleanly before starting the new release. No job outlives two hours: the longest deadline the settings accept is one hour (`JOB_DEADLINE_MAX_MS_*`), and the application's own sweep removes a staging entry two hours after the time in its name.

## Deploying

Before deploying, run `npm run check:libreoffice` (needs `docker` or `podman` and `curl`). It checks that `trixie-backports` still carries the LibreOffice and Orcus versions pinned in `Dockerfile.worker` on both `amd64` and `arm64`, and that the security tracker lists no open vulnerable issue for LibreOffice in `trixie`; a failure names the three pins to raise together.

1. Merge to `main`. The `build` job builds the worker image and then the web image for arm64 and pushes them as `sha-<commit>`, labelled with the commit (`org.opencontainers.image.revision`). The web image gets its tag only after the worker image started next to a Redis with the container flags of the worker service, passed its own healthcheck, reported that it listens for jobs and ended with status 0 on SIGTERM (`scripts/boot-worker-image.sh`), and after the web image started with the container flags of the web service and its home page answered 200, the pages, routes and junk paths of `scripts/check-built-statuses.mjs` answered as a visitor and a crawler need (404 with noindex for a path the site offers no page at, in both languages, and never 500), and ten pages named one canonical URL and hreflang alternates as absolute URLs on the origin the container was given (`scripts/check-served-alternates.mjs`) (`scripts/boot-web-image.sh`, on a loopback port Docker picks; run either on any local image with `bash scripts/boot-web-image.sh <image>`). The job summary lists the digests. The build never names `main`.
   The `promote` job then waits for CI on that commit (`scripts/ci-commit-gate.sh wait`, up to 90 minutes): the required check `verify` must have succeeded, the heavy jobs (`checks`, `tests`, `conformance`, `integration`, `coverage`) must have run and passed, and `SonarCloud Code Analysis` (when posted by `sonarqubecloud`) must have succeeded, since `verify` also succeeds, with every heavy job skipped, for a push that changes documentation only. Only then tags both images `main`, and checks that each `main` tag names the digest that was built. A commit whose CI fails keeps its `sha-<commit>` tag and never becomes `main`; if it times out, run the job again once CI has finished. A newer build that is already `main` is not replaced by an older one.
   A push that changes only documentation or tests builds no image. `main` then stays with the last image built from the files an image contains, and nothing needs doing for it.
2. Run `deploy-oci` by hand with action `deploy` and image_ref `main` or `sha-<40 character commit>`; any other value is refused. The `gate` job runs first, on a GitHub-hosted runner: it reads the commit the image was built from (the revision label of both images, which must agree) and refuses the deploy unless the required check `verify` of CI succeeded for that commit, or for a later commit on `main` whose heavy jobs ran and passed and that differs from it only in documentation or tests (`docs/legal/` is not documentation here: it is image content; a test-only fix of a red build builds no image of its own, so the last image whose files equal that commit is the one to deploy). An image built before the label existed can be deployed by its `sha-<commit>` tag only. Then the job runs on the `easyconvert-production` runner, checks out that commit and deploys the `sha-<commit>` tag of it, also when `main` was asked for (`main` may have moved on since the gate), so the deploy script, `docker-compose.prod.yml` and the seccomp profile of the release are the ones the image was built with and not those of whatever `main` is now (a rollback needs no image and checks out `main`), and first verifies that the root-staged `/opt/easyconvert/{bin,source}` match that checkout (`check-staged`, fail closed). A commit that changes a host manifest is staged first by the host operator as root (`sudo bash deploy/oci/deploy.sh stage <checkout-dir>`); the runner user cannot stage it. The job then:
   - checks that the scratch directory is a mount point and that the data volume has at least 15 GiB free, that the AppArmor profile loaded from `/etc/apparmor.d/easyconvert` is the file of the checkout (step 7), and that the budget in the secret can be used;
   - pulls both images, pins them by digest, and refuses the pair when the web image records another worker image than the one pinned (`org.opencontainers.image.base.name`, set by `Dockerfile.web`); it writes the repository variable `ANONYMOUS_DAILY_LIMIT` the deploy step passes into the env file of the release, and the servers read it at request time;
   - writes a mode 0600 env file, the compose file and the seccomp profile into `/opt/easyconvert/releases/<time>-<ref>/`;
   - runs `docker compose up -d --wait` (the web container's health check asks the liveness route `/api/health/live`, which answers 200 while the process serves and touches no Redis, storage or worker; policy entry 194), then checks the readiness route `http://127.0.0.1:8090/api/health` for up to 150 seconds;
   - reads the AppArmor profile of every container, which must be `easyconvert-web` on `web` and `easyconvert` on worker containers;
   - reads the `easyconvert.smoke-probe` label of the new web image (below) and refuses an empty, unknown or unreadable one, before it makes the release directory or starts anything;
   - asks the smoke probe `http://127.0.0.1:8090/api/health/conversion`, which converts a one-pixel PPM of its own to PNG through the dispatcher of `/api/convert`. ImageMagick decodes it in the sandbox, so this fails when the host does not let the sandbox run (the AppArmor profile of step 7), which the health check cannot see. The probe covers the engine and the sandbox. The probe takes no file and reads nothing of the request, so it charges no anonymous allowance: an earlier smoke through `/api/convert` was charged to the bridge gateway's allowance on every deploy, rollback and reconcile, and the 11th start of a UTC day would have been refused. It gives a caller nothing of its own converted, and the nginx site answers 404 for every path under `/api/health/`, so only the loopback port reaches it (policy entry 122). The web image names its smoke in the label `easyconvert.smoke-probe` (set by `Dockerfile.web`), read from the release being started, so a rollback or a reconcile to a release built before #954, whose image has no label, gets the upload of the PPM to `/api/convert` it was built for, which spends one unit of the anonymous allowance. A deploy or a manual rollback to such a release does that once; a reconcile does not smoke it at all, because the hourly reconcile of a host whose `current` is unlabelled would spend the allowance of the day. That upload goes once the current and the previous release both declare the probe;
   - posts, after the probe, an upload to `/api/convert` whose `options` field is not JSON and requires the refusal 400 `invalid_options`. The route reads the caller and applies the burst limit. With credits left it reserves a unit, takes a concurrency slot and parses the form, and it gives the unit back when it refuses, so the check then covers the multipart parser, the guard, the reservation and the slot, and charges nothing. When the day's credits of the bridge gateway are used up (by manual conversions or the unlabelled upload), the route reads the small body of declared length and answers the same 400 with no credit reserved (policy entry 477), so the check passes whatever the quota but covers the reservation and the slot only on a day when credits remain. It reads no file and starts no engine;
   - runs `unshare -r -n` in the worker container, because the smoke conversion goes through the web service only;
   - asks the public site through the nginx of the host (`curl --resolve <host>:443:127.0.0.1`, the host of `APP_ORIGIN`): `https://<host>/api/health` must answer 200 (a site that is down or answers every path with 404 would otherwise pass), and then `https://<host>/api/health/conversion` must answer 404. Any other answer fails and rolls back, so a host whose site file lacks the block of step 8 cannot run the release;
   - on success moves the `current` and `previous` links, keeps two releases, and removes the images that neither release names (by digest, from the two repositories of this stack only; there is no prune).

   Conversions running across a deploy keep their reservations: no drain step is needed. A reservation made by a release before the leases of policy entry 15 is kept under its own key until its day ends, and commit, settle and rollback of the new release read that key for that day, so the work that started before the deploy is charged or given back as it ends.

   The job log is public. It shows the digests, the line numbers of dropped lines of the secret, the HTTP status of a failed smoke conversion (never its answer) and, when a release fails its checks, the last 80 lines of the web and worker logs. The services are not meant to write a secret value to their logs, but no check proves it for every error path. Read the dump of a failed run before you treat its job log as free of secrets, and delete the run (Actions, the run's menu) if it shows one.

## Registry access

The packages `ghcr.io/aquilaxk/easyconvert-worker` and `ghcr.io/aquilaxk/easyconvert-web` are private (policy entry 389): the images carry GPL programs, and a private package means they are run as a service and not handed out. Nothing pulls them anonymously.

- **Every hosted workflow job that touches an image logs in first** with `docker/login-action` and `secrets.GITHUB_TOKEN`, with `packages: read` (`gate`, the nightly job `bench-parity-office-image`) or `packages: write` (`build`, `promote`, the `container` job of CI, which pushes the layer cache). The token belongs to the run and expires with it. No secret is added and no personal access token is used.
- **The deploy job runs on the self-hosted runner on this host, not over ssh**, and the runner user has no `docker` group membership. For `action=deploy`, the workflow writes `secrets.GITHUB_TOKEN` into a canonical mode 0600 `GHCR_TOKEN_FILE` owned by `easyconvert-deploy` and invokes `exec sudo -n /opt/easyconvert/bin/deploy.sh deploy "$IMAGE_REF"`. Inside `deploy.sh`, `root` verifies the file's ownership and mode, creates a root-owned mode 0700 temporary `DOCKER_CONFIG` directory, logs in to `ghcr.io`, pulls and pins both images, logs out, and deletes that directory immediately (and on any exit via `trap`). The workflow's `always()` cleanup removes `GHCR_TOKEN_FILE` and `ENV_FILE`. Between jobs the host holds no registry credential. Do not run `docker login ghcr.io` by hand on the host.
- **Rollback and reconcile pull nothing.** Both start releases whose images are on disk (the last two releases are kept). If an image of the current release was removed by hand, `reconcile` would ask the registry for it without a login and be refused; run `deploy-oci` with action `deploy` instead, which logs in.
- **The packages must name this repository.** A package that a workflow of the repository published is linked to it and keeps the repository under "Manage Actions access" (package settings, role Write); the workflow token reads and writes the package only through that entry. Check the entry on both packages before and after the visibility change. A pull request from a fork has no such token: the CI image job builds without the layer cache.
- **Pulling by hand from another machine** needs `docker login ghcr.io` with a personal access token that has `read:packages`, typed by the person who pulls; it is not stored in the repository.
- **Making a package public again** is a distribution of the GPL programs inside: it needs the complete corresponding source first (`docs/licensing.md`, section 3).

## Rolling back

- **Automatic.** When the new release does not become healthy, a container runs under another AppArmor profile, the smoke conversion fails or the worker cannot create its namespaces, `deploy.sh` starts the previous release again, removes the failed one (its env file included, also when the rollback fails too) and fails the job. With no previous release it stops the stack.
- **Cancelled job.** The workflow `exec`s `deploy.sh`, and every long command (`compose up --wait`, the health check and its waits, the smoke request) runs in a process group of its own that the script waits for with `wait`, so a cancel is handled at once. The script ends the command that is running, starts the previous release again (`up -d`, without waiting for it) and exits with 130; a second signal from the runner is ignored meanwhile. The runner kills the job a few seconds after the cancel, so the restart may be cut short.
- **Repair.** After a cancelled job, a failed rollback or a host restart, run `sudo -n /opt/easyconvert/bin/deploy.sh reconcile` as `easyconvert-deploy` (or `sudo /opt/easyconvert/bin/deploy.sh reconcile` as an interactive operator). It starts the `current` release from the digests pinned in its `images.env` and runs the same checks as a deploy. Deploying the current ref again would not do: a release of the ref `main` has no fixed name, and `main` may have moved.
- **By hand.** Run `deploy-oci` with action `rollback`. It starts the release behind the `previous` link and swaps the two links. The images of both releases are still on disk, so nothing is pulled. If it is cancelled, it starts the `current` release again. If the previous release does not become healthy, run `reconcile`.
- **Which digests are running.** `readlink /opt/easyconvert/current` and `cat /opt/easyconvert/current/images.env`.
- Redis keeps its data across both (volume `easyconvert_redis-data`).

## Deleting an account

The privacy policy promises an answer to a deletion request within 10 days (sections 4 and 10). The request arrives by mail at `support@aquilaxk.site`.

1. Check that the request comes from the account's email address. Answer from the same mailbox.
2. List what will be deleted. Nothing changes yet: `docker compose -p easyconvert exec worker node dist/erase-account.js --user <account email or id>`.
3. Delete it by running the same command with `--apply` added. This deletes the account's conversion jobs, its open uploads (resumable ones and multipart ones with their parts), its stored files and their retention records, its API keys and their webhook signing secrets, its webhook dead letters, and its counts (the Redis keys tagged `{<account id>}`). The account record goes last. The command exits with 3 when a cancelled job was still running. Run it again a minute later. It finds the account again, because the account record is kept until no job is left.
4. Rewrite the append-only file of Redis, which still holds the commands that created the account: `docker compose -p easyconvert exec -T redis sh -c 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli BGREWRITEAOF'`.
5. Tell the requester that the account is deleted, within 10 days of the request, by mail from `support@aquilaxk.site` with "deleted" in the subject, sent at once after step 4. The date of that mail is the record of when the erasure finished, which a restore needs.

Do steps 1 to 5 within 2 days of the request. Redis is backed up every 6 hours and a backup is kept 7 days, so a backup that still holds the account is gone about 9 days 6 hours after the request at the latest ([backup-and-restore.md](operations/backup-and-restore.md#account-deletion-and-backups)). After a restore from a backup, erase again every account whose erasure finished after the backup was taken, including a request that was still open then.

### Moving the dead letters after an update to entry 265

The dead letters of a queue are a hash per letter with sets of ids by job and by user (entry 265). Letters that a worker of an older image wrote are still in the list `<queue>:dlq`. Until they are moved, removing a job's letters reads that list while it holds letters (as before, slowly: 1,000 jobs over 50,000 letters take about 3 minutes), and an account erasure reads it in one command, so an erasure is complete either way. Nothing moves them by itself. Run the command once, after the deploy has replaced every container that uses the queue (the web process and the worker) and no container of an older image runs: an older worker appends to the list and does not read the new layout, so an erasure run from it would miss the new letters. Run it only with QA's approval.

1. Count what would be moved. Nothing is written: `docker compose -p easyconvert exec worker node dist/backfill-dlq-index.js`.
2. Run the same command with `--apply`. It moves 500 letters to a Redis step (about 5 ms) and about 50,000 letters in half a second; the queues can keep working. It can be stopped and run again. A second run reports that the list holds no letters.
3. A letter that an older worker appended after the run is moved by running it again.
4. There is no reverse script. Before a rollback to an image older than entry 265, ask QA: that image neither reads, erases nor trims the new letters, so the answer is to roll forward, or to delete the keys `<queue>:dlq:letter:*`, `:order`, `:seq`, `:by-job:*` and `:by-user:*` (a dead letter is kept 25 hours).

What the command does not touch expires on its own. The edge server log keeps the request lines for up to 15 days (`/etc/logrotate.d/nginx`). A multi-step job's state goes 25 hours after the job ends. The list of an account's files in the web process lasts no longer than the file.

### Setting the plan of an account by hand

Only for the operator's own test account (QA 2026-11-12, entry 268): the smoke checks after a deploy run with its API key, so they are not stopped by the free daily limit. Run it only with QA's approval.

1. See the change. Nothing is written: `docker compose -p easyconvert exec worker node dist/set-account-tier.js --user <account email or id> --tier paid`.
2. Run the same command with `--apply`. It prints the time and the change for the host's log. An account whose plan comes from a live subscription is refused.
3. `--tier free` takes the plan back. Erasing the account removes it with everything else.

### Confirming the address of an account by hand

Only for the operator's own test account (QA 2026-11-13, entry 288): an unconfirmed password account converts nothing of its own, and the smoke checks after a deploy run with its API key. Run it only with QA's approval.

1. See the change. Nothing is written: `docker compose -p easyconvert exec worker node dist/confirm-account-email.js --user <account email or id>`.
2. Run the same command with `--apply`. It prints the time for the host's log. A Google account or an address already confirmed is refused.

### Adding test credits to the operator's account

Only for the operator's own test account (QA 2026-11-14): a plan set by hand carries no credits, and the smoke checks after a deploy spend more than the free day's 10. Run it only with QA's approval.

1. See the change. Nothing is written: `docker compose -p easyconvert exec worker node dist/grant-test-credits.js --user <account email or id> --credits 1000`.
2. Run the same command with `--apply`. It adds the credits as a package with a paid amount of 0 under an operator transaction id, and prints the time and the new balance for the host's log. At most 10,000 credits a run.

### Giving event credits

Promotional credits of a campaign (entry 374 of `docs/policy-decisions.md`): free, spent after the day's credits and before purchased credits, never a refund, and they do not change the plan limits of the account. Run it only with QA's approval. A bulk run prints counts only, never an address.

1. Pick a campaign id (lowercase letters, digits, dots, underscores, hyphens) and see the change. Nothing is written: `docker compose -p easyconvert exec worker node dist/grant-event-credits.js --campaign <id> --credits 30 --all-confirmed [--expires 2026-12-31] [--budget 30000]`. A date alone ends at the end of that day in UTC; give an ISO time with a zone for anything else. The account selector is `--user <account email or id>`, `--users-file <path>` (one id or email on each line, `#` for a comment) or `--all-confirmed`.
2. Run the same command with `--apply`. It prints the counts and one line for the host's log. A second run grants nobody twice. Accounts with an unconfirmed address, a checkout hold, a suspension or a purge in progress are skipped and counted.
3. Report on a campaign: `... node dist/grant-event-credits.js --report --campaign <id>` prints accounts, granted, used, remaining, expired and voided credits.
4. Void on abuse: `... --void --campaign <id> --user <account email or id> [--apply]` takes the credits left of one account out; without an account it closes the whole campaign and voids every grant. Credits already spent stay spent, and a voided account is not granted again.

### Suspending or unsuspending an account

Suspending an account revokes existing JWT sessions (`sessionVersion` increment) and blocks API key access (HTTP 403), browser session reads, and password/OAuth sign-in immediately. Run it only with QA's approval.

1. See the change without writing: `docker compose -p easyconvert exec worker node dist/set-account-suspension.js --user <account email or id> --suspend --reason "<text>"`.
2. Apply it: add `--apply`. Reasons strip control characters and truncate at 200 characters; `--unsuspend --apply` restores access.

### Counting accounts

Prints counts only, never an address, id, IP, or name: all accounts, by sign-in method (email, google, other), address confirmed and not confirmed (a Google account counts as confirmed, an email account without the field as not confirmed), made in the last 7 and 30 days, by plan as stored, being purged (`purgingAt` set), suspended, and a daily UTC breakdown (last 7 days by default; up to 90 days) of sign-ups, browser DAU, server conversion DAU (all, signed-in, anonymous), and succeeded conversions from Redis HyperLogLog sketches. It reads the user records a page of 1,000 at a time with one MGET per page and writes nothing, so it can run at any time.

1. Lines of text (last 7 days): `docker compose -p easyconvert exec worker node dist/count-accounts.js`.
2. Custom window (`1` to `90` days): add `--days 30`.
3. One JSON object for a script: add `--json`.

### Cancelling a stuck job or a user's queued work

Cancels queued/active jobs or DAG graphs through the application cancel path (refunding reserved quota and emitting the worker cancel signal).

1. Cancel one job or graph: `docker compose -p easyconvert exec worker node dist/cancel-job.js --job <job or graph id> [--apply]`.
2. Cancel waiting/active jobs and running graphs of one user (at most 200 per run): `docker compose -p easyconvert exec worker node dist/cancel-job.js --user <account email or id> [--apply]`.

## Unverified account purge

The worker deletes accounts whose email address stayed unverified for 30 days, with everything they own (docs/policy-decisions.md, entry 364). It is off unless `UNVERIFIED_ACCOUNT_PURGE_ENABLED=true` and starts in dry-run mode unless `UNVERIFIED_ACCOUNT_PURGE_DRY_RUN=false`. Mail must be on: `deploy.sh` refuses `UNVERIFIED_ACCOUNT_PURGE_ENABLED=true` unless `SMTP_HOST`, `SMTP_USER`, `SMTP_PASSWORD` and `APP_ORIGIN` or `APP_URL` are set.

1. Turn on the dry run: in the `EASYCONVERT_ENV` secret (QA approval), set `UNVERIFIED_ACCOUNT_PURGE_ENABLED=true` and leave `UNVERIFIED_ACCOUNT_PURGE_DRY_RUN` unset or `true`, then deploy. Each worker starts a timer; a pass runs 3 minutes after start and then daily, under the Redis leader lock `unverified-account-purge`.
2. Read the counts after the first pass: `docker compose -p easyconvert logs --no-color worker | grep 'unverified_purge'`. The line is `[auth] unverified_purge dry_run=true expired=<n> purged=0 would_purge=<n> deferred=<n> kept_paying=<n> raced=<n> failed=<n> stopped_early=false` and carries counts only, never an address or id. A dry run claims and deletes nothing.
3. Turn it live: set `UNVERIFIED_ACCOUNT_PURGE_DRY_RUN=false` in the secret and deploy. The next pass logs `dry_run=false` and deletes the claimed accounts. A pass does at most 500 accounts or runs for 20 minutes, so a backlog clears over the following days; `deferred` accounts are finished by the next pass.

## Releases

One version per production deploy. The rule and its reasons are in entry 122 of `docs/policy-decisions.md`.

- **Number.** Beta releases are `0.y.z`. Raise `y` for a planned deploy batch and `z` for an urgent hotfix deploy. The first beta is `v0.1.0`, published as a pre-release. `1.0.0` comes when every conversion feature and the frontend are complete.
- **Build.** A version names a deploy, a build is named by its image tag `sha-<commit>`. The release notes name the tag that was deployed.
- **Before the deploy.** Move the `Unreleased` entries of `CHANGELOG.md` under the new version and its date, in a commit on `main`. Create the tag on the commit that was deployed and write the GitHub release note by hand: a few lines on what changed for users, the deployed image tag and anything to do on the host. There is no template.

## Scaling later

The shape keeps the launch on one host and does not block growth. The web and the workers talk only through Redis and the storage driver's root, so none of the steps below needs a code change in the services.

1. **Scale up.** Resize the instance (a cost decision for QA), then raise `EASYCONVERT_BUDGET_CPUS` and `EASYCONVERT_BUDGET_MEMORY_GB`. Worker concurrency follows from the memory (one job per 3.4 GiB, `WORKER_CONCURRENCY` in `src/worker/index.ts`) and the image, spreadsheet and media limits read the same memory figures (`src/lib/conversions/image-input-limit-config.ts`, `src/lib/conversions/office/spreadsheet-limits.ts`, `MAX_IN_MEMORY_BYTES`). When dedicated class-split or GPU workers are needed, set `COMPOSE_PROFILES` (listed in `deploy/oci/env-allowlist.txt`, for example `split` or `split,gpu`) in the env secret: `deploy.sh` passes those profiles through alongside `redis` (when `REDIS_URL` is unset) and `monitoring` (when `ALERTMANAGER_WEBHOOK_URL` is set), and covers `worker-light`, `worker-cpu`, `worker-memory`, and `worker-gpu` in `deploy`, `sweep`, and `profiles_applied`. Because `docker-compose.prod.yml` sets `create_host_path: false` on every `/tmp` bind mount, ensure `${EASYCONVERT_SCRATCH_DIR}/tmp-worker-light`, `tmp-worker-cpu`, `tmp-worker-memory`, and `tmp-worker-gpu` (`0750`, owner `10001:10001`) exist on the host before enabling those profiles (step 2 of "First-time setup" creates all four), and set `EASYCONVERT_WORKER_REPLICAS=0` when replacing the default all-queue `worker`.
2. **Scale out.**
   - **Storage.** Set `STORAGE_DRIVER` to `s3` or `oci` with its variables (`src/lib/storage/storage-config.ts` resolves them; `src/lib/storage/s3-compatible-storage.ts` and `src/lib/storage/remote-storage-backend.ts` drive both `oci` and `s3`, while `s3-storage.ts` and `local-fs-storage.ts` drive `local`; `selected-storage.ts` picks one). Files must still not be kept. The retention policy (entry 125, #665) removes them within minutes, and the objects carry an expiry through `buildPutOptions` in `src/lib/storage/object-attributes.ts`. A bucket lifecycle rule is only a backstop, because the lifecycle rules of both providers work in days: set it to one day, and do not rely on it for the minutes-long promise.
   - **Redis.** Run Redis on its own host and set `REDIS_URL` in the secret (read in `src/lib/queue/bullmq-engine.ts`, `src/lib/health/probes.ts`, `src/lib/api-keys/redis-key-store.ts`). The compose file then leaves its own Redis off.
   - **Workers.** Add hosts that run `docker-compose.prod.yml` with the same `REDIS_URL` and storage driver and start only `worker`. They join the same queues, and the stalled-job sweep (`STALLED_SWEEP_INTERVAL_MS` in `bullmq-engine.ts`) re-queues the jobs of a host that disappears.
   - **Web.** Put more than one origin behind the CDN. Every web host needs the same `JWT_SECRET`, `KEY_HASH_PEPPER` and the shared Redis. Client addresses stay correct as long as each host's nginx overwrites `X-Forwarded-For` as the site file does (`docs/client-ip-trust.md`).
3. **Cross-instance concurrency.** Free-caller synchronous concurrency (`src/lib/queue/concurrency-limit.ts`, policy entry 315) is enforced atomically across all Web replicas via a shared Redis sorted-set lease (`sync_slots`), and the production stack sets `WEB_EXECUTION_MODE=queue-only` on the web service (policy entry 337), so web nodes are pure control-plane dispatchers and no request converts a file on their event loop.
4. **Fair sharing between accounts (policy entry 591).** A queue serves the paid band first and, within a band, the account with the fewest running jobs, so one account's backlog does not stand in front of another account's job. Two limits keep slots free for other accounts, and both work on the launch host with their defaults: `QUEUE_TENANT_ACTIVE_LIMIT` (2) caps the running jobs of one account in each of the `cpu`, `memory` and `gpu` queues across all workers of the class, and `WORKER_TENANT_SLOT_LIMIT` (`WORKER_CONCURRENCY` minus one) caps the slots of one worker that one account may hold, so the default worker (4 slots) runs at most 3 jobs of one account and always has a slot for another. A job over a cap waits and is not refused; the 429 limit of 5 (free) or 25 (paid) conversions in flight is unchanged. The caps are hard: one account alone on the host leaves one slot of four idle. When a class gets more replicas through `--profile split` (`EASYCONVERT_CLASS_<CLASS>_REPLICAS`) or a single account is the only user, raise `QUEUE_TENANT_ACTIVE_LIMIT` to about the slots of one replica and set `WORKER_TENANT_SLOT_LIMIT` to the concurrency (which turns it off). Like `CONVERSION_CONCURRENCY_FREE` and `CONVERSION_CONCURRENCY_PAID`, neither name is passed to the containers by `docker-compose.prod.yml`, so a change on the host needs the name in `x-app-environment` there and in `deploy/oci/env-allowlist.txt`, and then in the env secret.

## Cost

Every resource below exists already or is free, so this deployment adds no cost. Nothing here depends on a paid tier.

| Resource | State | Cost |
| --- | --- | --- |
| Instance `oci-a1` (4 OCPU, 24 GB, arm64, ap-seoul-1) | Existing, not resized | Existing resource, no added cost |
| Boot volume (50 GB) and data volume (50 GB) | Existing. The scratch file system is a 12 GiB file on the data volume; images and the Redis volume live in the container runtime's data root on it. No volume is added | Existing resources, no added cost |
| Public address, security list, port 443 to the CDN ranges | Existing | Existing resources, no added cost |
| nginx on the host | The site file is added to the existing nginx | No added cost |
| CDN, TLS and DNS | Free plan; an origin certificate instead of a paid or renewing one | Free |
| Container images | GHCR, private packages (the repository is public) | Free |
| Image builds | GitHub-hosted arm64 runner, public repository | Free |
| Deploy runner | A second service on the existing instance, same operating system | No added cost |
| Object storage | Not used. User files stay on host disk | None |
| Load balancer, paid monitoring | Not used. Health checks are Compose healthchecks, the deploy check and the log | None |
| Outbound traffic | Results are served by our origin through the CDN. Oracle documents a free monthly outbound allowance for the tenancy (check the current figure in the OCI price list); the CDN's free plan caches nothing of the private results, so every download is origin traffic | Within the free allowance at launch volume; measure it |

## Related issues

- #900 operations runbook (this page is its deploy and rollback part; [docs/operations/](operations/README.md) has the backup, restore, incident and alert pages).
- #564 configuration checked at start-up (the required secrets above).
- #665 retention policy and delete on delivery (policy entry 125, and the retention keys of the env secret).
- #691 atomic free-caller concurrency across instances (implemented via Redis sorted-set leases in policy entry 315).
