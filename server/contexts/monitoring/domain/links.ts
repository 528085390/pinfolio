export type LinkRule = { name?: string; id?: number; url: string; label?: string }

export type LinkRef = { id: number; name: string }

export function pickLink(rules: LinkRule[], m: LinkRef): { url: string; label: string } | null {
  const hit = rules.find((r) => typeof r.id === 'number' && r.id === m.id)
    || rules.find((r) => r.name && r.name === m.name)
  return hit ? { url: hit.url, label: hit.label || hit.url } : null
}
