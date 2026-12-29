import { useState } from 'react'
import { AlertTriangle, CheckCircle2, FolderInput, Globe, XCircle } from 'lucide-react'
import { api, type BatchScopeResult, type NoteProjectRef, type NoteScope } from '../../lib/api'
import { Button, Modal, Spinner } from '../../components/ui'
import { t } from '../../lib/i18n'

export type ScopeCandidate = {
  id: number
  title: string
  version: number
  scope: NoteScope
  archived?: boolean
  projects?: NoteProjectRef[]
  activeProjectCount?: number
}

function previewText(text: string): string {
  const first = text.replace(/\s+/g, ' ').trim()
  return first.length > 72 ? first.slice(0, 72) + '…' : first
}

function failureLabel(code: string, fallback: string, currentVersion?: number): string {
  if (code === 'no_active_project') return t('未关联活跃项目，无法隐藏')
  if (code === 'note_archived') return t('已归档便签不能设为项目资料')
  if (code === 'conflict') {
    return currentVersion !== undefined
      ? t('版本冲突（服务端已更新至 v{version}）', { version: currentVersion })
      : t('版本冲突，请刷新后重试')
  }
  if (code === 'not_found') return t('便签不存在或已删除')
  return fallback
}

/**
 * 便签显示范围（项目资料 / 全局显示）确认与结果弹窗。
 * 单条与批量共用：明确展示新状态、关联项目、非破坏性说明，并逐项核验结果与 409 刷新恢复。
 */
export function NoteScopeModal({
  targetScope,
  items: initialItems,
  onClose,
  onDone,
}: {
  targetScope: NoteScope
  items: ScopeCandidate[]
  onClose: () => void
  onDone: (result: BatchScopeResult) => void
}) {
  const [items, setItems] = useState<ScopeCandidate[]>(initialItems)
  const [submitting, setSubmitting] = useState(false)
  const [reloading, setReloading] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<BatchScopeResult | null>(null)

  const hiding = targetScope === 'project_only'
  const isSingle = items.length === 1

  const activeCountOf = (it: ScopeCandidate) =>
    it.activeProjectCount ?? (it.projects?.filter((p) => !p.archived).length ?? 0)

  const singleBlocked =
    isSingle && hiding && (items[0]!.archived || activeCountOf(items[0]!) < 1)

  const hasConflictInResult = !!result?.results.some((r) => !r.ok && r.code === 'conflict')

  async function confirm() {
    setSubmitting(true)
    setError('')
    try {
      const res = await api.notes.batchScope(
        targetScope,
        items.map((it) => ({ id: it.id, version: it.version })),
      )
      setResult(res)
      onDone(res)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setSubmitting(false)
    }
  }

  async function reloadLatest() {
    setReloading(true)
    setError('')
    try {
      const refreshed = await Promise.all(
        items.map(async (it) => {
          try {
            const latest = await api.notes.get(it.id)
            return {
              id: latest.id,
              title: previewText(latest.content),
              version: latest.version,
              scope: latest.scope,
              archived: latest.archived,
              projects: latest.projects,
              activeProjectCount: latest.projects.filter((p) => !p.archived).length,
            } satisfies ScopeCandidate
          } catch {
            return it
          }
        }),
      )
      setItems(refreshed)
      setResult(null)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setReloading(false)
    }
  }

  return (
    <Modal
      open
      onClose={() => { if (!submitting && !reloading) onClose() }}
      title={hiding ? t('收纳到项目（从默认便签隐藏）') : t('恢复全局显示')}
      width={520}
      footer={
        result ? (
          <>
            {hasConflictInResult && (
              <Button variant="ghost" size="sm" disabled={reloading} onClick={() => void reloadLatest()}>
                {reloading ? <Spinner /> : null} {t('刷新最新版本并重试')}
              </Button>
            )}
            <Button variant="primary" size="sm" onClick={onClose}>{t('完成')}</Button>
          </>
        ) : (
          <>
            <Button variant="ghost" size="sm" disabled={submitting} onClick={onClose}>{t('取消')}</Button>
            <Button
              variant="primary"
              size="sm"
              disabled={submitting || !items.length || singleBlocked}
              onClick={() => void confirm()}
            >
              {submitting ? <Spinner /> : hiding ? <FolderInput size={13} /> : <Globe size={13} />}
              {hiding
                ? (isSingle ? t('确认收纳到项目') : t('确认批量收纳（{n} 条）', { n: items.length }))
                : (isSingle ? t('确认恢复全局显示') : t('确认批量恢复（{n} 条）', { n: items.length }))}
            </Button>
          </>
        )
      }
    >
      <div className="scope-modal">
        <div className="scope-modal-note" role="note">
          {hiding ? (
            <>
              <FolderInput size={15} />
              <span>{t('此操作只改变默认便签首页的展示，不会复制、归档或删除原便签，也不会改变 Agent 权限。原 ID、附件、标签与关系均保持不变。')}</span>
            </>
          ) : (
            <>
              <Globe size={15} />
              <span>{t('恢复后这些便签将重新出现在默认便签首页。已有项目关联、ID、附件与关系均保持不变。')}</span>
            </>
          )}
        </div>

        <div className="scope-modal-transition">
          <span>{t('目标状态')}：</span>
          <strong>
            {hiding ? t('项目资料（仅项目与「项目资料」视图可见）') : t('普通（默认便签首页可见）')}
          </strong>
        </div>

        {error ? <div className="alert" role="alert">{error}</div> : null}

        {result ? (
          <div className="scope-result-box" role="status">
            <div className="scope-result-summary">
              {t('已处理 {total} 条：成功 {ok} 条，失败 {fail} 条', {
                total: result.summary.total,
                ok: result.summary.succeeded,
                fail: result.summary.failed,
              })}
            </div>
            <ul className="scope-item-list">
              {result.results.map((r) => {
                const orig = items.find((x) => x.id === r.id)
                return (
                  <li key={r.id} className={r.ok ? 'is-ok' : 'is-fail'}>
                    {r.ok ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
                    <div className="scope-item-body">
                      <div className="scope-item-title">
                        <span className="proj-badge">#{r.id}</span> {orig?.title || ''}
                      </div>
                      <div className="scope-item-meta">
                        {r.ok
                          ? t('已更新为 {scope} · v{version}', {
                              scope: r.scope === 'project_only' ? t('项目资料') : t('普通'),
                              version: r.version,
                            })
                          : failureLabel(r.code, r.error, r.currentVersion)}
                      </div>
                    </div>
                  </li>
                )
              })}
            </ul>
          </div>
        ) : (
          <ul className="scope-item-list">
            {items.map((it) => {
              const activeCnt = activeCountOf(it)
              const warnUnlinked = hiding && !it.archived && activeCnt < 1
              return (
                <li key={it.id} className={warnUnlinked || (hiding && it.archived) ? 'is-warn' : undefined}>
                  <div className="scope-item-body">
                    <div className="scope-item-title">
                      <span className="proj-badge">#{it.id}</span>
                      <span className="proj-badge">v{it.version}</span>
                      <span>{previewText(it.title)}</span>
                    </div>
                    <div className="scope-item-meta">
                      {t('当前')}：{it.archived ? t('已归档') : it.scope === 'project_only' ? t('项目资料') : t('普通')}
                      {' · '}
                      {it.projects && it.projects.length > 0
                        ? t('关联项目：{names}', {
                            names: it.projects.map((p) => `#${p.id} ${p.name}${p.archived ? ` (${t('已归档')})` : ''}`).join(t('、')),
                          })
                        : activeCnt > 0
                          ? t('已关联 {n} 个活跃项目', { n: activeCnt })
                          : t('未关联项目')}
                    </div>
                    {warnUnlinked ? (
                      <div className="scope-item-warn">
                        <AlertTriangle size={12} /> {t('请先将此便签关联到至少一个活跃项目，再收纳为项目资料')}
                      </div>
                    ) : hiding && it.archived ? (
                      <div className="scope-item-warn">
                        <AlertTriangle size={12} /> {t('已归档便签不能设为项目资料')}
                      </div>
                    ) : null}
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </Modal>
  )
}
