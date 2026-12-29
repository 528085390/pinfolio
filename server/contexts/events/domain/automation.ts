import { ValidationError } from '../../../shared/domain/errors.js'
import { deriveDedupKey, positive, sanitizeSummary, type Row } from './event.js'
import {
  triggers, priorities, severities, handling, incidents,
  type ActionSpec, type Spec, type Rule, type Fact, type Preview,
} from '../../../../shared/automation.js'

export function invalid(): never { throw new ValidationError('Invalid automation input') }
export function fields(input: unknown, keys: string[]): Row {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).some(k => !keys.includes(k))) invalid()
  return input as Row
}
function choice<T extends string>(v: unknown, allowed: readonly T[]): T {
  return allowed.includes(v as T) ? v as T : invalid()
}
function text(v: unknown, max: number) {
  if (typeof v !== 'string' || !v.trim() || v.length > max || /[\u0000-\u001f\u007f]/.test(v)) invalid()
  return v.trim()
}

export function parseSpec(input: Row): Spec {
  fields(input, ['name', 'triggerSpec', 'conditionSpec', 'actionSpecs'])
  const type = choice(fields(input.triggerSpec, ['type']).type, triggers)
  const source = type.split('.')[0]
  const raw = fields(input.conditionSpec ?? {}, ['resourceId', 'tag', 'status', 'priority', 'severity', 'incident', 'from', 'to'])
  const c: Spec['conditionSpec'] = {}
  if (raw.resourceId !== undefined) c.resourceId = text(raw.resourceId, 128)
  if (raw.tag !== undefined) c.tag = ['asset', 'monitor'].includes(source) ? text(raw.tag, 80) : invalid()
  if (raw.status !== undefined) c.status = choice(raw.status, handling)
  if (raw.severity !== undefined) c.severity = choice(raw.severity, severities)
  if (raw.priority !== undefined) c.priority = source === 'task' ? choice(raw.priority, priorities) : invalid()
  if (raw.incident !== undefined) c.incident = source === 'monitor' ? choice(raw.incident, incidents) : invalid()
  if (raw.from !== undefined || raw.to !== undefined) {
    c.from = text(raw.from, 5)
    c.to = text(raw.to, 5)
    if (c.from === c.to || ![c.from, c.to].every(t => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(t))) invalid()
  }
  if (!Array.isArray(input.actionSpecs) || !input.actionSpecs.length || input.actionSpecs.length > 3) invalid()
  const actionSpecs = input.actionSpecs.map((v): ActionSpec => {
    const a = fields(v, ['id', 'title', 'priority', 'status', 'channelId'])
    if (a.id === 'task') {
      fields(a, ['id', 'title', 'priority'])
      const title = text(a.title, 200)
      if (/[{}]/.test(title.replace(/\{(summary|type|resourceId|eventId)\}/g, '')) || sanitizeSummary(title) !== title) invalid()
      return { id: 'task', title, priority: choice(a.priority ?? 'normal', priorities) }
    }
    if (a.id === 'suggest') {
      fields(a, ['id', 'status'])
      return { id: 'suggest', status: choice(a.status, ['acknowledged', 'resolved'] as const) }
    }
    if (a.id === 'notify' && source === 'monitor') {
      fields(a, ['id', 'channelId'])
      return { id: 'notify', channelId: positive(a.channelId) }
    }
    return invalid()
  })
  if (new Set(actionSpecs.map(a => a.id)).size !== actionSpecs.length) invalid()
  return { name: text(input.name, 100), triggerSpec: { type }, conditionSpec: c, actionSpecs }
}

export function evaluate(rule: Rule, event: Fact): Preview {
  const c = rule.conditionSpec
  const reasons: string[] = []
  if (event.type !== rule.triggerSpec.type) reasons.push('type')
  if (event.automated) reasons.push('loop')
  if (event.missing && c.resourceId) reasons.push('unavailable')
  for (const key of ['resourceId', 'status', 'severity', 'priority', 'incident'] as const) {
    if (c[key] && c[key] !== event[key]) reasons.push(key)
  }
  if (c.tag && !event.tags.includes(c.tag)) reasons.push('tag')
  if (c.from && c.to) {
    const d = new Date(event.occurredAt)
    const at = [d.getHours(), d.getMinutes()].map(n => String(n).padStart(2, '0')).join(':')
    const inside = c.from < c.to ? at >= c.from && at < c.to : at >= c.from || at < c.to
    if (!inside) reasons.push('window')
  }
  const vars: Record<string, string> = { type: event.type, resourceId: event.resourceId, summary: event.summary, eventId: String(event.id) }
  const actions = rule.actionSpecs.map(a => {
    if (a.id === 'task') {
      const title = sanitizeSummary(a.title.replace(/\{(\w+)\}/g, (_, key) => vars[key]), 200)
      return { ...a, title: title || event.type, operationKey: deriveDedupKey(event.id) }
    }
    if (a.id === 'notify') {
      if (!event.incidentId || !incidents.some(i => i === event.incident)) reasons.push('notification_event')
      return { ...a, operationKey: 'channel:' + a.channelId + ':' + event.incidentId + ':' + event.incident }
    }
    return { ...a, operationKey: 'suggest:' + rule.id + ':' + event.id }
  })
  return { event, matched: reasons.length === 0, reasons, actions }
}

export function fixture(rule: Rule): Fact {
  const type = rule.triggerSpec.type
  return {
    id: 0, type, resourceId: '1', status: 'new', severity: 'critical', summary: 'Example ' + type,
    occurredAt: new Date().toISOString(), tags: ['demo'], priority: type === 'task.overdue' ? 'high' : undefined,
    ...(type.startsWith('monitor.') ? { incidentId: 1, incident: type.endsWith('opened') ? 'down' : 'recovered' } : {}),
  }
}
