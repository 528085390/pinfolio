# Linux 主机指标采集

[总控台](../../docs/README.md) · [指标源与安装器配置](../../docs/deploy.zh.md#运行参数)

[采集脚本](node-metrics.sh) 由 [systemd timer](node-metrics.timer) 每分钟运行一次。[服务端轮询](../../server/metrics/poll.ts) 独立按分钟读取 JSON。按源地址选用以下方式。

- `ssh:/var/lib/node-metrics` 对应采集端 `file:///var/lib/node-metrics`。采集机本地写文件，服务端通过系统 ssh 客户端读取，目标优先用主机 address，其次 id。
- HTTP 拉取的 base 使用带结尾斜线的 `https://example.org/metrics/<token>/`。服务端直连拉取且不跟随跳转，内网源先配置[探针目标白名单](../../docs/deploy.zh.md#探针目标白名单)。采集端向对应的 metrics-ingest 路径 PUT。接收侧参考 [nginx 示例](nginx-metrics.conf)，保护含凭据的命令。

## 安装与验证

主机页登记后检查 [接入指令](../../server/metrics/onboard.ts) 的目标地址。也可在目标机审查脚本后，从本目录执行 `sudo bash install.sh file:///var/lib/node-metrics example-host`，另可传两个用引号包裹的空格分隔列表，依次为 WATCH_UNITS 和 DISK_PATHS。HOST_ID 应与登记 id 一致。

检查 `/etc/node-metrics.conf`、`systemctl status node-metrics.timer`、`/usr/local/bin/node-metrics.sh --print` 和主机页样本时间。修改源文件后在本目录执行 `node build-install.mjs`，再用 `node build-install.mjs --check` 校验并更新受托管的安装器。回滚时先停用 timer，备份配置和数据，再按 [安装脚本](install.sh) 核对需移除的文件。

## 采集字段

```json
{"host":"oj","ts":1792665851,"uptime_s":99191,"kernel":"6.12.0-…","os":"Oracle Linux Server 9.8",
 "cores":2,"load":[0.00,0.00,0.00],"cpu_pct":1.5,
 "mem":{"total_kb":968600,"avail_kb":582484,"used_pct":39.9,"swap_total_kb":2097148,"swap_used_pct":0.1},
 "network":{"rx_bytes":206107726,"tx_bytes":232138673,"rx_rate":146.5,"tx_rate":151.0,"tcp":53,"monthly_rx_bytes":586,"monthly_tx_bytes":604,"month":"2026-11"},
 "disk":[{"path":"/","total":31608274944,"used":8553672704,"pct":28}],
 "failed_units":0,"units":{"xray":"active","memwatch":"active"},
 "top":[{"comm":"rsyslogd","rss_kb":100500}]}
```

- CPU 是 `/proc/stat` 两次采样（1 秒窗口）的 总量与空闲量的增量，不是 `top` 的瞬时值。
- `top` 的字段名是 **`rss_kb`**（不是 `rss`），只取 `comm`、不含参数（避免把命令行里的 token 带出去）。
- 网络字段来自 `/proc/net/dev`（排除 `lo`）：`rx_bytes` / `tx_bytes` 是开机以来累计，`rx_rate` / `tx_rate` 是相对上一帧的 bytes/s；`monthly_rx_bytes` / `monthly_tx_bytes` 是本月累计，跨月或首次运行从 0 开始。月度状态文件是 JSON 同目录的 `.HOST_ID.net`，删除它只会让本月统计重新开始。
- `tcp` 是 `/proc/net/tcp` + `/proc/net/tcp6` 中 state=01（ESTABLISHED）的条数，不含 LISTEN；它表示当前已建立连接数，不是“线路数”。
- 整条 JSON 在 pinfolio 里**原样存进 `host_metrics.data` 列，不拆字段**——这里加字段不用改服务端。

## 常见坑

- **CRLF 会让脚本在服务器上直接语法错**（`line 62: syntax error near unexpected token 'do\r'`）。Windows 工作区检出的是 CRLF，
  所以 `build-install.mjs` 读源文件时会 `replace(/\r\n/g, '\n')`；手动 `scp`/上传 `node-metrics.sh` 时也要先 `sed 's/\r$//'`。
- **改了采集脚本忘了重新打包**：`build-install.mjs --check` 会报「生成物与源文件不一致」（见 `docs/pitfalls.md` 第 38 条）。
