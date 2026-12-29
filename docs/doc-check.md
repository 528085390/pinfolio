# 文档复检

[文档总控台](README.md) · [提交检查清单](README.md#代码变更同步文档检查清单)

从 pinboard 根执行。使用 Git 与 Python 3.7+ 标准库，无需安装项目依赖，不启动服务。先把新增文档加入索引，保持待提交文件与工作目录一致。PowerShell 中执行下列命令可直接运行本页的 Python 代码。

```powershell
python -X utf8 -c "from pathlib import Path; exec(Path('docs/doc-check.md').read_text(encoding='utf8').split(chr(96)*3+'python'+chr(10))[1].split(chr(96)*3)[0])"
git -c core.whitespace=cr-at-eol diff --cached --check
git diff --cached --stat
git status --short
```

检查覆盖 Git 索引中的 Markdown，按工作目录内容读取。逐项核对相对文件、图片、目录、引用定义及常用标题锚点，忽略外部 URL 和代码示例。索引本身计入覆盖。对照 [路由装配](../server/app.ts) 与 [API 表](api.zh.md) 的方法和路径，差异返回非零状态。归档资料只验证可追溯性，不能把历史接口算进现行表。

项目候选查询沿用 `bundle.identity.projectRoute` 映射。除检查方法和路径外，用[双库契约](../tests/unit/projects-collab-contract.mts)核对六类候选、过滤和所有者会话边界。路由差集本身无法发现查询参数或授权变化。

本页按本仓现有 Markdown 和 Hono 写法匹配。若引入嵌套括号链接、重复标题、动态路由、不同 HTTP 方法或新的挂载方式，扩展检查并人工核对。检查不判断请求体、权限、错误码、配置优先级与外部仓库状态。若工作区包含其他仓库，分别记录提交、文档范围和缺失的本地生成物。

```python
from pathlib import Path
from urllib.parse import urlsplit, unquote
import posixpath, re, subprocess, sys
from collections import Counter

def read(name):
    return Path(name).read_text(encoding="utf-8-sig")

files = set(subprocess.check_output(["git", "ls-files", "-z"]).decode().split("\0")) - {""}
docs = sorted(p for p in files if p.lower().endswith(".md"))
index = "docs/README.md"
issues, indexed, anchors = [], set(), {}
links = 0

def prose(name):
    # Ignore examples in fenced blocks and inline code, including attachment syntax.
    text = re.sub(r"(?ms)^ {0,3}(`{3,}|~{3,})[^\n]*\n.*?^ {0,3}\1[ \t]*$", "", read(name))
    return re.sub(r"(`+)[^`\n]*?\1", "", text)

for name in docs:
    heads = re.findall(r"(?m)^#{1,6}\s+(.+)$", read(name))
    anchors[name] = {re.sub(r"[^\w -]", "", h.lower()).replace(" ", "-") for h in heads}

for name in docs:
    text = prose(name)
    refs = re.findall(r"\]\(\s*([^\s)]+)", text)
    refs += re.findall(r"(?m)^ {0,3}\[[^\]]+\]:\s*(\S+)", text)
    refs += re.findall(r"""(?:href|src)=["']([^"']+)["']""", text)
    for ref in refs:
        url = urlsplit(ref.strip("<>"))
        if url.scheme or url.netloc:
            continue
        links += 1
        path = unquote(url.path)
        dst = posixpath.normpath(posixpath.join(posixpath.dirname(name), path)) if path else name
        if dst not in files and not any(f.startswith(dst + "/") for f in files):
            issues.append((name, "missing", ref))
        elif url.fragment and dst in anchors and unquote(url.fragment) not in anchors[dst]:
            issues.append((name, "anchor", ref))
        if name == index:
            indexed.add(dst)
    if name.startswith(("docs/history/", "docs/superpowers/")):
        if "历史归档（非现行规范）" not in text[:200] or not re.search(r"\]\([^)]+\.md\)", text[:260]):
            issues.append((name, "archive header"))

for name in set(docs) - indexed - {index}:
    issues.append(("missing from index", name))

# The current app mounts routes from the composition root container plus 3 shared subrouters.
app = read("server/app.ts")
routes, manual = Counter(), Counter()
container_map = {
    "container.identity.route": ("server/contexts/identity/interfaces/http/auth-route.ts", "authRoute"),
    "container.notes.route": ("server/contexts/notes/interfaces/http/notes-route.ts", "notesRoute"),
    "container.assets.renewalsRoute": ("server/contexts/assets/interfaces/http/renewals-route.ts", "app"),
    "container.assets.assetsRoute": ("server/contexts/assets/interfaces/http/assets-route.ts", "assetsRoute"),
    "container.assets.tagsRoute": ("server/contexts/assets/interfaces/http/tags-route.ts", "tagsRoute"),
    "container.assets.fieldsRoute": ("server/contexts/assets/interfaces/http/fields-route.ts", "fieldsRoute"),
    "container.monitoring.monitorsRoute": ("server/contexts/monitoring/interfaces/http/monitors-route.ts", "app"),
    "container.monitoring.pushRoute": ("server/contexts/monitoring/interfaces/http/push-route.ts", "app"),
    "container.monitoring.outboundRoute": ("server/contexts/monitoring/interfaces/http/outbound-route.ts", "app"),
    "container.mail.route": ("server/contexts/mail/interfaces/http/mail-route.ts", "app"),
    "container.hosts.route": ("server/contexts/hosts/interfaces/http/hosts-route.ts", "app"),
    "container.services.route": ("server/contexts/services/interfaces/http/services-route.ts", "servicesRoute"),
    "container.backup.route": ("server/contexts/backup/interfaces/http/backup-route.ts", "app"),
    "bundle.identity.inboxRoute": ("server/contexts/inbox/interfaces/http/inbox-route.ts", "app"),
    "bundle.identity.agents": ("server/contexts/identity/interfaces/http/agent-route.ts", "agents"),
    "bundle.identity.taskRoute": ("server/contexts/tasks/interfaces/http/task-route.ts", "app"),
    "bundle.identity.queueRoute": ("server/contexts/queue/interfaces/http/queue-route.ts", "app"),
    "bundle.identity.relationRoute": ("server/contexts/relations/interfaces/http/relation-route.ts", "app"),
    "bundle.identity.projectRoute": ("server/contexts/projects/interfaces/http/project-route.ts", "app"),
    "bundle.identity.collabRoute": ("server/contexts/collab/interfaces/http/collab-route.ts", "app"),
    "bundle.identity.automationRoute": ("server/contexts/events/interfaces/http/automation-route.ts", "route"),
    "bundle.identity.eventRoute": ("server/contexts/events/interfaces/http/event-route.ts", "route"),
    "bundle.viewsRoute": ("server/contexts/saved-views/interfaces/http/saved-views-route.ts", "app", "createSavedViewsRoute"),
    "bundle.dashboardRoute": ("server/contexts/saved-views/interfaces/http/saved-views-route.ts", "app", "createDashboardLayoutRoute"),
    "bundle.identity.route": ("server/contexts/identity/interfaces/http/auth-route.ts", "authRoute"),
    "bundle.searchRoute": ("server/contexts/search/interfaces/http/search-route.ts", "app"),
    "bundle.metaRoute": ("server/routes/meta.ts", "metaRoute"),
    "bundle.notes.route": ("server/contexts/notes/interfaces/http/notes-route.ts", "notesRoute"),
    "bundle.assets.renewalsRoute": ("server/contexts/assets/interfaces/http/renewals-route.ts", "app"),
    "bundle.assets.assetsRoute": ("server/contexts/assets/interfaces/http/assets-route.ts", "assetsRoute"),
    "bundle.assets.tagsRoute": ("server/contexts/assets/interfaces/http/tags-route.ts", "tagsRoute"),
    "bundle.assets.fieldsRoute": ("server/contexts/assets/interfaces/http/fields-route.ts", "fieldsRoute"),
    "bundle.monitoring.notificationsRoute": ("server/contexts/monitoring/interfaces/http/notifications-route.ts", "app"),
    "bundle.monitoring.incidentsRoute": ("server/contexts/monitoring/interfaces/http/incidents-route.ts", "app"),
    "bundle.monitoring.monitorsRoute": ("server/contexts/monitoring/interfaces/http/monitors-route.ts", "app"),
    "bundle.monitoring.pushRoute": ("server/contexts/monitoring/interfaces/http/push-route.ts", "app"),
    "bundle.monitoring.outboundRoute": ("server/contexts/monitoring/interfaces/http/outbound-route.ts", "app"),
    "bundle.mail.route": ("server/contexts/mail/interfaces/http/mail-route.ts", "app"),
    "bundle.hosts.route": ("server/contexts/hosts/interfaces/http/hosts-route.ts", "app"),
    "bundle.services.route": ("server/contexts/services/interfaces/http/services-route.ts", "servicesRoute"),
    "bundle.tunnelRoute": ("server/routes/tunnel.ts", "tunnelRoute"),
    "bundle.backup.route": ("server/contexts/backup/interfaces/http/backup-route.ts", "app"),
    "bundle.attachmentsRoute": ("server/routes/attachments.ts", "attachmentsRoute"),
    "bundle.systemRoute": ("server/shared/interfaces/system-route.ts", "route"),
}
for prefix, expr in re.findall(r"api\.route\('([^']+)', ([A-Za-z0-9_.]+)", app):
    if expr in container_map:
        path, owner, *fn = container_map[expr]
        src = read(path)
        if fn:
            m = re.search(r"export function " + fn[0] + r"\b.*?(?=\nexport function |\Z)", src, re.S)
            src = m[0] if m else ""
    else:
        imp = re.search(r"import \{[^}]*\b" + expr + r"\b[^}]*\} from '\./([^']+)\.js'", app)
        if not imp:
            issues.append(("router import", expr))
            continue
        src = read("server/" + imp[1] + ".ts")
        owner = expr
    matches = re.findall(r"\b" + owner + r"\.(get|post|put|patch|delete)\('([^']+)'", src)
    if not matches:
        issues.append(("empty router", expr))
    for method, tail in matches:
        routes[method.upper(), prefix.rstrip("/") + tail.rstrip("/")] += 1
# PG17-only read-only readiness probe is mounted in server/bootstrap/pg-container.ts
pg_container = read("server/bootstrap/pg-container.ts")
if re.search(r"\bmetaRoute\.get\('/ready'", pg_container):
    routes["GET", "/ready"] += 1
for methods, path in re.findall(r"(?m)^\| ([A-Z/]+) \| `(/[^`]+)` \|", read("docs/api.zh.md")):
    for method in methods.split("/"):
        manual[method, path] += 1
if not routes or routes != manual:
    issues.append(("missing in docs", routes - manual, "extra in docs", manual - routes))
print("Markdown", len(docs), "indexed (including index)", len(indexed.intersection(docs) | {index}))
print("relative links", links, "API method/path pairs", sum(routes.values()), "issues", len(issues))
for issue in issues:
    print(issue)
sys.exit(bool(issues))
```
