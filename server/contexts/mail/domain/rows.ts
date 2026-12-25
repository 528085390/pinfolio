import { t } from '../../../i18n.js'
import { addrList, addrOne, snippetFromText, toIso } from './parse.js'
import type { FolderInfo, MailRow } from './types.js'

export function toRow(accountId: number, folder: string, m: any): MailRow {
  const flags: Set<string> = m.flags || new Set()
  const bodyPart = m.bodyParts ? (m.bodyParts.get('text') || m.bodyParts.get('TEXT')) : undefined
  return {
    accountId,
    folder,
    uid: Number(m.uid),
    subject: String(m.envelope?.subject || '').trim() || t('(无主题)'),
    from: addrOne(m.envelope?.from),
    to: addrList(m.envelope?.to),
    date: toIso(m.internalDate || m.envelope?.date),
    snippet: snippetFromText(bodyPart),
    unread: !flags.has('\\Seen'),
    flagged: flags.has('\\Flagged'),
    size: Number(m.size || 0),
  }
}

export function rowTime(r: MailRow): number {
  return r.date ? Date.parse(r.date) : 0
}

export function compareRows(p: MailRow, q: MailRow): number {
  return rowTime(q) - rowTime(p) || q.uid - p.uid || p.accountId - q.accountId
}

export function filterSelectable(raw: any[]): FolderInfo[] {
  return raw
    .filter((m: any) => ![...(m.flags || [])].some((f: string) => /\\noselect/i.test(f)))
    .map((m: any) => ({ path: m.path, name: m.name || m.path, delimiter: m.delimiter || '/', specialUse: m.specialUse || null }))
}

export function sortFolders(folders: FolderInfo[]): FolderInfo[] {
  folders.sort((x, y) => {
    if (x.path.toUpperCase() === 'INBOX') return -1
    if (y.path.toUpperCase() === 'INBOX') return 1
    const sx = x.specialUse ? 1 : 0
    const sy = y.specialUse ? 1 : 0
    if (sx !== sy) return sy - sx
    return x.path.localeCompare(y.path, 'zh-CN')
  })
  return folders
}
