# Feature overview

English overview · [Canonical guide in Chinese](features.zh.md) · [Documentation index](README.md)

**Today** is the default start page. Capture an item, open a due task, review a delivery or inspect a new critical event. On narrow screens (≤700px), a compact urgent summary (due today, overdue tasks, critical events, overdue assets) appears above the example and capture form. The upcoming renewals card shows the exact `week + month` total (up to five previews plus the remaining count), scope links for days 0–7 and 8–30, and a separate clickable overdue-asset notice without mixing overdue assets into the next-30-days total; links open `/assets?renewals=...` with the Renewal desk already expanded on the matching tab. You can skip the example and choose Notes as your start page. **More** opens the other modules on mobile. Search by title and confirm project links. In Collaboration, Clear reloads activity, audit and proposal lists without filters. Collaboration keeps your draft when a task changes. Refresh the task and check the draft before posting again. Paper is the default style for new browsers. Saved appearance preferences still apply.

The [Windows quick note window](desktop.zh.md) saves notes and incident reviews locally with OS encryption. Press Ctrl+Alt+N, enter an incident ID for a review, then press Ctrl+Enter. Saved drafts sync after reconnecting and signing in. Check ambiguous submissions against the server before retrying. Server backups exclude unsynced drafts.

[Web note drafts](features.zh.md#便签草稿与冲突恢复) and uploads stay in memory as you switch pages in the same tab. Save before reloading or closing. Wait for uploads to finish, then retry or remove failed files. Saving with failed uploads requires confirmation. On a version conflict, keep your draft and refresh, compare the server copy, and confirm your edits or adopt the server version.

Notes and assets share tags. Notes add an independent, reversible **Normal / Project docs / All scopes** display filter (completely separate from **Archived** and Agent ACL): moving a linked note into Project docs hides it from the default Notes home while keeping the same ID, version, attachments, tags, and relations across multiple projects. Projects distinguish archived notes (read-only preview) from deleted notes, support single and bulk scope changes with confirmation and per-item results, and warn if unlinking or archiving removes the last active project (orphan docs remain discoverable in **Notes → Project docs** and Ctrl+K search). Saved views accept optional `scope` while remaining backward compatible when omitted. Native monitoring, host metrics and the deployment catalog have distinct data sources. Mail uses read-only IMAP with a local cache. See the [code map](code-map.md) to trace each page.

Open **View impact** in deployment details, host actions or a service, asset or monitor drawer. Review affected deployments, single-replica risks, unknown states and ledger diagnostics. Select a linked record to inspect it or press Escape to return. Queries read cached signals only. Other healthy replicas do not imply automatic failover.

**Settings → System status** displays the [package version](../package.json), commit, database engine (`postgresql` / `sqlite`), schema version, connection pool health, latest backup summary, active alerts and registered background jobs (read-only). Root and per-page `ErrorBoundary` components isolate rendering failures and offer safe reload recovery when stale frontend chunks are detected after an upgrade.

Choose **New** in Monitoring to add HTTP, TCP port or Push monitors without registering a host. Test active targets before saving. HTTP previews and scheduled checks flag redirects as failures. Use the final URL and review the [private target settings](deploy.md#probe-destinations). Copy the Push URL or curl command before closing the drawer. The overdue banner persists until a report arrives or monitoring is paused or disabled. A DOWN report clears the overdue alert and records the failed execution. Existing Push monitors require explicit opt-in.

Missing reports appear in the Monitoring banner and incident history. External alerts are opt-in. The first scan to flag each gap sets `notified_at`. The monitor counts once under incidents even if the last report was successful. Monitors awaiting their first report appear under pending. Gaps leave heartbeat history and uptime unchanged.

Open **Incidents** in Monitoring or follow an alert or monitor drawer to its history. Filter by state and inspect the timeline. A new Push report ends a reporting gap even if the job is still failing. Maintenance, pause and deletion end incidents without recording recovery. Edit the generated review before closing the drawer, omit sensitive details and save it as a linked note. See the [guide](features.zh.md#故障记录与复盘).

Press Ctrl+K or ⌘K to search across modules. An empty query offers Today, New task, Capture and Projects. Open tasks, inbox items and projects directly, using IDs, status and project names to distinguish similar results. Press Esc to close. Use the arrow keys and Enter to open a note, asset, service or incident. Opening a note from search, saved views, relations, inbox conversion, tasks, or collaboration reuses the regular note card and session editor with direct editing for the same ID, copy, pin, complete/restore, archive, and a one-click **Locate in list** button (keeping current filters and unsaved drafts intact; archived notes stay read-only until restored). Saving inside a saved view refreshes results and reports whether the note still matches, while returning keeps the list scroll position. Selecting a monitor scrolls to it and briefly highlights it. If a search fails, click **Retry** or press Enter to repeat it with the same scope. Load more results separately in each group. **Include local mail** resets each time the palette opens. Searching never contacts IMAP. Selecting mail opens the reader by account, folder and UID without marking it read. The reader may fetch uncached content through read-only IMAP.

In **Settings → Notification channels**, subscribe a Webhook or independent SMTP account to monitor failures, recovery, missing Push reports or resumed reporting. Webhooks default to public destinations. Use exact IP or name–IP entries such as `PINFOLIO_PROBE_ALLOWLIST=alerts.internal=10.0.0.2,10.0.0.3` for private endpoints and restart the instance. Metadata endpoints stay blocked. Choose **Show URL** to check a newly typed Webhook address. Saved addresses stay private. Leave the destination blank to keep it. Use **Send test** and refresh **Delivery history**. Disabling pauses the queue. Re-enabling resumes it with the current destination. Deleting removes its history. See the [guide](features.zh.md#通知渠道).

## Agent access

Use the [CLI and MCP tools](agent.md) to search and read selected notes and download their linked files. Add write access to stage files, create notes and edit by version. Expiring assets, monitor status and services each require their own read grant. With the corresponding scopes, follow project links visible at both ends, filter tasks by keyword and priority, and create and acknowledge your own event subscriptions. A stale web edit preserves the draft on conflict. Copy it before refreshing and reconciling changes. Administrators manage grants and inspect audit records via HTTP.

## Inbox

Paste text or a link, review its source and author, filter by status, source or tag, and edit classification. Dismiss and restore items or save a pending item as a regular note. Open the note from its original item. Duplicate captures preserve prior edits. Owners can explicitly save a linked copy. Retry an uncertain write with its original key. [Agents](agent.md#inbox) have separate collection spaces.

## Tasks

Convert an inbox item to a task, or create and assign work in Tasks. Switch between Today, Overdue, To do, Awaiting my review, Done and All. Search all task titles and descriptions, combine assignee, status and priority filters, and see the full match count. Quick views preserve the keyword, assignee and priority.

When creating or reviewing a task, search prerequisites by title and status. At delivery, search unarchived notes by content and completion status. Check the ID, status and title before confirming. Create the task or submit the delivery separately.

Dates follow Shanghai days and precise times use local input. Remove or replace cancelled prerequisites to unblock work. Check the requirements, references, progress and delivery before approving. If the result note is unavailable, both Tasks and Collaboration ask you to confirm before approval. The Today, Overdue and To do cards show the five highest-ranked tasks and the total. Open the heading or remaining count to see the same filtered list. Requesting changes and reopening require a reason.

## Project workspace

Select a project or follow a search result or note link. Copy its `/projects?project=ID` link to reopen it after a refresh. Access still requires authorization. Archived projects offer a restore action. Edit the description and optional phase. Progress counts done tasks over all non-cancelled tasks, or 0 / 0 for an empty project. Blocked is an additional flag. Documents and Agent delivery claims never count as completions.

Create an attached Markdown note or a to-do under the displayed project. Open the original record from the confirmation. Notes remain in normal scope until you explicitly move them. Retry an uncertain request with its original key during this signed-in session. Refresh and review a version conflict before resubmitting. Search existing resources by type, confirm a single link or select across pages. You can cancel and restore the selection within the current project and type. Check the list before confirming. Retries skip confirmed entries. Select-all for note scope covers only loaded documents.

The top task shows priority, deadline, assignee and the first unfinished prerequisite. Open the original task to review or return a delivery. Filter tasks by status, priority, due date and assignee while the summary continues to cover the full project. In Tasks, select a project and optionally restrict results to blocked tasks, then save the current view.

## Links and backlinks

Expand Links and backlinks on a note card or preview, task, project, asset, host, service, monitor, event or inbox detail. Follow a title to open its source page. Arrows show direction relative to the open item. Choose Link resource and search by type, name, ID or text. Check the ID and status for matching names, then choose Related, Documents or References and confirm the direction. Related links appear on both sides.

Stable IDs survive renames. Archived items remain accessible to owners. Remove an unavailable manual link and select a replacement. Use the indicated source module for project membership, deployments, monitors, task dependencies and results or tasks created from events. Refresh links after network errors. This release uses explicit structured links. Saving or previewing Markdown leaves links and ordinary URLs unchanged.

## Events

In Events, the `task` source is labeled **Task events**, with separate type labels and filter options for overdue tasks and queue lifecycle events (claimed, lease expired, submitted, failed) alongside raw audit fields. Queue summaries localize to the active UI language while stored event semantics, webhook payloads, and consumer cursors remain unchanged.

## Automation rules

Configure constrained internal event rules in **Settings → Automation rules** using **When… happens / And… matches / Then… run**. New rules start as disabled drafts and can be dry-run against real events or a synthetic fixture without writing tasks, events, or receipts. Enabling only consumes events committed after the enable position; bounded historical replay (up to 20 events) requires explicit preview and confirmation.

Actions are restricted to creating/linking tasks (reusing the manual owner dedup key), recording advisory event-handling suggestions (without replacing owner ACK), and optionally enqueueing enabled notification channels (monitor triggers only, off by default, never exposing targets or credentials). Runs keep frozen rule snapshots, respect per-rule rate limits and global budgets, pause cleanly, and support retrying failed actions or cancelling unstarted ones. Set `AUTOMATION_WORKER=0` to disable background execution.

## Saved views and Home widgets

You can create tasks, notes, inbox entries, assets and monitors while a view is selected. The list refreshes without changing the filters. If a new record falls outside the view, a message links to it.

**Save Current View** starts with the selected view’s filters and sort, including relative dates and project or tag references. In the default list it uses temporary filters. Give the new view a name, or use **Edit** and **Overwrite existing view** to change the original.

**Load more** reads live results using the first page’s time window. If matching records, sort keys or view settings change, or a relative date crosses midnight, the next page prompts you to **Refresh list**. Refresh starts again with the latest filters and exact count. Edits to other fields appear when you reload their page.

Move left or right within the same pin and favorite group. Boundary buttons are disabled. If another edit conflicts, check the refreshed list before retrying.

Tasks, Notes, Inbox, Assets and Monitors provide **Save Current View** to store structured filters and sort order without duplicating source records or removing built-in views. Views support names, optional icons, pinning, favorites, reordering, duplication, live preview (choose **Overwrite existing view** or **Save as new view**) and deletion. Relative date ranges (today, this week, next 7 or 30 days, overdue, etc.) recalculate on opening or refreshing in the instance time zone (`Asia/Shanghai` by default) and are mutually exclusive with fixed start/end dates. Completed or cancelled tasks are never listed as overdue, and retired assets are excluded from expiry filters.

If a referenced tag, project, agent or asset is deleted, the view and Home widget explicitly display **Filter condition stale** with an edit link instead of degrading to all records. Archived projects show a warning while keeping their tasks accessible. Under **Today → My Views**, add, remove or reorder widgets (up to 12), choose list or compact cards, limit items to the first N with the full count or remaining indicator, and click a card title to open the full matching list. The grid uses two columns on desktop and one on narrow screens, pauses automatic refresh when the tab is hidden, cancels stale async responses when switching filters, and handles concurrent edits with HTTP 409 conflict recovery. Deleting a view removes its Home widget without deleting any source record.

## Durable Agent Work Queue

In Settings, opt in `queue:claim` and `queue:report` per Agent (off by default, requiring `tasks:read`+`tasks:write`). In Tasks, enable "Allow this Agent to auto-claim" (off by default) with explicit lease TTL, safety policy (default: manual recovery only), and bounded retry limit. Task details display the claimer, attempt version, progress summary, checkpoint, external run ID, last heartbeat, lease deadline, fencing epoch, append-only history, and owner controls to release, retry, or cancel attempts. Expired leases default to "Outcome unknown / awaiting recovery," and the UI explicitly notes that revoking, reassigning, or cancelling cannot guarantee stopping work already running externally.

Task details keep a persistent **Refresh** button and the last successful sync timestamp at the top, reloading both the task snapshot and queue lease attempts (including pure heartbeats that do not increment `task.version`). While visible for an open agent or queued task, details perform lightweight deduplicated auto-sync every 5 seconds and on window focus, tab visibility return, or reconnect; closing, switching tasks, or hiding the tab stops polling immediately. Offline or failed refreshes preserve the previous snapshot with an explicit stale/offline banner and last sync time. If the server version advances while local edits, progress notes, delivery drafts, or reasons are unsaved, refresh preserves the drafts, blocks old-version writes, and offers **Review update** and **Apply update**.
