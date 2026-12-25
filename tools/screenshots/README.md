# 截图与样例数据

[总控台](../../docs/README.md) · [隔离要求](../../tests/README.md) · [示例图片](../../docs/screenshots/)

- 公开图片使用 [demo-shots.mjs](demo-shots.mjs)。从仓库根运行，先在已构建的空白隔离实例登录并写入示例数据。`BASE` 默认 http://127.0.0.1:7799，`PASSWORD` 必填且只能使用隔离口令，`OUT` 默认 docs/screenshots，建议先设为 tmp 下的预览目录。检查隐私后再提交选定图片。
- [shots-mail.mjs](shots-mail.mjs) 会改动邮箱账号，只能在专用可丢弃实例中使用。它读 `SHOT_BASE`，默认端口 7799。[shot-services.mjs](shot-services.mjs) 也读此变量，默认端口不同。
- [shots.mjs](shots.mjs) 等旧脚本写死本机 7788，不能依赖 BASE 或 SHOT_BASE 覆盖。逐个检查目标、写操作与输出路径，无法确认隔离时不要运行。
- Chromium 选择见 [chrome-path.mjs](../chrome-path.mjs)。[缩图工具](resize-shots.ps1) 会覆盖目标文件，请在副本操作。
