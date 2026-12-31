# Agent access

[中文](agent.zh.md) · [HTTP API](api.md) · [Security](../SECURITY.md)

## Issue one credential per client

Sign in to the self-hosted instance. You can issue credentials directly in Settings → Security & tokens → Restricted Agent tokens, which provides searchable multi-select pickers for notes (with project filtering that includes `project_only` documents while requiring explicit note selection — project membership never auto-grants access), projects, and tasks (up to 200 IDs each), secondary confirmation for wildcard `*`, a least-privilege preview, full scope/grant display (including archive state and queue dependencies), and Reissue (prefills a new token form; revoke the old token separately when rotating). You can also send a same-origin JSON request with the session cookie to `POST /api/auth/agents`. Choose a short future expiry in place of the example.

```json
{"name":"research","description":"Collect links","noteIds":[7],"scopes":["notes:read","notes:write"],"expiresAt":"2030-01-01T00:00:00Z"}
```

A 201 response contains `{id,token}`. Save it once in a secret manager. Only a SHA-256 digest of the random 32-byte credential is stored. Omit scopes for notes:read alone. Grant notes:read alongside notes:write or issuance fails. Use `GET /api/auth/agents` for scopes, expiry, revocation and last use in Unix milliseconds. Rotate by issuing a replacement and posting `{}` to `/api/auth/agents/7/revoke` for ID 7. Management rejects Bearer headers and demo mode.

## Node 24 CLI

Run `pnpm build` to produce standalone Node 24 entry points at `dist/pinfolio.mjs` and `dist/pinfolio-mcp.mjs`. The source scripts also work directly.

Inject `PINFOLIO_URL` and `PINFOLIO_TOKEN` into the process. Use an HTTPS origin such as `https://notes.example.org`. HTTP is limited to localhost, 127.0.0.1 and [::1]. Redirects are rejected. On POSIX, set the URL and pipe a token from your secret manager into `node tools/pinfolio.mjs login`. This saves the credential locally without contacting the server. The plaintext file `${XDG_CONFIG_HOME:-$HOME/.config}/pinfolio/agent.json` is origin-bound, mode 0600 in a 0700 directory. Environment credentials take precedence and require both variables. Windows supports environment credentials only.

```sh
pinfolio() { node tools/pinfolio.mjs "$@"; }
pinfolio notes search "agent" --limit 5
pinfolio notes get 7
pinfolio attachments download 42 --note 7 --out task.zip
pinfolio attachments upload report.pdf --key task7-pdf
pinfolio attachments upload summary.md --key task7-md
pinfolio operations status --key task7-pdf
pinfolio notes create --content '[PDF](/api/attachments/43) [Markdown](/api/attachments/44)' --key task7-save
pinfolio operations status --key task7-save
pinfolio notes create --content "Source https://example.org/guide #agent" --key collect-20261227-1
pinfolio notes update 7 --version 1 --content "Reviewed #agent [ZIP](/api/attachments/42)" --key review-7-1
# Each of these commands requires its own module scope
pinfolio monitors status --json
pinfolio services list --q web
pinfolio assets expiring --days 14
```

Run from the repository root and substitute the returned ID and version. Success prints one JSON line to stdout. Errors use stderr. Exit codes are 0 for success, 1 for I/O or server failures, 2 for usage, configuration or other request errors, 3 for authentication or authorization failures, 4 for conflict and 5 for an incomplete receipt, mismatched upload digest or unconfirmed status. After a 15-second write timeout query the receipt first. After a conflict check the original intent, reload the note and review changes before submitting a new key. Shell history can retain command arguments.

## Note range and file delivery

Use up to 200 positive IDs of existing unarchived notes in noteIds. The default empty list permits only notes created by this identity. Global access requires an explicit `"noteIds":"*"`. Archived notes are excluded. Read + write means both notes:read and notes:write. Scope uses note IDs. Tag-based grants are unavailable. File downloads require a currently authorized note and a current link to the file.

1. Search, get the note, download its ZIP and compare size and SHA-256. The CLI refuses to overwrite files.
2. Stage PDF and Markdown separately. The CLI verifies the byte count and SHA-256 in each receipt. Substitute their actual URLs for the example links containing 43 and 44 before saving. Staging grants no download rights. Only unlinked uploads from this identity may be added. Keep all current links. Unlinked files follow the seven-day orphan cleanup policy.
3. Use an independent session or separately authorized client to read the note and verify both downloads against the original hashes before confirming delivery.
4. Use one key per action. After a lost reply query operations status with the same credential. A committed receipt confirms that operation alone. Unconfirmed means unknown outcome (CLI exit 5). Treat timeouts and server failures as uncertain. Retry with identical key, filename, bytes and content. Never switch keys blindly.

Agent uploads and CLI/MCP transfers are limited to 8 MiB per file. REST downloads support larger streams. MCP accepts standard base64 and exposes no host paths. Downloads use generic filenames and return unredacted bytes. Check files before granting access. Test each stdio host's configuration and message limits independently.

## MCP over stdio

Configure Codex, Claude Code or another local stdio host to launch Node with the absolute path below. Supply credentials through the host's protected environment or the POSIX file. Hosts accepting mcpServers can use this example.

```json
{"mcpServers":{"pinfolio":{"command":"node","args":["/absolute/path/tools/pinfolio-mcp.mjs"]}}}
```

The server uses newline-delimited JSON-RPC 2.0. Send initialize and notifications/initialized before tools/list or tools/call. It supports ping and negotiates the tools subset of 2025-11-25, 2025-06-18, 2025-03-26 or 2024-11-05. No remote MCP listener, batching, resources, prompts or tasks. Discovery filters tools by scope. Calls return one JSON text block with isError on execution failure. Automated tests exercise the protocol and actual subprocesses. Client configuration varies by host.

| Tool | Required scope | Input and result |
| --- | --- | --- |
| note_search | notes:read | Search authorized, unarchived notes. Includes ID, version, updatedAt and truncated |
| note_get | notes:read | id. Returns the note and linked files with sha256 |
| attachment_download | notes:read | File id and authorized noteId. Returns base64, bytes and sha256 |
| note_create | read + write | content and key. Returns id, version and updatedAt |
| attachment_upload | read + write | name, base64 and key. Stages bytes and returns stable id, url and sha256 |
| note_update | read + write | id, version, content and key. Keep all existing file references |
| operation_status | read + write for the operation | key. Returns a committed receipt or unconfirmed |
| asset_expiring | assets:read | Filter by name and optional days |
| monitor_status | monitors:read | Filter by name for current status and last heartbeat |
| service_list | services:read | Filter by name for service IDs, names and update times |

List tools accept optional strings q and cursor and an integer limit. Extra tool arguments are rejected. See [HTTP limits and retries](api.md#agent-api). Put source links in the note and use the audit trail to identify its author.

## Security and audit

Agents cannot access credential fields, email, out-of-scope files and notes, backups, exports, deletion, configuration or operations. Keep unrestricted legacy tokens out of agent hosts. Pattern masking cannot detect every secret in free text. Note writers are restricted to authorized notes. Avoid secrets in names, filters and notes. Treat tool output as untrusted data. Disable proxy logging of headers, bodies and query strings.

Use the admin session with `GET /api/auth/agents/audit?agentId=7&limit=20` to check actions, resource IDs, timestamps, HTTP results and request IDs. Unknown tokens have no identity to audit. Audit rows omit content, plaintext keys and full revisions. Successful write rows also prevent duplicate writes. Keep them intact. Review [restored credentials](backup-restore.md#agent-restore) before reopening access.

Keys and inputs use HMAC-SHA-256 keyed by the random credential. Preserve original receipts for deduplication. Replays add audit rows without digests. Rate-limit clients at the proxy and aggregate reports by identity and resource without pruning receipts. Auxiliary audit failures only emit a generic warning. A failed initial receipt never confirms delivery.

## Inbox

Issue a restricted Agent token in Settings. Both inbox scopes default to off. Existing tokens keep their grants. Only the owner can classify, save a linked duplicate, dismiss, restore or convert. Matching tags never grant access.

```sh
node tools/pinfolio.mjs inbox add "https://example.org/docs#start" --tags docs --key capture-1 --json
node tools/pinfolio.mjs inbox list --status pending --tag docs --limit 5 --json
node tools/pinfolio.mjs inbox get 7 --json
node tools/pinfolio.mjs operations status --key capture-1 --json
```

With inbox:read and inbox:write, call inbox_capture with `{"content":"example","key":"capture-2","tags":["docs"]}`. Example receipt `{"id":7,"version":1,"updatedAt":"2026-12-01T00:00:00Z","deduplicated":false}`. With inbox:read, inbox_list accepts `{"tag":"docs"}` and returns items and nextCursor. inbox_get accepts `{"id":7}` and returns the capture including untrusted text. All tools are scoped to this Agent. Query operation_status with the same key using the original operation's permissions. Retry an unknown result with the same key and payload.

Smart Inbox endpoints added in Issue #28 (`/api/inbox/:id/attachments*`, `/duplicates`, `/enrichment*`, `/enrichment/batch`, `/extract-url`) are strictly owner-only same-origin session routes. Restricted Agents receive `403` and cannot inspect other Agents' captures or duplicate attachment fingerprints.

## Task grants and delivery

tasks:write requires tasks:read. No new scopes are granted on upgrade. Explicit taskIds (positive integer array, default empty, or "*") supplement tasks created by or currently assigned to this identity. Reassignment removes assignment-based access. Task grants never authorize a note or attachment. Save the result note before submitting its ID, or provide a summary. in_review awaits owner acceptance. Query operation_status using the same key and identity after response loss. Retry unconfirmed requests unchanged and re-read on 409. Run pnpm build:clients first. The detail example is abbreviated.

```sh
node dist/pinfolio.mjs tasks list --q "provider benchmarks" --priority high --limit 20 --json
node dist/pinfolio.mjs tasks get 42 --json
node dist/pinfolio.mjs tasks create "Check report" --due-date 2027-01-10 --key create-42 --json
node dist/pinfolio.mjs tasks update 42 --version 1 --status doing --key start-42 --json
node dist/pinfolio.mjs tasks submit 42 --version 2 --summary "Checked" --result-note-id 27 --key handoff-42 --json
node dist/pinfolio.mjs operations status --key handoff-42 --json
```

| MCP | Capability | Input | Output |
|---|---|---|---|
| task_list | tasks:read | `{"q":"provider benchmarks","priority":"high","limit":20}` | `{"items":[],"total":0,"nextCursor":null}` |
| task_get | tasks:read | `{"id":42}` | `{"id":42,"title":"Check report","version":1,"status":"todo","blocked":false}` |
| task_create | tasks:write | `{"title":"Check report","key":"create-42"}` | `{"id":42,"version":1,"status":"todo","updatedAt":"2026-12-28T12:00:00Z"}` |
| task_update | tasks:write | `{"id":42,"version":1,"status":"doing","key":"start-42"}` | `{"id":42,"version":2,"status":"doing","updatedAt":"2026-12-28T12:01:00Z"}` |
| task_submit | tasks:write | `{"id":42,"version":2,"summary":"Checked","key":"handoff-42"}` | `{"id":42,"version":3,"status":"in_review","updatedAt":"2026-12-28T12:02:00Z"}` |

`q` accepts up to 200 UTF-16 code units. The trimmed text matches a literal substring of the title or description. Combine `priority` (`low`, `normal`, `high`) with `view`, `status` and `assignee`. The server applies all filters and current permissions before counting `total` and paging. Pages default to 20 items and allow up to 50. Keep the filters unchanged and pass `nextCursor` back as `cursor` or `--cursor` until null. Restart when filters change.

## Project grants (read-only zero-leakage)

`projects:read` defaults to off. `projectIds` is a positive integer array or `"*"`, defaulting to empty. Linking a resource to a project never grants access to it; counts, links, search results and task progress are filtered live by the caller's permissions, and dangling links are hidden from Agents.

```sh
node dist/pinfolio.mjs projects list --json
node dist/pinfolio.mjs projects get 1 --json
```

| MCP | Capability | Input | Output |
|---|---|---|---|
| project_list | projects:read | `{"limit":20}` | `{"items":[],"nextCursor":null}` |
| project_get | projects:read | `{"id":1}` | `{"id":1,"counts":{},"links":[],"grouped":{}}` |

## Event visibility and `event.v1` webhook contract

Event visibility for restricted Agents is intersected with live resource scopes: `monitor` requires `events:read` + `monitors:read`, `asset` requires `events:read` + `assets:read`, `task` requires `events:read` + `tasks:read` + `taskRange`; `backup` and `host` events are owner-only (never exposed to restricted Agents). All webhook, host-alert-rule, and automation-rule (`/api/automation-rules/*`) management routes are strictly owner-only same-origin session routes; restricted Agents receive `403` and cannot manage rules, notification channels, or widen task assignment. Event-derived tasks (`source_kind = 'event'`) are blocked from re-entering automated loops by default.

Optional `event.v1` outbound webhooks deliver **at-least-once** with a minimal payload (`schemaVersion`, `eventId`, `deliveryId`, `type`, `source`, `severity`, `occurredAt`, `recordedAt`, redacted `summary`, and optional `resourceRef: { kind, id }` only when enabled). Never include note bodies, attachments, emails, target URLs, or tokens. Each request is signed with `HMAC_SHA256(secret, "${timestamp}.${rawBody}")` in `X-Pinfolio-Signature: t=${ts},v1=${sig1}[,v1=${sigPrev}]` (300s replay window, constant-time `timingSafeEqual` verification, dual signatures during secret rotation grace). Receivers must deduplicate by `(eventId)` / `X-Pinfolio-Event-Id`.

## Event subscriptions and cursors

`events:read` and `events:ack` default to off. `events:ack` requires `events:read`. Event visibility intersects with live resource permissions (`monitors:read` for monitor incidents, `tasks:read` + `taskRange` for task events). Changing filters, Agent scopes/ranges (`authz_version`), or lagging behind `retention_floor_seq` returns `409 CURSOR_REBUILD_REQUIRED` until explicitly reset.

```sh
node dist/pinfolio.mjs events list --json
node dist/pinfolio.mjs events get 1 --json
node dist/pinfolio.mjs events subscriptions create --name worker --sources monitor --start-mode earliest --json
node dist/pinfolio.mjs events subscriptions list --json
node dist/pinfolio.mjs events pull --subscription 1 --limit 20 --json
node dist/pinfolio.mjs events ack --subscription 1 --seq 1 --json
node dist/pinfolio.mjs events subscriptions reset --subscription 1 --start-mode earliest --json
```

| MCP | Capability | Read-only |
|---|---|---|
| event_list | events:read | yes |
| event_get | events:read | yes |
| event_sub_list | events:read | yes |
| event_sub_create | events:read | no |
| event_sub_reset | events:read | no |
| event_pull | events:read | yes |
| event_ack | events:read + events:ack | no |

**Subscribe to monitor incidents using MCP alone.** Grant `events:read`, `events:ack` and `monitors:read`, then initialize stdio as above. Use these tool names and `arguments` with `tools/call`. Substitute the returned subscription ID and sequence for the examples.

1. Call `event_sub_create` with `{"name":"worker","sources":["monitor"],"startMode":"earliest"}` and save the returned `id`. Optional `types` and `severities` narrow the stream within existing grants.
2. Call `event_sub_list` with `{}` to check your subscriptions and `ackedSeq`. Check this list after a lost response to avoid creating a duplicate.
3. Call `event_pull` with `{"id":1,"limit":20}`. Process in ascending `publishSeq` order and deduplicate by event ID. Leave empty pages unacknowledged. Call `event_ack` with `{"id":1,"seq":1}`, using the last consecutively processed event’s `publishSeq`. Pull again to resume after that checkpoint.
4. **Confirm the risk before rebuilding.** Call `event_sub_reset` with `{"id":1,"startMode":"earliest"}`, then pull again. This moves both acknowledged and delivered positions. `earliest` may duplicate retained events and `now` skips unread backlog. Only creation defaults to `now`. Use a nonnegative integer `fromSeq` (CLI `--from-seq`) with `from_seq` to read after that sequence. Other modes reject this field.

CLI and MCP report HTTP conflicts as `http_409`. Check permissions, filters and delivery position before retrying. Never reset automatically. Editing or deleting subscriptions remains available through restricted REST.

## Read-only links

To follow links from project 7, grant `relations:read`, `projects:read`, access to project 7 and read access to each desired target.

```sh
node dist/pinfolio.mjs relations list --kind project --id 7 --direction both --limit 20
```

Call MCP `relation_list` with `{"kind":"project","id":7,"direction":"both","limit":20}`. For projects referencing note 42 use `{"kind":"note","id":42,"direction":"in"}`. Both `kind` and `id` are required. Service IDs are strings and other readable kinds use positive integers. Direction defaults to `both` and accepts `in` or `out`. Pages default to 20 items and allow up to 50. Results contain only `items` and `nextCursor`. Pass a non-null cursor unchanged as `cursor` or `--cursor`.

The owner must explicitly enable `relations:read`. Use an Agent Bearer with `GET /api/agent/relations?kind=note&id=1&direction=both`. Missing scope returns 403. Missing and unreadable roots both return 404. Grants are read on each request and both endpoints are checked before pagination. Hidden items are omitted entirely. Notes and projects must be active and in range. Existing task ranges, private inbox spaces, event source checks and asset, monitor and service scopes apply. Hosts have no Agent read scope. There is no candidate or mutation access. Links, tags and projects grant no additional access.

## Durable Work Queue (CLI / MCP / Bridge Example)

The optional [local Kettu dispatcher](../integrations/kettu-dispatcher/README.md) starts paused. Review the dedicated Bot's grants and complete live host acceptance before use. Delivering a result note also requires `notes:read` and `notes:write`. Dispatched jobs are separate Kettu work requests (they do not post to the Bot's main chat); see the plugin guide for finding `bot_private` or archived sessions. Alternatively, use the optional [Pinfolio Channel plugin for Kettu (MVP)](../integrations/kettu-channel/README.md) to route tasks into the Bot's native top chat bar via `bots.bridge` and a pinned HTTPS origin (**do not auto-enable both plugins on the same Agent token/queue**).

`queue:claim` and `queue:report` default to off and require both `tasks:read` and `tasks:write`. The short-lived `leaseProof` (`pfl_...`) is returned once on initial `claim` and stored only as a SHA-256 hash. Replays and `operation_status` never return plaintext proofs, never extend expired leases, and never resurrect revoked scopes. Pass `PINFOLIO_LEASE_PROOF` via environment variable to keep proofs out of shell history.

```sh
node dist/pinfolio.mjs queue list --json
node dist/pinfolio.mjs queue claim --task-id 42 --worker-id worker-1 --operation-id op-42 --key claim-42 --json
PINFOLIO_LEASE_PROOF="pfl_..." node dist/pinfolio.mjs queue heartbeat 1 --epoch 1 --version 1 --progress "step 1" --checkpoint ckpt:1 --key hb-42-1 --json
PINFOLIO_LEASE_PROOF="pfl_..." node dist/pinfolio.mjs queue fail 1 --epoch 1 --version 2 --failure-code transient_err --retry-class none --key fail-42-1 --json
PINFOLIO_LEASE_PROOF="pfl_..." node dist/pinfolio.mjs queue submit 1 --epoch 1 --version 2 --task-version 2 --summary "done" --result-note-id 27 --key sub-42-1 --json
```

| MCP | Capability | Description |
|---|---|---|
| `queue_list` | `queue:claim` | List unblocked tasks enabled for auto-claim |
| `queue_claim` | `queue:claim` | Atomically claim a lease and receive one-time `leaseProof` |
| `queue_get` | `queue:claim` or `queue:report` | Read own attempt metadata (no hash or proof) |
| `queue_heartbeat` | `queue:report` | Renew lease with redacted progress/checkpoint/external run ID; optional `kettu` metadata supports paired `deliveryStage`/`deliveryError` when `status` is `delivered`/`completed` to surface delivery blocks without re-dispatching |
| `queue_fail` | `queue:report` | Report failure with explicit `retryClass` |
| `queue_submit` | `queue:report` | Submit deliverable into `in_review` under lease fence and task version |

The optional [pull bridge example](../tools/queue-bridge-example.mjs) polls continuously by default. It waits one second between empty polls. After an error, the delay starts at one second and doubles on consecutive failures up to 30 seconds. A successful cycle resets the delay. During an idle or backoff wait, `SIGINT` or `SIGTERM` clears the timers and exits with code 0.

Use `--once` to run one cycle and exit with a nonzero code on failure without retrying. Use `--dry-run` to show candidates without claiming them. The example runs no arbitrary shell commands and requires no specific client or cloud service.

## Note Scope and Permission Boundaries (Issue #39)

Note `scope` (`normal` / `project_only`) only controls visibility on the default Notes home view. It **never expands or alters Agent ACL**: Agents remain restricted to explicitly authorized, unarchived notes, never gain access through project membership or `project_only`, and cannot call `/api/notes/scope-batch` or modify `scope` via `/api/agent/notes/:id`.
