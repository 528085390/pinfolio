#!/usr/bin/env bash
# Pinfolio 0.6.0 PostgreSQL 17 时间点恢复（PITR）与过期 WAL 安全清理脚本
#
# 用法：
#   1) 执行时间点恢复到独立目录：
#      ./pitr-restore.sh restore \
#        --base-backup /mnt/backups/pg-base-20261226T030000Z.tar.gz \
#        --wal-archive /mnt/data/pinfolio-pg/wal-archive \
#        --target-dir  /mnt/data/pinfolio-pg-restore/pgdata \
#        --target-time "2026-12-26 03:45:00+00"
#
#   2) 清理早于保留窗口的过期 WAL 归档（必须确保保留窗口覆盖最旧的有效 basebackup！）：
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

validate_safe_path() {
  local label="$1"
  local val="$2"
  # 仅允许安全路径字符（禁止单引号、双引号、换行、分号、反引号、$）
  if ! [[ "$val" =~ ^[A-Za-z0-9._:/-]+$ ]]; then
    echo "[pitr] ${label} 包含非法字符: ${val}" >&2
    exit 2
  fi
}

validate_safe_timestamp() {
  local val="$1"
  if ! [[ "$val" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}[[:space:]T][0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}(:[0-9]{2})?)?$ ]]; then
    echo "[pitr] --target-time 格式非法（示例: 2026-12-26 03:45:00+00）" >&2
    exit 2
  fi
}

case "$mode" in
  restore)
    if [[ -z "$base_backup" || -z "$wal_archive" || -z "$target_dir" ]]; then
      echo "[pitr] 缺少必需参数: --base-backup / --wal-archive / --target-dir" >&2
      exit 2
    fi
    validate_safe_path "--base-backup" "$base_backup"
    validate_safe_path "--wal-archive" "$wal_archive"
    validate_safe_path "--target-dir" "$target_dir"
    if [[ -n "$target_time" ]]; then
      validate_safe_timestamp "$target_time"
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

    # 解包前安全检查 tar 成员：禁止绝对路径或 .. 路径穿越
    while IFS= read -r member; do
      if [[ "$member" == /* || "$member" == *".."* ]]; then
        echo "[pitr] 拒绝危险 tar 成员路径: $member" >&2
        exit 1
      fi
    done < <(tar -tzf "$base_backup")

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
    validate_safe_path "--wal-archive" "$wal_archive"
    if ! [[ "$keep_days" =~ ^[0-9]+$ ]]; then
      echo "[pitr] --keep-days 必须为非负整数" >&2
      exit 2
    fi
    echo "[pitr] 注意：请确保保留天数 (${keep_days}d) >= 最旧有效 pg_basebackup 的年龄！"
    echo "[pitr] 预览并清理超过 ${keep_days} 天的 WAL 归档文件..."
    find "$wal_archive" -maxdepth 1 -type f ! -name '*.tmp' -mtime +"$keep_days" -print -delete
    echo "[pitr] 清理完成。"
    ;;

  *)
    echo "用法: $0 {restore|prune-wal} [选项]" >&2
    exit 2
    ;;
esac
