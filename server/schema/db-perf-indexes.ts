// v28：固定 host 查时间序列时，主键 (host, ts) 可双向扫描。
export const DB_PERF_INDEXES = `
DROP INDEX IF EXISTS idx_host_metrics_host_ts;

CREATE INDEX IF NOT EXISTS idx_tasks_project_id_desc ON tasks(project_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_project_links_materials ON project_links(project_id, id DESC)
  WHERE kind <> 'task';
CREATE INDEX IF NOT EXISTS idx_agent_audit_grant ON agent_audit(agent_id, action, resource_id)
  WHERE key_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_automation_runs_rate ON automation_runs(rule_id, started_at)
  WHERE matched = 1;
CREATE INDEX IF NOT EXISTS idx_inbox_target ON inbox_items(target_kind, target_id)
  WHERE target_id IS NOT NULL;
`
