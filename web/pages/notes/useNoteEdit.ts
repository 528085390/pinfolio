import { useRef, useState } from 'react'
import { api, type Note } from '../../lib/api'
import { t } from '../../lib/i18n'
import { useAttachmentUpload } from './useAttachmentUpload'

/** 同一时刻仅有一份行内草稿。列表重排或刷新不能改变编辑起点。 */
export function useNoteEdit(reload: () => Promise<void>, refreshMeta: (saved?: Note) => void, onError: (msg: string) => void) {
  const [base, setBase] = useState<Note | null>(null)
  const [text, setText] = useState('')
  const [saving, setSaving] = useState(false)
  const [conflict, setConflict] = useState<{ latest?: Note; error?: string } | null>(null)
  const [reading, setReading] = useState(false)
  const locked = saving || reading
  const taRef = useRef<HTMLTextAreaElement>(null)
  const att = useAttachmentUpload({ value: text, onChange: setText, taRef, onError, locked })
  const dirty = !!base && (text !== base.content || att.items.length > 0 || !!conflict)

  function close() {
    setBase(null)
    setText('')
    setConflict(null)
  }

  function discard() {
    att.discard()
    close()
    if (conflict) {
      void reload()
      refreshMeta()
    }
  }

  function cancel() {
    if (locked || (dirty && !confirm(t('放弃草稿并取消上传？未引用附件将在 7 天后回收。')))) return false
    discard()
    return true
  }

  async function compare() {
    if (!base || !conflict || locked) return
    setReading(true)
    try {
      setConflict({ latest: await api.notes.get(base.id) })
    } catch (error) {
      setConflict({ error: (error as Error).message })
    } finally {
      setReading(false)
    }
  }

  function adopt() {
    if (locked || !conflict?.latest || !confirm(t('放弃本地草稿，采用服务端新版？未引用附件将在 7 天后回收。'))) return
    discard()
  }

  function start(note: Note) {
    if (base?.id === note.id || (base && !cancel())) return
    setBase(note)
    setText(note.content)
  }

  const canSave = !!base && !!text.trim() && !locked && !att.busy && (!conflict || !!conflict.latest)

  async function save() {
    const content = text.trim()
    const latest = conflict?.latest
    if (!base || !canSave || !att.allowSave()) return
    if (latest && !confirm(t('确认用当前草稿替换服务端 v{version} 的正文？草稿中未保留的内容和附件引用将被移除。', { version: latest.version }))) return
    setSaving(true)
    try {
      const saved = await api.notes.update(base.id, { content, version: latest?.version ?? base.version })
      att.clear()
      close()
      await reload()
      refreshMeta(saved)
    } catch (error) {
      // 每次冲突都作废上次对比，必须重新读取并确认，不能直接改用列表里的版本。
      if ((error as { status?: number }).status === 409) setConflict({})
      else onError((error as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return { base, text, setText, taRef, dirty, att, canSave, locked, reading, start, cancel, save, conflict, compare, adopt }
}
