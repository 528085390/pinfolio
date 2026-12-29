import type { ResolvedWindow } from '../../../../shared/views.js'

export const DEFAULT_TIME_ZONE = 'Asia/Shanghai'

function formatDayInZone(now: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('sv-SE', { timeZone }).format(now)
  } catch {
    return new Intl.DateTimeFormat('sv-SE', { timeZone: DEFAULT_TIME_ZONE }).format(now)
  }
}

function addDays(day: string, delta: number): string {
  const ms = Date.parse(day + 'T00:00:00Z') + delta * 86_400_000
  return new Date(ms).toISOString().slice(0, 10)
}

/** 计算指定时区某自然日 00:00:00 对应的 UTC 毫秒（支持任意 IANA 时区，上海无夏令时可精确解析）。 */
export function startOfDayUtcMs(day: string, timeZone: string): number {
  const approx = Date.parse(day + 'T00:00:00Z')
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(approx))
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? '0')
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'))
  const offset = asUtc - approx
  return approx - offset
}

/** 返回 ISO 周一（0=周一 ... 6=周日）。 */
function isoWeekdayOffset(day: string): number {
  const dow = new Date(Date.parse(day + 'T00:00:00Z')).getUTCDay()
  return (dow + 6) % 7
}

export function dayInTimeZone(now: Date, timeZone = DEFAULT_TIME_ZONE): string {
  return formatDayInZone(now, timeZone)
}

/** 根据任务/资产/收件箱的动态或固定日期条件，按当前时钟与实例时区计算真实时间窗口。 */
export function resolveRelativeDateWindow(
  preset: string,
  now: Date,
  timeZone = DEFAULT_TIME_ZONE,
): ResolvedWindow {
  const today = formatDayInZone(now, timeZone)
  const nowIso = now.toISOString()
  const base: ResolvedWindow = { mode: 'relative', preset, today, timeZone, nowIso }

  switch (preset) {
    case 'today': {
      const start = startOfDayUtcMs(today, timeZone)
      const next = addDays(today, 1)
      return {
        ...base,
        dateFrom: today,
        dateTo: today,
        startIso: new Date(start).toISOString(),
        endIso: new Date(startOfDayUtcMs(next, timeZone)).toISOString(),
      }
    }
    case 'this_week': {
      const mon = addDays(today, -isoWeekdayOffset(today))
      const sun = addDays(mon, 6)
      const nextMon = addDays(mon, 7)
      return {
        ...base,
        dateFrom: mon,
        dateTo: sun,
        startIso: new Date(startOfDayUtcMs(mon, timeZone)).toISOString(),
        endIso: new Date(startOfDayUtcMs(nextMon, timeZone)).toISOString(),
      }
    }
    case 'next7d': {
      const endDay = addDays(today, 7)
      const endExclusive = addDays(today, 8)
      return {
        ...base,
        dateFrom: today,
        dateTo: endDay,
        startIso: new Date(startOfDayUtcMs(today, timeZone)).toISOString(),
        endIso: new Date(startOfDayUtcMs(endExclusive, timeZone)).toISOString(),
      }
    }
    case 'next30d': {
      const endDay = addDays(today, 30)
      const endExclusive = addDays(today, 31)
      return {
        ...base,
        dateFrom: today,
        dateTo: endDay,
        startIso: new Date(startOfDayUtcMs(today, timeZone)).toISOString(),
        endIso: new Date(startOfDayUtcMs(endExclusive, timeZone)).toISOString(),
      }
    }
    case 'last7d': {
      const startDay = addDays(today, -6)
      const next = addDays(today, 1)
      return {
        ...base,
        dateFrom: startDay,
        dateTo: today,
        startIso: new Date(startOfDayUtcMs(startDay, timeZone)).toISOString(),
        endIso: new Date(startOfDayUtcMs(next, timeZone)).toISOString(),
      }
    }
    case 'last30d': {
      const startDay = addDays(today, -29)
      const next = addDays(today, 1)
      return {
        ...base,
        dateFrom: startDay,
        dateTo: today,
        startIso: new Date(startOfDayUtcMs(startDay, timeZone)).toISOString(),
        endIso: new Date(startOfDayUtcMs(next, timeZone)).toISOString(),
      }
    }
    case 'overdue': {
      const start = startOfDayUtcMs(today, timeZone)
      return {
        ...base,
        dateTo: addDays(today, -1),
        endIso: new Date(start).toISOString(),
      }
    }
    default:
      return base
  }
}

export function resolveFixedDateWindow(
  from: string | undefined,
  to: string | undefined,
  now: Date,
  timeZone = DEFAULT_TIME_ZONE,
): ResolvedWindow {
  const today = formatDayInZone(now, timeZone)
  return {
    mode: 'fixed',
    today,
    timeZone,
    nowIso: now.toISOString(),
    ...(from ? { dateFrom: from, startIso: new Date(startOfDayUtcMs(from, timeZone)).toISOString() } : {}),
    ...(to ? { dateTo: to, endIso: new Date(startOfDayUtcMs(addDays(to, 1), timeZone)).toISOString() } : {}),
  }
}

export function resolveTimeZone(raw?: string | null): string {
  const candidate = (raw ?? '').trim()
  if (!candidate) return DEFAULT_TIME_ZONE
  try {
    new Intl.DateTimeFormat('sv-SE', { timeZone: candidate }).format(new Date(0))
    return candidate
  } catch {
    return DEFAULT_TIME_ZONE
  }
}
