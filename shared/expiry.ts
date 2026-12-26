const dayFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' })
export const shanghaiDay = (now = new Date()) => dayFormat.format(now)

export function validDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false
  const ms = Date.parse(value)
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value
}

export function daysFrom(date: string, today: string) {
  return validDay(date) ? (Date.parse(date) - Date.parse(today)) / 86400000 : null
}
