#!/usr/bin/env bash
# Pinfolio 0.6.0 PostgreSQL 17 时间点恢复（PITR）与过期 WAL 安全清理脚本
#
# 用法：
#   1) 执行时间点恢复到独立目录：
#      ./pitr-restore.sh restore \
#        --base-backup /mnt/backups/pg-base-20261226.tar.gz \
#        --wal-archive /mnt/data/pinfolio-pg/wal-archive \
#        --target-dir  /mnt/data/pinfolio-pg-restore/pgdata \
#        --target-time "2026-12-26 03:45:00+00"
#
#   2) 清理早于指定 WAL 段文件的过期归档（需先确认基础备份已成功且超过保留窗口）：
#      ./pitr-restore.sh prune-wal \
#        --wal-archive /mnt/data/pinfolio-pg/wal-archive \
#        --keep-days 14

set -euo pipefail

mode="${1:-}"
shift || true

base_backup=""
wal_archive=""
target_dir=""
target_time=""
keep_days="14"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --base-backup) base_backup="$2"; shift 2 ;;
    --wal-archive) wal_archive="$2"; shift 2 ;;
    --target-dir)  target_dir="$2"; shift 2 ;;
    --target-time) target_time="$2"; shift 2 ;;
    --keep-days)   keep_days="$2"; shift 2 ;;
    *) echo "[pitr] 未知参数: $1" >&2; exit 2 ;;
  esac
done

case "$mode" in
  restore)
    if [[ -z "$base_backup" || -z "$wal_archive" || -z "$target_dir" ]]; then
      echo "[pitr] 缺少必需参数: --base-backup / --wal-archive / --target-dir" >&2
      exit 2
    fi
    if [[ ! -f "$base_backup" ]]; then
      echo "[pitr] 基础备份不存在: $base_backup" >&2
      exit 1
    fi
    if [[ ! -d "$wal_archive" ]]; then
      echo "[pitr] WAL 归档目录不存在: $wal_archive" >&2
      exit 1
    fi
    if [[ -e "$target_dir" && -n "$(ls -A "$target_dir" 2>/dev/null || true)" ]]; then
      echo "[pitr] 拒绝覆盖非空目标目录: $target_dir" >&2
      exit 1
    fi

    mkdir -p "$target_dir"
    echo "[pitr] 解压基础备份到 $target_dir ..."
    tar -xzf "$base_backup" -C "$target_dir"
    chmod 700 "$target_dir"

    # 写入 recovery.signal 与回放配置（PostgreSQL 12+ 标准方式）
    touch "$target_dir/recovery.signal"
    cat >> "$target_dir/postgresql.auto.conf" <<EOF
restore_command = 'cp ${wal_archive}/%f %p'
recovery_target_action = 'promote'
EOF
    if [[ -n "$target_time" ]]; then
      echo "recovery_target_time = '${target_time}'" >> "$target_dir/postgresql.auto.conf"
    fi

    echo "[pitr] 恢复目录已就绪：$target_dir"
    echo "[pitr] 请用临时 PG17 实例挂载该目录启动并核验数据后再切换流量。"
    ;;

  prune-wal)
    if [[ -z "$wal_archive" || ! -d "$wal_archive" ]]; then
      echo "[pitr] 请提供有效的 --wal-archive 目录" >&2
      exit 2
    fi
    echo "[pitr] 预览并清理超过 ${keep_days} 天的 WAL 归档文件..."
    find "$wal_archive" -maxdepth 1 -type f ! -name '*.tmp' -mtime +"$keep_days" -print -delete
    echo "[pitr] 清理完成。"
    ;;

  *)
    echo "用法: $0 {restore|prune-wal} [选项]" >&2
    exit 2
    ;;
esac
