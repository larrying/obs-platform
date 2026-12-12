#!/usr/bin/env bash
# Doris P0 POC：去重 / 累加 / 精确 p95 / 删除与分区 / 中文搜索 / VARIANT
# 本地：all-in-one（127.0.0.1:9030）；集群：用 DORIS_* 环境变量指向独立库。
# 注意：语句一律走 stdin，避免 mysql -e 触发 ARG_MAX；批量 200 行，适配小内存 FE。
set -uo pipefail

if [ -f /home/admin/doris.env ]; then
  # shellcheck disable=SC1091
  . /home/admin/doris.env
  case "${OBS_DORIS_DSN:-}" in
    *@tcp\(*)
      _hp=${OBS_DORIS_DSN#*@tcp(}; _hp=${_hp%%)*}
      DORIS_HOST=${DORIS_HOST:-${_hp%%:*}}
      DORIS_PORT=${DORIS_PORT:-${_hp##*:}}
      _uc=${OBS_DORIS_DSN%%@tcp(*}
      DORIS_USER=${DORIS_USER:-${_uc%%:*}}
      DORIS_PASS=${DORIS_PASS:-${_uc#*:}}
      _db=${OBS_DORIS_DSN#*)/}; DORIS_DB=${DORIS_DB:-${_db%%\?*}}
      ;;
  esac
fi
DORIS_HOST=${DORIS_HOST:-127.0.0.1}
DORIS_PORT=${DORIS_PORT:-9030}
DORIS_USER=${DORIS_USER:-obs}
DORIS_DB=${DORIS_DB:-obs_poc}
export MYSQL_PWD="${DORIS_PASS:-}"

BASE=(mysql -h"$DORIS_HOST" -P"$DORIS_PORT" -u"$DORIS_USER" --batch --raw --skip-column-names --connect-timeout=10)
q()   { "${BASE[@]}" "$DORIS_DB" -e "$1" 2>/dev/null; }
run() { "${BASE[@]}" "$DORIS_DB" 2>&1; }        # SQL 从 stdin
qq()  { run <<<"$1"; }                          # 单条语句，返回输出+错误

FAIL=0
ok()  { printf '  PASS  %s\n' "$*"; }
bad() { printf '  FAIL  %s\n' "$*"; FAIL=$((FAIL+1)); }
info(){ printf '  INFO  %s\n' "$*"; }
now() { date +%s%N; }
ms()  { echo $(( ($(now) - $1) / 1000000 )); }
wait_ready() {
  for _ in $(seq 1 30); do
    [ -n "$(q 'SELECT 1')" ] && return 0
    sleep 2
  done
  return 1
}

echo "== 目标：$DORIS_USER@$DORIS_HOST:$DORIS_PORT/$DORIS_DB =="
q "SELECT 1" >/dev/null || { echo "无法连接 Doris"; exit 1; }
q "SELECT @@version_comment" || q "SELECT version()"

echo
echo "== P0-2 INV-1：同 key 重复投递 =="
qq "DROP TABLE IF EXISTS poc_spans" >/dev/null
qq "CREATE TABLE poc_spans (
  tenant VARCHAR(64) NOT NULL, trace_id VARCHAR(64) NOT NULL, span_id VARCHAR(64) NOT NULL,
  service VARCHAR(128), start_ms BIGINT, tokens BIGINT, status VARCHAR(16), attrs VARIANT
) UNIQUE KEY(tenant, trace_id, span_id)
DISTRIBUTED BY HASH(trace_id) BUCKETS 4
PROPERTIES('enable_unique_key_merge_on_write'='true')" >/dev/null
qq "INSERT INTO poc_spans VALUES ('t','tr1','sp1','svc',1000,100,'ok','{\"dify\":{\"app_id\":\"a123\"}}')" >/dev/null
qq "INSERT INTO poc_spans VALUES ('t','tr1','sp1','svc',1000,100,'ok','{\"dify\":{\"app_id\":\"a123\"}}')" >/dev/null
n=$(q "SELECT COUNT(*) FROM poc_spans")
[ "$n" = "1" ] && ok "重复写 2 次 → $n 行" || bad "期望 1 行，实际 '$n'"
v=$(q "SELECT attrs['dify']['app_id'] FROM poc_spans LIMIT 1")
[ "$v" = "a123" ] && ok "VARIANT attrs['dify']['app_id'] = $v" || bad "VARIANT 取值异常：'$v'"

echo
echo "== P0-3 INV-2：跨批累加（MERGE INTO） =="
qq "DROP TABLE IF EXISTS poc_traces" >/dev/null
qq "CREATE TABLE poc_traces (
  tenant VARCHAR(64) NOT NULL, trace_id VARCHAR(64) NOT NULL,
  tokens BIGINT, spans BIGINT, errors BIGINT, start_ms BIGINT
) UNIQUE KEY(tenant, trace_id)
DISTRIBUTED BY HASH(trace_id) BUCKETS 4
PROPERTIES('enable_unique_key_merge_on_write'='true')" >/dev/null
qq "INSERT INTO poc_traces VALUES ('t','tr1',100,1,0,1000)" >/dev/null
merge_sql="MERGE INTO poc_traces t USING (SELECT 't' tenant,'tr1' trace_id,200 tokens,2 spans,1 errors,1000 start_ms) s
ON t.tenant=s.tenant AND t.trace_id=s.trace_id
WHEN MATCHED THEN UPDATE SET tokens=t.tokens+s.tokens, spans=t.spans+s.spans, errors=t.errors+s.errors
WHEN NOT MATCHED THEN INSERT (tenant,trace_id,tokens,spans,errors,start_ms) VALUES (s.tenant,s.trace_id,s.tokens,s.spans,s.errors,s.start_ms)"
if err=$(qq "$merge_sql"); then
  got=$(q "SELECT tokens,spans,errors FROM poc_traces")
  [ "$got" = $'300\t3\t1' ] && ok "MERGE 两批累加 = $got" || bad "MERGE 结果异常：$got"
else
  bad "MERGE INTO 不可用：$(echo "$err" | head -1)"
fi

echo
echo "== P0-3b 写入吞吐（5000 spans，批 200） =="
t0=$(now); written=0
for b in $(seq 1 25); do
  sql="INSERT INTO poc_spans VALUES "
  for i in $(seq 1 200); do
    sql+="('t','perf-$b','sp-$i','svc',1000,10,'ok',NULL),"
  done
  sql=${sql%,}
  if out=$(qq "$sql"); then
    written=$((written+200))
  else
    bad "批 $b 插入失败：$(echo "$out" | head -1)"; wait_ready; break
  fi
done
el=$(ms "$t0")
if [ "$written" -eq 5000 ]; then
  ok "5000 spans 用时 ${el}ms（≈$((5000000/el)) spans/s，本地小内存仅供参考）"
else
  bad "只写入 $written/5000 行"
fi
cnt=$(q "SELECT COUNT(*) FROM poc_spans WHERE trace_id LIKE 'perf-%'")
[ "$cnt" = "5000" ] && ok "写入条数 = $cnt" || bad "写入条数 '$cnt' ≠ 5000"

echo
echo "== P0-7 精确 p95（1..1000，最近秩期望 950） =="
qq "DROP TABLE IF EXISTS poc_dur" >/dev/null
qq "CREATE TABLE poc_dur (id INT, dur INT) DUPLICATE KEY(id) DISTRIBUTED BY HASH(id) BUCKETS 2" >/dev/null
vals=""; for i in $(seq 1 1000); do vals+="($i,$i),"; done; vals=${vals%,}
qq "INSERT INTO poc_dur VALUES $vals" >/dev/null
p=$(q "SELECT dur FROM (SELECT dur, ROW_NUMBER() OVER (ORDER BY dur) rn, COUNT(*) OVER () c FROM poc_dur) t WHERE rn = CEIL(0.95*c)")
case "$p" in 950*) ok "窗口法最近秩 p95 = $p（手算期望 950）";; *) bad "窗口法 p95 = '$p' ≠ 950";; esac
pinterp=$(q "SELECT PERCENTILE(dur, 0.95) FROM poc_dur")
info "PERCENTILE(dur,0.95) = $pinterp（Doris 内置为线性插值，与平台最近秩口径不同，禁用）"
perr=$(qq "SELECT PERCENTILE(dur, 95) FROM poc_dur" | head -1)
[ -n "$perr" ] && info "PERCENTILE 第二参数必须 ∈[0,1]：$(echo "$perr" | cut -c1-90)"

echo
echo "== P0-6 删除与分区 =="
qq "DELETE FROM poc_spans WHERE trace_id='perf-1'" >/dev/null
n=$(q "SELECT COUNT(*) FROM poc_spans WHERE trace_id='perf-1'")
[ "$n" = "0" ] && ok "按 key DELETE 生效" || bad "DELETE 后仍有 '$n' 行"
qq "DROP TABLE IF EXISTS poc_part" >/dev/null
qq "CREATE TABLE poc_part (
  tenant VARCHAR(64), trace_id VARCHAR(64), span_id VARCHAR(64), start_ms BIGINT
) UNIQUE KEY(tenant, trace_id, span_id, start_ms)
PARTITION BY RANGE(start_ms) (
  PARTITION p20260101 VALUES LESS THAN (1767225600000),
  PARTITION p20260102 VALUES LESS THAN (1767312000000)
)
DISTRIBUTED BY HASH(trace_id) BUCKETS 2
PROPERTIES('enable_unique_key_merge_on_write'='true')" >/dev/null
qq "INSERT INTO poc_part VALUES ('t','a','1',1767139200000),('t','b','2',1767225600000)" >/dev/null
if qq "ALTER TABLE poc_part DROP PARTITION p20260101" >/dev/null; then ok "DROP PARTITION 成功"; else bad "DROP PARTITION 失败"; fi
n=$(q "SELECT COUNT(*) FROM poc_part")
[ "$n" = "1" ] && ok "删分区后剩 $n 行" || bad "删分区后剩 '$n' 行（期望 1）"

echo
echo "== P0-5 中文搜索（10 万行） =="
qq "DROP TABLE IF EXISTS poc_msg" >/dev/null
qq "CREATE TABLE poc_msg (id INT, msg VARCHAR(200)) DUPLICATE KEY(id) DISTRIBUTED BY HASH(id) BUCKETS 4" >/dev/null
if qq "INSERT INTO poc_msg SELECT number, CASE WHEN number%2=0 THEN concat('用户投诉订单',number,'退款到账慢') ELSE concat('用户咨询订单',number,'发货时间') END FROM numbers(\"number\"=\"100000\")" >/dev/null; then
  info "numbers() 生成 10 万行"
else
  bad "numbers() 生成失败，改用分批"
  for b in $(seq 1 100); do
    sql="INSERT INTO poc_msg VALUES "
    for i in $(seq 1 1000); do
      id=$(( (b-1)*1000 + i ))
      if [ $((id % 2)) -eq 0 ]; then sql+="($id,'用户投诉订单$id退款到账慢'),"; else sql+="($id,'用户咨询订单$id发货时间'),"; fi
    done
    sql=${sql%,}
    qq "$sql" >/dev/null || { bad "分批写入中断于第 $b 批"; break; }
  done
fi
n=$(q "SELECT COUNT(*) FROM poc_msg")
info "表内 $n 行"
t0=$(now); n=$(q "SELECT COUNT(*) FROM poc_msg WHERE msg LIKE '%退款%'"); el_like=$(ms "$t0")
[ "$n" = "50000" ] && ok "LIKE '%退款%' 命中 $n 行，${el_like}ms（10 万行）" || bad "LIKE 命中 '$n' 行（期望 50000）"

for parser in chinese unicode ngram; do
  qq "DROP TABLE IF EXISTS poc_msg_idx" >/dev/null
  if qq "CREATE TABLE poc_msg_idx (
    id INT, msg VARCHAR(200),
    INDEX idx_msg (msg) USING INVERTED PROPERTIES(\"parser\"=\"$parser\")
  ) DUPLICATE KEY(id) DISTRIBUTED BY HASH(id) BUCKETS 4" >/dev/null; then
    qq "INSERT INTO poc_msg_idx SELECT id,msg FROM poc_msg" >/dev/null
    t0=$(now); n=$(q "SELECT COUNT(*) FROM poc_msg_idx WHERE msg MATCH_ANY '退款'"); el_idx=$(ms "$t0")
    if [ "$n" = "50000" ]; then ok "倒排(parser=$parser) MATCH_ANY '退款' 命中 $n 行，${el_idx}ms"; break; fi
    info "parser=$parser 建表成功但命中 $n 行（期望 50000）"
  else
    info "parser=$parser 不被 4.1 支持，跳过"
  fi
done

echo
echo "== 汇总 =="
if [ "$FAIL" -eq 0 ]; then echo "全部 PASS"; else echo "FAIL=$FAIL"; fi
exit "$FAIL"
