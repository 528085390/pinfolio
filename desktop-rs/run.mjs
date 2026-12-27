// Node 24 原生加载现有模板。所有生成页面仅在构建进程的系统临时目录存在。
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getQuickNoteHtml } from '../desktop/quick-note-html.ts'
import { getOfflineHtml } from '../desktop/offline-page.ts'

const bridge = String.raw`
  const call = (action, args = {}) => window.__TAURI_INTERNALS__.invoke('drafts', {
    operation: { action, ...args }
  });
  window.drafts = {
    status: after => call('status', { after: after || null }),
    sync: () => call('sync'),
    removePending: id => call('removePending', { id }),
    save: (input, replace) => call('save', { input, replace: replace || null })
  };
  window.close = () => call('hide');
`

function substitute(page, before, after) {
  if (!page.includes(before)) throw new Error('桌面模板已变更，请核对 ' + before)
  return page.replace(before, () => after)
}

const dir = mkdtempSync(join(tmpdir(), 'pinfolio-ui-'))
try {
  const quick = substitute(getQuickNoteHtml(''), '<script>', '<script>' + bridge)
  writeFileSync(join(dir, 'index.html'), substitute(quick, "default-src 'none';",
    "default-src 'none'; connect-src ipc: http://ipc.localhost https://ipc.localhost;"))
  // 实际服务地址只由 Rust 持有。导航到本地重试路径时通知工作线程。
  const offline = substitute(getOfflineHtml('/retry'), '<span class="url">/retry</span>',
    '<span class="url">已配置的 Pinfolio 服务</span>')
  writeFileSync(join(dir, 'offline.html'), offline)
  const config = JSON.stringify({ build: { frontendDist: dir } })
  const args = process.argv.slice(2)
  if (!args.length) throw new Error('需要 cargo 子命令，例如 node run.mjs run --locked')
  const result = spawnSync('cargo', args, {
    cwd: import.meta.dirname,
    env: { ...process.env, TAURI_CONFIG: config },
    stdio: 'inherit'
  })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally {
  rmSync(dir, { recursive: true, force: true })
}
