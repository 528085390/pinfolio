import type { UidFlag } from './types.js'

export function diffUids(local: number[], remote: number[]): { added: number[]; removed: number[] } {
  const have = new Set(local)
  const now = new Set(remote)
  const added: number[] = []
  for (const u of now) if (!have.has(u)) added.push(u)
  const removed: number[] = []
  for (const u of have) if (!now.has(u)) removed.push(u)
  return { added, removed }
}

export function flagChanges(local: UidFlag[], unseen: Set<number>): UidFlag[] {
  const out: UidFlag[] = []
  for (const r of local) {
    const want = unseen.has(r.uid) ? 1 : 0
    if (Number(r.unread) !== want) out.push({ uid: r.uid, unread: want })
  }
  return out
}

export function fetchOrder(added: number[]): number[] {
  return added.slice().sort((x, y) => y - x)
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}
