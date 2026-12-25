import { useCallback, useEffect, useRef, useState } from 'react'
import { Archive, Check, CloudUpload, Copy, Database, Download, RefreshCw, Trash2 } from 'lucide-react'
import { api, type BackupStatus, type Manifest, type RemoteRow } from '../lib/api'
import { API_BASE } from '../lib/api/http'
import { copyText } from '../lib/clipboard'
import { localeTag, t } from '../lib/i18n'

// 备份页（spec 05）：本机 tar.gz + 远程数据库两个目的地，各自显示份数 / 上次时间 / 结果。
// 包里除库快照外还带当天观测心跳（审计用），所以这里是「数据 + 观测历史」一起备份。

function fmt(iso?: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleString(localeTag(), { hour12: false })
}

function size(n: number): string {
  if (n > 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB'
  return Math.round(n / 1024) + ' KB'
}

export function BackupScope({
  members,
  ledger,
  external,
}: {
  members?: Manifest['members']
  ledger?: Manifest['ledger']
  external?: Manifest['external']
}) {
  const names = new Set(members?.map((m) => m.name))
  const hasLedgerMember = names.has('services.json') || names.has('data/services.json')
  const ledgerLine = ledger
    ? ledger.status === 'ok'
      ? t('清单已包含有效服务台账（{member}）。', { member: ledger.member })
      : t('服务部署台账：{status}（未入包）', { status: ledger.status })
    : hasLedgerMember
      ? t('清单列有服务台账，请核对恢复路径。')
      : t('未确认服务台账，请另存 services.json 或 SERVICES_FILE 指定的文件。')
  const externalLine = external
    ? external.objects.length
      ? t('外部对象存储附件：{n} 个不在包内，需单独复制对象桶', { n: external.objects.length })
      : t('外部对象存储桶的附件需单独备份。')
    : t('外部对象存储桶的附件需单独备份。')
  return (
    <ul className="sec-hint">
      <li>{names.has('pinboard.db') ? t('清单列有数据库快照。') : t('未确认数据库快照，请核对原包。')}</li>
      <li>{ledgerLine}</li>
      <li>{externalLine}</li>
    </ul>
  )
}

/** 生成标准备份包的本地恢复命令（默认解包到独立空目录，不直接覆盖线上库；过滤控制字符并做 POSIX 单引号转义） */
export function buildRestoreCommand(filename: string): string {
  const clean = String(filename ?? '').replace(/[\u0000-\u001f\u007f]/g, '')
  const rel = `data/backups/${clean}`
  const safeRel = /^[A-Za-z0-9._/-]+$/.test(rel) ? rel : `'${rel.replace(/'/g, `'\\''`)}'`
  return `pnpm restore -- --backup ${safeRel} --target data-restored`
}

export function BackupPage() {
  const [st, setSt] = useState<BackupStatus | null>(null)
  const [rows, setRows] = useState<RemoteRow[]>([])
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState('')
  const [manifest, setManifest] = useState<Manifest | null>(null)
  const [manifestLoading, setManifestLoading] = useState(false)
  const [copiedFile, setCopiedFile] = useState('')
  const copyTimer = useRef<number | null>(null)
  const copySeq = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    }
  }, [])

  async function copyRestoreCmd(name: string) {
    const seq = ++copySeq.current
    const cmd = buildRestoreCommand(name)
    const ok = await copyText(cmd)
    if (!mountedRef.current || seq !== copySeq.current) return
    if (ok) {
      setCopiedFile(name)
      setMsg(t('已复制恢复命令：{cmd}', { cmd }))
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => {
        if (mountedRef.current && seq === copySeq.current) setCopiedFile('')
      }, 2000)
    } else {
      setMsg(cmd)
    }
  }

  const load = useCallback(async () => {
    try {
      const s = await api.backup.status()
      setSt(s)
      if (s.remote.enabled) {
        const r = await api.backup.remoteRows()
        setRows(r.rows)
        if (r.error) setMsg(r.error)
      } else {
        setRows([])
      }
    } catch (e: any) {
      setMsg(e.message)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  async function run(only: 'local' | 'remote') {
    setBusy(only); setMsg('')
    try {
      const r = await api.backup.run(only)
      const st = r.report[only]
      setMsg(st ? (st.ok ? t('已完成：{detail}', { detail: st.detail || '' }) : t('失败：{detail}', { detail: st.error || '' })) : t('没有可用的目的地'))
      await load()
    } catch (e: any) {
      setMsg(e.message)
    } finally { setBusy('') }
  }

  async function removeLocal(name: string) {
    if (!confirm(t('删掉这份备份？不可恢复。'))) return
    setBusy(name); setMsg('')
    try { await api.backup.removeLocal(name); await load() } catch (e: any) { setMsg(e.message) } finally { setBusy('') }
  }

  const requestId = useRef(0)
  async function showManifest(name: string) {
    const id = ++requestId.current
    setManifest(null)
    setManifestLoading(true)
    setMsg('')
    try {
      const result = await api.backup.manifest(name)
      if (id === requestId.current) setManifest(result)
    } catch (e: any) {
      if (id === requestId.current) setMsg(e.message)
    } finally {
      if (id === requestId.current) setManifestLoading(false)
    }
  }

  const local = st?.local
  const remote = st?.remote

  return (
    <div className="page page-wide">
      <div className="card sec-card">
        <div className="section-title" style={{ marginTop: 0 }}><Archive size={14} /> {t('本机文件')}</div>
        <p className="sec-hint">
          {t('每天 03:00 自动打一个包，落在')} <code>data/backups/</code>{t('，保留最近 14 份。')}{' '}
          {t('包里是库快照 + 当天观测心跳（CSV）+ 配置 + 密钥文件 + 有效服务部署台账（data/services.json），恢复时整包解开即可。')}{' '}
          {t('对象存储附件不在包里，需另行复制对象桶；旧包请核对清单。')}
        </p>

        <div className="bk-stat">
          <span><b>{local?.count ?? 0}</b> {t('份', { n: local?.count ?? 0 })}</span>
          <span>{t('上次 {time}', { time: fmt(local?.state?.at) })}</span>
          <span className={local?.state?.ok === false ? 'bk-bad' : local?.state?.ok ? 'bk-ok' : ''}>
            {local?.state ? (local.state.ok ? t('成功 · {detail}', { detail: local.state.detail || '' }) : t('失败 · {detail}', { detail: local.state.error || '' })) : t('还没跑过')}
          </span>
        </div>

        <div className="bk-actions">
          <button className="btn btn-sm" onClick={() => run('local')} disabled={busy === 'local'}>
            <RefreshCw size={13} /> {busy === 'local' ? t('备份中…') : t('立即备份')}
          </button>
        </div>

        {local?.files?.length ? (
          <div className="table-wrap">
            <table className="data bk-table">
              <thead><tr><th>{t('文件')}</th><th>{t('大小')}</th><th>{t('时间')}</th><th /></tr></thead>
              <tbody>
                {local.files.map((f) => (
                  <tr key={f.name}>
                    <td className="bk-name">{f.name}</td>
                    <td>{size(f.size)}</td>
                    <td className="bk-dim">{fmt(f.mtime)}</td>
                    <td className="bk-ops">
                      <a className="btn btn-sm" href={API_BASE + '/backup/local/' + encodeURIComponent(f.name) + '/download'}>
                        <Download size={12} /> {t('下载')}
                      </a>
                      <button className="btn btn-sm" onClick={() => copyRestoreCmd(f.name)} title={buildRestoreCommand(f.name)}>
                        {copiedFile === f.name ? <Check size={12} /> : <Copy size={12} />} {copiedFile === f.name ? t('已复制') : t('恢复命令')}
                      </button>
                      <button className="btn btn-sm" onClick={() => showManifest(f.name)}>{t('清单')}</button>
                      <button className="btn btn-sm" onClick={() => removeLocal(f.name)} disabled={busy === f.name}>
                        <Trash2 size={12} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <div className="bk-empty">{t('还没有备份文件')}</div>}

        {manifestLoading ? (
          <div className="bk-manifest">
            <div className="bk-manifest-head">
              <span>{t('清单加载中…')}</span>
            </div>
          </div>
        ) : manifest ? (
          <div className="bk-manifest">
            <div className="bk-manifest-head">
              <span>{t('包内容 · {time}', { time: fmt(manifest.createdAt) })}</span>
              <button className="btn btn-sm" onClick={() => setManifest(null)}>{t('收起')}</button>
            </div>
            <BackupScope members={manifest.members} ledger={manifest.ledger} external={manifest.external} />
            {manifest.members?.map((m) => (
              <div className="bk-member" key={m.name}>
                <span className="bk-name">{m.name}</span>
                <span className="bk-dim">{size(m.size)}</span>
              </div>
            ))}
            {manifest.ledger && manifest.ledger.status !== 'ok' ? (
              <div className="bk-member">
                <span className="bk-name">{t('服务部署台账：{status}（未入包）', { status: manifest.ledger.status })}</span>
                <span className="bk-dim">{manifest.ledger.reason || ''}</span>
              </div>
            ) : null}
            {manifest.external?.objects.length ? (
              <div className="bk-member">
                <span className="bk-name">
                  {t('外部对象存储附件：{n} 个不在包内，需单独复制对象桶', { n: manifest.external.objects.length })}
                </span>
                <span className="bk-dim">{manifest.external.bucket || ''}</span>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <RemoteCard
        status={remote ?? null}
        rows={rows}
        msg={msg}
        busy={busy}
        onRun={() => run('remote')}
        onReload={load}
        setMsg={setMsg}
        setBusy={setBusy}
      />
    </div>
  )
}

function RemoteCard({ status, rows, msg, busy, onRun, onReload, setMsg, setBusy }: {
  status: BackupStatus['remote'] | null
  rows: RemoteRow[]
  msg: string
  busy: string
  onRun: () => void
  onReload: () => Promise<void>
  setMsg: (s: string) => void
  setBusy: (s: string) => void
}) {
  const cfg = status?.config ?? null
  const [type, setType] = useState<'mysql' | 'postgres'>(cfg?.type ?? 'mysql')
  const [host, setHost] = useState(cfg?.host ?? '127.0.0.1')
  const [port, setPort] = useState(String(cfg?.port ?? 3306))
  const [database, setDatabase] = useState(cfg?.database ?? '')
  const [user, setUser] = useState(cfg?.user ?? '')
  const [password, setPassword] = useState('')
  const [table, setTable] = useState(cfg?.table ?? 'pinfolio_backups')
  const [editing, setEditing] = useState(!cfg)

  useEffect(() => {
    if (!cfg) return
    setType(cfg.type); setHost(cfg.host); setPort(String(cfg.port))
    setDatabase(cfg.database); setUser(cfg.user); setTable(cfg.table)
    setEditing(false)
  }, [cfg?.type, cfg?.host, cfg?.port, cfg?.database, cfg?.user, cfg?.table])

  function payload() {
    return { type, host, port: Number(port) || (type === 'postgres' ? 5432 : 3306), database, user, password, table }
  }

  async function test() {
    setBusy('test'); setMsg('')
    try {
      const r = await api.backup.testRemote(payload())
      setMsg(r.ok ? t('连接成功：{version}', { version: r.version || '' }) : t('连接失败'))
    } catch (e: any) { setMsg(e.message) } finally { setBusy('') }
  }

  async function save() {
    setBusy('save'); setMsg('')
    try {
      await api.backup.saveRemote(payload())
      setPassword('')
      setMsg(t('已保存'))
      await onReload()
    } catch (e: any) { setMsg(e.message) } finally { setBusy('') }
  }

  async function clear() {
    if (!confirm(t('断开远程库？已上传的备份不会删。'))) return
    setBusy('clear'); setMsg('')
    try { await api.backup.clearRemote(); await onReload() } catch (e: any) { setMsg(e.message) } finally { setBusy('') }
  }

  async function removeRow(id: string) {
    if (!confirm(t('删掉远端这份备份？'))) return
    setBusy(id); setMsg('')
    try { await api.backup.removeRemote(id); await onReload() } catch (e: any) { setMsg(e.message) } finally { setBusy('') }
  }

  async function fetchRow(id: string) {
    setBusy(id); setMsg('')
    try {
      const r = await api.backup.fetchRemote(id)
      setMsg(t('已下载到本机：{file}（{size}），在上面的列表里能看到', { file: r.file, size: size(r.size) }))
      await onReload()
    } catch (e: any) { setMsg(e.message) } finally { setBusy('') }
  }

  return (
    <div className="card sec-card">
      <div className="section-title" style={{ marginTop: 0 }}><Database size={14} /> {t('远程数据库')}</div>
      <p className="sec-hint">
        {t('把同一份备份再写一行到 MySQL / PostgreSQL，换机、换盘都不怕。密码加密后存在本机库里，页面上只显示「已设置」。')}
      </p>

      {cfg && !editing ? (
        <>
          <div className="bk-stat">
            <span><b>{rows.length}</b> {t('份', { n: rows.length })}</span>
            <span>{cfg.type === 'postgres' ? 'PostgreSQL' : 'MySQL'} · {cfg.host}:{cfg.port}/{cfg.database}</span>
            <span>{t('表 {table} · 密码已设置', { table: cfg.table })}</span>
          </div>
          <div className="bk-stat">
            <span>{t('上次 {time}', { time: fmt(status?.state?.at) })}</span>
            <span className={status?.state?.ok === false ? 'bk-bad' : status?.state?.ok ? 'bk-ok' : ''}>
              {status?.state ? (status.state.ok ? t('成功 · {detail}', { detail: status.state.detail || '' }) : t('失败 · {detail}', { detail: status.state.error || '' })) : t('还没跑过')}
            </span>
          </div>
          <div className="bk-actions">
            <button className="btn btn-sm" onClick={onRun} disabled={!!busy}><CloudUpload size={13} /> {t('立即上传')}</button>
            <button className="btn btn-sm" onClick={() => onReload()} disabled={!!busy}><RefreshCw size={13} /> {t('刷新')}</button>
            <button className="btn btn-sm" onClick={() => setEditing(true)} disabled={!!busy}>{t('改配置')}</button>
            <button className="btn btn-sm" onClick={clear} disabled={!!busy}>{t('断开')}</button>
          </div>

          {rows.length ? (
            <div className="table-wrap">
              <table className="data bk-table">
                <thead><tr><th>{t('文件')}</th><th>{t('大小')}</th><th>{t('上传时间')}</th><th /></tr></thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id}>
                      <td className="bk-name">{r.filename}</td>
                      <td>{size(r.size)}</td>
                      <td className="bk-dim">{fmt(r.created_at)}</td>
                      <td className="bk-ops">
                        <button className="btn btn-sm" onClick={() => fetchRow(r.id)} disabled={busy === r.id}>
                          <Download size={12} /> {t('取回')}
                        </button>
                        <button className="btn btn-sm" onClick={() => removeRow(r.id)} disabled={busy === r.id}>
                          <Trash2 size={12} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <div className="bk-empty">{t('远端还没有备份')}</div>}
        </>
      ) : (
        <>
          <div className="bk-form">
            <label>
              <span>{t('类型')}</span>
              <select className="select" value={type} onChange={(e) => setType(e.target.value as 'mysql' | 'postgres')}>
                <option value="mysql">MySQL</option>
                <option value="postgres">PostgreSQL</option>
              </select>
            </label>
            <label>
              <span>{t('地址')}</span>
              <input className="input" value={host} onChange={(e) => setHost(e.target.value)} spellCheck={false} />
            </label>
            <label>
              <span>{t('端口')}</span>
              <input className="input" value={port} onChange={(e) => setPort(e.target.value)} inputMode="numeric" />
            </label>
            <label>
              <span>{t('库名')}</span>
              <input className="input" value={database} onChange={(e) => setDatabase(e.target.value)} placeholder="pinfolio_backup" spellCheck={false} />
            </label>
            <label>
              <span>{t('用户名')}</span>
              <input className="input" value={user} onChange={(e) => setUser(e.target.value)} spellCheck={false} />
            </label>
            <label>
              <span>{t('密码')}</span>
              <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)}
                placeholder={cfg ? t('留空 = 沿用已存的密码') : ''} />
            </label>
            <label>
              <span>{t('表名')}</span>
              <input className="input" value={table} onChange={(e) => setTable(e.target.value)} spellCheck={false} />
            </label>
          </div>
          <div className="bk-actions">
            <button className="btn btn-sm" onClick={test} disabled={!!busy}>{t('测试连接')}</button>
            <button className="btn btn-sm" onClick={save} disabled={!!busy}>{t('保存')}</button>
            {cfg ? <button className="btn btn-sm" onClick={() => setEditing(false)} disabled={!!busy}>{t('取消')}</button> : null}
          </div>
        </>
      )}

      {msg ? <div className="bk-msg">{msg}</div> : null}
    </div>
  )
}
