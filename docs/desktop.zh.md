# Windows 桌面客户端

[总控台](README.md) · [服务端部署](deploy.zh.md) · [构建与测试](../tests/README.md) · [发布](release.md)

正式版用 Electron 连接已有 Web 服务。[Rust 桌面预览](#rust-桌面预览)独立安装，沿用选址和随手记操作。先验证目标站点能登录，再运行与发布版本匹配的 Windows 安装包。换机时按 [恢复手册](backup-restore.zh.md) 处理服务端数据，并单独核对两端的本地草稿。[English overview](desktop.md)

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

在 Windows x64 按[测试手册](../tests/README.md)安装依赖，运行 `pnpm build:desktop`。按[打包配置](../electron-builder.yml)核对 `release/pinfolio-Setup-0.16.2.exe` 和 `release/win-unpacked/resources/app.asar`。包内入口 `dist-desktop/main.js` 应能解析到 `desktop/drafts-preload.cjs`。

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

## Rust 桌面预览

### 使用与共存

安装名为 **Pinfolio Rust**。首次使用按[选择目标](#选择目标)设置地址，配置文件改放在 `%LOCALAPPDATA%\com.pinfolio.desktop.rust\client-config.json`。只填服务根地址或部署前缀，远程服务用 HTTPS，不带凭据、查询或片段。配置无效会中止启动。主窗口使用 WebView2 登录，和 Electron 分开保存会话。关闭窗口会隐藏到托盘，再次启动唤回原窗口。托盘提供显示或隐藏、随手记、刷新、浏览器打开、开机自启和退出。新窗口和站外 HTTP(S) 链接交给系统浏览器，设置 `PINBOARD_NO_OPEN_EXTERNAL=1` 可禁用。

先退出另一个客户端，避免争用 Ctrl+Alt+N。注册失败时从托盘打开浮窗。按[断网随手记](#断网随手记)操作，失焦或 Esc 隐藏浮窗，看到保存成功再退出。两端可并存，切换前在原客户端同步到本地为零并处理待核对项。**不要互拷队列、浏览器配置或 Cookie**。回退时退出预览版，用原 Electron 配置和账户重新启动。

预览版只允许 `localhost`、`127.0.0.0/8` 和 `[::1]` 使用 HTTP，其余目标（含局域网）必须使用 HTTPS。离线页默认禁止加载资源，只放行模板脚本和样式的 SHA-256 摘要。

普通便签去首尾空白后最多 100,000 个 UTF-16 单元，复盘最多 4,000 个。超长时浮窗提示并保留输入，可拆分后保存。[服务端普通便签](../server/contexts/notes/domain/note.ts)只校验非空，普通便签上限由预览端设置以控制加密队列体积。旧版已存的超长便签仍可读取和核对。

### 实现与本地数据

选用 Tauri 2 和系统 WebView2。主窗口直接加载现有登录页和应用，免去用 egui 或 Slint 重做 Web 表单、编辑器及会话流程。[构建脚本](../desktop-rs/run.mjs)用 Node 24 从现有模板生成两个临时页面，退出时清理。包内仅需浮窗、离线页和图标，无 Node 服务或自带 Chromium。Rust 插件负责单实例、窗口状态、全局快捷键和自启，托盘使用 Tauri 内建接口。只有本地浮窗获准调用[草稿命令](../desktop-rs/src/shell.rs)。

后台线程读取目标 URL 匹配的 HttpOnly `pb_session`，用 reqwest 访问 `GET /api/auth/state`，仅在已登录的非演示实例发送。请求超时 10 秒，禁用自动重定向和 HTTP 重试。启动离线时等待页每 3 秒请求重连。正常轮询间隔 30 秒，保存、浮窗聚焦或联网状态变化也会唤醒同步，429 退避优先。

| [队列状态](../desktop-rs/src/drafts.rs) | [同步与恢复](../desktop-rs/src/sync.rs) |
| --- | --- |
| `pending` | 待发。401 或 429 保留，发送中的条目禁止删除。 |
| `uncertain` | 普通便签先持久化此状态，成功后才发 `POST /api/notes`。仅 201 和有效 ID 确认成功。超时、崩溃或清理失败时先人工核对，重启不自动重发。 |
| `conflict` | 复盘按故障 ID 幂等提交到 `POST /api/incidents/<id>/note`，再 GET 同一故障。关联 ID 与去除默认可忽略字符、NFKC 规范化并去首尾空白后的正文须同时匹配。回读失败可重试，不一致则保留原稿。 |
| `rejected` | 提交遇到其他 4xx，保留本地供修改、重新提交或删除。 |

[存储](../desktop-rs/src/storage.rs)在配置同目录写 `drafts-v1-<base 的 SHA-256>.bin`，地址计算同[恢复步骤](#草稿文件损坏时恢复)。加密前的 JSON 包含 `version=1`、`base` 和 `items`，每项含 UUID、状态、正文、故障编号和置顶标志，不含会话。先写密文到同目录 `.bin.tmp`，刷盘再替换。Windows 用当前用户 DPAPI。解密或校验失败时停止使用该队列，先保留输入和原文件，用同一账户排障。服务端备份不覆盖这些文件。

Linux 验证环境使用 `$XDG_DATA_HOME/com.pinfolio.desktop.rust`（默认 `~/.local/share/com.pinfolio.desktop.rust`）。XChaCha20-Poly1305 文件以 24 字节随机 nonce 开头，后接带认证标签的密文。同目录的独立 `.key` 文件权限为 0600。能读取密钥和密文的进程可还原内容，丢失密钥将无法恢复。

### 构建与实测

Windows x64 需要 Node 24、stable Rust MSVC、Visual Studio C++ 工具及 Windows SDK、WebView2。进入 `desktop-rs/`，通过下列入口给 Cargo 提供临时页面。首次获取 crate、CLI 和安装工具需联网，预取依赖后测试和编译可追加 `--offline`。

```powershell
node run.mjs test --locked
node run.mjs run --locked
node run.mjs build --release --locked
cargo install tauri-cli --version 2.13.1 --locked
node run.mjs bundle
```

开发运行后先从托盘退出再继续打包。版本只取根 [package.json](../package.json)，非发布 crate 使用 Cargo 默认版本 0.0.0。升版后重新编译和打包即可。[run.mjs](../desktop-rs/run.mjs)每次都生成临时页面，通过 `TAURI_CONFIG` 注入版本和 `frontendDist`，打包时也把同一份配置传给 Tauri CLI 的 `--config`。输出见 `target/release/pinfolio-rs.exe` 和 `target/release/bundle/nsis/`。

**Windows x64 原生实测（0.6.5）**。[`desktop-rs.yml` 运行 52103107654](https://github.com/528085390/pinfolio/actions/runs/52103107654) 在提交 `06d841446efd3d0fd4e5cd5a89ee881a4b471143` 上生成的 `sizes.txt` 记录了以下两份文件。Electron 安装包约 125 MB。Rust 安装包不含系统 WebView2，缺少运行时时需联网下载。

| Windows x64 产物 | 字节 | MiB | SHA-256 |
| --- | ---: | ---: | --- |
| `Pinfolio Rust_0.6.5_x64-setup.exe`（NSIS） | 1,765,718 | 1.68 | `DFC90D67895F5C4E495D0781268876C44F1D395B2181FB0CFDEC1E80E86867F1` |
| `pinfolio-rs.exe` | 5,731,840 | 5.47 | `819D224458A8D79BB21B20701E881CFFA459F98C235742CEB41C736E4C9CD621` |

本次升版至 0.16.2 未重新打包 Rust 预览版。上表数据仅适用于 0.6.5。核对其他提交时，按[发布手册](release.md#rust-预览版复核)取得对应的 Windows 原生工作流产物，以提交和版本均匹配的 `sizes.txt` 为准。

**phx-arm 历史记录（0.6.5）**。下表对应更早的提交 `3343d472df49a9172b26ba10db2e64d0ced79666`，环境为 Linux ARM64、Rust 1.101.0、cargo-xwin 0.25.0、Tauri CLI 2.13.1。两项 Windows 产物均在 Linux 上交叉构建。

| 产物 | 字节 | MiB | SHA-256 |
| --- | ---: | ---: | --- |
| Linux ARM64 release 主程序 | 9,512,168 | 9.07 | `4219575d5a11e1529a5adfd60cc2d92a6ef6e6168403c3a8d5ce0dc58ae8805a` |
| Windows x64 MSVC 主程序 | 5,711,360 | 5.45 | `dfc200739b3a2998a737bc9963e44cfaa3bc19859511f1e7bde1390dc9a8ff82` |
| Windows x64 NSIS 安装包（未签名） | 1,898,612 | 1.81 | `6b3dee31322cdd32c5c28b5655bd90cc0e69507ac1170a3757dc9fb8bdeede47` |

Linux 的隔离冒烟中，进程树 PSS 单次采样约为离线 368 MiB、打开浮窗 490 MiB、重启后在线 309 MiB。Xvfb 下的 WebKitGTK 和 Windows WebView2 环境不同，Windows 常驻内存和实际安装仍待同机验收。

### 验收与发布切换

1. Linux 验证机需 GTK、WebKitGTK 4.1、AppIndicator、OpenSSL 开发库及 Python 3、DBus、Xvfb、xauth、Openbox、xdotool。执行上述测试和 release 编译，再运行 `dbus-run-session -- xvfb-run -a python3 tools/smoke-linux.py`。[脚本](../desktop-rs/tools/smoke-linux.py)使用临时主目录与回环假服务，模拟掉线、快捷键保存、进程重启、HttpOnly 登录和自动补发，核对只写一次。
2. 按[发布手册](release.md#rust-预览版复核)核对 Windows 原生工作流的触发条件和目标提交。工作流将三个 Action 固定到提交 SHA，只上传 Actions 产物。
3. 预览版手动安装新版。下列 Windows 原生项目均须验收，Linux 冒烟与交叉打包不能替代。逐项通过并确定签名、更新源和资产名后，另按[发布手册](release.md)切换。当前标签发布和自动更新仍归 Electron。

#### Windows 原生验收清单

- [ ] 记录 Windows、WebView2 和工作流运行编号。核对 `sizes.txt` 中的提交与版本，用 `Get-FileHash -Algorithm SHA256` 和文件长度复核两个 exe。确认原生 Cargo 测试覆盖 DPAPI 加解密及损坏文件保护。
- [ ] 用隔离的普通用户和回环测试服务全新安装 NSIS，核对安装路径、快捷方式、二次启动、关窗隐藏、托盘恢复和快捷键被占用时的菜单入口。
- [ ] 主窗口登录后验证 WebView2 的 HttpOnly 会话能同步。注销或过期后新草稿只落本地，重新登录后自动补发。检查非回环 HTTP 被拒，断网等待页能重试。
- [ ] 按[两轮验收表](#windows-打包与升级验收)改用 Rust 配置目录和 DPAPI，离线保存便签与复盘，完全退出并重启，再带待发项覆盖升级。核对无明文、同账户解密、断线不重复、复盘冲突保留及超长提示。没有可升级前版时保留待验。
- [ ] 连续切换两次「开机自启」，每次重开托盘核对勾选态和 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`。启用后条目指向当前 exe，禁用后条目消失。重启应用后仍一致，操作失败时与系统实际状态一致。
- [ ] 在同机同站点、相同窗口状态下统计两端进程树内存。清空待发和待核对项，卸载预览版，核对自启项和快捷方式，确认 Electron 仍可登录并正常使用。
