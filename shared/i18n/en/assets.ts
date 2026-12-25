// 资产页（列表、表格、卡片、登记/编辑抽屉）的英文译文。
// 只收本区域的文案；公共词在 common.ts，外壳在 shell.ts。
import type { Dict } from '../core'

const plural = (n: unknown, one: string, many: string) => (Number(n) === 1 ? one : many)

export const assets: Dict = {
  // 顶部四格与到期引导
  '资产总数': 'Total assets',
  '件': 'items',
  '30 天内到期': 'Expiring in 30 days',
  '项': 'items',
  '已过期': 'Expired',
  '到期提醒': 'Expiry alerts',
  '有 {expired} 项已过期、{soon} 项即将到期，建议优先处理':
    '{expired} expired and {soon} expiring soon — review them first',
  '有 {expired} 项资产已过期，点右侧一键定位':
    '{expired} expired assets — click to filter',
  '有 {soon} 项资产将在 30 天内到期':
    '{soon} assets expiring within 30 days',
  '仅看已过期 ({n})': 'Expired only ({n})',
  '仅看临期 ({n})': 'Expiring soon ({n})',
  '显示全部': 'Show all',
  '切换视图': 'Switch view',

  // 筛选行 / 标签栏
  '节点': 'Node',
  '订阅': 'Subscription',
  '所有状态': 'All statuses',
  '搜索名称/序列号/备注': 'Search name / serial / notes',
  '卡片视图': 'Card view',
  '表格视图': 'Table view',
  '全部标签': 'All tags',
  '{name}：{n} 条资产': (v) => `${v.name}: ${v.n} ${plural(v.n, 'asset', 'assets')}`,

  // 空态
  '没有匹配的资产': 'No assets match',
  '还没有登记资产': 'No assets yet',
  '换个筛选条件试试。': 'Try a different filter.',
  '设备、服务器、域名、订阅账号——都记在这里。字段可以自己加。':
    'Devices, servers, domains, subscriptions — all tracked here. You can add your own fields.',
  '登记第一件': 'Register the first one',

  // 卡片 / 表格
  '序列号': 'Serial',
  '位置': 'Location',
  '供应商': 'Vendor',
  '到期': 'Expires',

  // 登记 / 编辑抽屉
  '例如 my-server / ThinkPad X1': 'e.g. my-server / ThinkPad X1',
  '类型': 'Type',
  '状态': 'Status',
  '位置 / 归属': 'Location / owner',
  '阿里云 cn-beijing / 书房': 'aliyun cn-beijing / study',
  '阿里云 / 京东': 'Aliyun / JD',
  '序列号 / 编号': 'Serial / no.',
  'SN / 订单号 / 账号 ID': 'SN / order no. / account ID',
  '价格': 'Price',
  '购买日期': 'Purchased on',
  '到期 / 续费日': 'Expires / renews on',
  '链接': 'Link',
  '打开': 'Open',
  '空格或逗号分隔，会自动创建新标签': 'Separate with spaces or commas; new tags are created automatically',
  '服务器 阿里云': 'server aliyun',
  '支持 Markdown': 'Markdown supported',
  '配置、用途、注意事项…': 'Config, purpose, things to watch out for…',
  '备注预览': 'Notes preview',
  '是': 'Yes',

  // 关联便签
  '关联便签': 'Linked notes',
  '还没有关联便签。': 'No linked notes yet.',
  '解除关联': 'Unlink',
  '给这件资产记一条便签…': 'Jot a note about this asset…',
  'Ctrl/⌘ + Enter 添加': 'Ctrl/⌘ + Enter to add',
  '添加': 'Add',
  '创建于 {created} · 更新于 {updated}': 'Created {created} · updated {updated}',
  '参考价': 'List price',

  // 抽屉标题 / 校验与确认
  '登记新资产': 'Register new asset',
  '资产详情': 'Asset details',
  '名称不能为空': 'Name cannot be empty',
  '删除「{name}」？关联的便签会保留，但会解除关联。': 'Delete “{name}”? Linked notes are kept, but unlinked.',

  // 运维观测联动
  '运维观测关联': 'Linked telemetry',
  '点击一键填入': 'Click to apply suggestion',
  '主机 [{hostId}]': (v) => `host [${v.hostId}]`,
  '观测项 [{count}] 个': (v) => `${v.count} monitor${Number(v.count) === 1 ? '' : 's'}`,
  '检测到匹配: {details} (点击一键填入)': (v) => `Match detected: ${v.details} (click to apply)`,
  '关联主机': 'Linked host',
  '关联到主机指标中的节点': 'Link to a node in host metrics',
  '无（未关联主机）': 'None (no linked host)',
  '勾选与该资产关联的探活监测项': 'Select probes linked to this asset',
  '未配置或已移除': 'Not configured or removed',
  '清空选择': 'Clear selection',
  '主机指标': 'Host metrics',
  '主机指标：{id}': 'Host metrics: {id}',
  '在线': 'Online',
  '已暂停': 'Paused',
  '陈旧': 'Stale',
  '离线': 'Offline',
  '前往主机页': 'Go to hosts',
  '内存': 'Memory',
  '负载': 'Load',
  '主机「{id}」未配置或已移除': 'Host "{id}" not configured or removed',
  '观测状态': 'Monitor status',
  '前往观测台': 'Go to monitors',
  '观测项 #{id} 未配置或已移除': 'Monitor #{id} not configured or removed',
  '延迟': 'Latency',
  '24h 可用率': '24h uptime',
  '观测完成': 'Check completed',
  '观测失败': 'Check failed',
  "到期统计排除退役资产。今日至第 30 天计入即将到期，今日之前计入已过期。": "Expiry counts exclude retired assets. Due soon includes today through day 30. Earlier dates are overdue.",
}
