# Deployment

English overview · [Canonical guide in Chinese](deploy.zh.md) · [Documentation index](README.md)

Choose [Compose](../docker-compose.yml) or a bare-metal build. Use a dedicated data directory, finish setup privately and put remote access behind a trusted TLS proxy. Check the [runtime settings](deploy.zh.md#运行参数) before starting.

The templates in `deploy/pg17/` track the current release. The [PG17 example](../deploy/pg17/compose.pg17.example.yml) uses the root package version for the custom image `pinfolio:0.12.0-ssh`. Build it locally or load it on the host first. See the [release checklist](release.md#版本与镜像).

The root Compose file uses the public GHCR image (`PINBOARD_TAG`, default `latest`). Verify the deployed version and commit in **Settings → System status**.

After the first PostgreSQL backup and after upgrades, run the [PG17 restore drill](backup-restore.md#pg17-restore-drill) on a separate local host using a read-only archive copy. Keep the exit code and JSON report with the backup record.

## Daily host checks

Run the [read-only check](../tools/os-healthcheck.sh) on the Linux Docker host with Bash, GNU coreutils and findutils, awk, local Docker access and backup read access. Verify the Docker context, data mount and completed backup directory first. Run `bash tools/os-healthcheck.sh` for text or add `--json` for an overall `ok` and individual `checks`. Exit codes are 0 for success, 1 for failed or unavailable checks and 2 for invalid arguments or limits.

The script checks root and data disk usage, health and restarts of pinfolio, pinfolio-pg and pinfolio-demo, PG readiness, cumulative WAL archive failures, latest matching backup time, Docker image and build cache sizes. Set `PG_CONTAINER=pinfolio-pg17` for the repository template. See [all limits and paths](deploy.zh.md#每日宿主巡检).

By default, the check looks for application backups under `BACKUP_DIR=/mnt/data/pinfolio/backups` with `BACKUP_GLOB='pinfolio-*.tar.gz'`. To check only physical archives from the [PG17 template](../deploy/pg17/basebackup.sh), set `BACKUP_DIR=/mnt/data/pinfolio-pg/basebackups` and `BACKUP_GLOB='pg-base-*.tar.gz'`. Adjust the directory to match your host. The scan follows a symlink at the directory root and skips nested symlinks. Missing or unreadable backups report the active pattern. File age alone cannot verify recovery.

After a manual check, place the script in a trusted directory and use the operator's crontab. This example runs daily at 06:15 host time and prints failures only. Set the actual backup directory and schedule after backup completion.

```cron
PATH=/usr/local/bin:/usr/bin:/bin
BACKUP_DIR=/mnt/data/pinfolio/backups
15 6 * * * report=$(/bin/bash /opt/pinfolio/bin/os-healthcheck.sh 2>&1) || { rc=$?; echo "$report"; exit "$rc"; }
```

With local mail delivery configured, add a `MAILTO` line above the job. Alternatively, let your monitoring system run the script with `--json` and alert on nonzero exit.

## Probe destinations

Both storage engines default to public addresses. Before upgrading, replace redirecting URLs with final endpoints and check local DNS availability, including for SOCKS5h. For a private service or proxy, inject `PINFOLIO_PROBE_ALLOWLIST=worker.internal=10.20.0.6,10.20.0.5` into the application process and restart or recreate the application container. Use only the exact names and addresses needed. A bare IP permits literal targets only. Entries apply to every port. See [deployment and removal](deploy.zh.md#探针目标白名单).

[Notification Webhooks](api.md) connect directly and share this allowlist. SMTP requires public IPv4 and implicit TLS on port 465 even when private probes are allowed.

Tunnel checks, HTTP recipe steps and HTTP host metrics collection always connect directly, independently of monitor proxy settings. They enforce the same destination restrictions, pin validated DNS results and never follow redirects. Explicitly allow private metrics sources. Control system SSH collection, operator commands, remote database connections and S3 endpoints separately.
