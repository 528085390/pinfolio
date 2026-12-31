# Pinfolio Channel for Kettu (MVP)

[中文说明](README.zh.md)

Optional Bot Channel plugin `0.1.0` that bridges one fixed HTTPS Pinfolio Agent queue into a Kettu Bot via the official **Bot Channel API** (`bots.bridge`). Unlike [`pinfolio-dispatcher`](../kettu-dispatcher/README.md) (which uses `handoff_to_bot` to create `bot_private` work requests), `pinfolio-channel` routes each queued task into `chatId: "pinfolio-queue"` with a unique `key`/`keyTitle` so it appears directly in the Bot's normal chat bar where the owner can watch, approve, follow up, or stop the turn.

No inbound listener, Webhook, or Pinfolio database migration is required. Concurrency is `1`.

> **Mutual exclusion:** Do **not** enable `pinfolio-dispatcher` and `pinfolio-channel` automatically on the same Pinfolio Agent token/queue at the same time. Pause or disable one before switching to the other.

## Comparison with `pinfolio-dispatcher`

| Dimension | `pinfolio-dispatcher` | `pinfolio-channel` (MVP) |
| --- | --- | --- |
| Permissions | `background`, `network:<domain>`, `workspace.read`, `bots.manage` | `bots.bridge`, `network:<domain>` |
| Kettu entry | `handoff_to_bot` (`bot_private` work request) | `bots.inbound` (`isDirect: false`, `chatId: "pinfolio-queue"`) |
| Visibility in Bot UI | Separate Work panel / archives | Native Bot top chat bar (per-task `key`/`keyTitle`) |
| Session / Request IDs | Returns `requestId` and nullable `botSessionId` | **Not returned** by Bot Channel API |
| Reply length | Full JSON `{report, evidence}` via `read_bot_work` | `botChannel.reply` `payload.body` (~3800 chars `full` / ~1200 `summary`) |
| Turn cancellation | Observed via `read_bot_work` status | **No reply callback**; lease expires or owner reclaims in Pinfolio |

## Permissions

| Permission | Purpose |
| --- | --- |
| `bots.bridge` | Register the per-Bot channel, read connection credentials (`bots.credentials`), report status (`bots.channelStatus`), route queued tasks (`bots.inbound`), and receive `botChannel.reply`. |
| `network:<approved domain>` | Call the pinned HTTPS Pinfolio Agent API only (`redirect: "manual"`, 20s request timeout). |

Not requested: `bots.manage`, `background`, `workspace.read`, `sessions.content`, `requests.answer`, shell, or filesystem permissions. No `sharedApp`, `proactiveSend`, or `outboundFiles` capabilities are declared.

`capabilities.replyModes` is set to `["full"]` only (instead of `["summary", "full"]`) so Kettu does not select the shorter ~1200-char `summary` truncation mode for Pinfolio reports.

## Prepare and Install

1. From `integrations/kettu-channel`, run `prepare.mjs` with Node 24 to generate an install folder pinned to your HTTPS Pinfolio origin (the target directory must not exist yet; its parent must exist):

   ```sh
   node prepare.mjs https://pinfolio.example.org ../my-pinfolio-channel
   ```

   Only `plugin.json`, `sh.kettu/main.js`, `README.md`, and `README.zh.md` are copied. The placeholder `pinfolio.invalid` is replaced in both the manifest permission and the script. Only lowercase public DNS HTTPS root origins on the default port are accepted (no HTTP, paths, trailing slashes, queries, credentials, custom ports, IPs, wildcards, or `.invalid`). Redirects are refused at runtime. Rebuild and re-approve permissions to change hosts.

2. In Kettu, open **Marketplace → Add → From a folder or file** and select the generated folder. Review the two permissions (`bots.bridge` and `network:<your domain>`).

## Pinfolio Setup

In Pinfolio **Settings → Security and tokens → Restricted Agent token**, issue a **dedicated** token with only these 6 scopes:

- `tasks:read`
- `tasks:write`
- `queue:claim`
- `queue:report`
- `notes:read`
- `notes:write`

Do not grant wildcards, extra notes, or unrelated projects. Keep the Bot's own Kettu project/tool grants tightly restricted. Recommended queue settings for a pilot:

- Automatic retry: **off**
- Max attempts: **1**
- Lease duration: **300 seconds**

## Kettu Bot Connection Setup

1. Open the target Bot → **Settings › Entries**, add **Pinfolio Channel**.
2. Fill in the connection fields:
   - **Pinfolio Agent token** (required secret): the dedicated `pfa_...` token (no default, never echoed).
   - **Worker ID** (optional, default `kettu-channel`): 1–128 ASCII letters, digits, dots, underscores, colons, or hyphens.
   - **Connection note** (optional): display label only.
3. Save and verify the connection test succeeds (returns a unique `identity.id` = `pinfolio-channel:<connection.id>`).
4. **One-time group & role approval** in Bot **Settings › Entries**:
   - Allow source **`chatId: "pinfolio-queue"`** in group access.
   - Approve custom role **`pinfolio-queue`** with permission **`ask`** (risky actions wait for owner approval in Kettu).
   After this one-time setup, each newly queued task automatically opens a new visible conversation without per-task approval.
5. Open the plugin **Status** page (`Marketplace → Installed → Pinfolio Channel`) to inspect connection status, active task lease, recent 8 redacted records (filterable by Task ID), and pause/resume/recovery controls.

## Operation, Pause, and Recovery

- **Default auto-polling:** After `botChannel.start` verifies credential format and connects, polling starts automatically every 60 seconds when idle. While a task is active, heartbeats run at ~1/3 of the remaining lease (clamped to 1–30s).
- **Pause / Resume:** Clicking **Pause polling** increments the generation guard, cancels timers, keeps the connection registered, and stops new claims. If a task was active, its in-memory `leaseProof` is dropped and state becomes `unknown` (it is never silently discarded). Clicking **Resume polling** works when no task is active and restarts polling immediately.
- **Reply handling:** Only `botChannel.reply` events matching the active `connection` and `deliveryId === operationId` are processed.
  - `accepted` / `running` / `waiting_user`: updates status and renews the lease via heartbeat.
  - `done`: validates reply is non-empty, not heuristically truncated, and free of credentials/tokens/`leaseProof`; creates a Pinfolio result note (with `taskId`, `attemptId`, `operationId`, `channel`, `connection`, `Bot`, `keyTitle`, and explicit note that `sessionId`/`requestId` are unavailable — no fabricated `kettu://` links), then calls `queue_submit` to move the task to `in_review`. Both writes use independent idempotency keys and check `/api/agent/operation` on lost/timeout/5xx responses.
  - `failed`: calls `queue_fail` with `retryClass: "none"` (no automatic retry).
  - Truncated, empty, unsafe, or unexpected replies **halt auto-submission** and transition to `unknown` for owner review.
- **Restart / `unknown` recovery:** Because `leaseProof` lives only in memory, restarting with an active task enters `unknown` without blindly re-dispatching `bots.inbound`. Use **Reconcile (clears finished local hold)** (checks attempt state and committed `submit`/`fail` receipts, clearing the local hold if Pinfolio already finished it), verify the matching `keyTitle` chat in Kettu, resolve the lease in Pinfolio if needed, then click **Unlock and stay paused**. Re-enable polling manually only after confirming side effects.

## Known Limitations

- **No `sessionId` / `requestId`:** Kettu's Bot Channel API does not return `sessionId` or `requestId` from `bots.inbound` or `botChannel.reply`. The plugin records `Session/Request ID: unavailable` honestly and never fabricates `kettu://` links.
- **Reply truncation (~3800 / ~1200 chars):** Host reply formatting may truncate `payload.body` (~1200 chars in `summary`, ~3800 chars in `full`). This plugin declares `replyModes: ["full"]` only, instructs the Bot to keep reports ≤ 3000 chars, and fails closed on detected truncation (including replies near ~3800 chars) to stop auto-submission.
- **Cancel emits no callback:** Cancelling a turn inside Kettu does not trigger `botChannel.reply`. Reclaim or expire the lease in Pinfolio and unlock on the Status page.
- **Follow-ups stay in Kettu:** Direct user follow-up messages inside Kettu's native chat remain in Kettu and are not sent back to Pinfolio.
- **Single active task (MVP):** One polling connection and one active task at a time per plugin instance.
- **Live host acceptance pending:** Automated tests use a fake Kettu harness. Validate end-to-end against an isolated Pinfolio instance and a dedicated test Bot before regular use.

## Uninstall and Token Revocation

1. Click **Pause polling** on the Status page and wait until no task is active (or reconcile and unlock).
2. Remove the connection from Bot **Settings › Entries**.
3. Revoke the dedicated Agent token in Pinfolio **Settings → Security and tokens**.
4. Remove **Pinfolio Channel** from Kettu **Marketplace → Installed**.

## Local Tests

From the repository root (dependency-free):

```sh
node --check integrations/kettu-channel/sh.kettu/main.js
node --test integrations/kettu-channel/test/*.test.mjs
```
