// DDD 架构依赖守卫：静态扫描分层依赖方向，硬性固化单向依赖规则。
// 规则：
// - server/shared/domain/** 与 server/contexts/*/domain/** 严禁导入 hono / node:sqlite / node:fs / db.ts / infrastructure / interfaces / 其他上下文
// - server/contexts/*/application/** 严禁导入 hono / node:sqlite / node:fs / db.ts / infrastructure / interfaces / 其他上下文
// - server/contexts/*/interfaces/http/** 严禁直接导入 ../infrastructure/（全部经 server/bootstrap/container.ts 注入）
// - 动态 import('...', ...) 与 require('...') 同样纳入扫描
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const SERVER_DIR = join(ROOT, 'server')
const CONTEXTS_DIR = join(SERVER_DIR, 'contexts')

const ALL_CONTEXTS = [
  'inbox',
  'tasks',
  'queue',
  'relations',
  'projects',
  'collab',
  'identity',
  'services',
  'notes',
  'assets',
  'monitoring',
  'mail',
  'hosts',
  'backup',
  'search',
  'events',
  'saved-views',
] as const

const FORBIDDEN_PACKAGES = new Set([
  'hono',
  'node:sqlite',
  'sqlite',
  'pg',
  'pg-pool',
  'node:fs',
  'node:fs/promises',
  'fs',
  'fs/promises',
])

const IMPORT_RE =
  /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[^'";]+?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*(?:,|\))|require\(\s*['"]([^'"]+)['"]\s*(?:,|\))/g

function walkTs(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) out.push(...walkTs(full))
    else if (/\.(ts|mts|cts|js|mjs)$/.test(name)) out.push(full)
  }
  return out.sort()
}

function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
}

function extractSpecifiers(src: string): string[] {
  const clean = stripComments(src)
  const specs: string[] = []
  for (const m of clean.matchAll(IMPORT_RE)) {
    const spec = m[1] || m[2] || m[3]
    if (spec) specs.push(spec)
  }
  return specs
}

function checkPureFile(file: string, ownerContext: string | null): string[] {
  const rel = relative(ROOT, file).replace(/\\/g, '/')
  const src = readFileSync(file, 'utf8')
  const errors: string[] = []

  for (const spec of extractSpecifiers(src)) {
    if (
      FORBIDDEN_PACKAGES.has(spec) ||
      spec.startsWith('hono/') ||
      spec.startsWith('node:fs/') ||
      spec.startsWith('pg/') ||
      spec.startsWith('pg-pool/')
    ) {
      errors.push(`${rel}: forbidden package import "${spec}"`)
      continue
    }
    if (!spec.startsWith('.')) continue

    const target = resolve(dirname(file), spec.replace(/\.js$/, '.ts'))
    const targetRel = relative(SERVER_DIR, target).replace(/\\/g, '/')

    if (targetRel === 'db.ts' || targetRel === 'db') {
      errors.push(`${rel}: forbidden import of db singleton "${spec}"`)
      continue
    }

    if (targetRel === 'db/pg' || targetRel.startsWith('db/pg/')) {
      errors.push(`${rel}: forbidden import of PG infrastructure "${spec}"`)
      continue
    }

    const ctxMatch = /^contexts\/([^/]+)\/(domain|application|infrastructure|interfaces)(\/|$)/.exec(targetRel)
    if (ctxMatch) {
      const [, targetCtx, targetLayer] = ctxMatch
      if (ownerContext && targetCtx !== ownerContext) {
        errors.push(`${rel}: forbidden cross-context import "${spec}" (${ownerContext} -> ${targetCtx})`)
        continue
      }
      if (!ownerContext) {
        errors.push(`${rel}: shared domain must not import context "${spec}"`)
        continue
      }
      if (targetLayer === 'infrastructure' || targetLayer === 'interfaces') {
        errors.push(`${rel}: forbidden inward->outward layer import "${spec}" (-> ${targetLayer})`)
        continue
      }
    }

    if (/^shared\/interfaces(\/|$)/.test(targetRel)) {
      errors.push(`${rel}: forbidden import of shared interfaces "${spec}"`)
    }
  }
  return errors
}

function checkHttpAdapterFile(file: string, ownerContext: string): string[] {
  const rel = relative(ROOT, file).replace(/\\/g, '/')
  const src = readFileSync(file, 'utf8')
  const errors: string[] = []

  for (const spec of extractSpecifiers(src)) {
    if (!spec.startsWith('.')) continue
    const target = resolve(dirname(file), spec.replace(/\.js$/, '.ts'))
    const targetRel = relative(SERVER_DIR, target).replace(/\\/g, '/')

    if (targetRel === 'db.ts' || targetRel === 'db') {
      errors.push(`${rel}: http interface must not import db singleton "${spec}"`)
      continue
    }
    const ctxMatch = /^contexts\/([^/]+)\/infrastructure(\/|$)/.exec(targetRel)
    if (ctxMatch) {
      errors.push(`${rel}: http interface must not directly import infrastructure "${spec}" (${ownerContext} -> ${ctxMatch[1]}/infrastructure)`)
    }
  }
  return errors
}

test('DDD 架构守卫：提取器支持静态 import、动态 import(..., opts) 与 require(...)', () => {
  const sample = [
    "import { a } from './a.js'",
    "export { b } from './b.js'",
    "const c = await import('./c.js')",
    "const d = await import('./d.js', { with: { type: 'json' } })",
    "const e = require('node:fs')",
  ].join('\n')
  assert.deepEqual(extractSpecifiers(sample), ['./a.js', './b.js', './c.js', './d.js', 'node:fs'])
})

test('DDD 架构守卫：shared/domain 严禁依赖基础设施或任何业务上下文', () => {
  const files = walkTs(join(SERVER_DIR, 'shared', 'domain'))
  assert.ok(files.length >= 3, '应至少扫描到 shared/domain 下的领域文件')
  const violations = files.flatMap((f) => checkPureFile(f, null))
  assert.deepEqual(violations, [], 'shared/domain 依赖违规:\n' + violations.join('\n'))
})

test('DDD 架构守卫：全部上下文 domain/ 与 application/ 保持纯净且单向依赖', () => {
  const contexts = readdirSync(CONTEXTS_DIR).filter((n) => statSync(join(CONTEXTS_DIR, n)).isDirectory()).sort()
  for (const ctx of ALL_CONTEXTS) {
    assert.ok(contexts.includes(ctx), `缺少限界上下文: ${ctx}`)
  }

  const violations: string[] = []
  let scanned = 0
  for (const ctx of contexts) {
    for (const layer of ['domain', 'application']) {
      const files = walkTs(join(CONTEXTS_DIR, ctx, layer))
      scanned += files.length
      for (const f of files) {
        violations.push(...checkPureFile(f, ctx))
      }
    }
  }
  assert.ok(scanned >= 40, `扫描文件数异常偏少: ${scanned}`)
  assert.deepEqual(violations, [], 'DDD 分层依赖违规:\n' + violations.join('\n'))
})

test('DDD 架构守卫：全部上下文四层齐全且 interfaces/http 不直接依赖 infrastructure/', () => {
  const violations: string[] = []
  for (const ctx of ALL_CONTEXTS) {
    const domainFiles = walkTs(join(CONTEXTS_DIR, ctx, 'domain'))
    const appFiles = walkTs(join(CONTEXTS_DIR, ctx, 'application'))
    const infraFiles = walkTs(join(CONTEXTS_DIR, ctx, 'infrastructure'))
    const httpFiles = walkTs(join(CONTEXTS_DIR, ctx, 'interfaces', 'http'))
    assert.ok(domainFiles.length > 0, `${ctx}/domain 不能为空`)
    assert.ok(appFiles.length > 0, `${ctx}/application 不能为空`)
    assert.ok(infraFiles.length > 0, `${ctx}/infrastructure 不能为空`)
    assert.ok(httpFiles.length > 0, `${ctx}/interfaces/http 不能为空`)
    for (const f of httpFiles) {
      violations.push(...checkHttpAdapterFile(f, ctx))
    }
  }
  assert.deepEqual(violations, [], 'HTTP 接口层直接依赖基础设施违规:\n' + violations.join('\n'))
  assert.ok(existsSync(join(SERVER_DIR, 'bootstrap', 'container.ts')), '缺少统一组合根 server/bootstrap/container.ts')
})
