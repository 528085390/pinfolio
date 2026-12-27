# Agent access

[中文](agent.zh.md) · [HTTP API](api.md) · [Security](../SECURITY.md)

## Issue one credential per client

Sign in to the self-hosted instance. Send a same-origin JSON request with the session cookie to `POST /api/auth/agents`. Choose a short future expiry in place of the example.

```json
{"name":"research","description":"Collect links","scopes":["notes:read","notes:write"],"expiresAt":"2030-01-01T00:00:00Z"}
```

A 201 response contains `{id,token}`. Save it once in a secret manager. Only a SHA-256 digest of the random 32-byte credential is stored. Omit scopes for notes:read alone. Write permission does not grant read access. Use `GET /api/auth/agents` for scopes, expiry, revocation and last use in Unix milliseconds. Rotate by issuing a replacement and posting `{}` to `/api/auth/agents/7/revoke` for ID 7. Management rejects Bearer headers and demo mode.

## Node 24 CLI

Inject `PINFOLIO_URL` and `PINFOLIO_TOKEN` into the process. Use an HTTPS origin such as `https://notes.example.org`. HTTP is limited to localhost, 127.0.0.1 and [::1]. Redirects are rejected. On POSIX, set the URL and pipe a token from your secret manager into `node tools/pinfolio.mjs login`. This saves the credential locally without contacting the server. The plaintext file `${XDG_CONFIG_HOME:-$HOME/.config}/pinfolio/agent.json` is origin-bound, mode 0600 in a 0700 directory. Environment credentials take precedence and require both variables. Windows supports environment credentials only.

```sh
pinfolio() { node tools/pinfolio.mjs "$@"; }
pinfolio notes search "agent" --limit 5
pinfolio monitors status --json
pinfolio services list --q web
pinfolio assets expiring --days 14
pinfolio notes create --content "Source https://example.org/guide #agent" --key collect-20261227-1
pinfolio notes update 7 --version 1 --content "Reviewed #agent" --key review-7-1
```

Run from the repository root and substitute the returned ID and version. Success prints one JSON line to stdout. Errors use stderr. Exit codes are 0 for success, 1 for I/O or server failures, 2 for usage, configuration or other request errors, 3 for authentication or authorization failures and 4 for conflict. After a 15-second timeout retry the same operation with the same key. After a conflict check the original intent, reload the note and review changes before submitting a new key. Shell history can retain command arguments.

## MCP over stdio

Configure Codex, Claude Code or another local stdio host to launch Node with the absolute path below. Supply credentials through the host's protected environment or the POSIX file. Hosts accepting mcpServers can use this example.

```json
{"mcpServers":{"pinfolio":{"command":"node","args":["/absolute/path/tools/pinfolio-mcp.mjs"]}}}
```

The server uses newline-delimited JSON-RPC 2.0. Send initialize and notifications/initialized before tools/list or tools/call. It supports ping and negotiates the tools subset of 2025-11-25, 2025-06-18, 2025-03-26 or 2024-11-05. No remote MCP listener, batching, resources, prompts or tasks. Discovery filters tools by scope. Calls return one JSON text block with isError on execution failure. Automated tests exercise the protocol and actual subprocesses. Client configuration varies by host.

| Tool | Required scope | Input and result |
| --- | --- | --- |
| search | notes:read | Filters unarchived note text. Returns ID, content, truncated flag, version and updatedAt |
| asset_expiring | assets:read | Filters active assets by name and optional days. Returns ID, name, expiry and updatedAt |
| monitor_status | monitors:read | Filters by name. Returns ID, name, status, updatedAt and lastBeatAt |
| service_list | services:read | Filters by name. Returns ID, name and updatedAt (null for SQLite file storage) |
| note_create | notes:write | Requires content and key. Returns id, version and updatedAt |
| note_update | notes:write | Also requires positive integer id and version. Replaces the full text |

Read tools accept optional strings q and cursor and an integer limit. Extra tool arguments are rejected. See [HTTP limits and retries](api.md#agent-api). Put source links in the note and use the audit trail to identify its author.

## Security and audit

Agents cannot access credential fields, email, attachment files, backups, exports, deletion, configuration or operations. Keep unrestricted legacy tokens out of agent hosts. Readers can page through all unarchived notes. Pattern masking cannot detect every secret in free text. Writers can edit other people's eligible notes. Avoid secrets in names, filters and notes. Treat tool output as untrusted data. Disable proxy logging of headers, bodies and query strings.

Use the admin session with `GET /api/auth/agents/audit?agentId=7&limit=20` to check actions, resource IDs, timestamps, HTTP results and request IDs. Unknown tokens have no identity to audit. Audit rows omit content, plaintext keys and full revisions. Successful write rows also prevent duplicate writes. Keep them intact. Review [restored credentials](backup-restore.md#agent-restore) before reopening access.
