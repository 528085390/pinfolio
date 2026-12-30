import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  Archive,
  Check,
  CheckCircle2,
  CloudUpload,
  Copy,
  Database,
  Download,
  FileArchive,
  HardDrive,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react'
import { api, cx, type BackupStatus, type Manifest, type RemoteRow } from '../lib/api'
import { API_BASE } from '../lib/api/http'
import { copyText } from '../lib/clipboard'
import { localeTag, t } from '../lib/i18n'

// 备份页（spec 05）：健康态势概览 → 立即备份主操作 → 本机备份清单与安全恢复命令 → 远程数据库副本。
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

function snapshotType(members?: Manifest['members']) {
  const snapshots = members?.filter(m => m.name === 'pinboard.db' || m.name === 'pg-snapshot.json')
  if (snapshots?.length !== 1) return null
  return snapshots[0].name === 'pinboard.db' ? 'sqlite' : 'postgresql'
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
  const db = snapshotType(members)
  const hasKey = names.has('secret.key') || names.has('data/secret.key')
  const hasLedgerMember = names.has('services.json') || names.has('data/services.json')
  const ledgerOk = hasLedgerMember && (!ledger || (ledger.status === 'ok' && names.has(ledger.member)))
  const ledgerLine = ledger && ledger.status !== 'ok'
    ? t('服务部署台账：{status}（未入包）', { status: ledger.status })
    : !ledgerOk ? t('未确认服务台账，请另存 services.json 或 SERVICES_FILE 指定的文件。')
    : ledger ? t('清单已包含有效服务台账（{member}）。', { member: ledger.member })
    : t('清单列有服务台账，请核对恢复路径。')
  const externalLine = external?.objects?.length
    ? t('外部对象存储附件：{n} 个不在包内，需单独复制对象桶', { n: external.objects.length })
    : t('外部对象存储桶的附件需单独备份。')
  return (
    <ul className="bk-scope-list">
      <li className={cx('bk-scope-item', db ? 'is-info' : 'is-warn')}>
        <span className="bk-scope-badge">{t('主库')}</span>
        <span>{db === 'postgresql' ? t('清单列有 PostgreSQL 逻辑快照，尚未验证恢复。')
          : db === 'sqlite' ? t('清单列有 SQLite 数据库快照，尚未验证恢复。') : t('未确认数据库快照，请核对原包。')}</span>
      </li>
      <li className={cx('bk-scope-item', ledgerOk ? 'is-ok' : 'is-warn')}>
        <span className="bk-scope-badge">{t('服务台账')}</span>
        <span>{ledgerLine}</span>
      </li>
      <li className="bk-scope-item is-info">
        <span className="bk-scope-badge">{t('外部对象')}</span>
        <span>{externalLine}</span>
      </li>
      <li className={cx('bk-scope-item', hasKey ? 'is-info' : 'is-warn')}>
        <span className="bk-scope-badge">{t('主密钥')}</span>
        <span>{hasKey ? t('清单列有密钥文件，仍需核对能否解密。') : t('未列出密钥文件，请另存原密钥（含 PINBOARD_SECRET）。')}</span>
      </li>
    </ul>
  )
}

/** 只生成独立目录恢复或离线演练命令，过滤控制字符并做 POSIX 单引号转义。 */
export function buildRestoreCommand(filename: string, mode: 'sqlite' | 'preflight' | 'drill' = 'sqlite'): string {
  const clean = String(filename ?? '').replace(/[\u0000-\u001f\u007f]/g, '')
  const rel = `data/backups/${clean}`
  const safeRel = /^[A-Za-z0-9._/-]+$/.test(rel) ? rel : `'${rel.replace(/'/g, `'\\''`)}'`
  if (mode === 'sqlite') return `pnpm restore -- --backup ${safeRel} --target data-restored --data-dir`
  return `node --import tsx tools/restore-drill.ts --backup ${safeRel}${mode === 'preflight' ? ' --dry-run' : ''}`
}

export function BackupPage() {
  const [st, setSt] = useState<BackupStatus | null>(null)
  const [rows, setRows] = useState<RemoteRow[]>([])
  const [msg, setMsg] = useState('')
  const [msgTone, setMsgTone] = useState<'info' | 'ok' | 'err'>('info')
  const [busy, setBusy] = useState('')
  const [manifest, setManifest] = useState<Manifest | null>(null)
  const [manifestFile, setManifestFile] = useState('')
  const [manifestLoading, setManifestLoading] = useState(false)
  const [copiedCommand, setCopiedCommand] = useState('')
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

  const notify = useCallback((text: string, tone: 'info' | 'ok' | 'err' = 'info') => {
    setMsg(text)
    setMsgTone(tone)
  }, [])

  async function copyRestoreCmd(cmd: string) {
    const seq = ++copySeq.current
    const ok = await copyText(cmd)
    if (!mountedRef.current || seq !== copySeq.current) return
    if (ok) {
      setCopiedCommand(cmd)
      notify(t('已复制恢复命令：{cmd}', { cmd }), 'ok')
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => {
        if (mountedRef.current && seq === copySeq.current) setCopiedCommand('')
      }, 2000)
    } else {
      notify(cmd, 'info')
    }
  }

  const load = useCallback(async () => {
    try {
      const s = await api.backup.status()
      setSt(s)
      if (s.capabilities?.remote && s.remote.enabled) {
        const r = await api.backup.remoteRows()
        setRows(r.rows)
        if (r.error) notify(r.error, 'err')
      } else {
        setRows([])
      }
    } catch (e: any) {
      notify(e.message, 'err')
    }
  }, [notify])

  useEffect(() => { void load() }, [load])

  async function run(only: 'local' | 'remote') {
    if (only === 'local') closeManifest()
    setBusy(only); setMsg('')
    try {
      const r = await api.backup.run(only)
      const res = r.report[only]
      if (res) {
        notify(
          res.ok ? t('已完成：{detail}', { detail: res.detail || '' }) : t('失败：{detail}', { detail: res.error || '' }),
          res.ok ? 'ok' : 'err',
        )
      } else {
        notify(t('没有可用的目的地'), 'err')
      }
    } catch (e: any) {
      notify(e.message, 'err')
    } finally {
      await load()
      setBusy('')
    }
  }

  async function removeLocal(name: string) {
    if (!confirm(t('删掉这份备份？不可恢复。'))) return
    setBusy(name); setMsg('')
    try {
      await api.backup.removeLocal(name)
      if (manifestFile === name) closeManifest()
      await load()
    } catch (e: any) { notify(e.message, 'err') } finally { setBusy('') }
  }

  const requestId = useRef(0)
  function closeManifest() {
    requestId.current++
    setManifestLoading(false)
    setManifest(null)
    setManifestFile('')
  }

  async function showManifest(name: string, copySqlite = false) {
    const id = ++requestId.current
    setManifest(null)
    setManifestFile(name)
    setManifestLoading(true)
    setMsg('')
    try {
      const result = await api.backup.manifest(name)
      if (id !== requestId.current) return
      if (!Array.isArray(result?.members) || result.members.some(m => typeof m?.name !== 'string')) {
        throw new Error(t('未确认数据库快照，请核对原包。'))
      }
      setManifest(result)
      // 列表快捷操作也必须核对清单。改名的 PG 包和未知包只能打开详情。
      if (copySqlite && snapshotType(result.members) === 'sqlite') await copyRestoreCmd(buildRestoreCommand(name))
    } catch (e: any) {
      if (id === requestId.current) notify(e.message, 'err')
    } finally {
      if (id === requestId.current) setManifestLoading(false)
    }
  }

  const local = st?.local
  const remote = st?.capabilities?.remote ? st.remote : null
  const schedule = st?.schedule
  const retention = st?.retention
  const snapshot = snapshotType(manifest?.members)
  const commands = snapshot === 'postgresql'
    ? [
        { label: t('只读预检'), cmd: buildRestoreCommand(manifestFile, 'preflight') },
        { label: t('隔离恢复演练'), cmd: buildRestoreCommand(manifestFile, 'drill') },
      ]
    : snapshot === 'sqlite' ? [{ label: t('SQLite 恢复命令'), cmd: buildRestoreCommand(manifestFile) }] : []
  const localHealthy = local?.state?.ok === true
  const localFailed = local?.state?.ok === false
  const remoteConfigured = Boolean(remote?.config)
  const remoteFailed = remote?.state?.ok === false
  const hasAnyFailure = localFailed || remoteFailed

  return (
    <div className="page page-wide page-backup">
      {/* 1. 顶部健康态势与主操作区 */}
      <div className={cx('bk-hero', hasAnyFailure ? 'is-incident' : localHealthy ? 'is-healthy' : '')}>
        <div className="bk-hero-lead">
          {hasAnyFailure ? (
            <AlertTriangle size={16} className="bk-hero-ico is-bad" />
          ) : localHealthy ? (
            <CheckCircle2 size={16} className="bk-hero-ico is-ok" />
          ) : (
            <ShieldCheck size={16} className="bk-hero-ico" />
          )}
          <div className="bk-hero-text">
            <div className="bk-hero-title">
              {local && !local.enabled ? t('本机备份已禁用') : hasAnyFailure
                ? t('最近一次备份存在异常')
                : localHealthy
                  ? t('本机备份状态正常')
                  : t('备份与恢复')}
            </div>
            <div className="bk-hero-sub">
              <span>{st?.backend === 'postgresql' ? 'PostgreSQL' : st?.backend === 'sqlite' ? 'SQLite' : '—'}</span>
              <span>·</span>
              <span>{t('上次本机操作 {time}', { time: fmt(local?.state?.at) })}</span>
              <span>·</span>
              <span>
                {!remote ? (st?.backend === 'postgresql' ? t('PostgreSQL 主库暂不支持远程副本') : '—') : remoteConfigured
                  ? t('远程副本 {n} 份', { n: rows.length })
                  : t('未配置远程副本')}
              </span>
            </div>
          </div>
        </div>
        <div className="bk-hero-actions">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => run('local')}
            disabled={!!busy || !local?.enabled}
          >
            <RefreshCw size={13} className={cx(busy === 'local' && 'spin')} />
            {busy === 'local' ? t('备份中…') : t('立即备份')}
          </button>
          {remoteConfigured ? (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => run('remote')}
              disabled={!!busy}
            >
              <CloudUpload size={13} /> {t('立即上传')}
            </button>
          ) : null}
        </div>
      </div>

      {msg ? (
        <div className={cx('bk-feedback', 'is-' + msgTone)} role="status">
          <span className="bk-feedback-text">{msg}</span>
          <button type="button" className="bk-feedback-close" aria-label={t('关闭')} onClick={() => setMsg('')}>
            <X size={13} />
          </button>
        </div>
      ) : null}

      {/* 2. 本机文件分区 */}
      <div className="card sec-card bk-card">
        <div className="bk-card-head">
          <div className="section-title" style={{ margin: 0 }}>
            <Archive size={14} /> {t('本机文件')}
          </div>
          <span className={cx('bk-pill', localFailed ? 'is-bad' : localHealthy ? 'is-ok' : '')}>
            {local?.state
              ? (local.state.ok ? t('成功 · {detail}', { detail: local.state.detail || '' }) : t('失败 · {detail}', { detail: local.state.error || '' }))
              : t('暂无本机运行记录')}
          </span>
        </div>

        <p className="sec-hint bk-scope-callout">
          {t('文件数包含备份目录中所有不以点开头的 .tar.gz 普通文件。自动清理只处理符合默认命名规则的归档。')}{' '}
          {t('标准包会收录有效服务部署台账（data/services.json）。')}{' '}
          {t('对象存储附件不在包里，需另行复制对象桶；旧包请核对清单。')}
          {' '}{t('打开清单查看适用的恢复命令，请按实际备份路径调整。')}
        </p>

        <div className="bk-kpi-strip">
          <div className="bk-kpi">
            <span className="bk-kpi-k"><HardDrive size={12} /> {t('目录内 .tar.gz 文件数')}</span>
            <span className="bk-kpi-v"><b>{local?.count ?? '—'}</b></span>
          </div>
          <div className="bk-kpi">
            <span className="bk-kpi-k">{t('最近成功文件（历史记录）')}</span>
            <span className="bk-kpi-v">{fmt(local?.lastSuccess?.at)}</span>
            <span className="bk-kpi-v">{local?.lastSuccess?.archiveName || local?.lastSuccess?.detail}</span>
          </div>
          <div className="bk-kpi">
            <span className="bk-kpi-k">{t('定时备份')}</span>
            <span className="bk-kpi-v">{schedule ? t('每日 {hour}:00（{zone}）', {
              hour: String(schedule.hour).padStart(2, '0'), zone: schedule.timeZone,
            }) : '—'}</span>
            {schedule && !schedule.enabled && <strong>{t('定时任务已关闭')}</strong>}
          </div>
          <div className="bk-kpi">
            <span className="bk-kpi-k">{t('本机保留策略')}</span>
            <span className="bk-kpi-v">{!retention ? '—' : retention.keep === null ? t('未启用清理')
              : retention.onLocalSuccess ? t('写包成功后保留 {n} 份', { n: retention.keep })
              : t('配置保留 {n} 份，清理已暂停', { n: retention.keep })}</span>
          </div>
        </div>

        {local?.listError ? <div className="bk-feedback is-err">{t('无法读取备份目录，请检查路径和权限。')}</div> : local?.files?.length ? (
          <div className="table-wrap bk-table-wrap">
            <table className="data bk-table">
              <thead>
                <tr>
                  <th>{t('文件')}</th>
                  <th className="num-col">{t('大小')}</th>
                  <th>{t('时间')}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {local.files.map((f) => (
                  <tr key={f.name} className={cx(manifestFile === f.name && manifest && 'is-inspecting')}>
                    <td className="bk-name">{f.name}</td>
                    <td className="num-col bk-size">{size(f.size)}</td>
                    <td className="bk-dim">{fmt(f.mtime)}</td>
                    <td className="bk-ops">
                      <a className="btn btn-sm" href={API_BASE + '/backup/local/' + encodeURIComponent(f.name) + '/download'}>
                        <Download size={12} /> {t('下载')}
                      </a>
                      {st?.backend === 'sqlite' && /^pinfolio-\d{8}-\d{4}\.tar\.gz$/.test(f.name) &&
                        (manifestFile !== f.name || !manifest) && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => showManifest(f.name, true)}
                          disabled={!!busy || manifestLoading}
                        >
                          <Copy size={12} /> {t('SQLite 恢复命令')}
                        </button>
                      )}
                      <button
                        type="button"
                        className={cx('btn btn-sm', manifestFile === f.name && manifest && 'bk-btn-active')}
                        onClick={() => showManifest(f.name)}
                        disabled={!!busy}
                      >
                        <FileArchive size={12} /> {t('清单')}
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm bk-btn-del"
                        title={t('删除')}
                        aria-label={t('删除')}
                        onClick={() => removeLocal(f.name)}
                        disabled={busy === f.name}
                      >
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
              <span className="bk-manifest-title">{t('清单加载中…')}</span>
            </div>
          </div>
        ) : manifest ? (
          <div className="bk-manifest">
            <div className="bk-manifest-head">
              <div className="bk-manifest-title-wrap">
                <span className="bk-manifest-title">{t('包内容 · {time}', { time: fmt(manifest.createdAt) })}</span>
                {manifestFile ? <code className="bk-manifest-file">{manifestFile}</code> : null}
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={closeManifest}
              >
                {t('收起')}
              </button>
            </div>

            <BackupScope members={manifest.members} ledger={manifest.ledger} external={manifest.external} />

            {manifestFile && commands.length ? (
              <div className="bk-restore-box">
                {snapshot === 'postgresql' ? <>
                  <span className="bk-restore-label">{t('在隔离主机上使用可信副本，移除生产连接配置。--dry-run 只校验归档和迁移，不启动数据库。')}</span>
                  <span className="bk-restore-label">{t('演练需设置 PG_BIN_DIR，写入并删除临时 PG17 集群。退出码为 0 且 restored: true 才表示恢复成功。')}</span>
                </> : <>
                  <span className="bk-restore-label">{t('SQLite 命令用 --data-dir 校验并还原到独立空目录，省略此参数仅校验解包到暂存目录。请按实际备份路径调整命令。')}</span>
                  <span className="bk-restore-label">{t('SQLite 可运行目录可用作 PINBOARD_DATA，仍需隔离启动并登录核对附件、台账和密钥。')}</span>
                </>}
                {commands.map(({ label, cmd }) => (
                  <div className="bk-restore-row" key={cmd}>
                    <code>{cmd}</code>
                    <button type="button" className="btn btn-sm" onClick={() => copyRestoreCmd(cmd)}>
                      {copiedCommand === cmd ? <Check size={12} /> : <Copy size={12} />}
                      {copiedCommand === cmd ? t('已复制') : t('复制')} · {label}
                    </button>
                  </div>
                ))}
              </div>
            ) : null}

            <div className="bk-members">
              <div className="bk-members-head">
                <span>{t('压缩包成员（{n}）', { n: manifest.members?.length ?? 0 })}</span>
                <span>{t('大小')}</span>
              </div>
              {manifest.members?.map((m) => (
                <div className="bk-member" key={m.name}>
                  <span className="bk-name">{m.name}</span>
                  <span className="bk-dim">{size(m.size)}</span>
                </div>
              ))}
              {manifest.ledger && manifest.ledger.status !== 'ok' ? (
                <div className="bk-member is-warn">
                  <span className="bk-name">{t('服务部署台账：{status}（未入包）', { status: manifest.ledger.status })}</span>
                  <span className="bk-dim">{manifest.ledger.reason || ''}</span>
                </div>
              ) : null}
              {manifest.external?.objects?.length ? (
                <div className="bk-member is-warn">
                  <span className="bk-name">
                    {t('外部对象存储附件：{n} 个不在包内，需单独复制对象桶', { n: manifest.external.objects.length })}
                  </span>
                  <span className="bk-dim">{manifest.external.bucket || ''}</span>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      {/* 3. 远程数据库副本分区 */}
      {remote && <RemoteCard
        status={remote}
        rows={rows}
        busy={busy}
        onRun={() => run('remote')}
        onReload={load}
        notify={notify}
        setBusy={setBusy}
      />}
    </div>
  )
}

function RemoteCard({ status, rows, busy, onRun, onReload, notify, setBusy }: {
  status: BackupStatus['remote'] | null
  rows: RemoteRow[]
  busy: string
  onRun: () => void
  onReload: () => Promise<void>
  notify: (s: string, tone?: 'info' | 'ok' | 'err') => void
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
    setBusy('test'); notify('')
    try {
      const r = await api.backup.testRemote(payload())
      notify(r.ok ? t('连接成功：{version}', { version: r.version || '' }) : t('连接失败'), r.ok ? 'ok' : 'err')
    } catch (e: any) { notify(e.message, 'err') } finally { setBusy('') }
  }

  async function save() {
    setBusy('save'); notify('')
    try {
      await api.backup.saveRemote(payload())
      setPassword('')
      notify(t('已保存'), 'ok')
      await onReload()
    } catch (e: any) { notify(e.message, 'err') } finally { setBusy('') }
  }

  async function clear() {
    if (!confirm(t('断开远程库？已上传的备份不会删。'))) return
    setBusy('clear'); notify('')
    try { await api.backup.clearRemote(); await onReload() } catch (e: any) { notify(e.message, 'err') } finally { setBusy('') }
  }

  async function removeRow(id: string) {
    if (!confirm(t('删掉远端这份备份？'))) return
    setBusy(id); notify('')
    try { await api.backup.removeRemote(id); await onReload() } catch (e: any) { notify(e.message, 'err') } finally { setBusy('') }
  }

  async function fetchRow(id: string) {
    setBusy(id); notify('')
    try {
      const r = await api.backup.fetchRemote(id)
      notify(t('已下载到本机：{file}（{size}），在上面的列表里能看到', { file: r.file, size: size(r.size) }), 'ok')
      await onReload()
    } catch (e: any) { notify(e.message, 'err') } finally { setBusy('') }
  }

  const remoteOk = status?.state?.ok === true
  const remoteBad = status?.state?.ok === false

  return (
    <div className="card sec-card bk-card">
      <div className="bk-card-head">
        <div className="section-title" style={{ margin: 0 }}>
          <Database size={14} /> {t('远程数据库')}
        </div>
        <span className={cx('bk-pill', cfg ? (remoteBad ? 'is-bad' : remoteOk ? 'is-ok' : '') : '')}>
          {cfg
            ? status?.state
              ? (status.state.ok ? t('成功 · {detail}', { detail: status.state.detail || '' }) : t('失败 · {detail}', { detail: status.state.error || '' }))
              : t('已配置')
            : t('未配置')}
        </span>
      </div>
      <p className="sec-hint">
        {t('把同一份备份再写一行到 MySQL / PostgreSQL，换机、换盘都不怕。密码加密后存在本机库里，页面上只显示「已设置」。')}
      </p>

      {cfg && !editing ? (
        <>
          <div className="bk-kpi-strip">
            <div className="bk-kpi">
              <span className="bk-kpi-k">{t('远端留存')}</span>
              <span className="bk-kpi-v"><b>{rows.length}</b> {t('份', { n: rows.length })}</span>
            </div>
            <div className="bk-kpi">
              <span className="bk-kpi-k">{t('目标库')}</span>
              <span className="bk-kpi-v mono">{cfg.type === 'postgres' ? 'PostgreSQL' : 'MySQL'} · {cfg.host}:{cfg.port}/{cfg.database}</span>
            </div>
            <div className="bk-kpi">
              <span className="bk-kpi-k">{t('表与凭据')}</span>
              <span className="bk-kpi-v">{t('表 {table} · 密码已设置', { table: cfg.table })}</span>
            </div>
            <div className="bk-kpi">
              <span className="bk-kpi-k">{t('上次上传')}</span>
              <span className="bk-kpi-v">{fmt(status?.state?.at)}</span>
            </div>
          </div>

          <div className="bk-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={onRun} disabled={!!busy}>
              <CloudUpload size={13} /> {t('立即上传')}
            </button>
            <button type="button" className="btn btn-sm" onClick={() => onReload()} disabled={!!busy}>
              <RefreshCw size={13} /> {t('刷新')}
            </button>
            <button type="button" className="btn btn-sm" onClick={() => setEditing(true)} disabled={!!busy}>{t('改配置')}</button>
            <button type="button" className="btn btn-danger btn-sm" onClick={clear} disabled={!!busy}>{t('断开')}</button>
          </div>

          {rows.length ? (
            <div className="table-wrap bk-table-wrap">
              <table className="data bk-table">
                <thead>
                  <tr>
                    <th>{t('文件')}</th>
                    <th className="num-col">{t('大小')}</th>
                    <th>{t('上传时间')}</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id}>
                      <td className="bk-name">{r.filename}</td>
                      <td className="num-col bk-size">{size(r.size)}</td>
                      <td className="bk-dim">{fmt(r.created_at)}</td>
                      <td className="bk-ops">
                        <button type="button" className="btn btn-sm" onClick={() => fetchRow(r.id)} disabled={busy === r.id}>
                          <Download size={12} /> {t('取回')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm bk-btn-del"
                          title={t('删除')}
                          aria-label={t('删除')}
                          onClick={() => removeRow(r.id)}
                          disabled={busy === r.id}
                        >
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
            <button type="button" className="btn btn-primary btn-sm" onClick={save} disabled={!!busy}>{t('保存')}</button>
            <button type="button" className="btn btn-sm" onClick={test} disabled={!!busy}>{t('测试连接')}</button>
            {cfg ? <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(false)} disabled={!!busy}>{t('取消')}</button> : null}
          </div>
        </>
      )}
    </div>
  )
}
