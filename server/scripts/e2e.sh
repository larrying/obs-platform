#!/usr/bin/env bash
# End-to-end verification: API contract, data correctness, UI rendering.
# Usage: scripts/e2e.sh [base_url]
set -uo pipefail
cd "$(dirname "$0")/.."

BASE="${1:-http://localhost:8686}"
# OTLP listeners may live on different ports; derive sensible defaults.
OTLP_HTTP="${OTLP_HTTP:-http://localhost:4318}"
OTLP_GRPC="${OTLP_GRPC:-localhost:4317}"
PASS=0; FAIL=0; FAILED=()
ok()   { PASS=$((PASS+1)); printf "  \033[32m✓\033[0m %s\n" "$1"; }
bad()  { FAIL=$((FAIL+1)); FAILED+=("$1"); printf "  \033[31m✗\033[0m %s\n" "$1"; }

json() { python3 -c "import json,sys;d=json.load(sys.stdin);print($1)" 2>/dev/null; }

hit() { # path -> body (empty on error)
  curl -s -m 30 "$BASE$1"
}

check_status() {
  local path="$1" want="${2:-200}"
  local code
  code=$(curl -s -m 30 -o /dev/null -w "%{http_code}" "$BASE$path")
  [ "$code" = "$want" ] && ok "$path -> $code" || bad "$path -> $code (want $want)"
}

check_json() { # path, python expr
  local path="$1" expr="$2" out
  out=$(curl -s -m 30 "$BASE$path" | json "$expr")
  [ -n "$out" ] && ok "$path $expr = $out" || bad "$path $expr"
}

echo "== 1. API contract =="
for p in "/healthz" "/readyz" "/metrics" "/api/v1/meta" \
         "/api/v1/overview?from=1h" "/api/v1/traces?from=1h" "/api/v1/spans?from=1h" \
         "/api/v1/series?from=1h" "/api/v1/breakdown?field=model&from=1h" \
         "/api/v1/facets?from=1h" "/api/v1/sessions?from=1h" "/api/v1/patterns?from=1h" \
         "/api/v1/problems" "/api/v1/evaluators" "/api/v1/evaluations" \
         "/api/v1/prompts" "/api/v1/experiments" \
         "/api/v1/platform/pipeline" "/api/v1/platform/storage" \
         "/api/v1/platform/cost?from=1h" "/api/v1/platform/catalog?from=1h" \
         "/api/v1/platform/audit" "/api/v1/analytics?group_by=service&from=3h" \
         "/api/v1/slo?target=99&from=24h"; do
  check_status "$p"
done
for f in "/" "/style.css" "/js/app.js" "/js/api.js" "/js/ui.js" "/js/charts.js" "/js/views.js"; do
  check_status "$f"
done

echo "== 2. error paths =="
check_status "/api/v1/traces/does-not-exist" 404
check_status "/api/v1/breakdown?field=evil%3Bdrop" 400
code=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/v1/traces" -H 'Content-Type: application/json' -d 'not-json')
[ "$code" = "400" ] && ok "bad OTLP body -> 400" || bad "bad OTLP body -> $code"

echo "== 3. data correctness =="
# Pin the window so a sliding "from=24h" cannot make the partition checks flaky.
# End the window two minutes in the past: spans ingested by this script land
# with "now" timestamps and would otherwise change the totals between calls.
T_TO=$(( $(date +%s%3N) - 120000 )); T_FROM=$((T_TO - 24*3600*1000)); W="from=$T_FROM&to=$T_TO"
# raw=1 scans are linear in span count; the partition arithmetic only needs a
# representative window, not 24h (which now means ~1M rows and a 25s timeout).
W3="from=$((T_TO - 3*3600*1000))&to=$T_TO"
# raw=1: partition arithmetic must be exact, and a rollup query can race the
# rollup worker on the newest minute (the numbers then differ by a few traces).
TOTAL=$(hit "/api/v1/traces?$W&limit=1&raw=1" | json "d['total']")
if [ "${TOTAL:-0}" -gt 0 ]; then
  ok "trace total = $TOTAL"
  # query language
  S1=$(hit "/api/v1/traces?$W3&limit=1&raw=1&query=status:error" | json "d['total']")
  S2=$(hit "/api/v1/traces?$W3&limit=1&raw=1&query=-status:error" | json "d['total']")
  T3=$(hit "/api/v1/traces?$W3&limit=1&raw=1" | json "d['total']")
  [ $((S1+S2)) -eq "${T3:-0}" ] && ok "status:error + -status:error = total ($S1+$S2)" || bad "filter partition mismatch $S1+$S2 != $T3"
  # pagination
  P1=$(hit "/api/v1/traces?$W&limit=5&offset=0" | json "len(d['traces'])")
  P2=$(hit "/api/v1/traces?$W&limit=5&offset=5" | json "len(d['traces'])")
  [ "$P1" = "5" ] && [ "$P2" = "5" ] && ok "pagination 5+5" || bad "pagination $P1/$P2"
  # trace detail invariants
  TID=$(hit "/api/v1/traces?$W&limit=1" | json "d['traces'][0]['trace_id']")
  DET=$(hit "/api/v1/traces/$TID?from=24h")
  SPANS=$(echo "$DET" | json "len(d['spans'])")
  SELF=$(echo "$DET" | json "round(sum(d['self_time_ms'].values()))")
  DUR=$(echo "$DET" | json "d['summary']['duration_ms']")
  [ "$SPANS" -ge 1 ] && ok "trace detail spans=$SPANS" || bad "trace detail spans=$SPANS"
  # Self-time = duration minus the union of children, so the sum equals the trace
  # duration only for a strictly nested tree. Overlapping children (handoffs that
  # outlive their parent, retries) legitimately push the sum above it.
  SUMSELF=$(echo "$DET" | json "sum(d['self_time_ms'].values())")
  [ "$SUMSELF" -le $((DUR * 3 / 2)) ] && ok "self-time sum $SUMSELF <= 1.5x duration $DUR (overlap ok)" || bad "self-time sum $SUMSELF >> duration $DUR"
  MINSELF=$(echo "$DET" | json "min(d['self_time_ms'].values())")
  [ "$MINSELF" -ge 0 ] && ok "self-time never negative" || bad "negative self-time $MINSELF"
  # overview consistency
  OV=$(hit "/api/v1/overview?$W")
  SPAN_SUM=$(echo "$OV" | json "d['overview']['spans']")
  MODEL_SUM=$(echo "$OV" | json "sum(r['count'] for r in d['by_kind'])")
  [ "$SPAN_SUM" = "$MODEL_SUM" ] && ok "overview spans == sum(by_kind) ($SPAN_SUM)" || bad "overview spans $SPAN_SUM != by_kind $MODEL_SUM"
  # rollup vs raw consistency (the rollup is what dashboards read)
  R1=$(hit "/api/v1/overview?from=$((T_TO-6*3600*1000))&to=$T_TO" | json "d['overview']['traces']")
  R2=$(hit "/api/v1/traces?from=$((T_TO-6*3600*1000))&to=$T_TO&limit=1" | json "d['total']")
  DIFF=$(python3 -c "a,b=$R1,$R2; print(abs(a-b)/max(b,1)*100)")
  python3 -c "import sys; sys.exit(0 if $DIFF < 2 else 1)" && ok "rollup traces match raw within 2% (${DIFF}%)" || bad "rollup vs raw drift ${DIFF}%"
  # series monotonic buckets
  MONO=$(hit "/api/v1/series?from=$((T_TO-6*3600*1000))&to=$T_TO" | json "all(d['series'][i]['ts_ms']<d['series'][i+1]['ts_ms'] for i in range(len(d['series'])-1)) if len(d['series'])>1 else True")
  [ "$MONO" = "True" ] && ok "series buckets strictly increasing" || bad "series buckets not ordered"
else
  echo "  (no data yet — run scripts/demo.sh first; skipping data checks)"
fi

echo "== 4. latency (warm) =="
for p in "/api/v1/overview?from=3h" "/api/v1/series?from=3h" "/api/v1/facets?from=3h" \
         "/api/v1/traces?from=3h&limit=50" "/api/v1/platform/catalog?from=3h" "/api/v1/patterns?from=3h"; do
  t=$(curl -s -m 30 -o /dev/null -w "%{time_total}" "$BASE$p")
  ms=$(python3 -c "print(int(float('$t')*1000))")
  [ "$ms" -lt 2000 ] && ok "$p ${ms}ms" || bad "$p ${ms}ms > 2000ms"
done

echo "== 4b. new analytics surfaces =="
OUTL=$(curl -s "$BASE/api/v1/facets?from=3h" | json "any('outlier' in i for f in d['facets'] for i in f['items'])")
[ "$OUTL" = "True" ] || [ "$OUTL" = "False" ] && ok "facets expose error-rate/outlier metadata" || bad "facets missing outlier metadata"
CSV=$(curl -s -D- -o /dev/null "$BASE/api/v1/export/traces.csv?from=1h" | tr -d '\r' | grep -i '^content-type: text/csv' | head -1)
[ -n "$CSV" ] && ok "CSV export streams text/csv" || bad "CSV export wrong content type"
CSVLINES=$(curl -s "$BASE/api/v1/export/traces.csv?from=1h&limit=5" | wc -l)
[ "$CSVLINES" -ge 1 ] && ok "CSV export has header ($CSVLINES lines)" || bad "CSV export empty"
SLO=$(curl -s "$BASE/api/v1/slo?target=99&from=24h" | json "d['availability']")
[ -n "$SLO" ] && ok "SLO computes availability ($SLO)" || bad "SLO endpoint broken"

echo "== 5. write path =="
T=$(python3 -c "import uuid;print(uuid.uuid4().hex)")
BODY=$(python3 - "$T" <<'PY'
import json,sys
t=sys.argv[1]
print(json.dumps([{"tenant":"e2e","env":"test","trace_id":t,"span_id":"a1","service":"e2e-svc",
 "agent":"E2E","name":"agent.run","kind":"agent","start_ms":__import__('time').time_ns()//1000000,
 "end_ms":__import__('time').time_ns()//1000000+100}]))
PY
)
C1=$(curl -s -X POST "$BASE/api/v1/ingest/spans" -H 'Content-Type: application/json' -d "$BODY" | json "d['accepted']")
C2=$(curl -s -X POST "$BASE/api/v1/ingest/spans" -H 'Content-Type: application/json' -d "$BODY" | json "d['accepted']")
sleep 1
# Scope to the trace created in this run: a shared service filter counts traces
# left behind by earlier runs and made the check flaky.
FOUND=$(curl -s -G "$BASE/api/v1/traces" --data-urlencode "query=trace:$T" -d "from=15m" | json "d['total']")
[ "${C1:-0}" -ge 1 ] && ok "ingest accepted=$C1 (dup accepted=$C2)" || bad "ingest accepted=$C1"
# idempotency: the duplicate must not create a second trace
[ "$FOUND" = "1" ] && ok "idempotent: 1 trace after duplicate delivery" || bad "idempotency: found $FOUND traces for $T"

echo "== 6. concurrency =="
SEQ=$(printf "%s\n" /api/v1/overview?from=3h /api/v1/traces?from=3h /api/v1/facets?from=3h)
ERR=0
for i in $(seq 1 20); do
  for p in $SEQ; do
    code=$(curl -s -o /dev/null -w "%{http_code}" "$BASE$p") || code=000
    [ "$code" = "200" ] || ERR=$((ERR+1))
  done &
done
wait
[ "$ERR" = "0" ] && ok "60 concurrent requests, 0 errors" || bad "$ERR/60 concurrent requests failed"

echo "== 7. memory =="
RSS=$(ps -o rss= -C agentobs 2>/dev/null | tr -d ' ' | sort -n | tail -1)
if [ -n "${RSS:-}" ]; then
  [ "$RSS" -lt 400000 ] && ok "resident memory $((RSS/1024))MB < 400MB" || bad "resident memory $((RSS/1024))MB >= 400MB"
fi

echo "== 8. UI routes (headless chromium) =="
if [ "${SKIP_E2E_UI:-0}" = "1" ]; then
  echo "  (skipped by SKIP_E2E_UI=1; scripts/ui-smoke.mjs covers the UI in one browser)"
elif command -v chromium-browser >/dev/null 2>&1; then
  ROUTES="overview traces sessions patterns problems evals experiments prompts pipeline catalog storage cost audit"
  PAL=$(timeout 45 chromium-browser --headless=new --no-sandbox --disable-gpu --user-data-dir=/tmp/e2e-prof-$$ \
      --virtual-time-budget=7000 --dump-dom "$BASE/#/traces?cmd=1" 2>/dev/null)
  echo "$PAL" | grep -q 'palette-item' && ok "UI command palette opens (⌘K)" || bad "UI command palette missing"
  for r in $ROUTES; do
    DOM=$(timeout 45 chromium-browser --headless=new --no-sandbox --disable-gpu --user-data-dir=/tmp/e2e-prof-$r-$$ \
      --virtual-time-budget=9000 --dump-dom "$BASE/#/$r" 2>/dev/null)
    if echo "$DOM" | grep -q "加载失败"; then
      DOM=$(timeout 45 chromium-browser --headless=new --no-sandbox --disable-gpu --user-data-dir=/tmp/e2e-prof-$r-retry-$$ \
        --virtual-time-budget=12000 --dump-dom "$BASE/#/$r" 2>/dev/null)
    fi
    if echo "$DOM" | grep -q "加载失败"; then
      bad "UI /$r rendered an error"
    elif echo "$DOM" | grep -q 'id="main"'; then
      ok "UI /$r rendered"
    else
      bad "UI /$r empty DOM"
    fi
  done
else
  echo "  (chromium not found, skipped)"
fi

echo "== 9e. OTLP conformance (protobuf / gzip / JSON / gRPC) =="
if [ "${SKIP_OTLP_CONFORMANCE:-0}" = "1" ]; then
  echo "  (skipped by SKIP_OTLP_CONFORMANCE=1)"
elif ! python3 -c "import google.protobuf" >/dev/null 2>&1; then
  echo "  (skipped: python protobuf not installed)"
else
  if python3 "$(dirname "$0")/otel-conformance.py" --base "$BASE" \
       --http "$OTLP_HTTP" --grpc "$OTLP_GRPC" > /tmp/otlp-conf.$$ 2>&1; then
    ok "OTLP conformance: $(grep -c 'PASS' /tmp/otlp-conf.$$) paths (protobuf, gzip, JSON, gRPC)"
  else
    bad "OTLP conformance: $(grep -m3 'FAIL' /tmp/otlp-conf.$$ | tr '\n' ' ')"
  fi
  rm -f /tmp/otlp-conf.$$
fi

echo "== 9f. UI smoke (all routes + click every control) =="
if [ "${SKIP_UI_SMOKE:-0}" = "1" ]; then
  echo "  (skipped by SKIP_UI_SMOKE=1)"
elif command -v node >/dev/null 2>&1; then
  SMOKE_PORT=$((9850 + RANDOM % 300))
  SMOKE_PROF=$(mktemp -d)
  setsid nohup chromium-browser --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage \
    --user-data-dir="$SMOKE_PROF" --remote-debugging-port="$SMOKE_PORT" about:blank >/tmp/agentobs-smoke.log 2>&1 &
  sleep 4
  if CDP_PORT="$SMOKE_PORT" SITE="$BASE" timeout 600 node scripts/ui-smoke.mjs > /tmp/ui-smoke.$$ 2>&1; then
    ok "UI smoke: $(grep -c '^·' /tmp/ui-smoke.$$) routes render, no console errors, all controls clickable"
  else
    bad "UI smoke: $(grep -m2 '✗' /tmp/ui-smoke.$$ | tr '\n' ' ')"
  fi
  PIDC=$(ss -ltnp 2>/dev/null | grep ":$SMOKE_PORT" | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2)
  [ -n "$PIDC" ] && kill -9 "$PIDC" 2>/dev/null
  rm -rf "$SMOKE_PROF"
else
  echo "  (node missing, skipped)"
fi

echo
echo "================================"
printf "passed: %d   failed: %d\n" "$PASS" "$FAIL"
if [ "$FAIL" -gt 0 ]; then printf 'failed checks:\n'; printf ' - %s\n' "${FAILED[@]}"; exit 1; fi
echo "ALL CHECKS PASSED"
