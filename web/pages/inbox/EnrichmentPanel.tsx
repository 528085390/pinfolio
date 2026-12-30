import { useEffect, useState } from 'react'
import { AlertTriangle, Check, RefreshCw, Sparkles, X } from 'lucide-react'
import { request } from '../../lib/api'
import { t } from '../../lib/i18n'
import { Spinner } from '../../components/ui'
import type { CandidateProject, DuplicateCandidate, InboxEnrichment, Item } from './types'

const STATUS_LABELS = (): Record<string, string> => ({
  not_requested: t('未生成建议'),
  queued: t('排队中'),
  running: t('生成中'),
  succeeded: t('已生成建议'),
  failed: t('生成失败'),
  cancelled: t('已取消'),
  stale: t('已过期（原文已改）'),
})

const ACTION_LABELS = (): Record<string, string> => ({
  note: t('保留为便签'),
  task: t('转待办'),
  dismiss: t('忽略'),
})

const WARNING_LABELS = (): Record<string, string> => ({
  image_ocr_unavailable: t('包含图片附件（未执行 OCR），请人工复核内容'),
  attachment_needs_review: t('部分附件未能提取可读文本，请人工复核'),
  untrusted_instruction_detected: t('检测到疑似指令/脚本片段，已按不可信数据处理，请谨慎复核'),
})

export function EnrichmentStatusBadge({ status, mode }: { status: string; mode?: string }) {
  const labels = STATUS_LABELS()
  return (
    <span className={`ib-enrich-badge is-${status}`}>
      {mode === 'rules' && <span className="ib-mode-chip">{t('规则建议')}</span>}
      {labels[status] ?? status}
    </span>
  )
}

export function EnrichmentPanel({
  item,
  onApplied,
  onConflict,
  onEnrichmentStatus,
  onCandidatesLoaded,
  onPickCandidate,
}: {
  item: Item
  onApplied: (nextItem: Item) => void
  onConflict: () => void
  onEnrichmentStatus?: (status: string, mode?: string) => void
  onCandidatesLoaded?: (candidates: CandidateProject[]) => void
  onPickCandidate?: (candidate: CandidateProject) => void
}) {
  const [latest, setLatest] = useState<InboxEnrichment | null>(null)
  const [dups, setDups] = useState<DuplicateCandidate[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)

  const [selTitle, setSelTitle] = useState(false)
  const [selSummary, setSelSummary] = useState(false)
  const [selTags, setSelTags] = useState(false)
  const [editTitle, setEditTitle] = useState('')
  const [editSummary, setEditSummary] = useState('')
  const [editTags, setEditTags] = useState('')
  const [editReason, setEditReason] = useState('')

  function emitCandidates(job: InboxEnrichment | null) {
    if (!onCandidatesLoaded) return
    const res = job?.result
    if (!res?.candidateProjectIds?.length) {
      onCandidatesLoaded([])
      return
    }
    const list: CandidateProject[] = res.candidateProjectIds.map((pid, idx) => ({
      id: pid,
      name: res.candidateProjectNames[idx] ?? `#${pid}`,
    }))
    onCandidatesLoaded(list)
  }

  function hydrateSelection(job: InboxEnrichment | null) {
    emitCandidates(job)
    const r = job?.result
    if (!r) {
      setSelTitle(false); setSelSummary(false); setSelTags(false)
      return
    }
    setSelTitle(!!r.suggestedTitle && r.suggestedTitle !== item.title)
    setSelSummary(!!r.suggestedSummary)
    setSelTags(r.suggestedTags.length > 0)
    setEditTitle(r.suggestedTitle ?? item.title)
    setEditSummary(r.suggestedSummary ?? '')
    setEditTags(r.suggestedTags.join(', '))
    setEditReason(r.reason ?? '')
  }

  async function loadAll(silent = false) {
    if (!silent) setLoading(true)
    setError('')
    try {
      const [enr, dupRes] = await Promise.all([
        request<{ latest: InboxEnrichment | null; status: string }>(`/inbox/${item.id}/enrichment`),
        request<{ items: DuplicateCandidate[] }>(`/inbox/${item.id}/duplicates`).catch(() => ({ items: [] })),
      ])
      setLatest(enr.latest)
      setDups(dupRes.items)
      onEnrichmentStatus?.(enr.status, enr.latest?.mode)
      if (!silent) hydrateSelection(enr.latest)
    } catch {
      setError(t('加载建议失败'))
    } finally {
      if (!silent) setLoading(false)
    }
  }

  useEffect(() => {
    setConflict(false)
    void loadAll()
  }, [item.id, item.version])

  // Poll while queued/running
  useEffect(() => {
    if (!latest || (latest.status !== 'queued' && latest.status !== 'running')) return
    const timer = setInterval(() => {
      void request<InboxEnrichment>(`/inbox/${item.id}/enrichment/jobs/${latest.id}`).then(job => {
        setLatest(job)
        onEnrichmentStatus?.(job.status, job.mode)
        if (job.status === 'succeeded') hydrateSelection(job)
      }).catch(() => {})
    }, 600)
    return () => clearInterval(timer)
  }, [latest?.id, latest?.status, item.id])

  async function generate() {
    setBusy(true); setError(''); setConflict(false)
    try {
      const job = await request<InboxEnrichment>(`/inbox/${item.id}/enrichment`, {
        method: 'POST',
        body: JSON.stringify({ version: item.version, mode: 'rules', sync: true }),
        headers: { 'Idempotency-Key': crypto.randomUUID() },
      })
      setLatest(job)
      onEnrichmentStatus?.(job.status, job.mode)
      hydrateSelection(job)
    } catch (e) {
      const st = (e as { status?: number }).status
      if (st === 409) { setConflict(true); setError(t('记录已变更，请刷新后核对。')); onConflict() }
      else setError(t('生成建议失败，请稍后重试'))
    } finally { setBusy(false) }
  }

  async function cancelJob() {
    if (!latest) return
    setBusy(true); setError('')
    try {
      const job = await request<InboxEnrichment>(`/inbox/${item.id}/enrichment/${latest.id}/cancel`, { method: 'POST', body: '{}' })
      setLatest(job)
      onEnrichmentStatus?.(job.status, job.mode)
    } catch {
      setError(t('取消失败，请刷新状态'))
    } finally { setBusy(false) }
  }

  async function retryJob() {
    if (!latest) return
    setBusy(true); setError('')
    try {
      const job = await request<InboxEnrichment>(`/inbox/${item.id}/enrichment/${latest.id}/retry`, { method: 'POST', body: '{}' })
      setLatest(job)
      onEnrichmentStatus?.(job.status, job.mode)
    } catch (e) {
      const st = (e as { status?: number }).status
      if (st === 409) { setConflict(true); setError(t('记录已变更，请重新生成建议')); onConflict() }
      else setError(t('重试失败'))
    } finally { setBusy(false) }
  }

  async function applySelected() {
    if (!latest?.result) return
    const selectedFields: string[] = []
    const editedValues: Record<string, unknown> = {}
    if (selTitle && editTitle.trim()) { selectedFields.push('title'); editedValues.title = editTitle.trim() }
    if (selSummary && editSummary.trim()) { selectedFields.push('summary'); editedValues.summary = editSummary.trim() }
    if (selTags) {
      const parsedTags = editTags.split(/[,，\s]+/).map(s => s.trim().replace(/^#/, '')).filter(Boolean)
      selectedFields.push('tags')
      editedValues.tags = parsedTags
    }
    if (editReason.trim() !== (latest.result.reason ?? '').trim()) {
      editedValues.reason = editReason.trim()
      if (!selectedFields.includes('reason')) selectedFields.push('reason')
    }
    if (!selectedFields.length) {
      setError(t('请至少勾选一项要采用的建议字段'))
      return
    }
    setBusy(true); setError(''); setConflict(false)
    try {
      const res = await request<{ item: Item; enrichment: InboxEnrichment }>(
        `/inbox/${item.id}/enrichment/${latest.id}/apply`,
        {
          method: 'POST',
          body: JSON.stringify({
            version: item.version,
            jobVersion: latest.version,
            selectedFields,
            editedValues,
          }),
        },
      )
      setLatest(res.enrichment)
      onApplied(res.item)
    } catch (e) {
      const st = (e as { status?: number }).status
      if (st === 409) {
        setConflict(true)
        setError(t('记录已变更或建议已过期（409），未覆盖你的内容。请刷新后核对。'))
        onConflict()
      } else {
        setError(t('应用建议失败，请检查字段格式'))
      }
    } finally { setBusy(false) }
  }

  const r = latest?.result
  const warningText = WARNING_LABELS()
  const status = latest?.status ?? 'not_requested'
  const canGenerate = item.status === 'pending' && status !== 'queued' && status !== 'running'
  const canApply = item.status === 'pending' && status === 'succeeded' && !!r && !conflict && latest?.inputVersion === item.version

  return (
    <section className="ib-enrich" aria-label={t('整理建议')}>
      <div className="ib-enrich-head">
        <strong><Sparkles size={14} /> {t('整理建议')}</strong>
        <EnrichmentStatusBadge status={status} mode={latest?.mode} />
        <div className="ib-enrich-btns">
          {canGenerate && (
            <button type="button" className="btn btn-sm" disabled={busy} onClick={generate}>
              {busy ? <Spinner /> : <Sparkles size={13} />} {latest ? t('重新生成') : t('生成建议')}
            </button>
          )}
          {(status === 'queued' || status === 'running') && (
            <button type="button" className="btn btn-sm" disabled={busy} onClick={cancelJob}>
              <X size={13} /> {t('取消')}
            </button>
          )}
          {(status === 'failed' || status === 'cancelled') && item.status === 'pending' && latest?.inputVersion === item.version && (
            <button type="button" className="btn btn-sm" disabled={busy} onClick={retryJob}>
              <RefreshCw size={13} /> {t('重试')}
            </button>
          )}
        </div>
      </div>

      {error && <div className="alert" role="alert">{error}</div>}
      {loading ? <Spinner /> : null}

      {latest?.status === 'failed' && latest.errorCode && (
        <p className="ib-enrich-note">{t('失败原因')}：{latest.errorCode}</p>
      )}
      {latest?.status === 'stale' && (
        <p className="ib-enrich-note">{t('原文或附件已变化，旧建议已标为过期，不能直接应用。请重新生成。')}</p>
      )}

      {r && (
        <div className="ib-enrich-card">
          <div className="ib-enrich-meta">
            <span>{latest?.mode === 'rules' ? t('纯本地规则生成，不联网、不覆写原文') : t('外部建议，请核对后采用')}</span>
            <span>{t('提取时间')}：{new Date(r.extractedAt).toLocaleString()}</span>
            <span>{t('建议动作')}：{ACTION_LABELS()[r.suggestedAction] ?? r.suggestedAction}</span>
          </div>

          {r.needsReview && (
            <div className="ib-enrich-warn" role="status">
              <AlertTriangle size={14} />
              <div>
                <strong>{t('需要人工复核')}</strong>
                {r.warnings.map(w => <div key={w}>{warningText[w] ?? w}</div>)}
              </div>
            </div>
          )}

          {r.excerpts.length > 0 && (
            <div className="ib-excerpts">
              <div className="ib-label">{t('来源摘录')}</div>
              {r.excerpts.map((ex, i) => (
                <blockquote key={i}>
                  <span className="ib-excerpt-src">{ex.source}{ex.page ? ` · P${ex.page}` : ''}</span>
                  <span>{ex.text}</span>
                </blockquote>
              ))}
            </div>
          )}

          <div className="ib-enrich-fields">
            <label className="ib-check-row">
              <input type="checkbox" checked={selTitle} disabled={!canApply} onChange={e => setSelTitle(e.target.checked)} />
              <span>{t('采用建议标题')}</span>
            </label>
            {selTitle && <input className="input" maxLength={200} disabled={!canApply} value={editTitle} onChange={e => setEditTitle(e.target.value)} />}

            <label className="ib-check-row">
              <input type="checkbox" checked={selSummary} disabled={!canApply} onChange={e => setSelSummary(e.target.checked)} />
              <span>{t('附加建议摘要')}</span>
            </label>
            {selSummary && <textarea className="input" rows={2} maxLength={1000} disabled={!canApply} value={editSummary} onChange={e => setEditSummary(e.target.value)} />}

            <label className="ib-check-row">
              <input type="checkbox" checked={selTags} disabled={!canApply} onChange={e => setSelTags(e.target.checked)} />
              <span>{t('采用建议标签')}</span>
            </label>
            {selTags && <input className="input" disabled={!canApply} value={editTags} onChange={e => setEditTags(e.target.value)} />}

            {r.candidateProjectNames.length > 0 && (
              <div className="ib-enrich-note">
                <span>{t('候选项目')}：</span>
                {r.candidateProjectNames.map((n, idx) => {
                  const pid = r.candidateProjectIds[idx]
                  if (item.status === 'pending' && onPickCandidate && pid != null) {
                    return (
                      <button
                        key={`${pid}-${idx}`}
                        type="button"
                        className="ib-mode-chip ib-cand-btn"
                        onClick={() => onPickCandidate({ id: pid, name: n })}
                      >
                        #{pid} {n}
                      </button>
                    )
                  }
                  return <span key={`${pid ?? n}-${idx}`} className="ib-mode-chip">{pid != null ? `#${pid} ${n}` : n}</span>
                })}
                <span className="ib-cand-hint">{t('（仅作建议，未自动选中）')}</span>
              </div>
            )}

            <label className="ib-reason">
              <span>{t('建议理由（可编辑）')}</span>
              <input className="input" maxLength={500} value={editReason} onChange={e => setEditReason(e.target.value)} />
            </label>
          </div>

          {canApply && (
            <div className="ib-actions">
              <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={applySelected}>
                <Check size={14} /> {t('应用所选建议')}
              </button>
            </div>
          )}

          {latest && latest.applied.length > 0 && (
            <p className="ib-enrich-note">
              {t('已应用 {n} 次建议（最近变更版本 v{a} → v{b}）', {
                n: latest.applied.length,
                a: latest.applied[latest.applied.length - 1].itemVersionBefore,
                b: latest.applied[latest.applied.length - 1].itemVersionAfter,
              })}
            </p>
          )}
        </div>
      )}

      {dups.length > 0 && (
        <div className="ib-dups">
          <div className="ib-label">{t('同空间相似/重复提示')}</div>
          <ul>
            {dups.map(d => (
              <li key={d.id}>
                #{d.id} · {d.title} ({d.reasons.join(', ')})
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}
