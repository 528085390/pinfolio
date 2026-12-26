#!/usr/bin/env bash
# Pinfolio 0.6.0 PostgreSQL 17 物理基础备份（pg_basebackup）每日脚本模板
# 配合连续 WAL 归档（archive_timeout=900）实现决策 B：RPO <= 15 分钟。
#
# 用法：
#   PGHOST=127.0.0.1 PGPORT=5432 PGUSER=pinfolio PGPASSWORD=... \
#     ./basebackup.sh --out-dir /mnt/backups/pg-base --keep-days 14

set -euo pipefail

out_dir=""
keep_days="14"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out-dir)   out_dir="$2"; shift 2 ;;
    --keep-days) keep_days="$2"; shift 2 ;;
    *) echo "[basebackup] 未知参数: $1" >&2; exit 2 ;;
  esac
done

if [[ -z "$out_dir" ]]; then
  echo "[basebackup] 缺少必需参数: --out-dir" >&2
  exit 2
fi
if ! [[ "$keep_days" =~ ^[0-9]+$ ]]; then
  echo "[basebackup] --keep-days 必须为非负整数" >&2
  exit 2
fi

mkdir -p "$out_dir"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
tmp_dir="${out_dir}/.tmp-${stamp}"
final_tar="${out_dir}/pg-base-${stamp}.tar.gz"

cleanup() {
  rm -rf "$tmp_dir"
}
trap cleanup EXIT

echo "[basebackup] 执行 pg_basebackup -> ${final_tar} ..."
pg_basebackup \
  -D "$tmp_dir" \
  -F tar \
  -z \
  -X fetch \
  -c fast \
  --no-password

mv "${tmp_dir}/base.tar.gz" "$final_tar"
sha256sum "$final_tar" > "${final_tar}.sha256"
echo "[basebackup] 完成并生成校验和: ${final_tar}.sha256"

# 仅在确认最新基础备份成功后清理超期旧包（prune-wal 需同步保持 WAL 覆盖最旧基础备份）
find "$out_dir" -maxdepth 1 -type f -name 'pg-base-*.tar.gz*' -mtime +"$keep_days" -print -delete
