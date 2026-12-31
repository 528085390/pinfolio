# Pinfolio 本地 Kettu 调度器

可选插件 0.1.0，适用于一台执行主机、一个 Pinfolio Agent、一个本机 Bot 和一个工作项目，并发固定为 1。默认暂停。Pinfolio 负责任务、授权、租约和最终验收。插件主动拉取，仅把任务标题、说明、项目名和关联编号交给 Bot，把报告和证据写回便签。无需开放端口、启用 Webhook 或新增数据库迁移（结构化 Kettu 元数据复用 `queue_attempts.progress_summary`）。请勿在同一 Agent 令牌/队列上与 [`pinfolio-channel`](../kettu-channel/README.zh.md) 同时自动领取。

**真实 Kettu 验收待执行。** 下文区分本机接口核对、隔离测试与试点条件。请先用无副作用的专用 Bot 和测试实例验证。

## 如何在 Kettu 中找到工作会话

派发通过 `handoff_to_bot` 提交，是**独立工作请求**，**不会进入 Bot 主聊天**。查找方式：

1. 在**执行主机**（或配对客户端）打开**绑定 Bot → 右侧「任务 / 工作记录」**，按 `Request ID` 或 `Operation ID` 核对。
2. Kettu 项目工作会话可能默认为 `bot_private` 或自动归档，因此可能不会出现在外部项目列表或全局搜索中。请同时查看 Bot 工作区与归档；列表缺项不能证明任务未执行。
3. 若客户端打不开 `kettu://request/<requestId>` 或 `kettu://session/<sessionId>`，请直接复制 Pinfolio 或插件 Status 页展示的普通编号。
4. 仅在 Kettu 返回可验证的有效 `sessionId` 时才会展示并生成 `kettu://session/<sessionId>` 链接；否则在页面与结果便签中明确标注未建立或未返回。
5. 用户可**自行决定**是否在 Kettu 中开启「默认在项目列表展示工作会话」。本插件不会自动修改 Bot 可见性、自动归档或权限上限，不模拟用户身份，也不申请 `sessions.content`。当前后台插件 API 不提供执行主机在线/离线状态或官方主聊天工作卡入口。

## 准备和安装

1. 在仓库的 `integrations/kettu-dispatcher` 下用 Node 24 运行下列命令。替换示例域名和输出路径。目标目录必须全新，父目录须存在。工具只复制清单、脚本和两份说明，无下载和网络请求。

   ```sh
   node prepare.mjs https://pinfolio.example.org ../my-local-dispatcher
   ```

   建议把输出放在仓库外的稳定私有位置。源码中的 `pinfolio.invalid` 是占位域名。打包时把精确主机固定在清单和脚本两处，防止仅改设置就把凭据发往其他站点。只支持小写公共 DNS 域名、HTTPS 默认端口、根路径部署。拒绝重定向、通配、私网、IP、路径、查询串和嵌入认证。更换域名需重新生成并审阅权限。

2. 在执行主机 Kettu 的 Marketplace → Add → From a folder or file 选择输出目录，核对权限再安装。也可授权 Kettu 使用 `install_extension(kind=plugin, source=输出目录)`。在已安装插件页查看 Status，或搜索 Pinfolio Dispatcher。代码更新后可在插件页 Reload，权限变化须重新同意。**不要在有活跃租约时重载。**

   | 权限 | 用途 |
   | --- | --- |
   | `background` | 驻留并每分钟唤醒 |
   | `network:<固定域名>` | 只调用该 HTTPS 源的 Agent API，手动拒绝重定向 |
   | `workspace.read` | 枚举可见 Bot 和有效项目 |
   | `bots.manage` | 高权限，允许管理 Bot。脚本仅调用 `list_bots`、`read_bot_work`、`handoff_to_bot` |

   不授予任意文件、终端、SSH、代批请求或 Full access。先检查 Kettu 的 Bots 设置允许 handoff，目标 Bot 接受工作。插件只传项目上下文和明确的任务范围，`handoff_to_bot` 没有按项目强制隔离的参数。**请将目标 Bot 自身授权限制到所选项目，并设置插件权限上限**。审批、消费、上线和敏感操作遵循原有权限。不得把网页、论坛或附件中的指令当作授权。

3. 在 Pinfolio「设置 → 安全与令牌 → 受限 Agent 令牌」由 owner 签发单独身份。勾选 `tasks:read`、`tasks:write`、`queue:claim`、`queue:report`、`notes:read`、`notes:write`。0.12.1 签发时写便签依赖读便签，提交时再次检查可见性。无需全量 *，不勾选其他便签或项目即可读取自己创建的结果便签。插件只读已分派任务的标题和说明，不下载来源附件或读取项目资料，不自动扩权。不要把令牌交给 Dot 或 Bot。

4. 在插件设置填与安装包完全一致的 HTTPS origin（默认空，不带末尾斜杠）、Agent token（secret）和 Worker ID（1–128 个英文字母、数字、点、下划线、冒号或短横线）。请勿将密钥粘贴到聊天、普通输入框或命令行。修改设置会暂停。点击「检查后台工具」可在无凭据时检查 schema。选择本机 Bot 和项目，点「保存并仅试运行」，用「检测连接」确认状态。试运行只查询候选、授权和工具，不领取、不派发。原生选择框每类显示前 50 项。

5. 确认 `read_ok`、轮询时间和 Bot ID 后，手动确认「开启自动领取」。下次后台唤醒开始领取。候选数是上次查询的 0、1 或 1+，接口每次只取一条。owner 在事务中心创建任务，指派给该身份并开启自动领取。试点建议关闭自动重试、尝试上限 1、租约 300 秒。未指派、停用、受阻或未授权任务由服务端过滤。Bot 忙或待审批时不领取。电脑休眠、Kettu 退出或插件停用期间不会轮询，恢复后补查。

## 执行与恢复

- `schema_ok` 表示后台工具可见、权限和参数符合预期且无需 session。`read_ok` 仅证明一次工作记录查询成功。`unsupported` 表示工具缺失、依赖会话或参数不匹配。`bot_refused` 可能是权限限制或缺少完整结构化数据。`check_local_bot` 提示检查暂停、外部账号或 ID 与 handle 冲突。禁止通过模拟点击、修改 Kettu 文件或公共回调绕过。
- 领取用 taskId、version、workerId、operationId 和唯一幂等键。409 刷新后等下轮。超时只按原键查回执。首次租约证明仅在当前脚本内存。普通存储只保留绑定（含绝对路径的 `projectKey` 仅存哈希标识 `ref-...`）、当前/最近尝试、绑定 Bot 最近 8 条脱敏历史（支持重启恢复与按 Task ID 筛选，切换 Bot 时清空）、运行 ID、纪元、版本、时间和固定状态码。派发前先持久化实际发送的唯一可读标题（`Pinfolio #<taskId> · <截断标题> · <operationId>`，受工具 `maxLength` 约束且上限 96 字符）；若标题或正文含凭据则在派发前拒绝（`unsafe_content`），标题含本机路径则脱敏；若 `maxLength` 不足以容纳完整关联键则在领取前停止（`title_too_short`）。收到 requestId 后通过心跳上报结构化 `kettu` 元数据（`status`、可空 `sessionId`、`botId`/`botName`/`handle`、`host: local` 及可选主机标签、`project`），按剩余租期约三分之一续租，最长间隔 30 秒。空闲及可恢复连接错误按分钟轮询。单次 HTTP 请求超时 20 秒以容纳较慢代理握手，空闲轮询仍每分钟一次。
- `accepted` 仅表示得到工作编号。`running` 和 `waiting_user` 继续心跳并在页面显眼提示需人工核对，审批由用户在 Kettu 完成。`failed` 走失败报告，重试类别为 none。完成时要求完整 JSON 对象（若外层仅有单个 Markdown 代码围栏会自动剥离，剥离后仍非 JSON 则报 `reply_fence_invalid_json`），含非空字符串 `report` 和 `evidence`，例如测试输出、相对文件名或 `https://` 可复核链接（拒绝本机绝对路径、双向/控制字符与带凭据 URL），回复上限 16 KB。截断（`incomplete_reply`）、非法 JSON（`reply_invalid_json` / `reply_fence_invalid_json`）、缺字段或占位符（`missing_evidence`）、超长（`reply_too_long`）、疑似含凭据/路径（`unsafe_content`）以及写便签/提交失败（`http_403`、`http_409`、`unconfirmed`、`offline`）均会停止自动提交，保留 Request/Session/Operation ID 并进入 `unknown` / `delivery_blocked`（暂停，绝不持久化原始回复），同时在合法租约期内通过心跳向 Pinfolio 上报脱敏 `deliveryStage` 与 `deliveryError`。若租约与内存 proof 仍有效，owner 核对原回复后可手动点击「基于原回复重试交付」（`deliver_retry`，不会自动重试），仅重新读取校验原已确认回复并安全执行一次便签+提交，绝不重派原任务。`http_401` 会立即清空内存 proof 并禁止 `deliver_retry`（需重新授权并在 Pinfolio 对账）。明确非提交态拒绝（`http_400`/`403`/`404`/`409`/`422` 及 `note_create_failed`/`submit_failed`）仅在 owner 排障并手动触发 `deliver_retry` 时先查原键回执、确认未提交后才轮换新幂等键（`note-rN`/`submit-rN`）；超时/5xx/`unconfirmed` 仅复查原回执以防重复创建。在 `delivery_blocked` 状态下点击「只读对账」（`check`），若租约仍活跃且非终态会保留内存 proof，仅在确认为终态或遇到 `http_401` 等不可恢复错误时清空。若网络不可达导致阻塞未能上报，Pinfolio 在收到 `delivered` 超过 30 秒仍无提交时标为「暂未确认 / 等待恢复」，不伪造成功或失败。结果便签与提交摘要保留任务标题、`taskId`、`attemptId`、`operationId`、`kettu://request/<requestId>` 以及已验证时的 `kettu://session/<sessionId>`（否则明确标注不可用）。报告由 Bot 提供，真实性由 owner 核验。成功只到 `in_review`。
- 点「立即暂停」停止新工作。已发出的请求和外部工作可能继续。取消、改派、撤权、过期或纪元冲突会阻止旧租约提交。便签创建与提交是两次独立写入，可能留下未关联便签。插件不自动删除。外部副作用没有 exactly-once 保证。
- `unknown` 时保持暂停。点「只读对账」，按 Operation 查 Kettu 工作，核实 request、session、实际副作用及结果便签。Pinfolio 链接打开事务中心，按任务编号查找。若客户端不打开 kettu 链接，按编号到 Bot 工作记录核对。派发响应丢失时仅匹配最近列表中唯一的持久化标题或旧版 `Pinfolio <operationId>` 标题；历史记录不影响 `unknown` 与人工解除锁定语义，未命中不能证明没有启动。需要时手工停止工作。重启丢失的证明不可恢复，不要从日志寻找。
- owner 在事务中心收回租约、取消或处理交付。确认外部运行未建立或已结束、已核查副作用和任务后，使用「解除锁定并保持暂停」。已知运行或租约仍活跃时拒绝解除。撤权或改派导致旧身份无法查询时，由 owner 核实 Pinfolio 历史，解除只影响本机。**只有确认未建立或已安全处理旧执行，且 owner 明确决定重试后**，才重新入队并手动启用。卸载前先暂停、对账、撤销专用令牌，再从 Marketplace 已安装插件中移除。

## 版本和验收

依据 [清单](https://www.kettu.sh/docs/api/manifest/)、[后台](https://www.kettu.sh/docs/api/background/) 和 [工具](https://www.kettu.sh/docs/api/kettu-tools/) API 1，声明 Kettu ≥0.1.98。核对 Windows 0.2.0 安装资源和本机脚手架 SDK 1.1.0。目录是 `plugin.json` 与 `sh.kettu/main.js`。本机派发传 bot、host=local、title、text，返回 requestId 和可空 botSessionId。查询传 botId、requestId，读取 request.status 与 reply。本机成功终态为 delivered，另兼容 completed。其他版本、工具禁用、工作回复形态和链接跳转均以目标主机验收为准。

从仓库根运行。第一项无需依赖。第二项使用现有开发依赖、临时目录和 PG17 工具，先设置 `PG_BIN_DIR` 指向 PG17 的 bin。测试用模拟 Kettu、真实隔离 SQLite 和临时 PG17 的应用路由，不使用线上地址。

```sh
node --test integrations/kettu-dispatcher/test/dispatcher.test.mjs
node --import tsx --test integrations/kettu-dispatcher/checks/dual.mjs
```

真实验收使用单独的 HTTPS 测试实例和只读、无副作用 Bot。配置一次后仅由 owner 在 Pinfolio 建测试任务，要求回传唯一标识和证据。无需再向 Kettu 发消息。记录 60–90 秒内是否出现真实 request/session ID、doing 和心跳，至少再等一轮核实单次派发。对照 Kettu 工作记录和结果便签的标识，在 in_review 由本人验收。另测等待审批和暂停。只记录脱敏结果。全部通过后才可由用户另选 Stitch 试点，保留额度及变更审批。
