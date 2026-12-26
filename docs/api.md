# HTTP API

English overview · [Canonical guide in Chinese](api.zh.md) · [Documentation index](README.md)

Use an authenticated client for private resources. Account management can also require a browser session. Public exceptions include `GET /api/health`, `GET /api/ready` (read-only PG17 readiness probe returning `200` when ready or `503` when draining/unavailable/pending migrations), `GET /api/auth/state`, `POST /api/auth/setup`, `POST /api/auth/login`, and `/api/push/*`. See the method and path tables for exceptions, file transfers and status codes. [Client modules](../web/lib/api.ts) show how the UI calls the API.

Authenticated `GET /api/services/impact?kind=host&id=node-a` accepts host, service, monitor or asset. Invalid kinds, blank IDs and noncanonical monitor or asset IDs return 400. Numeric IDs must be positive safe decimal integers without leading zeros. Missing targets return 200 with a null target and a target_not_found warning. The response includes the cache read time, summary, deployments, replica signals, linked assets and ledger diagnostics. A missing or empty ledger yields services_file_missing, unreadable or malformed JSON yields services_file_invalid, and unresolved entries yield ledger_incomplete. Empty results with warnings are inconclusive. See the [field definitions](api.zh.md#服务影响查询).

Authenticated `GET /api/services/export` exports the services ledger as JSON, and `POST /api/services/import` accepts a JSON ledger (optional `expectedVersion` query parameter) and returns `{ payload, diagnostics }`. Mutating `/api/services/*` endpoints also accept an optional `expectedVersion` (body or query parameter) for optimistic concurrency control (returning 409 on conflict).
