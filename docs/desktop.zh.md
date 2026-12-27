# Windows 桌面客户端

[总控台](README.md) · [服务端部署](deploy.zh.md) · [构建与测试](../tests/README.md) · [发布](release.md)

客户端用 Electron 连接已有 Web 服务。先验证目标站点能登录，再运行与发布版本匹配的 Windows 安装包。应用数据由目标服务保管，换机时按 [恢复手册](backup-restore.zh.md) 处理服务端数据。

## 选择目标

[resolveTargetUrl](../desktop/main.ts) 按以下顺序读取，配置变化后退出并重启客户端。

1. `PINBOARD_WEB_URL`
2. `PINBOARD_URL`
3. Electron `app.getPath('userData')` 下的 `client-config.json`，例如 `{"url":"https://example.org"}`。字段名是 `url`。
4. 默认 `http://127.0.0.1:7788`。若本机没有服务，需配置实际目标。

## 断网随手记

按 Ctrl+Alt+N 或从托盘打开随手记，即使主窗口停在离线页也能写。普通便签支持标签和置顶。选「故障复盘」时填写已知的故障编号（不是观测项编号），只写脱敏摘要，最多 4000 字。不要粘贴原始消息、网址或令牌。服务端仍执行[复盘检查](api.zh.md)。浮窗不会读取 Web 抽屉里的输入，也不缓存故障列表或附件。

按 Ctrl+Enter 或点「保存便签」。看到「草稿已存本地」后才可以退出，未提交的输入仅留在浮窗内存。可连续保存多条。顶部显示服务状态和本地剩余条数，点击可立即检测。启动、保存、浮窗聚焦、联网状态变化和每 30 秒都会检测会话，即使本地为空也会更新状态。只有待发项会提交。收到 HTTP 429 时暂停整个队列的探测与提交，依次等待 30、60、120、240 秒，最长 5 分钟。手动检测也遵守等待时间。重启会重置退避计时。登录失效请在主窗口重新登录，演示实例暂停同步。同步后刷新 Web 列表查看。

- 点「待发」可只读查看、切换到下一条或删除尚未发送的草稿，不会替换正在编辑的内容。查看期间仍自动同步。「发送中」的条目不能删除。删除失败时先核对同步状态。
- 普通便签没有服务端幂等键。若发送后断线、进程中断或无法确认结果，点「待核对」，先查服务端。已经保存就删除本地草稿，确认缺失才重新提交。
- 复盘按故障编号去重，回读正文不一致时保留本地草稿，不覆盖已有便签。编号错误或内容被拒时也进入「待核对」。可复制、修改后重新提交或删除本地副本。删除不影响服务端。
- 点「稍后」可放弃这次编辑、保留原草稿并继续写。再次点「待核对」会依次展示其余待处理项。核对期间不能切换便签类型，复盘仍要经过服务端脱敏检查。
- [主进程队列](../desktop/drafts.ts)按站点和部署路径分开，保存在 userData 下的 `drafts-v1-*.bin`。使用 Electron safeStorage 异步加密，密钥轮换时在加载后重新加密，复用桌面会话，不另存令牌。加密不可用、文件损坏或写入失败时保留输入，勿退出或覆盖原文件。登录同一 Windows 账户的程序仍可能读取草稿。
- 服务端备份不含本地草稿。队列以服务地址区分，无法识别同一地址背后更换的实例，旧草稿可能被发送到新实例。换机、清理客户端数据、回退旧版或将同一地址切到其他实例之前，先确认本地数量为零。切换地址后，回到原地址并重启才能继续同步旧队列。

## 草稿文件损坏时恢复

1. 先用原 Windows 账户和原客户端重试，排除系统密钥或磁盘权限暂时不可用。若有未保存的输入，先将它妥善保存在安全位置，再从托盘完全退出。
2. 在 userData 下备份所有 `drafts-v1-*.bin` 和对应的 `.bin.tmp`（若存在），将备份按敏感数据保管。文件名中间的 64 位小写十六进制是服务地址的 SHA-256。使用下列命令核对当前实例的文件名，把示例地址换为配置值。保留部署子路径，计算时自动忽略末尾斜杠、查询和片段。

    ```powershell
    node -e "const u=new URL(process.argv[1]); const base=u.origin+u.pathname.replace(/\/+$/, ''); console.log('drafts-v1-'+require('node:crypto').createHash('sha256').update(base).digest('hex')+'.bin')" 'https://example.org/app/'
    ```

3. 确认备份可读、哈希匹配且能接受丢失该队列的未同步内容后，仅删除 userData 中对应的损坏 `.bin` 文件。重启客户端，确认本地条数为零，再保存一条草稿验证写入。重建空队列无法找回损坏文件中的正文。不要删除其他实例的草稿，也不要用备份覆盖已有新草稿的队列。

## 隔离验收

从仓库根执行 `node tools/desktop/smoke.mjs --drafts-only`，可追加 `--electron=<路径>` 指定 Electron 可执行文件。脚本在独立 userData 中启动源码浮窗，关停临时回环服务、保存并轮看草稿、删除一条，重开队列并恢复服务，核对剩余普通便签和复盘各提交一次。此命令不需要本地 7788 实例。

### Windows 打包与升级验收

`--drafts-only` 会复制预加载脚本并在同一进程重开队列，追加 `--exe` 也不会改用安装包。打包验收分两轮，第一轮全新安装当前版，第二轮先安装支持草稿的旧版，再带着待发草稿升级。

在 Windows x64 按[测试手册](../tests/README.md)安装依赖，运行 `pnpm build:desktop`。按[打包配置](../electron-builder.yml)核对 `release/pinfolio-Setup-<版本>.exe` 和 `release/win-unpacked/resources/app.asar`。包内入口 `dist-desktop/main.js` 应能解析到 `desktop/drafts-preload.cjs`。

编译完成后可用 `pnpm exec electron-builder --win nsis --x64 --publish never` 单独复验打包。配置已统一跳过原生依赖重建，原因和适用范围见[桌面发布验收](release.md#桌面发布验收)。核对 `release/win-unpacked/resources/app-update.yml` 的 GitHub 更新源为 `528085390/pinfolio`。使用独立的 `--user-data-dir` 和回环测试服务启动 `release/win-unpacked/pinfolio.exe`，确认主窗口加载目标站点，断网重开时显示离线页。

每轮使用干净的 Windows 测试账户和独立回环服务，准备一个未关联便签的故障。清除覆盖地址的环境变量，按[选址顺序](#选择目标)配置 `client-config.json`，登录并留一条已同步的对照便签。每轮内保持同一账户、userData、服务地址和部署路径。

| 步骤 | 预期结果 |
| --- | --- |
| 停服务，按 Ctrl+Alt+N，分别保存带唯一标记的置顶便签和该故障的脱敏复盘 | 两次均提示已存本地，「待发」可轮看两条。`drafts-v1-*.bin` 不含明文标记。若用调试器检查，只有浮窗能调用 `window.drafts.status()`，主窗口无此桥 |
| 从托盘退出，等所有客户端进程结束。仅第二轮在此时运行新版 NSIS 向导，覆盖原安装目录。保持离线，从快捷方式重开 | 快捷方式指向预期目录的新版 `pinfolio.exe`，配置和目标地址保留。两条草稿仍可读，正文、置顶、故障编号无误，验证 [safeStorage 异步加解密](../desktop/drafts.ts)跨进程可用 |
| 恢复原服务，保持会话有效，不点手动同步，等待一次 30 秒轮询 | 本地归零。核对请求记录，`POST /api/notes` 和 `POST /api/incidents/<编号>/note` 各一次，复盘回读匹配。刷新后对照便签仍在 |
| 再次检测、完全退出并重开 | 本地仍为零，两处提交计数不增加。若进入「待核对」，按[断网随手记](#断网随手记)核查后再操作 |

记录两端版本和安装方式。仅覆盖解包目录时，单列 NSIS 向导、安装路径和快捷方式为待验。若旧版尚无草稿功能，升级时只检查配置和已有数据，另用支持草稿的版本验证队列保留。

## 操作与排障

- 主进程持有单实例锁。先在托盘找回隐藏窗口，完全退出请使用退出操作。窗口状态见 [window-state](../desktop/window-state.ts)，托盘见 [tray](../desktop/tray.ts)。
- 离线时核查目标 URL 与网络，再查 [离线页](../desktop/offline-page.ts) 和 [日志](../desktop/log.ts)。外链策略见 [nav](../desktop/nav.ts)，`PINBOARD_NO_OPEN_EXTERNAL=1` 禁止打开外部链接。
- 快速便签依赖 [全局快捷键](../desktop/quick-note.ts) 注册，若快捷键冲突请检查日志。更新检查由 [updater](../desktop/updater.ts) 负责。
