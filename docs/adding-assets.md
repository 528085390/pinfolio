# 便签与资产录入

[总控台](README.md) · [鉴权与端点](api.zh.md) · [历史模板与取舍](history/adding-assets-5062212.md)

先确认目标实例和授权，测试只用 [隔离实例](../tests/README.md)。在页面内或通过已鉴权的 API 操作，不直接写库或改快照。以下路径相对 API 根，示例仅展示 JSON 请求体。不要把口令、私钥或令牌写进资产或便签。

## 资产

先用 `GET /assets?q=关键词` 查重，再按名称、序列号或地址确认。资产页新建对应 `POST /assets`。成功返回 201，用返回的 id 回读核对。

```json
{"name":"示例域名","kind":"domain","vendor":"示例注册商","url":"https://example.org","expiresAt":"2027-12-31","tags":["运维","续费"]}
```

| 字段 | 录入规则 |
| --- | --- |
| `name`、`kind`、`status` | 名称去首尾空白后必填。后两项默认 device、active，界面可选项见 [资产元数据](../web/pages/assets/meta.ts) |
| `location`、`vendor`、`serial`、`url`、`notes` | 分别记录位置、供应方、序列号、链接和备注。备注里的井号不会替代标签数组 |
| `price`、`currency` | 金额传数字，留空可用 null，币种默认 CNY |
| `purchasedAt`、`expiresAt` | 建议传 YYYY-MM-DD。服务端截取前十个字符，清空传 null |
| `custom`、`tags` | 自定义字段传对象，标签传名称数组。PATCH 时若传这两个字段，应交完整目标值。省略 tags 保持原关联，空数组清空关联 |

自定义字段先查 `GET /bootstrap` 的 fields。新增字段使用 `key`、`label`、`type`、`options`，key 以英文字母开头，后续允许字母、数字与下划线。类型支持 text、number、date、url、select、bool。实现见 [资产路由](../server/routes/assets.ts)、[字段路由](../server/routes/fields.ts) 和 [标签写入](../server/db.ts)。

## 便签

在便签页输入，或向 `POST /notes` 发送以下结构。

```json
{"content":"检查域名续费 #运维 #续费","pinned":false,"done":false,"archived":false}
```

- `content` 去首尾空白后不能为空。标签以行首、空白或指定标点后的 `#` 开始，允许字母、数字、下划线、连字符和斜杠，按原文去重。详见 [extractTags](../server/tags.ts)。
- 同一行的 `Task #19`、`Attempt #11` 表示编号引用。Kettu 成果便签使用 `Task: 19 · Attempt: 11 · <operationId>`。需要数字标签时，单独写 `#11` 或 `#2024`。新建或编辑正文时同步标签，升级不回写旧便签或批量清理历史标签。
- 便签标签栏按关联便签数从高到低排列，同频按当前界面语言的名称顺序排列。输入标签名或 `#标签名` 可缩小列表，按 Esc 清空输入。点击标签筛选便签，再点一次取消。
- 先上传附件，再把返回的 URL 写入正文。保存时 [notesRoute](../server/routes/notes.ts) 同步标签与附件引用。已有资产引用按原样保留。
- 完成、置顶、归档用 `PATCH /notes/:id` 修改相应布尔值。查询含归档内容用 `archived=all`。便签和资产列表各有 500 条上限，批量导入要逐条记录 ID、检查失败响应再重试，避免重复写入。
