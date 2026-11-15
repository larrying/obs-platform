#!/usr/bin/env bash
# AgentObs 部署自检：一条命令定位"页面打不开/报错"的原因。
#
#   ./scripts/diag.sh            # 在部署目录（有 docker-compose.yml + .env）里运行
#   PORT=18123 ./scripts/diag.sh # 自定义 HTTP 端口
#
# 只读，不修改任何东西。
set -uo pipefail
PORT="${PORT:-8686}"
ok()   { printf "  \033[32m✓\033[0m %s\n" "$1"; }
bad()  { printf "  \033[31m✗\033[0m %s\n" "$1"; }
info() { printf "  \033[36m·\033[0m %s\n" "$1"; }
hr()   { printf "\n\033[1m%s\033[0m\n" "$1"; }

CMP="docker compose"
[ -f .env ] || info "当前目录没有 .env（compose 会用默认值）"

hr "1. 容器状态"
$CMP ps 2>&1 | sed 's/^/  /'
RUNNING=$($CMP ps --format '{{.Service}} {{.State}}' 2>/dev/null | awk '$2=="running"{print $1}' | tr '\n' ' ')
for s in agentobs clickhouse; do
  case " $RUNNING " in
    *" $s "*) ok "$s 在运行" ;;
    *) bad "$s 没有运行" ;;
  esac
done

hr "2. 最近日志（最后 15 行）"
for s in agentobs clickhouse; do
  echo "  --- $s ---"
  $CMP logs --tail 15 "$s" 2>&1 | sed 's/^/  /'
done

hr "3. HTTP 健康"
CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$PORT/healthz" 2>/dev/null)
[ "$CODE" = "200" ] && ok "/healthz 200" || bad "/healthz 返回 ${CODE:-连接失败}"
CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$PORT/" 2>/dev/null)
[ "$CODE" = "200" ] && ok "首页 200" || bad "首页返回 ${CODE:-连接失败}"
META=$(curl -s --max-time 5 "http://127.0.0.1:$PORT/api/v1/meta" 2>/dev/null)
[ -n "$META" ] && info "meta: $(echo "$META" | head -c 160)"

hr "4. 存储后端连通"
STORE=$(echo "$META" | grep -o '"storage":"[^"]*"' | cut -d'"' -f4)
info "storage = ${STORE:-未知}"
if [ "$STORE" = "clickhouse" ]; then
  CH=$($CMP ps -q clickhouse 2>/dev/null | head -1)
  [ -z "$CH" ] && CH=$(docker ps -q --filter "label=com.docker.compose.service=clickhouse" | head -1)
  if [ -n "$CH" ]; then
    PW=$(grep -E '^CH_PASSWORD=' .env 2>/dev/null | cut -d= -f2-)
    docker exec "$CH" clickhouse-client --password "${PW:-agentobs}" --query "SELECT version()" 2>&1 | head -1 | sed 's/^/  CK 版本: /'
    docker exec "$CH" clickhouse-client --password "${PW:-agentobs}" --query "SELECT count() FROM system.tables WHERE database='agentobs'" 2>&1 | head -1 | sed 's/^/  agentobs 表数量: /'
  fi
fi

hr "5. 挂载文件（新版 compose 需要这些）"
for f in config.yaml clickhouse-limits.xml; do
  if [ -d "$f" ]; then
    bad "$f 是目录！Docker 在路径写错时会创建空目录，容器挂载后必然起不来"
  elif [ -f "$f" ]; then
    ok "$f 存在（$(wc -c <"$f") 字节）"
  else
    info "$f 不存在（若 compose 里挂载了它，容器会启动失败）"
  fi
done
grep -q "clickhouse-limits.xml" docker-compose*.yml 2>/dev/null && info "compose 把 clickhouse-limits.xml 同时挂到 config.d 与 users.d，文件必须在"

hr "6. 资源"
free -m | awk 'NR<=2{printf "  %s\n",$0}'
df -h . | awk 'NR==2{printf "  磁盘可用 %s (%s)\n",$4,$5}'

hr "结论"
if [ "$CODE" = "200" ]; then
  echo "  HTTP 正常；如果只是某些页面报错，把浏览器 console 的报错发出来"
else
  echo "  HTTP 不通，优先看上面第 1/2/5 节"
fi
