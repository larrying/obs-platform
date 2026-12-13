#!/usr/bin/env bash
# 本地/预发一键启停 Doris all-in-one（一个容器 = 1 FE + 1 BE），给 obs 的 Doris 后端联调用。
#
# 为什么压到 1900m：本机 3.5GB，Doris 是唯一能吃掉 2GB 的进程。1900m 容器 + FE heap 512m +
# BE mem_limit 1000M 是本地「功能验证可用」的地板（POC 结论见 docs/doris/poc-results.md）。
# 同时关掉页缓存与自动 compaction、扫描线程压到 1，避免一条 rollup 的全表扫描把 BE 打爆。
#
# 端口故意避开默认 8030/9030/8040（以前 docker run 出来的 doris 容器可能还占着）：
#   FE HTTP 18030（Web UI）  FE MySQL 19030（OBS_DORIS_DSN 用这个）  BE HTTP 18040
#
# 用法：
#   ./scripts/doris-dev.sh start        启动并轮询 SHOW BACKENDS 直到 Alive=true（超时 300s）
#   ./scripts/doris-dev.sh status       容器状态 + backends + 内存
#   ./scripts/doris-dev.sh logs [行数]  docker logs 尾部（默认 200 行）
#   ./scripts/doris-dev.sh stop         停并删容器（数据留在 /home/admin/doris-data，库/账号不丢）
#
# 账号：脚本只用 FE root（all-in-one 默认空密码）执行 SHOW BACKENDS，不建任何业务账号、
# 不写死密码；OBS_DORIS_DSN 与口令由调用方自己 export（建库/授权 SQL 见 docs/ops/deploy.md）。
set -uo pipefail

NAME=doris-dev
IMAGE=apache/doris:all-in-one-4.1.5
DATA_DIR=/home/admin/doris-data
FE_HTTP_PORT=18030
FE_MYSQL_PORT=19030
BE_HTTP_PORT=18040
WAIT_SECS=300
# all-in-one 的 root 默认空密码；改过密码（或连测试集群）就从环境给，别写进脚本。
ROOT_PASS=${DORIS_DEV_ROOT_PASS:-}

# entrypoint.sh 把 BE_CONFIG_EXTRA 原样 printf 进 be.conf，所以这里必须是真换行（$'...'）。
# 写成 'mem_limit = 1000M\ndisable_...' 会拼成一行坏配置：mem_limit 的值里带着 \ndisable...。
BE_CONF=$'mem_limit = 1000M\ndisable_storage_page_cache = true\nmax_compaction_concurrency = 1\ndisable_auto_compaction = true\ndoris_scanner_thread_pool_thread_num = 1\nsys_mem_available_low_water_mark_bytes = 16777216'

info() { printf '[doris-dev] %s\n' "$*"; }
die() { printf '[doris-dev] 错误：%s\n' "$*" >&2; exit 1; }

container_running() {
  [ "$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null)" = true ]
}

# 只连 FE 的 MySQL 协议（不连 BE）；口令经 MYSQL_PWD 传给客户端，不出现在命令行/ps 里。
fe_sql() {
  MYSQL_PWD="$ROOT_PASS" mysql --batch --connect-timeout=3 \
    -h127.0.0.1 -P"$FE_MYSQL_PORT" -uroot -e "$1"
}

# SHOW BACKENDS 的列在不同版本会增减：按列名找 Alive，不硬编码列号。
backend_alive() {
  fe_sql 'show backends' 2>/dev/null | awk -F'\t' '
    NR==1 { for (i = 1; i <= NF; i++) if ($i == "Alive") col = i; next }
    col && NR == 2 { print $col; exit }
  '
}

# 同一份 FE 元数据/BE storage 只能被一个 Doris 容器挂：两个同时开会抢 storage 锁、
# 把元数据和 tablet 写坏。本地最常见的是老容器 `doris` 还开着（同一 DATA_DIR）。
assert_data_dir_free() {
  local busy
  busy=$(docker ps --format '{{.Names}}' | while read -r n; do
    [ "$n" = "$NAME" ] && continue
    if docker inspect -f '{{range .Mounts}}{{.Source}}{{"\n"}}{{end}}' "$n" 2>/dev/null |
      grep -Fxq -e "$DATA_DIR/fe" -e "$DATA_DIR/be"; then
      printf '%s\n' "$n"
    fi
  done)
  [ -z "$busy" ] || die "数据目录 $DATA_DIR 已被容器占用：$busy（同一份 FE/BE 数据只能一个容器用）；先 docker stop $busy"
}

print_endpoint() {
  cat <<EOF
  FE Web UI : http://127.0.0.1:${FE_HTTP_PORT}
  MySQL     : 127.0.0.1:${FE_MYSQL_PORT}（BE HTTP ${BE_HTTP_PORT}）
  调用方自己 export（脚本不写死密码；建库/授权见 docs/ops/deploy.md）：
    export OBS_STORAGE=doris
    export OBS_DORIS_DSN='obs:<password>@tcp(127.0.0.1:${FE_MYSQL_PORT})/obs_dev?parseTime=true'
    export OBS_DORIS_EXEC_MEM_LIMIT=67108864 OBS_DORIS_PARALLEL=1 OBS_DORIS_QUERY_TIMEOUT=30
EOF
}

wait_backend_alive() {
  local deadline state exit_code
  deadline=$((SECONDS + WAIT_SECS))
  info "等待 BE 注册（SHOW BACKENDS Alive=true，最多 ${WAIT_SECS}s）..."
  while [ "$SECONDS" -lt "$deadline" ]; do
    state=$(backend_alive)
    if [ "$state" = true ]; then
      info 'BE Alive=true，Doris 就绪'
      print_endpoint
      return 0
    fi
    # 容器已经退出就别空等到超时（OOM=137、配置写坏=非 0 都在这一步暴露）。
    if ! container_running; then
      exit_code=$(docker inspect -f '{{.State.ExitCode}}' "$NAME" 2>/dev/null)
      printf '[doris-dev] 容器已退出（exit %s），不再等待\n' "${exit_code:-unknown}" >&2
      break
    fi
    sleep 3
  done
  printf '[doris-dev] 启动失败：%ss 内没等到 Alive=true\n' "$WAIT_SECS" >&2
  printf '[doris-dev] 日志：docker logs %s（或 %s logs）；日志文件：%s；数据目录：%s\n' \
    "$NAME" "$0" "$(docker inspect -f '{{.LogPath}}' "$NAME" 2>/dev/null)" "$DATA_DIR" >&2
  docker logs --tail 40 "$NAME" 2>&1 >&2
  return 1
}

cmd_start() {
  command -v docker >/dev/null || die '需要 docker CLI'
  command -v mysql >/dev/null || die '需要 mysql 客户端来轮询 SHOW BACKENDS（如 apt install mariadb-client）'

  mkdir -p "$DATA_DIR/fe" "$DATA_DIR/be"

  if docker inspect "$NAME" >/dev/null 2>&1; then
    if container_running; then
      info "容器 $NAME 已在运行（停：$0 stop）"
      cmd_status
      return 0
    fi
    info "清理上次残留的 $NAME（数据在 $DATA_DIR，不受影响）"
    docker rm -f "$NAME" >/dev/null || die "删除残留容器失败（docker rm -f $NAME）"
  fi

  assert_data_dir_free

  info "启动 $IMAGE（容器 1900m / FE heap 512m / BE mem_limit 1000M）..."
  docker run -d --name "$NAME" \
    --memory=1900m --memory-swap=2900m \
    -v "$DATA_DIR/fe:/opt/apache-doris/fe/doris-meta" \
    -v "$DATA_DIR/be:/opt/apache-doris/be/storage" \
    -e FE_HEAP=512m \
    -e FE_CONFIG_EXTRA='enable_statistic_collect = false' \
    -e BE_CONFIG_EXTRA="$BE_CONF" \
    -p "${FE_HTTP_PORT}:8030" -p "${FE_MYSQL_PORT}:9030" -p "${BE_HTTP_PORT}:8040" \
    "$IMAGE" >/dev/null || die "docker run 失败（docker pull $IMAGE 后重试）"

  wait_backend_alive
}

cmd_stop() {
  if ! docker inspect "$NAME" >/dev/null 2>&1; then
    info "容器 $NAME 不存在（无需停止）"
    return 0
  fi
  info "停止 $NAME（优雅关 FE/BE，最多 30s）..."
  docker stop --time 30 "$NAME" >/dev/null || info 'docker stop 返回非 0，继续删容器'
  docker rm -f "$NAME" >/dev/null || die "删除容器失败（docker rm -f $NAME）"
  info "已删除容器；数据保留在 $DATA_DIR（库/账号/表不会丢）"
}

cmd_status() {
  if ! docker inspect "$NAME" >/dev/null 2>&1; then
    info "容器 $NAME 不存在（先 $0 start）"
    return 1
  fi

  echo '== 容器 =='
  docker ps -a --filter "name=^/${NAME}$" \
    --format 'table {{.Names}}\t{{.Status}}\t{{.Image}}\t{{.Ports}}'

  if ! container_running; then
    info "容器未运行（$0 start 拉起；数据仍在 $DATA_DIR）"
    return 0
  fi

  echo
  echo '== 内存（cgroup --memory=1900m，BE 进程内 mem_limit=1000M）=='
  docker stats --no-stream --format 'table {{.Name}}\t{{.MemUsage}}\t{{.MemPerc}}' "$NAME"

  echo
  echo '== backends =='
  if ! command -v mysql >/dev/null; then
    info '缺 mysql 客户端，跳过 backends'
    return 0
  fi
  fe_sql 'show backends' | awk -F'\t' -v OFS='\t' '
    NR == 1 {
      for (i = 1; i <= NF; i++)
        if ($i ~ /^(BackendId|Host|Alive|TabletNum|DataUsedCapacity|TotalCapacity|Version)$/) idx[++n] = i
    }
    {
      line = ""
      for (j = 1; j <= n; j++) line = line (j > 1 ? OFS : "") $(idx[j])
      print line
    }
  '
}

cmd_logs() {
  local lines=${1:-200}
  docker inspect "$NAME" >/dev/null 2>&1 || die "容器 $NAME 不存在（先 $0 start）"
  docker logs --tail "$lines" "$NAME" 2>&1
}

usage() {
  cat >&2 <<EOF
用法：$0 start|stop|status|logs [行数]
  start   启动并轮询 SHOW BACKENDS 到 Alive=true（超时 ${WAIT_SECS}s）
  status  容器状态 + backends + 内存
  logs    docker logs 尾部（默认 200 行）
  stop    停并删容器（$DATA_DIR 里的数据保留）
EOF
}

case "${1:-}" in
start) cmd_start ;;
stop) cmd_stop ;;
status) cmd_status ;;
logs)
  shift
  cmd_logs "${1:-200}"
  ;;
*)
  usage
  exit 2
  ;;
esac
