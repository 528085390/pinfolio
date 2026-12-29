import { useEffect, useState } from 'react'
import { request } from '../lib/api'
import { t } from '../lib/i18n'

type Project = { id: number; name: string; archived: boolean }
type Page = { items: Project[]; nextCursor: string | null }

// 保存视图与临时筛选必须能找到第二页及已归档项目，加载中保留原选项。
export function ProjectFilter({ value, change }: { value: string; change: (id: string) => void }) {
  const [items, setItems] = useState<Project[]>()
  const [failed, fail] = useState(false)
  const [revision, retry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    async function load(archived: boolean) {
      const rows: Project[] = []
      let cursor: string | null = null
      do {
        const page: Page = await request('/projects?limit=50&archived=' + archived + (cursor ? '&cursor=' + cursor : ''), { signal })
        rows.push(...page.items)
        cursor = page.nextCursor
      } while (cursor && !signal.aborted)
      return rows
    }
    fail(false)
    Promise.all([load(false), load(true)]).then(([active, archived]) => {
      if (!signal.aborted) setItems([...new Map([...active, ...archived].map(p => [p.id, p])).values()])
    }).catch(() => { if (!signal.aborted) fail(true) })
    return () => controller.abort()
  }, [revision])
  return <>
    <select className="input" aria-label={t('项目')} value={value} onChange={e => change(e.target.value)}>
      <option value="">{t('全部项目')}</option>
      {value && !items?.some(p => String(p.id) === value) &&
        <option value={value}>{items ? t('项目 #{id}（已删除）', { id: value }) : '#' + value}</option>}
      {items?.map(p => <option key={p.id} value={p.id}>#{p.id} · {p.name}{p.archived ? ' (' + t('已归档') + ')' : ''}</option>)}
    </select>
    {failed && <button className="btn" type="button" onClick={() => retry(n => n + 1)}>{t('加载失败，重试')}</button>}
  </>
}
