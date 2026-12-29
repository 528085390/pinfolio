import { useEffect, useRef, useState } from 'react'
import { request, type Tag } from '../lib/api'
import { t } from '../lib/i18n'
import { Composer } from './notes/Composer'
import { useComposer } from './notes/useComposer'
import { Editor } from './TasksPage'

type Kind = 'note' | 'task'
export type ProjectAttempt = { kind: Kind; path: string; key: string; body: string }
type Props = {
  project: { id: number; name: string; version: number }
  attempts: Map<number, ProjectAttempt>
  tags: Tag[]
  busy: boolean
  setBusy: (value: boolean) => void
  refresh: () => Promise<void>
  open: (kind: Kind, id: string) => void
}

export function ProjectCreate({ project, attempts, tags, busy, setBusy, refresh, open }: Props) {
  const [pending, setPending] = useState(() => attempts.get(project.id))
  const [kind, setKind] = useState<Kind | undefined>(pending?.kind)
  const [error, setError] = useState('')
  const [result, setResult] = useState<{ kind: Kind; id: number; unlinked?: boolean }>()
  const writing = useRef(false)
  const active = useRef(true)
  const [conflict, setConflict] = useState(false)
  const editor = useRef<HTMLDivElement>(null)
  const c = useComposer({ visible: kind === 'note', reload: () => {}, refreshMeta: () => {},
    onError: setError, create: input => send(intent('note', input)) })

  useEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])
  useEffect(() => {
    if (kind && !pending) editor.current?.querySelector<HTMLElement>('textarea, input[name=title]')?.focus()
  }, [kind])
  useEffect(() => {
    if (!kind && !pending) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [kind, pending])

  function intent(type: Kind, input: object): ProjectAttempt {
    return { kind: type, key: crypto.randomUUID(), path: type === 'note' ? '/projects/' + project.id + '/notes' : '/tasks',
      body: JSON.stringify(type === 'note' ? { ...input, version: project.version }
        : { ...input, projectId: project.id, projectVersion: project.version }) }
  }

  async function send(a: ProjectAttempt) {
    if (writing.current || (attempts.has(project.id) && attempts.get(project.id) !== a)) throw new Error(t('待核对，已保留本次请求。'))
    writing.current = true
    setBusy(true)
    setError('')
    attempts.set(project.id, a)
    try {
      const receipt = await request<{ id: number; version?: number; projectId?: number }>(a.path, {
        method: 'POST', body: a.body, headers: { 'Idempotency-Key': a.key }, signal: AbortSignal.timeout(30000),
      })
      if (!Number.isSafeInteger(receipt.id) || receipt.id < 1 ||
        (a.kind === 'note' ? receipt.projectId !== project.id : !receipt.version)) throw new Error()
      attempts.delete(project.id)
      if (active.current) {
        setPending(undefined)
        setResult({ kind: a.kind, id: receipt.id })
        setKind(undefined)
        if (a.kind === 'note' && pending) { c.att.clear(); c.setDraft(''); c.setDraftPinned(false) }
        await refresh()
      }
      return receipt
    } catch (e) {
      const { status, resourceId } = e as { status?: number; resourceId?: number }
      if (status === 409 && resourceId) {
        // 原请求已提交，但其后有人解除了关联。只能打开原记录，不再提交创建。
        attempts.delete(project.id)
        setPending(undefined)
        setResult({ kind: a.kind, id: resourceId, unlinked: true })
        setKind(undefined)
        if (a.kind === 'note') { c.att.clear(); c.setDraft(''); c.setDraftPinned(false) }
        await refresh()
        return { id: resourceId }
      }
      if (!status || status >= 500 || status === 408) {
        setPending(a)
        throw new Error(t('待核对，已保留本次请求。'))
      }
      attempts.delete(project.id)
      setPending(undefined)
      setConflict(status === 409)
      throw new Error(status === 409 ? t('操作冲突，请刷新后重试。') : t('未能保存，请检查输入和权限。'))
    } finally {
      writing.current = false
      setBusy(false)
    }
  }

  function choose(value: Kind) {
    setResult(undefined)
    setError('')
    setConflict(false)
    setKind(value)
  }
  return <div className="proj-create" ref={editor}>
    <div className="proj-form-inline">
      <button className="btn btn-primary" disabled={busy || !!kind} onClick={() => choose('note')}>{t('新建便签')}</button>
      <button className="btn" disabled={busy || !!kind} onClick={() => choose('task')}>{t('新建待办')}</button>
      <button className="btn" disabled={busy} onClick={() => {
        document.querySelector<HTMLElement>('.projects-page .proj-picker input')?.focus()
      }}>{t('关联已有资料')}</button>
    </div>
    {result && <div role={result.unlinked ? 'alert' : 'status'}>
      {result.unlinked ? t('原记录已创建，关联已失效。请核对原记录后手动关联。') : t('已关联项目') + ' #' + project.id} · <button className="btn btn-sm"
      onClick={() => open(result.kind, String(result.id))}>{result.kind === 'note' ? t('便签') : t('任务')} #{result.id}</button></div>}
    {kind && <>
      <div className="proj-form-inline">
        <strong>{kind === 'note' ? t('新建便签') : t('新建待办')} · #{project.id} {project.name}</strong>
        {!pending && (kind !== 'note' || !c.dirty) &&
          <button className="btn btn-sm" disabled={busy} onClick={() => setKind(undefined)}>{t('关闭')}</button>}
      </div>
      {(error || pending) && <div role="alert" className="proj-warn">
        {error || t('待核对，已保留本次请求。')}
        {pending && <p>{String(JSON.parse(pending.body)[pending.kind === 'task' ? 'title' : 'content']).slice(0, 160)}</p>}
        {pending && <button className="btn" disabled={busy}
          onClick={() => void send(pending).catch(e => setError(e.message))}>{t('用原键重试')}</button>}
        {conflict && <button className="btn" disabled={busy} onClick={async () => {
          await refresh()
          setConflict(false)
          setError('')
        }}>{t('刷新记录')}</button>}
      </div>}
      <fieldset hidden={!!pending} disabled={busy || !!pending || conflict}>
        {kind === 'note' ? <Composer c={c} tags={tags} inlineTags /> :
          <Editor inProject save={(_, data) => void send(intent('task',data)).catch(e => setError(e.message))} />}
      </fieldset>
    </>}
  </div>
}
