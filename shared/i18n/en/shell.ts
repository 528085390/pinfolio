// 外壳层（侧栏、顶栏、命令面板、异常通知）与页面标题/副标题。
// 这些文案切语言时必须立刻变，所以都走 t()；页面内部的长文案按页拆到别的文件。
import type { Dict } from '../core'

export const shell: Dict = {
  // 页面名（侧栏导航、顶栏标题、命令面板共用一套说法）
  '24h {p}%': '24h {p}%',
  'SQLite: data/pinboard.db': 'SQLite: data/pinboard.db',
  '更多': 'More',
  '默认首页': 'Start page',
  '待办、验收、事件与续费': 'Tasks, reviews, events and renewals',
  '暂无事项': 'Nothing here right now',
  '今日截止': 'Due today',
  '紧急概览': 'Urgent summary',
  '今日截止 {n}': '{n} due today',
  '逾期任务 {n}': (v) => `${v.n} overdue ${Number(v.n) === 1 ? 'task' : 'tasks'}`,
  '严重事件 {n}': (v) => `${v.n} critical ${Number(v.n) === 1 ? 'event' : 'events'}`,
  '未处理的严重事件': 'New critical events',
  '近期续费（30 天内）': 'Renewals in the next 30 days',
  '快速收录': 'Quick capture',
  '跳过示例': 'Skip example',
  '查看示例': 'Show example',
  '试一试：收录 → 任务 → 交付 → 验收': 'Try it out · Capture → Task → Delivery → Review',
  '在下方收录“整理本周周报”，查看记录并转为待办。打开任务，自己完成或指派给 Agent。填好交付说明并提交验收，再到协作面板通过或退回。': 'Capture “Write the weekly report” below. Open the entry and turn it into a task. Do it yourself or assign an Agent. Add a delivery summary, submit for review, then approve or request changes in Collaboration.',
  '便签': 'Notes',
  '邮件': 'Mail',
  '资产': 'Assets',
  '资产台账': 'Assets',
  '观测': 'Monitors',
  '观测台': 'Monitors',
  '主机': 'Hosts',
  '主机指标': 'Host metrics',
  '服务': 'Services',
  '备份': 'Backups',
  '设置': 'Settings',

  // 顶栏副标题
  '{n} 条便签': (v) => `${v.n} ${Number(v.n) === 1 ? 'note' : 'notes'}`,
  '{n} 条归档': (v) => `${v.n} archived`,
  '{n} 个邮箱': (v) => `${v.n} ${Number(v.n) === 1 ? 'mailbox' : 'mailboxes'}`,
  '{n} 封未读': (v) => `${v.n} unread`,
  '共 {n} 封': (v) => `${v.n} total`,
  '多邮箱合并收件箱 · 只读': 'Merged inbox · read-only',
  '{n} 件资产': (v) => `${v.n} ${Number(v.n) === 1 ? 'asset' : 'assets'}`,
  '{n} 件在用': (v) => `${v.n} active`,
  'Kuma 探测后端 · 每 30 秒刷新': 'Kuma probe backend · refreshes every 30s',
  '{up}/{total} 正常': '{up}/{total} up',
  '{n} 异常': (v) => `${v.n} down`,
  '服务器指标 · 每 1 分钟采集': 'Server metrics · collected every minute',
  '{up}/{total} 在线': '{up}/{total} online',
  '{n} 台暂停': (v) => `${v.n} paused`,
  '{n} 台陈旧': (v) => `${v.n} stale`,
  '服务器 ↔ 服务部署关系 · 不探测': 'Server ↔ service deployments · no probing',
  '本机文件 + 远程数据库 · 每天 03:00': 'Local files + remote databases · daily at 03:00',
  '字段、标签、账号与安全': 'Fields, tags, account and security',

  // 设置页外观卡（风格 + 折射 + 主题 + 语言）
  '外观': 'Appearance',
  '风格': 'Style',
  '暖纸': 'Paper',
  '玻璃': 'Glass',
  '折射': 'Refraction',
  '标准': 'Standard',
  '实验特性：Chromium 尚未修好 backdrop-filter 的位移贴图，翻开会有约 12px 整体错位':
    'Experimental: Chromium does not yet feed displacement maps into backdrop-filter, so enabling this shifts the background by about 12px',
  '背景': 'Background',
  '壁纸地址': 'Wallpaper URL',
  '壁纸只在玻璃风格下生效：图片放在 web/public/wallpapers/，或填完整链接；相对路径按当前地址解析':
    'Wallpapers only apply to the glass style. Drop the image in web/public/wallpapers/ or paste a full URL; relative paths resolve against the current address',
  '主题': 'Theme',
  '语言': 'Language',
  '浅色': 'Light',
  '深色': 'Dark',
  '跟随系统': 'System',
  '中文': 'Chinese',

  // 侧栏底部
  '数据只存在本机': 'Data stays on this machine',
  '切换深浅色': 'Toggle light / dark',
  '退出登录': 'Sign out',
  '服务器 ↔ 服务部署关系': 'Server ↔ service deployment map',

  // 顶栏搜索按钮与导航分组
  '主导航': 'Primary navigation',
  '工作区': 'Workspace',
  '运维观测': 'Operations',
  '系统': 'System',
  '快速搜索 / 命令': 'Quick search / commands',
  '搜索或跳转…': 'Search or jump to…',
  '选择': 'Select',

  // 演示站横幅
  '演示站': 'Live demo',
  '这是 pinfolio 的公开演示，数据都是示例；每天{reset}自动重置，改动不会保留。':
    'This is the public pinfolio demo — everything here is sample data, reset daily at {reset}. Your changes will not be kept.',
  '源码': 'Source',
  // 接口错误横幅（服务端返回的文案自己已经是目标语言）
  '接口出错：{msg}': 'API error: {msg}',

  // 命令面板
  '搜索便签、资产，或执行命令…': 'Search notes, assets, or run a command…',
  '搜索请求过大': 'Search request too large',
  '搜索参数无效': 'Invalid search parameters',
  '搜索任务、收件箱、项目、便签等或执行命令…': 'Search tasks, inbox, projects, notes, assets, services, monitors or run a command…',
  '搜索便签、资产、服务、观测或执行命令…': 'Search notes, assets, services, monitors or run a command…',
  '账号 #{account} · {folder} · UID {uid}': 'Account #{account} · {folder} · UID {uid}',
  '本地邮件': 'Local mail',
  '包含本地邮件': 'Include local mail',
  '加载更多{group}': 'Load more · {group}',
  '加载失败，重试加载{group}': 'Could not load more · Retry {group}',
  '搜索中…': 'Searching…',
  '新建便签': 'New note',
  '回到便签页，直接写': 'Jump to the notes page and start writing',
  '多邮箱合并收件箱（只读）': 'Merged inbox from all mailboxes (read-only)',
  '登记资产': 'Register asset',
  '打开资产登记表单': 'Open the asset form',
  '看所有观测项的实时状态': 'Live status of every monitor',
  '6 台服务器的 CPU / 内存 / 磁盘 / 服务': 'CPU / memory / disk / services on 6 servers',
  '服务器 ↔ 服务的部署关系（不做探测）': 'Server ↔ service deployment map (no probing)',
  '自定义字段 / 标签 / 主题': 'Custom fields / tags / theme',
  '导出 JSON 备份': 'Export JSON backup',
  '结果': 'Results',
  '命令': 'Commands',
  '没有找到「{q}」': 'No results for “{q}”',

  // 观测异常通知
  '观测异常通知': 'Monitor alerts',
  '点击跳到观测台对应卡片': 'Click to jump to the card on the monitors page',
  '关闭通知': 'Dismiss alert',
  '打开观测台看全部': 'Open the monitors page to see them all',
  '还有 {n} 条异常 · 查看全部': (v) =>
    `${v.n} more ${Number(v.n) === 1 ? 'alert' : 'alerts'} · view all`,
  '搜索失败，请稍后重试': 'Search failed. Try again later.',
}
