import type { Tag } from '../../lib/api'

export function usedNoteTags(tags: Tag[], locale: string) {
  return tags
    .filter(tag => (tag.notes ?? 0) > 0)
    .sort((a, b) => (b.notes ?? 0) - (a.notes ?? 0) || a.name.localeCompare(b.name, locale))
}

export function searchNoteTags(tags: Tag[], input: string) {
  const query = input.trim().replace(/^#/, '').toLowerCase()
  return query ? tags.filter(tag => tag.name.toLowerCase().includes(query)) : tags
}
