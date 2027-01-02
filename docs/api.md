# HTTP API

English overview · [Canonical guide in Chinese](api.zh.md) · [Documentation index](README.md)

Authenticated [backup status](api.zh.md#备份) at `GET /api/backup` includes `backend`, `capabilities.remote`, `schedule`, `retention`, the latest local outcome (`local.state`) and separate `local.lastSuccess` and `local.lastFailure` records. A directory read error sets `local.listError` and a null count. Match a failed run's `runKey` to the event's `resourceId`. Refresh status after `POST /api/backup/run`, including on failure. A disabled local target returns 409. PostgreSQL returns 501 for remote operations.

The [project API](api.zh.md#项目空间与协作面板) provides an owner-only, paginated candidate search. Confirm a link separately. Agent permissions are unchanged.

Use an authenticated client for private resources. Account management can also require a browser session. Public exceptions include `GET /api/health`, `GET /api/ready` (read-only PG17 readiness probe returning `200` when ready or `503` when draining/unavailable/pending migrations), `GET /api/auth/state`, `POST /api/auth/setup`, `POST /api/auth/login`, and `/api/push/*`. See the method and path tables for exceptions, file transfers and status codes. [Client modules](../web/lib/api.ts) show how the UI calls the API.

Authenticated `GET /api/services/impact?kind=host&id=node-a` accepts host, service, monitor or asset. Invalid kinds, blank IDs and noncanonical monitor or asset IDs return 400. Numeric IDs must be positive safe decimal integers without leading zeros. Missing targets return 200 with a null target and a target_not_found warning. The response includes the cache read time, summary, deployments, replica signals, linked assets and ledger diagnostics. A missing or empty ledger yields services_file_missing, unreadable or malformed JSON yields services_file_invalid, and unresolved entries yield ledger_incomplete. Empty results with warnings are inconclusive. See the [field definitions](api.zh.md#服务影响查询).

Authenticated `GET /api/services/export` exports the services ledger as JSON, and `POST /api/services/import` accepts a JSON ledger (optional `expectedVersion` query parameter) and returns `{ payload, diagnostics }`. Mutating `/api/services/*` endpoints also accept an optional `expectedVersion` (body or query parameter) for optimistic concurrency control (returning 409 on conflict).

Authenticated `GET /api/system/status` returns build identity (`version`, `commit`, `schemaVersion`, `database`, `buildTime`, `nodeVersion`, `uptimeSec`), `instanceId`, connection pool stats (`totalCount`, `idleCount`, `waitingCount` on PostgreSQL or `null` on SQLite), latest backup summary, and active alerts (e.g. `job.consecutive_failures`, `backup.stale`). Authenticated `GET /api/system/jobs` returns the merged live scheduler snapshots and persisted `background_jobs` records with sanitized errors. Both endpoints are strictly read-only and never expose secrets.

Authenticated clients can create HTTP, TCP port and Push monitors with `POST /api/monitors`. Use `POST /api/monitors/preview` for active probes without recording history. Duplicate names return 409, including concurrent creates. The eight-second preview limit includes queue time. HTTP previews and scheduled probes stop at the first response and treat 3xx as a failure. A [destination policy](deploy.md#probe-destinations) denial reports `blocked` in the outbound result. After ten previews in a rolling minute, the process returns 429 with `Retry-After` in seconds. Manage missing reports with `PUT /api/monitors/:id/watch` and rotate credentials with `POST /api/monitors/:id/rotate-token`. Copy the one-time `pushToken` on creation or `token` on rotation. A missing report counts once in `summary.down` even if the last heartbeat was UP. The original heartbeat status stays intact. `pushWatch.notifiedAt` records the first scan that flagged the current gap for the dashboard banner. Delivery status is tracked separately. See the [API tables](api.zh.md) for limits and watch fields.

Authenticated clients can page through `GET /api/incidents?state=open` using the exclusive descending ID cursor in `nextCursor`. Fetch `GET /api/incidents/:id` for the timeline and linked note. Send only `{"content":"review summary"}` to `POST /api/incidents/:id/note`. Confirmation returns the existing `noteId` on retry. Saved text uses NFKC normalization and strips invisible characters. Omit heartbeat text and excerpts, bare domains, URLs and credentials. Ordinary comparisons such as load < 20% are allowed. See the [incident contract](api.zh.md#故障记录与复盘).

`POST /api/search/query` requires a non-demo owner session and rejects Bearer credentials. It takes JSON such as `{"q":"Tokyo","scopes":["services","mail"]}` and returns `groups` with `scope`, `items` and `nextCursor`. Omit scopes to search notes, assets, services, monitoring, tasks, inbox and projects. The scopes `tasks`, `inbox` and `projects` search titles or names and descriptions or content. They return text matches by descending ID, with status or archive state and a task’s project ID and name when linked. Mail is opt-in and limited to synced headers and snippets from enabled accounts. Each group defaults to five items (maximum 50). To continue, send the same query, one scope and its previous non-null `nextCursor` as `cursor`. See the [field and validation rules](api.zh.md#跨模块分组搜索). The existing `GET /api/search?q=...` contract is unchanged.

Search for `123` or `#123` to see matching resource IDs first (`exactId: true`), followed by literal text matches without duplicates. Use a non-mail kind such as `note:123`, `task:123` or `project:123` for an exact lookup within the selected scopes. Exact hits count toward the group limit. Mail uses text matching only.

Authenticated clients manage instance-wide channels under `/api/notifications`. POST an empty JSON object to `/:id/test` to enqueue a test and page through `/deliveries` for its outcome. Responses omit destinations and credentials. Webhooks use direct POST without redirects. Private destinations require an explicit `PINFOLIO_PROBE_ALLOWLIST` entry. SMTP uses public IPv4 and implicit TLS on port 465. See the [channel contract](api.zh.md#通知渠道).

## Note Scope (Issue #39)

Notes add a reversible display dimension `scope` (`normal` | `project_only`, SQLite `v27` / PG `0017_note_scope`) completely separate from `archived` and Agent ACL:

- `GET /api/notes` accepts optional `scope` (`normal`, `project_only`, `all`). Unarchived lists default to `scope=normal`; `archived=1` and `archived=all` default to `scope=all`. Note responses include `scope` and read-only `projects` refs.
- `PATCH /api/notes/:id` accepts `scope` with optional `version` optimistic locking (409 on conflict). Moving to `project_only` requires an unarchived note linked to at least one active (unarchived) project (`400 no_active_project` / `note_archived`). Restoring to `normal` is always allowed.
- `POST /api/notes/scope-batch` accepts `{ scope, items: [{ id, version? }] }` (1–100 unique IDs, owner-only) and returns per-item results and summary counts without hiding partial failures.
- `GET /api/stats` adds `notesNormal`, `notesProjectOnly` and `notesProjectOnlyOrphan` while preserving existing fields. `GET /api/export` exports all notes (`archived=all&scope=all`).
- `POST /api/search/query` and legacy `GET /api/search` continue to search all unarchived notes (including `project_only`) and return `noteScope` and `projects` on note hits.
- Saved views (`filterSchemaVersion = 1`) accept optional `note.scope` (`normal` | `project_only` | `all`); existing views omitting `scope` continue to match all scopes.
- `GET /api/projects/:id` (owner-only) distinguishes archived notes (`status: "unavailable"`, `meta.reason: "archived"`, title kept for read-only preview) from deleted notes (`meta.reason: "deleted"`). Unlinking the last active project or archiving a project returns optional warnings (`noteScopeWarning` / `orphanedProjectOnlyNotes`) without silently deleting or auto-mutating notes.
- Agent ACL is unchanged: `project_only` never grants visibility or write access, and Agents cannot call `/api/notes/scope-batch` or modify `scope`.

## Agent API

See [Agent access](agent.md) for scopes, management and examples. Send `Authorization: Bearer pfa_…` under `/api/agent`. GET /capabilities returns scopes and noteIds. Supply up to 200 existing unarchived IDs when issuing a token. By default only the agent's own creations are visible. Explicit `"noteIds":"*"` enables all unarchived notes. Use GET /notes or POST /search for authorized notes, GET /notes/:id for one note and its attachment metadata, GET /assets/expiring, GET /monitors/status and GET /services for summaries. Send optional q (up to 200 characters), cursor and limit (1–50, default 20) in JSON for search or query parameters for GET. Pages contain items in descending ID order and nextCursor, null at the end. Expiry covers today through days ahead in Shanghai, inclusive (1–3650, default 30).

Use GET /attachments/:id?noteId=7 with notes:read for binary downloads including Range. The note must be authorized and currently linked to that file. With both notes:read and notes:write, stage a nonempty binary body up to 8 MiB via POST /attachments?name=report.pdf with X-Pinfolio-Upload: 1 and Idempotency-Key. Supply no noteId. Use the returned url in Markdown. After a lost response send GET /operation with the original Idempotency-Key header to check for a committed receipt. Unconfirmed means the outcome is unknown.

Both note scopes are required to POST /notes with content or PATCH /notes/:id with content and version. Require an Idempotency-Key matching `[A-Za-z0-9._:-]{1,128}`. Trimmed content must have 1–16000 characters. Keep existing attachments and add up to 32 unlinked files staged by this identity per write. Archived, oversized and masked notes cannot be replaced. The first success returns id, version and ISO updatedAt (201 create, 200 update). Repeating the same request and key under the same identity returns that receipt. Changed input under the same key or a stale version returns 409. Legacy note PATCH accepts an optional version.

JSON bodies are limited to 128 KiB. Responses are non-cacheable with X-Request-Id. Errors contain code, message, requestId and a compatible error string. Status codes include 400 for invalid input, 401 for invalid or inactive credentials, 403 for denial, 404 for unavailable resources, 409 for conflicts, 413 for size, 415 for media type and 500 for internal failure.

## Inbox

Use an owner session for `GET /api/inbox`, `GET /api/inbox/:id`, `POST /api/inbox`, `PATCH /api/inbox/:id` and `POST /api/inbox/:id/convert`. Send content or sourceUrl and optional title, sourceType, tags and priority. Capture returns HTTP 201 with id, version, updatedAt and deduplicated. Only the owner can explicitly save a linked copy with allowDuplicate and optional originItemId. Send version to edit classification, dismiss or restore. Convert a pending item with version and optional content and tags. Set targetKind to task to create a task instead of the default note. Owners may optionally pass `projects` (`[{id,version}]`) to atomically link the converted record in the same transaction (Issue #47): notes support multiple active projects without duplicating content plus optional `scope` (`normal` default or `project_only`, requiring at least one active project); tasks accept optional `title`, `priority` and at most one active project (`single_project_only`). Task conversion also supports atomic initial dispatch and scheduling in the same transaction (Issue #53): optional `assigneeKind` (`owner` default or `agent`), `assigneeId`, mutually exclusive `dueDate` (`YYYY-MM-DD`) or `dueAt` (ISO instant), `queueEnabled` (default `false`; requires `assigneeKind: 'agent'`), `queuePolicy` (`manual_only` / `safe_readonly` / `idempotent`), `queueMaxAttempts` (1–20), `queueLeaseTtlS` (30–86400) and `queueAutoRetry` (forbidden with `manual_only`). None of these dispatch fields are allowed on note conversion. Agent assignees are locked and validated inside the transaction (`404 assignee_unavailable` when missing, `409 assignee_unavailable` when revoked or expired, `403 assignee_forbidden` without `tasks:read`, `403 assignee_queue_forbidden` when `queueEnabled: true` without `tasks:write` and `queue:claim`). Projects are locked in ascending ID order and verified for existence (`404 project_unavailable`), active status (`409 project_archived`) and version (`409 project_conflict`) without silently falling back to an unlinked record. Owner `GET /api/inbox/:id` adds live `targetProjects`, note `targetScope`, and task `targetTask` (`{id,status,assigneeKind,assigneeId,assigneeName,queueEnabled,queueState,dueDate,dueAt}`) for converted items (never exposed on Agent endpoints). HTTP 200 includes taskId or noteId plus `projectIds`, `scope`, and task dispatch echo fields (`assigneeKind`, `assigneeId`, `assigneeName`, `queueEnabled`, `queueState`) when supplied. Replay the original Idempotency-Key and payload after response loss; if a linked project was later removed, replay returns `409 target_unlinked` with `resourceId` instead of creating a duplicate. Stale writes return 409.

Agents use GET /api/agent/inbox and GET /api/agent/inbox/:id with inbox:read. POST /api/agent/inbox requires both inbox scopes and Idempotency-Key. GET /api/agent/operation checks the original operation's scopes. Each Agent sees only its own captures, without target references. Filter by status (pending by default, converted, dismissed or all), q, tag and sourceType. Owners may filter space. Results use items and nextCursor, ordered by capture time and ID descending, default 20 and maximum 50. See the [field reference](api.zh.md#信息收件箱).

Owner-only Smart Inbox extensions (Issue #28, SQLite v22 / PG 0012, following `0011_relations` / v21):

- Attachments (`staging`/`committed`) and upload intents (Issue #32, SQLite v26 / PG 0016): `GET/POST /api/inbox/:id/attachments` (`GET` also returns `uploadIntents`), `POST /api/inbox/:id/attachments/upload` (`x-pinfolio-upload: 1`, optional `intentKey`), `POST /api/inbox/:id/upload-intents`, `POST /api/inbox/:id/upload-intents/:key/cancel`, `POST /api/inbox/:id/upload-intents/cancel-all`, `POST /api/inbox/:id/attachments/recover-upload` (`confirm=1`, `targetNoteId`), `GET/DELETE /api/inbox/:id/attachments/:attachmentId`. Owner `POST /api/inbox` accepts optional `uploadIntents` inserted atomically in the capture transaction. Any `pending` upload intent blocks conversion (`note`/`task`) and dismissal with `409 uploads_pending` across clients; stale `pending` intents untouched for more than 30 minutes (and not actively streaming in this process) are safely expired to `failed` (`upload_intent_expired`) on startup recovery or `GET /api/inbox/:id/attachments`. Late uploads to already-converted items return `409 item_converted` and can be explicitly recovered to the matching converted note with idempotent `intentKey` replay (re-checking that the target note still exists). Magic-byte allowlist: PNG, JPEG, WebP, TXT, MD and PDF (25 MiB cap per inbox attachment). Staging attachments are protected from the 7-day orphan sweeper; converting to `note` atomically binds them into `note_attachments`, preserves the source URL and flips state to `committed`. Converting to `task` never binds unarchived staging files as deliverables.
- Same-space duplicate hints: `GET /api/inbox/:id/duplicates` checks exact fingerprint, attachment `sha256` and text similarity strictly inside the item's `space_key`.
- Enrichment (`not_requested`/`queued`/`running`/`succeeded`/`failed`/`cancelled`/`stale`): `POST /api/inbox/:id/enrichment`, `POST /api/inbox/enrichment/batch` (hard cap 24), `GET /api/inbox/:id/enrichment`, `GET /api/inbox/:id/enrichment/jobs/:jobId`, `POST /api/inbox/:id/enrichment/:jobId/cancel`, `POST /api/inbox/:id/enrichment/:jobId/retry`, and `POST /api/inbox/:id/enrichment/:jobId/apply` (`version`, optional `jobVersion`, `selectedFields`, `editedValues`). Defaults to local rule-based suggestions (`mode: "rules"`) with no network calls or online LLM required. Editing input or attachments marks prior enrichments `stale` and applying stale versions returns 409 without overwriting owner edits.
- Optional URL extraction `POST /api/inbox/:id/extract-url` is disabled by default (`403`) and requires `INBOX_URL_EXTRACT=1`; when enabled it enforces HTTP(S), zero cookies and per-hop SSRF/private/metadata IP blocking via `withProbeResponse`.
- Linked follow-up tasks (Issue #34): `GET /api/inbox/:id/linked-tasks?cursor=&limit=` (owner-only, default 10, max 50) reads actual tasks where `source_kind='note'` and `source_id=targetId`, returning `{items, total, nextCursor, defaultTaskId}`. The UI creates the default follow-up task with the deterministic `Idempotency-Key` `inbox-{itemId}-note-{noteId}-followup` and locale-independent payload so reloads, double-clicks and lost-response retries never duplicate it, while keeping an explicit "New separate linked task" form with editable title and description. Existing multiple linked tasks are displayed faithfully without merging or deleting.
- Restricted Agent tokens receive `403` on all attachment, upload-intent, recovery, duplicate, enrichment, apply, convert and linked-task endpoints.

## Tasks

Owner sessions use GET and POST /api/tasks and GET and PATCH /api/tasks/:id. The Agent equivalents live under /api/agent/tasks. Filter by view (all, today, overdue, in_review, done), status, assignee (owner or Agent ID), priority (high, normal, low), q, cursor and limit. The trimmed q matches a literal substring in title or description, ignoring ASCII case and treating %, _ and ! literally (maximum 200 UTF-16 code units). Both engines apply authorization and all filters before counting and paging. Pages contain items, nextCursor and the full matching total, default 20 and maximum 50 items. Only owner lists include projectId and projectName for linked tasks. Today, overdue and `status=todo` under the default all view sort by priority (high first), earliest deadline (dates at the last millisecond of the Shanghai day, undated last within priority), then descending ID. Project view=next uses the same queue ordering. Other lists use descending ID. Pass nextCursor unchanged with the same filters. Restart from page one for old numeric queue cursors. Create with title, optional description, priority (low, normal, high), dueDate (Shanghai calendar day) or dueAt (offset or Z, normalized to UTC). Only the owner sets assigneeKind and assigneeId. A note source requires sourceKind note and a readable sourceId.

Owner-only GET /api/tasks/candidates accepts kind=task or kind=note, optional literal q, status and cursor. Each page returns up to 20 items (id, title and status) and nextCursor. Task titles use task statuses. Supply taskId to restrict prerequisites to the same project and exclude the task itself and existing edges. Without taskId only ungrouped tasks qualify. Notes match unarchived content with active or done status. Owner creation accepts dependsOnTaskId and commits the task and edge atomically.

POST /api/tasks/:id/submit or /api/agent/tasks/:id/submit requires version and a nonblank summary or readable saved resultNoteId. Agent PATCH only starts work with status doing. Only an owner can POST /api/tasks/:id/approve, /reject, /cancel or /reopen. Include version and a reason for rejection or reopening. POST /api/tasks/:id/dependencies with dependsOnTaskId or DELETE /api/tasks/:id/dependencies/:depId. Any unfinished prerequisite blocks starting, submitting and completing. Task details include dependencies, dependents, activities and an unavailable placeholder for missing results.

Machine writes require Idempotency-Key. Owners must supply a key when creating a task inside a project. Other owner writes can opt in. Reuse the same identity, key and payload for replay. A stale version, dependency cycle or state conflict returns 409. See [task grants](agent.md#task-grants-and-delivery).

## Projects and collaboration

### Project workspace (#40)

Owner sessions can request `GET /api/projects/:id?materials=1`. Pass `nextCursor` as `cursor` until null. Both `links` and `grouped` cover up to 20 non-task links in descending link ID order. The six `counts` include all links, even unavailable sources. `taskProgress` counts all tasks by `project_id`. Its `blocked` count overlaps the five statuses. The separate `taskExecution` counts cover `recovery`, `running`, `queued`, `manual` and `awaiting_review` across the project. They exclude idle to-dos and closed tasks. `updatedAt` includes task updates. PATCH with the project `version` sets `phase` (up to 80 characters, empty by default). Standard detail and Agent projections are unchanged.

Send an `Idempotency-Key` for both creation paths. Notes accept `{content,pinned?,version}` and use normal scope and the existing Markdown attachment binding. For `POST /api/tasks`, add `projectId` and `projectVersion` to the standard task input. The task receipt is unchanged. An absent or archived project returns 404. A stale version or key reused with different input returns 409. Creation, membership and receipt commit together. After a lost response, retry the same payload with the original identity and key. After unlinking, replay returns 409 with the original `resourceId` and leaves it unlinked. Batch selection sends a links request for each confirmed item. Existing links return `created:false`.

Owner `GET /api/tasks` supports positive `projectId` and `blocked=true`. Counts and pages share the intersection with status, execution stage (`execution=running|recovery|queued|manual`), priority, assignee, text and due filters. Project queries also accept `view=undated` or `view=next` (open tasks ordered by priority, deadline and ID). Blocked rows include the first unfinished prerequisite title in `blocker`. Saved task views reuse version 1 `projectId` and accept optional boolean `blocked` (true restricts results to blocked tasks). Existing filters retain their shape and `sv1` still binds the entire filter, sort and matching set. Agent task requests cannot use the new fields.

Owner `GET /api/tasks` also supports read-only `execution` (`running`, `recovery`, `queued`, `manual`) to separate real execution stage from business `status` (`todo`/`doing`) without mutating task or queue state:
- `running`: open tasks with an active `queue_attempts` row (`leased`/`running`) whose `lease_until` is still in the future and whose derived work stage is active (`claimed`, `running`, `waiting_user`, or `delivering` within the grace window).
- `recovery`: open tasks with `queue_state` in `unknown`/`failed`, orphan `leased`/`running` without an active attempt, expired active lease (`lease_until <= now` even before the expiry sweeper runs), or active trace in `delivery_blocked`/`delivered_unconfirmed`/`unknown`/`failed`/`cancelled`.
- `queued`: open tasks with `queue_state='queued'` and no active attempt.
- `manual`: tasks with `status='doing'`, `queue_state` in `idle`/`submitted`, and no active attempt.
Task list/detail responses include additive read-only `executionState` (`running`, `recovery`, `queued`, `manual`, `awaiting_review`, `todo`, `closed`) and `executionStage`. Owner responses also include redacted `executionHint` (`leaseUntil`, `attemptState`, `failureCode`, `deliveryStage`, `deliveryError`, `lastWorkStatus`) only when an active attempt or recovery task has attempt or trace metadata (omitted when none exists). `failureCode` is included only if it passes `workErrorCode` validation (otherwise `null`); `leaseProof`, hashes, and opaque worker IDs are never returned. Agent task requests reject `execution` with 400.

### Routes

Paths are relative to `/api`. Owners require a same-origin session cookie. Agents are restricted to explicit grants with zero-leakage filtering.

| Method | Path | Behavior |
|---|---|---|
| GET/POST | `/projects` | List projects (`archived=true` for archived) or create a project |
| GET/PATCH | `/projects/:id` | Detail grouped by 6 kinds (`?q=` search) or update with `version` |
| POST | `/projects/:id/archive`, `/restore` | Archive or restore with `version`; tasks and notes remain accessible |
| POST | `/projects/:id/notes` | Atomically create and link a note as owner. Returns 201 with `{id,projectId}` |
| POST | `/projects/:id/links` | Explicitly link `{kind,id}`; validates existence and task cross-project dependency invariants (409) |
| DELETE | `/projects/:id/links/:linkId` | Unlink without deleting the source record; succeeds when no cross-project dependencies remain (or peer tasks are also unlinked), returns 409 if unlinking would break the same-project dependency invariant |
| GET | `/projects/:id/suggestions` | Read-only tag suggestions (`?tag=`); requires explicit confirmation to link |
| POST | `/tasks/:id/notes` | Append a plain-text progress note with `version` (no attachments); terminal tasks (`done`/`cancelled`) return 409 |
| POST | `/tasks/:id/notes/:noteId/undo` | Compensate-undo the latest unmodified note with `version`, preserving history; terminal tasks, stale versions, or subsequent edits return 409 |
| GET | `/collab/overview` | Collaboration overview: `agents`, `reviewQueue`, `receipts`, and `openProposalCount` |
| GET | `/collab/activities`, `/collab/audit` | Separated progress history and redacted security audit streams |
| GET | `/collab/proposals` | List structured proposals (advisory only, never executes commands) |
| POST | `/collab/proposals/:id/acknowledge`, `/dismiss` | Resolve a proposal with `version` |
| GET | `/agent/projects`, `/agent/projects/:id` | Scoped `projects:read` views with live permission filtering across counts, links and search |
| POST | `/agent/tasks/:id/notes`, `/agent/tasks/:id/notes/:noteId/undo` | Agent progress notes and compensating undo |
| POST | `/agent/proposals` | Submit a structured advisory proposal |

## Events (P2.1 / P2.2)

Paths are relative to `/api`. Owners require a same-origin session cookie. Agents require `events:read` (and `events:ack` for ACK) plus live visibility on the underlying resource (`monitors:read` for `monitor` events; `tasks:read` + `taskRange` for `task` events).

| Method | Path | Behavior |
|---|---|---|
| GET | `/events/sources` | List all 5 event sources (`monitor`, `task`, `backup`, `asset`, `host` all supported; `host` triggers only from explicit enabled rules) |
| GET | `/events` | Owner browse ordered by `publish_seq DESC` (`source`, `type`, `severity`, `handlingStatus`, `recovery`, `from`, `to`, `cursor`, `limit`). Queue failures and expirations support `recovery=pending` or `recovery=recovered_unconfirmed` before pagination. |
| GET | `/events/:id` | Immutable event fact, owner handling state/version, source ref, and `linkedTasks`. Task events include the same read-only `sourceTask` as the list and up to 20 `laterEvents` for a visible task. |
| POST | `/events/:id/handling` | Optimistic-locked handling transition (`version`, `status`: `new`/`acknowledged`/`resolved`, `reason` required when reverting) |
| POST | `/events/:id/convert-to-task` | Idempotently create a linked task (`dedup_key = event:{id}:create_task:owner`) |
| GET/POST | `/agent/events`, `/agent/events/:id`, `/agent/events/:id/tasks` | Filtered Agent views and idempotent event-to-task conversion (`events:read` + `tasks:write`) |
| GET/POST/PATCH/DELETE | `/agent/subscriptions`, `/agent/subscriptions/:id` | Independent Agent subscription cursors (filter updates bump `filter_version`) |
| POST | `/agent/subscriptions/:id/reset` | Require `startMode` (`now`, `earliest`, or `from_seq`). Omission returns 400. Only `from_seq` requires and accepts a nonnegative integer `fromSeq`. Reset may skip or duplicate events |
| GET | `/agent/subscriptions/:id/events` | Incremental pull ordered by `publish_seq ASC`; returns `409 CURSOR_REBUILD_REQUIRED` with `earliestSeq`, `latestSeq`, `reason` on filter/authz/retention drift |
| POST | `/agent/subscriptions/:id/ack` | Idempotent `acked_seq` advance (`seq <= delivered_seq`, never mutates owner handling or incidents) |
| GET/POST/PATCH/DELETE | `/events/host-alert-rules`, `/events/host-alert-rules/:id` | Owner-only host metric alert rules (`cpu_pct`/`mem_pct`/`disk_pct`, `recoverThreshold <= threshold`, consecutive samples); Agents receive `403` |
| GET/POST/PATCH/DELETE | `/events/webhooks`, `/events/webhooks/:id` | Owner-only optional `event.v1` webhooks (disabled by default, HTTPS-only, minimal payload, `includeResourceRef` opt-in); disabling cancels `pending` deliveries while leaving `in_flight` visible |
| POST | `/events/webhooks/:id/rotate-secret`, `/preview`, `/test` | Rotate HMAC-SHA256 signing secret (24h default dual-sign grace), preview minimal `event.v1` payload/headers, or send signed synthetic test without writing `domain_events` |
| GET | `/events/webhook-deliveries` | Paginated delivery log (`subscriptionId`, `eventId`, `status`, `cursor`, `limit`) |
| POST | `/events/webhook-deliveries/:id/replay` | Owner-only manual replay reusing original `eventId` and stable `delivery_key` derivation (`409` if subscription disabled) |

## Automation rules (Issue #29, SQLite v23 / PG 0013)

All endpoints under `/api/automation-rules` require an owner same-origin, non-demo session cookie; Bearer tokens and restricted Agents receive `403`/`401`.

| Method | Path | Behavior |
|---|---|---|
| GET | `/automation-rules` | List rules with `enabled`, `version`, `lastRun`, `lastError`, last 3 runs, `timeZone`, and `workerEnabled` |
| GET | `/automation-rules/options` | Safe read-only picker metadata (monitors, assets, channel `id/kind/enabled/events` without targets/secrets, recent 30 events, `timeZone`, `workerEnabled`) |
| POST | `/automation-rules` | Create disabled draft (`enabled: false`, `version: 1`); optional `Idempotency-Key` |
| GET | `/automation-rules/:id` | Get single rule |
| PATCH | `/automation-rules/:id` | Optimistic-locked edit with `version` (`409` on conflict); increments version without replaying past events |
| POST | `/automation-rules/:id/enable` | Enable with `version`; sets `start_seq` and `cursor_seq` to current committed `last_seq` |
| POST | `/automation-rules/:id/disable` | Pause with `version`; atomically blocks new plans and pending claims while in-flight work finishes visibly |
| POST | `/automation-rules/:id/preview` | Read-only dry run (`{eventId}` or `{fixture: true}`); writes no task, event, or receipt |
| POST | `/automation-rules/:id/replay` | Bounded historical replay (max 20 `eventIds`): `confirm: false` previews; `confirm: true` validates `version`, plans `replay: true` runs deduplicated by `UNIQUE(rule_id, event_id)` without moving `cursor_seq` |
| GET | `/automation-rules/:id/runs` | Paginated runs and action runs (`status`, `cursor`, `limit <= 50`) with frozen snapshot version, receipts, attempts, `retryAt`, and history |
| POST | `/automation-rules/:id/runs/:runId/retry` | Retry `failed` actions (requires enabled rule; keeps frozen snapshot and original `operationKey`) |
| POST | `/automation-rules/:id/runs/:runId/cancel` | Cancel only unstarted `pending`/`retrying` actions (`409` if none cancellable) |

Actions are allowlisted to `task` (fixed placeholders `{type}`, `{resourceId}`, `{summary}`, `{eventId}`, reusing the manual owner event-to-task `dedup_key`), `suggest` (records advisory receipt without mutating owner handling), and `notify` (monitor triggers only, off by default, reuses `notification_deliveries` and `UNIQUE(channel_id, dedup)` without exposing channel targets or credentials). Setting `AUTOMATION_WORKER=0` skips registering `automation_rules_worker`.

## Links and backlinks

Paths are relative to `/api`. Owner operations require a same-origin, non-demo session cookie. Invalid input returns 400, inaccessible or missing resources 404 and conflicts 409.

| Method | Path | Contract |
| --- | --- | --- |
| GET | `/relations` | Required kind and id, optional direction (both by default, in or out), limit (20 by default, max 50), cursor |
| GET | `/relations/candidates` | Required kind, optional literal q (name, ID or text, max 200 characters) and cursor. Pages of 20 include archived resources and assigned tasks. Service candidates may include context (summary and deployment host IDs) |
| POST | `/relations` | {fromRef,toRef,relationType}. Returns the manual edge with 201, including on duplicate submission. Self-links are invalid |
| DELETE | `/relations/:id` | Manual edge ID and version in JSON or query. Stale versions return 409, success returns {ok:true} |
| GET | `/agent/relations` | Same filters with relations:read and current access to both endpoints. No edge metadata, totals or hidden placeholders |

A ResourceRef such as `{"kind":"service","id":"api-1"}` uses a string for service and host, a positive integer for note, task, project, asset, monitor, event and inbox. Canonical related edges match either direction. documents points from documentation to its subject and references from the referring resource to its target. Manual edges contain id, fromRef, toRef, relationType, origin=manual, version, createdAt and createdBy=owner. Both mutations accept an optional Idempotency-Key of 1–128 letters, digits or . _ : - characters. Repeating the same normalized input and key as the same owner returns the first receipt. Changed input returns 409.

Reads return {items,nextCursor}. Pass back the visible offset until null and restart after changes. Group by relationship, ordered by type, direction and stable reference. Rows include stableRef, title, status, direction, source endpoint, optional archived, ledgerOnly and manual edge. Missing targets have null titles and unavailable status. Manage capture, membership, deployment, monitoring, inventory, dependency, source, result, eventTask and eventSource in their original modules.

## Saved views and custom dashboard widgets (Issue #30, SQLite v24 / PG 0014)

Owner-only same-origin `pb_session` cookie endpoints (rejects unauthenticated requests with 401 and Bearer/Agent tokens with 403). Writes require `application/json` (<=128 KiB). Unknown keys, prototype-pollution keys, invalid IDs/dates, and mixing relative with fixed date filters return 400. Stale versions return 409.

| Method | Path | Contract |
| --- | --- | --- |
| GET/POST | `/views` | List (optional `?resourceKind=`) or create a saved view (`task`, `note`, `inbox`, `asset`, `monitor`) with typed reference IDs, icon allowlist, sort, pin and favorite flags |
| POST | `/views/preview` | Preview count, dynamic time window, ref issues and top N items (1–20) without persisting |
| GET/PATCH/DELETE | `/views/:id` | Read, optimistic-locked update (`version`, 409 on conflict), or delete (`version`; cascades dashboard widgets without deleting source records) |
| POST | `/views/:id/move` | Atomically swap adjacent views of the same resource, pin and favorite group. Send `{version,neighborId,neighborVersion,direction}` with `before` or `after`. Reload positions and versions after `{ok:true}`. Stale versions, group or adjacency conflicts return 409 |
| POST | `/views/:id/duplicate` | Duplicate an existing saved view (optional `{name}`) |
| GET | `/views/:id/results` | Execute full server-side query across the whole source table using `limit` (1–50, default 20) and opaque `cursor`. Resolves the first page’s relative window in the instance time zone (`Asia/Shanghai` by default). Deleted tag/project refs set `stale: true` and return empty items instead of degrading to all records. Optional positive integer `checkId` adds a boolean `matches` for that source record across the full filtered result, independent of pagination. Stale references return `false`. |
| GET/PUT | `/dashboard/layout` | Read or replace Home “My Views” widgets (`version` optimistic lock, max 12 widgets, unique `viewId`, `presentation`: `list`/`compact`, `limit`: 1–20). Fully compatible with the default Today dashboard |

**Saved view pagination (#37)** reads live data for all five resources. Each page computes the full count, optional `matches` and page rows in one statement. Pages share the first request’s `asOf`, `timeZone` and `resolvedWindow`, including the cutoff for overdue tasks. Pass `nextCursor` unchanged when `hasMore` is true. The last page and previews return a null cursor.

The format is `sv1:<first-page epoch ms>:<last ID>:<base64url SHA-256 digest>`. The server resolves the anchor by ID and seeks strictly past its sort keys and unique ID. The digest covers the view ID, version, resource, filters, sort, time zone, window, anchor and every matching ID and sort key. No snapshot persists across requests. Other fields reflect the time each page was read.

A changed match set, sort key, view version, filter, invalid reference, new local day for a relative range, missing anchor, mismatched digest or legacy `o:<offset>` cursor returns **409** with `code=view_cursor_stale`. Discard accumulated rows and the cursor, prompt for refresh and request page one for the current exact total. Malformed cursors return 400. Deleted views return 404.

## Durable Agent Work Queue (Issue #31, SQLite v25 / PG 0015)

Task `status` remains `todo`/`doing`/`in_review`/`done`/`cancelled` with derived `blocked`. Migration adds `queue_attempts` (at most one active lease per task, append-only history), `queue_receipts` (redacted idempotent receipts), and opt-in task fields: `queueEnabled` (default `false`), `queuePolicy` (`manual_only` default / `safe_readonly` / `idempotent`), `queueMaxAttempts` (1–20, default 1), `queueLeaseTtlS` (30–86400s, default 300), and `queueAutoRetry` (default `false`).

| Method | Path | Access & Contract |
| --- | --- | --- |
| GET | `/agent/queue/available` | `queue:claim` (requires `tasks:read`+`tasks:write`). Paginated unblocked tasks enabled for auto-claim assigned to caller |
| POST | `/agent/queue/claim` | `queue:claim` + `Idempotency-Key`. Atomically increments `fencingEpoch`, records attempt and receipt, returns one-time `leaseProof` (stored as SHA-256 only). Concurrent claims allow only one winner (409 otherwise) |
| GET | `/agent/queue/attempts/:id` | `queue:claim` or `queue:report`. Own visible attempt only; never exposes `lease_id_hash` or plaintext proof |
| POST | `/agent/queue/attempts/:id/heartbeat` | `queue:report` + `Idempotency-Key`. Renews lease without bumping `tasks.version`, redacts `progress`, rejects plaintext credentials in `checkpointRef`/`externalRunId`, and accepts optional validated `kettu` work metadata (stored server-side as `@kettu/1 ` in `progress_summary`, no schema migration). When `kettu.status` is `delivered` or `completed`, optional paired `deliveryStage` (`validating`/`note_create`/`submit`) and `deliveryError` (safe fixed code) record delivery blocks (with server-stamped `deliveryFailedAt`), surfaced in Task details and `GET /collab/overview` (`deliveryIssues`). |
| POST | `/agent/queue/attempts/:id/fail` | `queue:report` + `Idempotency-Key`. Auto-requeues only when explicit safe policy, `queueAutoRetry`, matching `retryClass`, and attempt budget all allow |
| POST | `/agent/queue/attempts/:id/submit` | `queue:report` + `Idempotency-Key`. Validates unarchived readable `resultNoteId` or `summary`, atomically enters `in_review` and closes attempt |
| GET | `/tasks/:id/attempts` | Owner Cookie only. Returns queue settings, active attempt, append-only history, and `externalExecutionStopGuaranteed: false` |
| POST | `/tasks/:id/attempts/release` | Owner only. Releases active/unknown lease and increments `fencingEpoch` |
| POST | `/tasks/:id/attempts/retry` | Owner only. Cancels active lease and requeues (preserving `operationId` and history) |
| POST | `/tasks/:id/attempts/cancel` | Owner only. Cancels attempt and increments `fencingEpoch` (optional `cancelTask: true`) |

Tasks with an active lease or `queueState="unknown"` reject legacy `/api/agent/tasks/:id` mutations with `409 lease_required`; ordinary manual tasks are unchanged. Replays and `GET /api/agent/operation` return redacted receipts (`state="committed"` with `attemptState`, never plaintext `leaseProof`) without renewing expired leases or resurrecting revoked scopes. The scheduler sweeps expired leases every 15 seconds (defaulting to `unknown` awaiting owner recovery) and publishes `task.queue.claimed`, `task.queue.expired`, `task.queue.submitted`, and `task.queue.failed` domain events.

Version **0.11.0–0.12.0** release baseline (no new migrations in 0.11.1 or 0.12.0) is PG `0017_note_scope.sql` / SQLite `v27` (Issue #39: adds `notes.scope` column and index only; 17 migrations, 64 tables, 40 sequences, 28 high-water tables), building on the historical 0.10.1–0.10.3 baseline of PG `0016_inbox_upload_intents.sql` (16 migrations, 64 tables, 40 sequences, 28 high-water tables) and SQLite `v26` (Issue #32). Version **0.12.1–0.16.3** (no new migrations in 0.13.0, 0.13.1, 0.14.0, 0.15.0, 0.15.1, 0.16.0, 0.16.1, 0.16.2 or 0.16.3) adds PG `0018_db_perf_indexes.sql` / SQLite `v28` to tune indexes and PG17 table-level `autovacuum` parameters only (0.14.0 adds optional `kettu` heartbeat metadata reusing `progress_summary` `@kettu/1 ` with no schema changes; 0.15.0 and 0.15.1 make no HTTP API or schema changes; 0.16.0 extends heartbeat `kettu` metadata with `deliveryStage`/`deliveryError`, exposes `deliveryIssues` and `activeLeases` on `/api/collab/overview`, and adds atomic task dispatch fields on `POST /api/inbox/:id/convert` with no schema changes; 0.16.1 adds owner-only `GET /api/tasks?execution=` plus read-only `executionState`/`executionStage`/redacted `executionHint` fields with no schema changes; 18 migrations, 64 tables, 40 sequences, 28 high-water tables). Historical 0.10.0 release baseline stays at PG `0015_queue_attempts.sql` (15 migrations, 63 tables, 39 sequences, 27 high-water tables) and SQLite `v25` (following `0013_automation_rules` / `v23` and `0014_saved_views` / `v24`).
