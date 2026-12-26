# Feature overview

English overview · [Canonical guide in Chinese](features.zh.md) · [Documentation index](README.md)

Notes and assets share tags. Native monitoring, host metrics and the deployment catalog have distinct data sources. Mail uses read-only IMAP with a local cache. See the [code map](code-map.md) to trace each page.

Open **View impact** in deployment details, host actions or a service, asset or monitor drawer. Review affected deployments, single-replica risks, unknown states and ledger diagnostics. Select a linked record to inspect it or press Escape to return. Queries read cached signals only. Other healthy replicas do not imply automatic failover.

**Settings → System status** displays version (`0.6.0`), commit, database engine (`postgresql` / `sqlite`), schema version, connection pool health, latest backup summary, active alerts and registered background jobs (read-only). Root and per-page `ErrorBoundary` components isolate rendering failures and offer safe reload recovery when stale frontend chunks are detected after an upgrade.
