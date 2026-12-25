# Windows 桌面客户端

[总控台](README.md) · [服务端部署](deploy.zh.md) · [构建与测试](../tests/README.md) · [发布](release.md)

客户端用 Electron 连接已有 Web 服务。先验证目标站点能登录，再运行与发布版本匹配的 Windows 安装包。应用数据由目标服务保管，换机时按 [恢复手册](backup-restore.zh.md) 处理服务端数据。

## 选择目标

[resolveTargetUrl](../desktop/main.ts) 按以下顺序读取，配置变化后退出并重启客户端。

1. `PINBOARD_WEB_URL`
2. `PINBOARD_URL`
3. Electron `app.getPath('userData')` 下的 `client-config.json`，例如 `{"url":"https://example.org"}`。字段名是 `url`。
4. 默认 `http://127.0.0.1:7788`。若本机没有服务，需配置实际目标。

## 操作与排障

- 主进程持有单实例锁。先在托盘找回隐藏窗口，完全退出请使用退出操作。窗口状态见 [window-state](../desktop/window-state.ts)，托盘见 [tray](../desktop/tray.ts)。
- 离线时核查目标 URL 与网络，再查 [离线页](../desktop/offline-page.ts) 和 [日志](../desktop/log.ts)。外链策略见 [nav](../desktop/nav.ts)，`PINBOARD_NO_OPEN_EXTERNAL=1` 禁止打开外部链接。
- 快速便签依赖 [全局快捷键](../desktop/quick-note.ts) 注册，若快捷键冲突请检查日志。更新检查由 [updater](../desktop/updater.ts) 负责。
