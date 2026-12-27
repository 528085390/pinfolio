# Deployment

English overview · [Canonical guide in Chinese](deploy.zh.md) · [Documentation index](README.md)

Choose [Compose](../docker-compose.yml) or a bare-metal build. Use a dedicated data directory, finish setup privately and put remote access behind a trusted TLS proxy. Check the [runtime settings](deploy.zh.md#运行参数) before starting.

The templates in `deploy/pg17/` track the current release. The [PG17 example](../deploy/pg17/compose.pg17.example.yml) uses the root package version for the custom image `pinfolio:0.6.4-ssh`. Build it locally or load it on the host first. See the [release checklist](release.md#版本与镜像).

The root Compose file uses the public GHCR image (`PINBOARD_TAG`, default `latest`). Verify the deployed version and commit in **Settings → System status**.

After the first PostgreSQL backup and after upgrades, run the [PG17 restore drill](backup-restore.md#pg17-restore-drill) on a separate local host using a read-only archive copy. Keep the exit code and JSON report with the backup record.

## Probe destinations

Both storage engines default to public addresses. Before upgrading, replace redirecting URLs with final endpoints and check local DNS availability, including for SOCKS5h. For a private service or proxy, inject `PINFOLIO_PROBE_ALLOWLIST=worker.internal=10.20.0.6,10.20.0.5` into the application process and restart or recreate the application container. Use only the exact names and addresses needed. A bare IP permits literal targets only. Entries apply to every port. See [deployment and removal](deploy.zh.md#探针目标白名单).

[Notification Webhooks](api.md) connect directly and share this allowlist. SMTP requires public IPv4 and implicit TLS on port 465 even when private probes are allowed.

Tunnel checks, HTTP recipe steps and HTTP host metrics collection always connect directly, independently of monitor proxy settings. They enforce the same destination restrictions, pin validated DNS results and never follow redirects. Explicitly allow private metrics sources. Control system SSH collection, operator commands, remote database connections and S3 endpoints separately.
