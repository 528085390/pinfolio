# Security policy

## Supported versions

pinfolio is pre-1.0. Only the newest `0.x` release gets fixes; there are no backports to older tags.
Running from `master` or `arch` means you get whatever is there today.

## Reporting a vulnerability

**Do not open a public issue.** Use GitHub's private vulnerability reporting:

<https://github.com/528085390/pinfolio/security/advisories/new>

(Repository → Security → Advisories → *Report a vulnerability*.) Please include:

- the version, commit or image tag you run;
- how it is deployed (Docker Compose, bare metal, reverse proxy, `TRUST_PROXY`);
- what an attacker gains, and the steps to reproduce;
- any relevant log lines, with secrets removed.

You can expect an acknowledgement within about a week. This is a hobby project maintained in spare time,
so there is no bounty and no formal SLA — but reports are taken seriously and credited unless you ask
otherwise.

## What is in scope

- Authentication bypass: accessing [protected resources](docs/api.zh.md) without a valid session cookie or API token.
- Session or token handling: cookie flags, fixation, tokens that survive a password change, tokens stored
  in clear text.
- Secret handling: anything that lets a remote attacker recover `data/secret.key`, mailbox passwords, backup credentials or the metrics token.
- Injection through the API (SQL, path traversal in backup download/restore, SSRF in the tunnel checker).
- XSS in mail rendering or in note/asset content (the reader sanitises HTML inside a Shadow DOM).

## What is out of scope

TLS termination belongs to the reverse proxy. The application has one owner and no per-page roles. Compromise of the host, authenticated denial of service and vulnerabilities in independent providers belong outside this policy.

## Hardening checklist for self-hosters

1. Follow the [deployment guide](docs/deploy.zh.md) for HTTPS and trusted proxy settings.
2. Complete setup on a private network and use revocable API tokens for scripts.
3. Protect the entire [backup](docs/backup-restore.zh.md). It can include both encrypted credentials and the key file, as well as notes and cached mail.
4. Follow the [upgrade and rollback guide](docs/upgrade.zh.md).
5. Review the [probe allowlist](docs/deploy.md#probe-destinations) before upgrading. Active HTTP, TCP and SSH monitors, probe proxies, HTTP recipe steps, HTTP metrics sources and tunnel checks restrict destinations by default. HTTP checks stop at the first response. Push remains inbound. Restrict egress independently, especially for trusted proxies, system SSH collection, SSH commands, local scripts, remote database connections and S3 endpoints. Protect historical logs and backups. Redaction cannot identify arbitrary secrets in free text.

## Agent access / Agent 授权

Give each client a short-lived, narrowly scoped Agent token. Keep legacy credentials out of external tools. Choose existing note IDs explicitly. Downloads inherit note access. Review linked files before granting access. Treat text and file bytes as untrusted and potentially sensitive. Review [permissions and revocation](docs/agent.md) and [restore precautions](docs/backup-restore.md#agent-restore).

每个客户端独立签发短期最小权限令牌。仅选择需要的便签 ID，授权前核对关联文件。附件继承便签权限。正文脱敏无法覆盖所有秘密，附件原始字节不脱敏。泄露时立即撤销并检查审计，恢复备份后重新核对撤销状态。参见[授权说明](docs/agent.zh.md)。
