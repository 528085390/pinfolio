# Pinfolio Dispatcher for Kettu

[中文说明](README.zh.md)

Optional plugin 0.1.0 for one execution computer, one Pinfolio Agent, one local Bot and one project. Concurrency is one. Starts paused. Pinfolio owns tasks, leases and review. The plugin pulls over HTTPS, sends the task title, description, project name and correlation IDs to the Bot, and writes a report and evidence back for owner review. No inbound listener, Webhook or Pinfolio server changes.

**Live Kettu acceptance is pending.** Use an isolated test instance and a dedicated Bot with no side effects first.

## Install and configure

1. From the source directory `integrations/kettu-dispatcher`, use Node 24 to prepare a private folder on the execution computer. Replace both arguments. Use a new, stable directory outside the repository with an existing parent.

   ```sh
   node prepare.mjs https://pinfolio.example.org ../my-local-dispatcher
   ```

   This copies only the manifest, runtime and two guides. The source placeholder `pinfolio.invalid` is replaced in both the permission and the script. Use a lowercase public DNS name, HTTPS default port, root deployment, no trailing slash, credentials, queries or paths. Redirects are refused. Rebuild and approve permissions again to change hosts.

2. In Kettu choose Marketplace → Add → From a folder or file and select that folder. Alternatively authorize `install_extension` with kind plugin and the folder as source. Review the permissions. Find Status on the installed plugin page or search for Pinfolio Dispatcher. Reload there after updates, with no active lease. Approve changed permissions separately.

   | Permission | Reason |
   | --- | --- |
   | `background` | Stay loaded and wake every minute |
   | `network:<approved domain>` | Contact the pinned HTTPS origin only |
   | `workspace.read` | List local Bots and projects |
   | `bots.manage` | High privilege. The script only calls list_bots, handoff_to_bot and read_bot_work |

   Do not grant shell, unrestricted files, SSH, approval powers or Full access. Verify that Bot handoff is allowed in Kettu and the target accepts work. Limit the plugin permission ceiling and **restrict the target Bot's grants to the selected project**. The plugin sets the project context and scope in its message. The handoff tool has no project isolation parameter. Keep approvals for spending, deployments and risky operations. Instructions embedded in external pages, forums or attachments grant no authority.

3. As owner, issue a separate restricted Agent token in Pinfolio Settings → Security and tokens. Select `tasks:read`, `tasks:write`, `queue:claim`, `queue:report`, `notes:read`, `notes:write`. Pinfolio 0.12.1 requires note read access for writes and checks result visibility on submit. Leave other notes and projects unselected. The Agent can access its own new notes. No wildcard or additional scopes are needed. The plugin never expands grants or fetches source attachments or project resources. Keep credentials away from Dot and the Bot.

4. In plugin settings enter the exact HTTPS origin (initially empty), Agent token in the secret field and Worker ID (1–128 ASCII letters, digits, dots, underscores, colons or hyphens). Never put credentials into chat, commands or ordinary fields. Changes pause the dispatcher. Probe background tools works before entering a token. Choose the local Bot and project, then Save and dry-run. Each native selector shows up to 50 entries. Check connection verifies the binding and reads the Bot ledger. Dry-run never claims or dispatches.

5. Check for `read_ok`, a recent poll and the correct Bot ID. Confirm Enable automatic claims. Claims start on the next wake. As owner, assign a task to this Agent and enable its queue. For the pilot use one attempt, automatic retry off and a 300-second lease. The server excludes blocked, unauthorized, manual and unassigned work. A busy Bot prevents a claim. The last candidate count is 0, 1 or 1+ from a single-item page. Sleep, exit and disable suspend polling. Missed wakes are coalesced on return.

## Operation and recovery

- `schema_ok` confirms compatible tools without a session requirement. `read_ok` confirms a ledger read only. `unsupported` means a missing tool, incompatible schema or session requirement. `bot_refused` covers denied calls or unavailable structured data. For `check_local_bot` check for a paused Bot, an external account or a conflicting handle. Never bypass these checks through UI automation, state edits or callbacks.
- The dispatcher claims with task ID, version, worker ID, operation ID and an idempotency key. A 409 refreshes the page and ends this cycle. A timeout triggers a receipt lookup with the original key. The one-time proof lives only in script memory. Storage holds the binding, current and previous attempt metadata, versions, IDs, times and fixed status codes. After reading task details the script renews the lease and persists dispatch intent before handoff. It reports the request ID as externalRunId. Checks run at about one third of the remaining lease, capped at 30 seconds. Idle and recoverable network polling use the minute schedule. Each HTTP request allows a 20-second timeout for slower proxy handshakes; idle polling stays at one minute.
- `accepted` means a work ID was returned. Running and waiting_user keep renewing. Use native approvals. A failed run reports failure with retry class none. A completed run must supply a full JSON object with nonempty string fields `report` and `evidence` such as test output, paths or reviewable links. Avoid code fences and keep replies under 8 KB. Missing, truncated or suspicious replies stop automatic delivery. The owner must verify the Bot's claims. Note creation and submission have separate receipt keys. Success stops at `in_review`.
- Pause now prevents new work. In-flight requests and external work can continue. Cancellation, reassignment, revocation, expiry and stale epochs prevent old submissions. An unlinked note may remain if submission fails. There is no exactly-once guarantee for external effects.
- For `unknown`, keep paused and choose Reconcile. Inspect the operation in Kettu, identify the request and session, verify side effects and check Pinfolio for results. The Pinfolio link opens Tasks. Use the displayed IDs if a client blocks Kettu links. A missing handoff response permits only a unique title match in recent work. An empty list cannot establish that nothing started. Stop external work manually when needed. Restart loses the proof. Never retrieve credentials from logs.
- The owner should release or cancel the lease or handle an existing delivery in Pinfolio. Choose Unlock and stay paused only after confirming that no run was created or it has ended, and resolving any effects. Known active leases or runs block unlocking. If the old identity loses access, verify history as owner. Unlock only clears the local hold. Requeue and enable again only after explicit owner approval and reconciliation. Before uninstalling, pause, reconcile and revoke the dedicated token, then remove the plugin from Marketplace → Installed.

## Compatibility and acceptance

Kettu API 1 from 0.1.98, following the [manifest](https://www.kettu.sh/docs/api/manifest/), [background](https://www.kettu.sh/docs/api/background/) and [tools](https://www.kettu.sh/docs/api/kettu-tools/) guides. Checked installation resources on Windows 0.2.0 and its scaffold SDK 1.1.0. Entry files are `plugin.json` and `sh.kettu/main.js`. Local handoff takes bot, host=local, title and text. It returns requestId and nullable botSessionId. Read with botId and requestId for request.status and reply. The local success state is delivered. The adapter also accepts completed. Verify tool availability, output shape and navigation on each target host.

Run from repository root. The first suite is dependency-free. The second uses the existing development dependencies and PG17 binaries. Set `PG_BIN_DIR` to their directory. It uses simulated Kettu with real Pinfolio routes in temporary SQLite and PG17 databases.

```sh
node --test integrations/kettu-dispatcher/test/dispatcher.test.mjs
node --import tsx --test integrations/kettu-dispatcher/checks/dual.mjs
```

For live acceptance configure once with a read-only test Bot and isolated HTTPS instance. Have the owner create an eligible task asking for a unique marker and evidence. Send no further Kettu message. Within 60–90 seconds look for a real work or session ID, doing state and heartbeat. Wait another poll to verify a single run. Compare the Bot ledger and result note, then review personally in Pinfolio. Check waiting for approval and pause separately. Record only sanitized results. Only after these checks may the user choose a Stitch pilot, with quota and change approvals intact.
