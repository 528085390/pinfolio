// Node 24 原生加载现有模板。所有生成页面仅在构建进程的系统临时目录存在。
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pkg from '../package.json' with { type: 'json' }
import { getQuickNoteHtml } from '../desktop/quick-note-html.ts'
import { getOfflineHtml } from '../desktop/offline-page.ts'

const bridge = String.raw`
  let maxNoteUnits;
  const call = (action, args = {}) => window.__TAURI_INTERNALS__.invoke('drafts', {
    operation: { action, ...args }
  });
  window.drafts = {
    status: async after => {
      const status = await call('status', { after: after || null });
      maxNoteUnits = status.maxNoteUnits;
      return status;
    },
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
  const withBridge = substitute(getQuickNoteHtml(''), '<script>', '<script>' + bridge)
  const quick = substitute(withBridge,
    "if (!content) return message", `if (mode.value === 'note' && content.length > maxNoteUnits) {
          return message('便签过长，最多 ' + maxNoteUnits + ' 个 UTF-16 单元', 'error');
        }
        if (!content) return message`)
  writeFileSync(join(dir, 'index.html'), substitute(quick, "default-src 'none';",
    "default-src 'none'; connect-src ipc: http://ipc.localhost https://ipc.localhost;"))
  // 实际服务地址只由 Rust 持有。导航到本地重试路径时通知工作线程。
  const offline = substitute(getOfflineHtml('/retry'), '<span class="url">/retry</span>',
    '<span class="url">已配置的 Pinfolio 服务</span>')
  // 等待页只允许模板内这一段脚本及样式，拒绝其他资源。
  function sourceHash(tag) {
    const [, source] = offline.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))
    return "'sha256-" + createHash('sha256').update(source.replaceAll('\r\n', '\n')).digest('base64') + "'"
  }
  const csp = `default-src 'none'; base-uri 'none'; form-action 'none'; script-src ${sourceHash('script')}; style-src ${sourceHash('style')}`
  writeFileSync(join(dir, 'offline.html'), substitute(offline, '<head>',
    '<head><meta http-equiv="Content-Security-Policy" content="' + csp + '">'))
  const config = JSON.stringify({ version: pkg.version, build: { frontendDist: dir } })
  const args = process.argv.slice(2)
  if (!args.length) throw new Error('需要 cargo 子命令，例如 node run.mjs run --locked')
  // tauri CLI 自行合并配置，显式传入与编译阶段相同的版本和临时前端目录。
  if (args[0] === 'bundle') {
    args.splice(0, 1, 'tauri', 'bundle', '--config', config, '--bundles', 'nsis')
  }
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
