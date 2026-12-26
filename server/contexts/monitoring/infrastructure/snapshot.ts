import { currentLocale, t } from '../../../i18n.js'
import { redactUrl } from '../domain/redact.js'
import { redactLogText } from '../../../secrets/crypto.js'
import fs from 'node:fs'
import path from 'node:path'
import { parsePolicy, POLICY_PRESETS } from '../domain/policy.js'
import type { MonitorRepository } from '../domain/repositories.js'
import type { HeartbeatRow, MonitorRow } from '../domain/types.js'

export const TYPE_LABEL: Record<string, string> = {
  http: 'HTTP',
  get port() { return t('TCP 端口') },
  get ssh() { return t('SSH 命令') },
  push: 'Push',
}

const pad = (n: number) => (n < 10 ? '0' + n : String(n))

export function fmtLocal(d: Date): string {
  return (
    d.getFullYear() +
    '-' +
    pad(d.getMonth() + 1) +
    '-' +
    pad(d.getDate()) +
    ' ' +
    pad(d.getHours()) +
    ':' +
    pad(d.getMinutes())
  )
}

export function cell(v: any): string {
  if (v === null || v === undefined || v === '') return '—'
  return String(v).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim()
}

export function formatTarget(m: Partial<MonitorRow>): string {
  if (m.type === 'http') {
    const url = redactUrl(m.url || '')
    // URL 序列化会给裸域名补斜杠，快照沿用录入时的显示格式。
    const target = url === m.url + '/' ? url.slice(0, -1) : url
    return target + (m.keyword ? t('　关键词「{keyword}」', { keyword: redactLogText(m.keyword) }) : '')
  }
  if (m.type === 'port') {
    return redactLogText(m.hostname) + ':' + (m.port || '')
  }
  if (m.type === 'ssh') {
    const user = m.ssh_username ? redactLogText(m.ssh_username) + '@' : ''
    return (
      user +
      redactLogText(m.hostname) +
      ':' +
      (m.port || 22) +
      (m.ssh_command ? '　' + redactLogText(m.ssh_command) : '')
    )
  }
  if (m.type === 'push') {
    return '—'
  }
  return redactUrl(m.url || '') || m.hostname || '—'
}

function canon(v: any): string {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']'
  if (v && typeof v === 'object') {
    return (
      '{' +
      Object.keys(v)
        .sort()
        .map((k) => JSON.stringify(k) + ':' + canon(v[k]))
        .join(',') +
      '}'
    )
  }
  return JSON.stringify(v)
}

function withoutTimeZone(v: any): any {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v
  const out: Record<string, any> = {}
  for (const [k, val] of Object.entries(v)) {
    if (k === 'timeZone') continue
    out[k] = val
  }
  return out
}

export function formatPolicyLabel(json: string | null | undefined): string {
  const parsed = parsePolicy(json)
  if (parsed.error || !parsed.policy) return '-'
  const p = parsed.policy
  const key = canon(p)
  for (const [name, preset] of Object.entries(POLICY_PRESETS)) {
    if (canon(preset) === key) return name
    if (preset.timeZone && !p.timeZone && canon(withoutTimeZone(preset)) === key) {
      return t('{name}（本地时区）', { name })
    }
  }

  const rules = p.interval && Array.isArray(p.interval.rules) ? p.interval.rules.length : 0
  let label: string
  if (rules > 0) label = 'custom(' + rules + ' rules)'
  else if (p.interval && typeof p.interval.default === 'number') label = 'fixed ' + p.interval.default + 's'
  else label = 'custom'
  return p.gate ? 'gate+' + label : label
}

export function renderMonitorSnapshot(
  monitors: MonitorRow[],
  latestBeats: Map<number, HeartbeatRow>,
  now?: Date
): string {
  const currentDate = now instanceof Date ? now : new Date()

  let latestHbTime: Date | null = null
  for (const hb of latestBeats.values()) {
    if (hb.time) {
      const d = new Date(hb.time)
      if (!isNaN(d.getTime())) {
        if (!latestHbTime || d.getTime() > latestHbTime.getTime()) latestHbTime = d
      }
    }
  }

  const active = monitors.filter((m) => m.active)
  const inactive = monitors.filter((m) => !m.active)

  const typeCounts = new Map<string, number>()
  for (const m of monitors) {
    const label = TYPE_LABEL[m.type] || m.type
    typeCounts.set(label, (typeCounts.get(label) || 0) + 1)
  }
  const typeSummary = [...typeCounts.entries()].map(([k, v]) => `${k} ${v}`).join(' / ')

  const grouped = new Map<string, MonitorRow[]>()
  const ungrouped: MonitorRow[] = []

  for (const row of monitors) {
    const m = { ...row, name: redactLogText(row.name), description: redactLogText(row.description) }
    const g = (row.group_name || '').trim()
    if (!g) ungrouped.push(m)
    else {
      if (!grouped.has(g)) grouped.set(g, [])
      grouped.get(g)!.push(m)
    }
  }

  const groupKeys = [...grouped.keys()].sort((a, b) => {
    if (a === '本机') return -1
    if (b === '本机') return 1
    return a.localeCompare(b, 'zh-CN')
  })

  // 用原分组键取行，避免两个遮罩后同名的分组被合并。
  const sortedGroupNames = groupKeys.map(redactLogText)
  const lines: string[] = []
  lines.push(t('# 观测台快照'))
  lines.push('')
  lines.push(t('> 由 `server/monitor/snapshot.ts` 自动生成，**不要手改**——改完观测项会自动整份重写。'))
  lines.push(t('> 用途：新会话先读这一份就能看到全部观测项与分组，不必查库。'))
  lines.push('>')
  lines.push(t('> 生成时间：{time}　｜　最后心跳：{last}', {
    time: fmtLocal(currentDate), last: latestHbTime ? fmtLocal(latestHbTime) : '—',
  }))
  lines.push(t('> 实时状态：pinboard 观测页 http://127.0.0.1:7788/（侧栏「观测」）'))
  lines.push(t('> 库：pinboard.db'))
  lines.push('')
  lines.push(t('## 概览'))
  lines.push('')
  lines.push(t('- 观测项 **{total}** 个（启用 {active} / 停用 {inactive}）：{types}', {
    total: monitors.length, active: active.length, inactive: inactive.length, types: typeSummary,
  }))
  const names = sortedGroupNames.join(currentLocale() === 'en' ? ', ' : '、')
  const groups = t('- 分组 {n} 个：{names}', { n: sortedGroupNames.length, names })
  lines.push(groups + (ungrouped.length ? t('　｜　未分组 {n} 个', { n: ungrouped.length }) : ''))
  lines.push(t('- 默认节奏：间隔 60 秒；超时 HTTP 10–20 / TCP 20 / SSH 30；重试 HTTP 1 / SSH 2（首次 SSH 握手易超时，故多一次重试）'))
  lines.push(t('- 判 UP 规则：HTTP 2xx（可带关键词）、TCP 端口能连上、SSH 命令退出码 0'))
  lines.push('')

  const disabled = t('（已停用）')
  function appendTable(list: MonitorRow[]) {
    lines.push(t('| id | 名称 | 类型 | 目标 | 间隔 | 超时 | 重试 | 策略 | 说明 |'))
    lines.push('|---:|---|---|---|---:|---:|---:|---|---|')
    for (const m of list) {
      lines.push(
        `| ${m.id} | ${cell(m.name)} | ${cell(TYPE_LABEL[m.type] || m.type)} | ${cell(formatTarget(m))} | ${cell(m.interval)}s | ${cell(m.timeout)}s | ${cell(m.maxretries)} | ${cell(formatPolicyLabel(m.policy_json))} | ${cell(m.description)}${m.active ? '' : disabled} |`
      )
    }
    lines.push('')
  }

  for (const [index, groupName] of sortedGroupNames.entries()) {
    const list = grouped.get(groupKeys[index]) || []
    lines.push(t('## {group}（{n} 项）', { group: groupName, n: list.length }))
    lines.push('')
    appendTable(list)
  }

  if (ungrouped.length > 0) {
    lines.push(t('## 未分组（观测页看不到，需要 attach）'))
    lines.push('')
    appendTable(ungrouped)
  }

  lines.push(t('## 维护入口'))
  lines.push('')
  lines.push(t('- 观测界面：pinboard 观测页 http://127.0.0.1:7788/'))
  lines.push(t('- 抽屉配置：可在抽屉直接编辑、暂停、删除或立即观测'))
  lines.push('')

  return lines.join('\n')
}

export function writeMonitorSnapshot(
  snapshotPath: string,
  store: MonitorRepository,
  now?: Date
): void | Promise<void> {
  const monitorsOrPromise = store.getAllMonitors()
  if (monitorsOrPromise instanceof Promise) {
    return (async () => {
      const monitors = await monitorsOrPromise
      const latestBeats = await store.getLatestHeartbeats(monitors.map((m) => m.id))
      const markdown = renderMonitorSnapshot(monitors, latestBeats, now)
      const dir = path.dirname(snapshotPath)
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(snapshotPath, markdown, 'utf8')
    })()
  }
  const monitors = monitorsOrPromise
  const latestBeats = new Map<number, HeartbeatRow>()
  for (const m of monitors) {
    const hb = store.getLatestHeartbeat(m.id)
    if (hb && !(hb instanceof Promise)) latestBeats.set(m.id, hb)
  }

  const markdown = renderMonitorSnapshot(monitors, latestBeats, now)
  const dir = path.dirname(snapshotPath)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(snapshotPath, markdown, 'utf8')
}
