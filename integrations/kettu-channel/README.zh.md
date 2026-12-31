# Pinfolio Channel 渠道插件（Kettu MVP）

[English](README.md)

可选的 Kettu Bot Channel 插件 `0.1.0`，通过官方 **Bot Channel API**（`bots.bridge`）将一个固定 HTTPS Pinfolio Agent 队列接入指定 Bot。与 [`pinfolio-dispatcher`](../kettu-dispatcher/README.zh.md)（通过 `handoff_to_bot` 创建 `bot_private` 独立工作请求）不同，`pinfolio-channel` 将队列任务投递到 `chatId: "pinfolio-queue"` 并携带唯一 `key` / `keyTitle`，任务直接出现在 Bot 正常页面的顶部对话条中，owner 可随时查看、审批、追问或停止回合。

无需公网端口、Webhook 或 Pinfolio 数据库迁移。并发固定为 `1`。

> **互斥提醒：** 请**不要**在同一 Pinfolio Agent 令牌/队列上同时启用 `pinfolio-dispatcher` 与 `pinfolio-channel` 自动领取（两者会分流竞争，虽由后端 claim 保证单任务不重复，但体验分裂）。切换前先暂停/停用其中一个。

## 与 `pinfolio-dispatcher` 的区别

| 维度 | `pinfolio-dispatcher` | `pinfolio-channel`（MVP） |
| --- | --- | --- |
| 权限 | `background`、`network:<固定域名>`、`workspace.read`、`bots.manage` | `bots.bridge`、`network:<固定域名>` |
| Kettu 入口 | `handoff_to_bot`（`bot_private` 工作请求） | `bots.inbound`（`isDirect: false`、`chatId: "pinfolio-queue"`） |
| 界面可见性 | 独立任务/工作记录与归档 | Bot 正常页面顶部对话条（按 `key`/`keyTitle` 分会话） |
| 会话/请求 ID | 返回 `requestId` 与可空 `botSessionId` | Bot Channel API **不返回** |
| 回复长度 | `read_bot_work` 完整 JSON `{report, evidence}` | `botChannel.reply` 的 `payload.body`（`full` 约 3800 / `summary` 约 1200 字） |
| 取消回合 | 可通过 `read_bot_work` 状态观测 | **不触发回调**；需到期后在 Pinfolio 收回租约 |

## 权限说明

| 权限 | 用途 |
| --- | --- |
| `bots.bridge` | 注册 per-Bot 渠道、读取连接凭据（`bots.credentials`）、上报连接状态（`bots.channelStatus`）、投递任务（`bots.inbound`）、接收 `botChannel.reply`。 |
| `network:<固定域名>` | 仅调用构建时固定的 HTTPS Pinfolio Agent API（`redirect: "manual"`，单次请求超时 20 秒）。 |

不申请 `bots.manage`、`background`、`workspace.read`、`sessions.content`、`requests.answer`、终端或文件权限；不声明 `sharedApp`、`proactiveSend`、`outboundFiles` 等无关能力。

`capabilities.replyModes` 仅声明 `["full"]`（未包含 `summary`），避免宿主采用约 1200 字符的摘要截断模式影响任务报告完整性。

## 准备与安装

1. 在 `integrations/kettu-channel` 目录使用 Node 24 运行 `prepare.mjs`，生成绑定固定 HTTPS 源的安装包（输出目录必须全新，父目录须存在）：

   ```sh
   node prepare.mjs https://pinfolio.example.org ../my-pinfolio-channel
   ```

   仅复制 `plugin.json`、`sh.kettu/main.js`、`README.md`、`README.zh.md`。占位域名 `pinfolio.invalid` 会在清单权限和脚本两处同时替换。仅接受小写公共 DNS 域名、HTTPS 默认端口、根路径部署；拒绝 HTTP、路径、末尾斜杠、查询参数、认证信息、自定义端口、IP、通配符和 `.invalid`。运行时手动拒绝重定向。更换域名须重新生成并重新审阅权限。

2. 在 Kettu 打开 **Marketplace → Add → From a folder or file**，选择生成的目录，核对仅包含 `bots.bridge` 与 `network:<域名>` 两项权限后安装。

## Pinfolio 侧准备

在 Pinfolio「设置 → 安全与令牌 → 受限 Agent 令牌」签发**专用**令牌，仅勾选以下 6 项 scope：

- `tasks:read`
- `tasks:write`
- `queue:claim`
- `queue:report`
- `notes:read`
- `notes:write`

不授予通配符 `*`，不勾选无关便签或项目。请同时收紧目标 Bot 在 Kettu 内的项目与工具授权。试点建议队列配置：

- 自动重试：**关闭**
- 最大尝试次数：**1**
- 租约时长：**300 秒**

## Bot 连接与一次性授权配置

1. 打开目标 Bot → **设置 › 入口**，添加 **Pinfolio 渠道**（`Pinfolio Channel`）。
2. 填写连接字段：
   - **Pinfolio Agent 令牌**（必填 secret）：上述专用 `pfa_...` 令牌（无默认值、不回显）。
   - **Worker ID**（可选，默认 `kettu-channel`）：1–128 位 ASCII 字母、数字、点、下划线、冒号或短横线。
   - **连接备注**（可选）：仅用于区分连接显示。
3. 保存并确认连接测试通过（返回唯一 `identity.id` = `pinfolio-channel:<connection.id>`）。
4. **一次性入群与角色授权**（Bot **设置 › 入口**）：
   - 允许来源 **`chatId: "pinfolio-queue"`** 入群；
   - 同意自定义角色 **`pinfolio-queue`**，权限保持 **`ask`**（涉及改动须在 Kettu 由主人审批）。
   完成这一次配置后，后续新任务将自动创建可见的独立对话，无需逐任务批准。
5. 打开插件 **Status** 页（`Marketplace → 已安装 → Pinfolio Channel`）查看连接状态、当前活动任务租约、最近 8 条脱敏历史（支持按 Task ID 筛选）以及暂停/恢复/对账操作。

## 启用、暂停与恢复

- **默认自动轮询：** `botChannel.start` 校验凭据格式并建立连接后默认自动开始轮询（空闲每 60 秒；活动任务按租约剩余约 1/3 续期心跳，范围 1–30 秒）。
- **暂停 / 恢复：** 点击 **暂停轮询** 会递增 generation 守卫、取消定时器、保持连接在线并停止新领取。若存在活动任务，会丢弃内存 `leaseProof` 并进入 `unknown`（绝不静默丢弃活动任务）。点击 **恢复自动轮询** 仅在无活动任务时可用，点击后立即执行一轮检测。
- **回复处理：** 仅处理 `connection` 匹配且 `deliveryId === operationId` 的 `botChannel.reply` 事件，其余一律忽略。
  - `accepted` / `running` / `waiting_user`：更新状态并立即发送心跳续租。
  - `done`：校验回复非空、未命中截断启发式检测、不含凭据/token/`leaseProof`；写入 Pinfolio 结果便签（保留原任务标题、`taskId`、`attemptId`、`operationId`、`channel`、`connection`、`Bot`、`keyTitle`，明确注明无 `sessionId`/`requestId`，绝不伪造 `kettu://` 链接），再调用 `queue_submit` 推进至 `in_review`。便签与提交各自使用独立幂等键，遇断线/超时/5xx 仅按原键查询 `/api/agent/operation`。
  - `failed`：调用 `queue_fail`（`retryClass: "none"`，不自动重试）。
  - 截断、空回复、含凭据或未知状态一律**停止自动提交**并进入 `unknown` 待人工处理。
- **重启 / `unknown` 恢复：** `leaseProof` 仅存于内存，重启后若存在未完成任务会立即进入 `unknown`，绝不盲目重派 `bots.inbound`。请先点 **对账（可清理已完成的本地锁）**（查询尝试状态与 `submit`/`fail` 回执；若 Pinfolio 已确认终态则直接清理本地锁），在 Kettu 核对对应 `keyTitle` 会话（必要时手工停止），并在 Pinfolio 收回/取消租约，确认副作用已处理后再点 **解除锁定并保持暂停**。之后由 owner 手动恢复轮询。

## 已知限制

- **无 `sessionId` / `requestId`：** Kettu Bot Channel API 的 `bots.inbound` 与 `botChannel.reply` 均不返回 `sessionId` 或 `requestId`。结果便签与提交摘要如实写明不可用，不伪造 `kettu://` 链接。
- **长回复截断（约 3800 / 1200 字）：** 宿主回复格式器可能截断 `payload.body`（`summary` 约 1200、`full` 约 3800）。插件仅声明 `replyModes: ["full"]`，提示 Bot 尽量 ≤ 3000 字，并在检测到疑似截断（含接近 3800 字的回复）时 fail-closed 停止自动提交。
- **取消回合无回调：** 用户在 Kettu 点击取消回合不会触发 `botChannel.reply`。请等待租约过期或在 Pinfolio 手动收回后，在 Status 页解除锁定。
- **追问留在 Kettu：** 用户在 Kettu 原生会话里的直接追问不会回传到 `botChannel.reply` 或 Pinfolio。
- **单活动任务（MVP）：** 每个插件实例同一时刻仅轮询一个目标连接、并发 1。
- **待真机验收：** 当前测试基于 fake Kettu harness。正式使用前请在隔离 Pinfolio 实例与专用测试 Bot 上完成真机端到端验证。

## 卸载与撤销令牌

1. 在插件 Status 页点击 **暂停轮询**，确认无活动任务（若有则先对账并解除锁定）。
2. 在目标 Bot 的 **设置 › 入口** 删除该连接。
3. 在 Pinfolio「设置 → 安全与令牌」撤销专用 Agent 令牌。
4. 在 Kettu **Marketplace → 已安装** 移除 **Pinfolio Channel**。

## 本地测试

在仓库根运行（无外部依赖）：

```sh
node --check integrations/kettu-channel/sh.kettu/main.js
node --test integrations/kettu-channel/test/*.test.mjs
```
