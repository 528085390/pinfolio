#!/usr/bin/env bash
# Linux 宿主只读巡检。配置与定时示例见 docs/deploy.zh.md。
set -uo pipefail
export LC_ALL=C

invalid() { printf '%s\n' "$1" >&2; exit 2; }
json=false
if (( $# )); then
  [[ $# == 1 && $1 == --json ]] || invalid 'Usage: os-healthcheck.sh [--json]'
  json=true
fi

: "${DATA_PATH:=/mnt/data}" "${BACKUP_DIR:=/mnt/data/pinfolio/backups}"
: "${BACKUP_GLOB:=pinfolio-*.tar.gz}" "${PG_CONTAINER:=pinfolio-pg}"
: "${PG_USER:=pinfolio}" "${PG_DB:=pinfolio}"
: "${MAX_DISK_PCT:=85}" "${MAX_RESTARTS:=3}" "${MAX_WAL_FAILURES:=0}" "${MAX_BACKUP_HOURS:=36}"
for key in MAX_DISK_PCT MAX_RESTARTS MAX_WAL_FAILURES MAX_BACKUP_HOURS; do
  [[ ${!key} =~ ^(0|[1-9][0-9]{0,8})$ ]] || invalid "Invalid $key"
done
(( MAX_DISK_PCT <= 100 )) || invalid 'Invalid MAX_DISK_PCT'
[[ $PG_CONTAINER =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || invalid 'Invalid PG_CONTAINER'
# 相对路径加前缀，防止 find 把目录名解析成操作符。
[[ $BACKUP_DIR == /* ]] || BACKUP_DIR="./$BACKUP_DIR"

status=0
rows=()
json_escape() {
  local value=$1 char escaped
  value=${value//\\/\\\\}
  value=${value//\"/\\\"}
  while [[ $value =~ [[:cntrl:]] ]]; do
    char=${BASH_REMATCH[0]}
    printf -v escaped '\\u%04x' "'$char"
    value=${value//"$char"/"$escaped"}
  done
  printf '%s' "$value"
}

report() {
  local ok=true label=OK
  if (( $1 != 0 )); then
    ok=false
    label=FAIL
    status=1
  fi
  if $json; then
    rows+=("{\"check\":\"$(json_escape "$2")\",\"ok\":$ok,\"detail\":\"$(json_escape "$3")\"}")
  else
    printf '%-4s %-20s %s\n' "$label" "$2" "$3"
  fi
}

disk() {
  local used
  if used=$(df -P -- "$2" 2>/dev/null | awk 'NR == 2 {sub(/%$/, "", $5); print $5}') &&
     [[ $used =~ ^[0-9]{1,3}$ ]]; then
    (( used <= MAX_DISK_PCT ))
    report $? "$1" "used=$used% max=$MAX_DISK_PCT%"
  else
    report 1 "$1" 'df unavailable'
  fi
}

docker_read() {
  timeout 30s docker "$@" 2>/dev/null
}

container() {
  local info state health restarts
  if info=$(docker_read inspect --type container --format \
      '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.RestartCount}}' "$1") &&
     [[ $info =~ ^([a-z]+)\ ([a-z]+)\ ([0-9]+)$ ]]; then
    state=${BASH_REMATCH[1]}
    health=${BASH_REMATCH[2]}
    restarts=${BASH_REMATCH[3]}
    [[ $state == running && $health == healthy && $restarts -le $MAX_RESTARTS ]]
    report $? "$1" "state=$state health=$health restarts=$restarts max=$MAX_RESTARTS"
  else
    report 1 "$1" 'inspect unavailable'
  fi
}

disk root /
disk data "$DATA_PATH"
for name in pinfolio "$PG_CONTAINER" pinfolio-demo; do
  container "$name"
done

pg=(-U "$PG_USER" -d "$PG_DB")
if docker_read exec "$PG_CONTAINER" pg_isready -q -t 5 "${pg[@]}" >/dev/null; then
  report 0 pg_isready ready
else
  report 1 pg_isready unavailable
fi
# 失败数自上次统计重置起累计，不重置统计，也不读取环境中的连接串。
if failures=$(docker_read exec "$PG_CONTAINER" psql -XAtqw -v ON_ERROR_STOP=1 "${pg[@]}" \
    -c 'SELECT failed_count FROM pg_catalog.pg_stat_archiver') &&
   [[ $failures =~ ^[0-9]+$ ]]; then
  (( failures <= MAX_WAL_FAILURES ))
  report $? wal "failed_count=$failures max=$MAX_WAL_FAILURES"
else
  report 1 wal 'pg_stat_archiver unavailable'
fi

# 只取非空备份文件的 mtime，避免日志、校验和或目录本身掩盖过期备份。
# -H 只跟随入口目录的符号链接，不越过目录树内的链接。
if [[ -d $BACKUP_DIR ]] && latest=$(find -H "$BACKUP_DIR" -type f -name "$BACKUP_GLOB" -size +0c -printf '%T@\n' 2>/dev/null |
    awk '$1 > newest {newest=$1} END {printf "%.0f", int(newest)}') &&
   [[ $latest =~ ^[1-9][0-9]*$ ]] && stamp=$(date -u -d "@$latest" +%FT%TZ) && now=$(date +%s); then
  age=$(( now - latest ))
  (( age >= 0 && age <= MAX_BACKUP_HOURS * 3600 ))
  report $? backup "latest=$stamp age_seconds=$age max_hours=$MAX_BACKUP_HOURS"
else
  report 1 backup "missing or unreadable BACKUP_GLOB=$BACKUP_GLOB"
fi

images= cache=
if usage=$(docker_read system df --format '{{.Type}}|{{.Size}}'); then
  while IFS='|' read -r kind size; do
    [[ $size =~ ^[0-9]+([.][0-9]+)?\ ?[kKMGTPE]?B$ ]] || continue
    case "$kind" in
      Images) images=$size ;;
      'Build Cache') cache=$size ;;
    esac
  done <<< "$usage"
fi
[[ -n $images && -n $cache ]]
report $? docker_disk "images=${images:-unknown} build_cache=${cache:-unknown}"

if $json; then
  IFS=,
  printf '{"ok":%s,"checks":[%s]}\n' "$([[ $status == 0 ]] && echo true || echo false)" "${rows[*]}"
fi
exit "$status"
