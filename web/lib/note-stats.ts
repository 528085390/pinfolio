import type { BatchScopeResult, Stats } from './api'

/**
 * 批量收纳/恢复成功（含部分失败）后的即时统计同步：只对成功的条目做增量，
 * 随后仍以 refreshMeta 的服务端快照为准（请求带序号防旧响应覆盖新值）。
 */
export function applyNoteScopeBatch(stats: Stats, result: BatchScopeResult): Stats {
  let normal = stats.notesNormal ?? 0
  let projectOnly = stats.notesProjectOnly ?? 0
  let changed = false
  for (const r of result.results) {
    if (!r.ok || r.previousScope === r.scope) continue
    if (r.previousScope === 'normal' && r.scope === 'project_only') {
      normal = Math.max(0, normal - 1)
      projectOnly += 1
      changed = true
    } else if (r.previousScope === 'project_only' && r.scope === 'normal') {
      projectOnly = Math.max(0, projectOnly - 1)
      normal += 1
      changed = true
    }
  }
  return changed ? { ...stats, notesNormal: normal, notesProjectOnly: projectOnly } : stats
}
