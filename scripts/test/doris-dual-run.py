#!/usr/bin/env python3
"""Doris 双跑对账（docs/review/doris-migration-plan.md P8-1）：同一份 fixture 灌
SQLite 实例与 Doris 实例，对 12 条核心查询逐字段比对，差值必须为 0。

用法：
  python3 scripts/test/doris-dual-run.py --sqlite http://127.0.0.1:18792 --doris http://127.0.0.1:18795 [--from 1h]
  # 实例用 OBS_TOKEN 起了服务级鉴权时，追加 --sqlite-token / --doris-token（/healthz 不需要）

前置条件是「同一份数据」：最干净的做法是两条实例各自空库启动，由本脚本灌同一批 fixture。
两边已有其它数据时必须完全一致，否则差异来自存量数据——脚本会先把两边的链路总量打出来。

流程：
  1. /healthz 确认两条实例；
  2. 同一份 fixture（20 链路 / 60 span / 5 会话，数字可手算，见下方 fixture 定义注释）
     POST /v1/traces 灌两边；
  3. 等 fixture 在两边都能按 trace_id 查到；再等评估 worker 出分（否则 /evaluations/scores 是空对空）；
  4. 12 条查询逐条请求两边、逐字段比对（丢分页/窗口回显元数据，列表按稳定 key 对齐）；
  5. 打印 PASS/FAIL 表与每条差异的路径和两边的值；退出码 0/1。

已知限制见文件末尾「LIMITS」注释。
"""
import argparse
import json
import random
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

# ---------------------------------------------------------------- 元数据忽略表

# 分页元数据：limit/offset 是回显、next_cursor 是各后端自己的编码，都不属于查询答案。
PAGING_META = {"next_cursor", "nextCursor", "has_more", "limit", "offset"}
# 写入侧时间戳：由各实例的入库时刻决定，与查询语义无关。
WRITE_META = {"ingested_ms"}
# 窗口回显：两次请求的 to=now 必然差几毫秒，只允许在响应根上忽略。
WINDOW_ECHO = {"from_ms", "to_ms"}

# 列表按什么 key 对齐（按顺序取第一个「所有行都有且唯一」的组合）。
# 复合 key 用于「一条链路多个评估器各一行」这种天然多主键的列表。
IDENTITY_KEYS = [
    ("trace_id", "span_id", "evaluator"),
    ("trace_id", "span_id"),
    ("trace_id",),
    ("session_id",),
    ("field",),
    ("from_ms", "to_ms"),   # 直方图桶的边界
    ("ts_ms",),             # 时序点
    ("key",),               # breakdown 行
    ("value",),             # 分面取值
    ("name",),              # 智能体
    ("id",),
]

# ---------------------------------------------------------------- fixture 定义

# 20 条链路 / 每条 3 span（agent + llm + tool）/ 60 span，数字全部可手算：
#   服务:   llm-bot 12 条（S支付平台）, search-bot 8 条（S动卡空间）
#   应用:   ml_app = refund-bot / search-bot（/applications、/agents 靠它分应用）
#   模型:   gpt-4o 8 / qwen-max 7 / claude-3-5-sonnet 5
#   token:  每条 llm span 输入 100 / 输出 50 → 每条链路 150, 合计 3000
#   耗时:   第 i 条 = 1000 + i*100 ms → 最近秩 p95 = 2800
#   错误:   i ∈ {3,9,15} 的 llm span 报错 → 3 条错误链路, 错误率 15%
#   会话:   每 4 条一个会话 → 5 个会话，每个 4 轮；user.id 按会话分配
#           （一个会话里多个 user 时 sessions.user_id 取决于写入顺序，两条实例会
#            翻出不同的值，那是数据歧义不是后端差异）
SERVICES = ["llm-bot"] * 12 + ["search-bot"] * 8
SYSTEMS = {"llm-bot": "S支付平台", "search-bot": "S动卡空间"}
APPS = {"llm-bot": "refund-bot", "search-bot": "search-bot"}
MODELS = ["gpt-4o"] * 8 + ["qwen-max"] * 7 + ["claude-3-5-sonnet"] * 5
ERR = {3, 9, 15}
TRACE_COUNT = 20

# ---------------------------------------------------------------- 12 条核心查询

QUERIES = [
    ("overview", "/api/v1/overview?from={w}"),
    ("series", "/api/v1/series?from={w}&scope=trace"),
    ("breakdown_service", "/api/v1/breakdown?from={w}&field=service"),
    ("breakdown_model", "/api/v1/breakdown?from={w}&field=model"),
    ("traces", "/api/v1/traces?from={w}&limit=50"),
    ("trace_detail", None),  # 用两边都存在的 trace_id 现场拼路径
    ("sessions", "/api/v1/sessions?from={w}"),
    ("agents", "/api/v1/agents?from={w}"),
    ("applications", "/api/v1/applications?from={w}"),
    # limit=200：默认 100 会把 120 条评分截断，截断后的采样顺序两边可能不同（假差异）
    ("eval_scores", "/api/v1/evaluations/scores?from={w}&limit=200"),
    ("distribution", "/api/v1/traces/distribution?from={w}"),
    ("facets", "/api/v1/facets?from={w}&scope=trace"),
]

# /evaluations/scores 的 id 是各后端自增行号、run_id 是每次评估随机生成的批次号、
# ts_ms 是各实例评估时刻：三者都不是查询答案，但同一行的其余字段必须一致。
#
# /overview 内嵌的 problems 是 analyzer 自己的状态机产物：用滑动窗口 + 本机 wall
# clock 判定，first_ms/last_ms/duration_ms、events 里的事件流、以及事件文案里的
# 错误率百分比都取决于「检测那一刻数据已经到了多少」——同一份数据在两条实例上
# 实测就不一样（16.0% vs 14.8%），连「有没有这个 problem」也取决于 tick 与灌数据的
# 先后。对账只看查询语义，这一整棵子树忽略；出问题本身由问题/告警套件覆盖。
QUERY_IGNORE = {"eval_scores": {"id", "run_id", "ts_ms"}, "overview": {"problems"}}

# ---------------------------------------------------------------- HTTP

def fetch(base, token, path, timeout=60):
    """返回 (status, json|None, 错误文本)。status=0 表示连不上。"""
    req = urllib.request.Request(base + urllib.parse.quote(path, safe="/?=&:%"))
    if token:
        req.add_header("X-Obs-Token", token)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.load(r), ""
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            return e.code, json.loads(raw), raw[:200]
        except Exception:
            return e.code, None, raw[:200]
    except Exception as e:  # 连接失败/超时/非法 JSON
        return 0, None, str(e)[:200]


def post_traces(base, token, body, timeout=30):
    """投一批 OTLP/JSON。返回 (status, accepted, 错误文本)。"""
    req = urllib.request.Request(base + "/v1/traces", data=json.dumps(body).encode(),
                                 method="POST", headers={"Content-Type": "application/json"})
    if token:
        req.add_header("X-Obs-Token", token)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.headers.get("X-Obs-Accepted") or "", ""
    except urllib.error.HTTPError as e:
        return e.code, "", e.read().decode("utf-8", "replace")[:200]
    except Exception as e:
        return 0, "", str(e)[:200]


# ---------------------------------------------------------------- fixture 构造

def _str(v):
    return {"stringValue": v}


def _int(v):
    return {"intValue": str(int(v))}


def _any(v):
    if isinstance(v, bool):
        return {"boolValue": v}
    if isinstance(v, int):
        return _int(v)
    if isinstance(v, float):
        return {"doubleValue": v}
    if isinstance(v, (list, tuple)):
        return {"arrayValue": {"values": [_any(x) for x in v]}}
    if isinstance(v, dict):
        return {"kvlistValue": {"values": [{"key": str(k), "value": _any(x)} for k, x in v.items()]}}
    return _str(str(v))


def build_fixture():
    """构造 fixture，返回 (每个 trace 一个 OTLP body, trace_id 列表)。

    每次运行换一批 id（同 gt-dataset 的理由：traces 表对同一 trace_id 取
    MIN(start_ms)，重发同一批会停在旧时间、掉出查询窗口）。两条实例拿到的是
    同一批 body，所以差异只可能来自后端实现。
    """
    nonce = random.randrange(0x1000, 0xF000) << 16
    base_ms = int(time.time() * 1000) - 25 * 60 * 1000
    bodies, trace_ids = [], []

    for k in range(TRACE_COUNT):
        trace = "%032x" % (nonce + 0xA00000 + k)
        root = "%016x" % (nonce // 16 + 0xB00000 + k * 10 + 1)
        llm = "%016x" % (nonce // 16 + 0xB00000 + k * 10 + 2)
        tool = "%016x" % (nonce // 16 + 0xB00000 + k * 10 + 3)
        dur = 1000 + k * 100
        start = base_ms + k * 60_000
        sess = "sess-" + "ABCDE"[k // 4]
        svc, model, app = SERVICES[k], MODELS[k], APPS[SERVICES[k]]
        agent = "AgentA" if svc == "llm-bot" else "AgentB"

        def span(sid, parent, name, offset, span_dur, attrs, kind=1, error=False):
            out = {"traceId": trace, "spanId": sid, "name": name, "kind": kind,
                   "startTimeUnixNano": str((start + offset) * 1_000_000),
                   "endTimeUnixNano": str((start + offset + span_dur) * 1_000_000),
                   "attributes": [{"key": a, "value": _any(v)} for a, v in attrs.items()]}
            if parent:
                out["parentSpanId"] = parent
            if error:
                out["status"] = {"code": 2}
            return out

        spans = [
            span(root, "", "agent.run", 0, dur, {
                "gen_ai.agent.name": agent, "gen_ai.operation.name": "invoke_agent",
                "gen_ai.conversation.id": sess, "user.id": "user-%d" % (k // 4),
                "gen_ai.request.model": model, "ml_app": app}, kind=1),
            span(llm, root, "llm.chat", 100, dur - 200, {
                "gen_ai.operation.name": "chat", "gen_ai.request.model": model,
                "gen_ai.usage.input_tokens": 100, "gen_ai.usage.output_tokens": 50,
                "gen_ai.response.finish_reasons": ["stop"],
                "gen_ai.prompt.name": "refund-bot",
                "gen_ai.prompt.version": "v1" if k % 2 == 0 else "v2",
                "ml_app": app,
                "gen_ai.input.messages": [{"role": "user", "content": "问题 %d：怎么退款" % k}],
                "gen_ai.output.messages": [{"role": "assistant", "content": "回答 %d：已受理，预计 3 个工作日。" % k}]},
                kind=2, error=k in ERR),
            span(tool, root, "tool.lookup", dur - 150, 60, {
                "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup_order",
                "gen_ai.tool.arguments": {"id": str(k)}, "ml_app": app}, kind=3),
        ]
        bodies.append({"resourceSpans": [{
            "resource": {"attributes": [
                {"key": "service.name", "value": _str(svc)},
                # 业务系统用 OTel 标准字段 service.namespace（分面/系统过滤要用）
                {"key": "service.namespace", "value": _str(SYSTEMS[svc])},
                {"key": "deployment.environment.name", "value": _str("prod")}]},
            "scopeSpans": [{"scope": {"name": "dual-run"}, "spans": spans}]}]})
        trace_ids.append(trace)
    return bodies, trace_ids


# ---------------------------------------------------------------- 比对

def is_num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def close(a, b):
    # float 只要进位顺序不同就会出现 1e-15 量级的差；超过 1e-9 相对误差才算真差异。
    return abs(a - b) <= 1e-9 * max(1.0, abs(a), abs(b))


def fmt(v):
    try:
        s = json.dumps(v, ensure_ascii=False, sort_keys=True, default=str)
    except Exception:
        s = repr(v)
    return s if len(s) <= 160 else s[:157] + "..."


def canonical(v):
    return json.dumps(v, ensure_ascii=False, sort_keys=True, default=str)


def join(path, key):
    return f"{path}.{key}" if path else key


def index_list(items):
    """给列表挑一个对齐 key；返回 (key 元组, {key 值元组: 行})，挑不到返回 (None, None)。"""
    if not items:
        return IDENTITY_KEYS[0], {}
    if not all(isinstance(it, dict) for it in items):
        return None, None
    for keys in IDENTITY_KEYS:
        if not all(all(k in it for k in keys) for it in items):
            continue
        sigs = [tuple(repr(it[k]) for k in keys) for it in items]
        if len(set(sigs)) == len(sigs):
            return keys, dict(zip(sigs, items))
    return None, None


def key_label(keys, sig):
    # sig 是 repr 出来的值：去掉外层引号，路径里写 trace_id=abc 比 trace_id='abc' 好读
    return ",".join(f"{k}={v.strip(chr(39))}" for k, v in zip(keys, sig))


def ignored(key, path, extra):
    if key in extra or key in PAGING_META or key in WRITE_META:
        return True
    # 窗口回显只在响应根上忽略：直方图桶里的 from_ms/to_ms 是桶边界，必须比。
    return not path and key in WINDOW_ECHO


def walk(a, b, path, extra, out, cap):
    if len(out) >= cap:
        return
    if isinstance(a, dict) and isinstance(b, dict):
        ka = [k for k in a if not ignored(k, path, extra)]
        kb = [k for k in b if not ignored(k, path, extra)]
        for k in sorted(ka):
            if k not in b:
                out.append(f"{join(path, k)}: 只在 sqlite 有 = {fmt(a[k])}")
        for k in sorted(kb):
            if k not in a:
                out.append(f"{join(path, k)}: 只在 doris 有 = {fmt(b[k])}")
        for k in sorted(ka):
            if k in b and len(out) < cap:
                walk(a[k], b[k], join(path, k), extra, out, cap)
        return
    if isinstance(a, list) and isinstance(b, list):
        keys, ma = index_list(a)
        keys_b, mb = index_list(b)
        if keys is not None and keys == keys_b:
            for sig in sorted(set(ma) - set(mb)):
                out.append(f"{path}[{key_label(keys, sig)}]: 只在 sqlite 有 = {fmt(ma[sig])}")
            for sig in sorted(set(mb) - set(ma)):
                out.append(f"{path}[{key_label(keys, sig)}]: 只在 doris 有 = {fmt(mb[sig])}")
            for sig in sorted(set(ma) & set(mb)):
                if len(out) >= cap:
                    break
                walk(ma[sig], mb[sig], f"{path}[{key_label(keys, sig)}]", extra, out, cap)
            return
        # 无法按 key 对齐（纯标量列表 / 键不唯一）：规范化排序后逐位置比。
        sa, sb = sorted(a, key=canonical), sorted(b, key=canonical)
        if len(sa) != len(sb):
            out.append(f"{path}: 行数 sqlite={len(a)} doris={len(b)}")
        for i in range(min(len(sa), len(sb))):
            if len(out) >= cap:
                break
            walk(sa[i], sb[i], f"{path}[{i}]", extra, out, cap)
        return
    if isinstance(a, bool) or isinstance(b, bool):
        if a is not b:
            out.append(f"{path}: sqlite={fmt(a)} doris={fmt(b)}")
        return
    if is_num(a) and is_num(b):
        if not close(a, b):
            out.append(f"{path}: sqlite={fmt(a)} doris={fmt(b)}")
        return
    if a != b:
        out.append(f"{path or '(root)'}: sqlite={fmt(a)} doris={fmt(b)}")


# ---------------------------------------------------------------- 主流程

class Check:
    def __init__(self, name, path):
        self.name = name
        self.path = path
        self.sqlite_status = 0
        self.doris_status = 0
        self.diffs = []
        self.truncated = False
        self.note = ""

    @property
    def ok(self):
        return not self.diffs and not self.note


def run_check(name, path, extra, sqlite, doris, max_diffs):
    """两边各请求一次，逐字段比对。sqlite/doris 是 (base, token)。"""
    c = Check(name, path)
    cs, a, ea = fetch(sqlite[0], sqlite[1], path)
    ds, b, eb = fetch(doris[0], doris[1], path)
    c.sqlite_status, c.doris_status = cs, ds
    if cs != 200:
        c.note = f"sqlite HTTP {cs} {ea}".strip()
        return c
    if ds != 200:
        c.note = f"doris HTTP {ds} {eb}".strip()
        return c
    diffs = []
    walk(a, b, "", extra, diffs, max_diffs + 1)
    if len(diffs) > max_diffs:
        c.truncated = True
        diffs = diffs[:max_diffs]
    c.diffs = diffs
    return c


def healthz(base, token, label):
    st, obj, err = fetch(base, token, "/healthz", timeout=10)
    if st != 200:
        print(f"FAIL  {label} /healthz：HTTP {st} {err}".rstrip())
        return False
    print(f"PASS  {label} /healthz {fmt(obj)}")
    return True


def seed(base, token, label, bodies):
    """把同一批 fixture 投给一条实例；返回失败数。"""
    bad = 0
    accepted = 0
    for i, body in enumerate(bodies):
        st, acc, err = post_traces(base, token, body)
        if st not in (200, 202):
            bad += 1
            print(f"FAIL  {label} 灌第 {i} 条失败：HTTP {st} {err}".rstrip())
        else:
            try:
                accepted += int(acc or 0)
            except ValueError:
                pass
    print(f"  {label}: POST {len(bodies)} 批 fixture，失败 {bad} 批，accepted={accepted} span")
    return bad


def poll_until(ready, budget_sec, interval=2.0):
    deadline = time.time() + budget_sec
    while time.time() < deadline:
        if ready():
            return True
        time.sleep(interval)
    return ready()


def wait_fixture_visible(base, token, trace_id, budget_sec):
    return poll_until(lambda: fetch(base, token, "/api/v1/traces/" + trace_id, timeout=10)[0] == 200,
                      budget_sec)


def wait_scores(base, token, window, budget_sec):
    path = f"/api/v1/evaluations/scores?from={window}&limit=1"

    def has_scores():
        st, obj, _ = fetch(base, token, path, timeout=10)
        return st == 200 and (obj or {}).get("total", 0) > 0

    return poll_until(has_scores, budget_sec)


def pick_trace_id(fixture_ids, sqlite, doris, window):
    """详情查询要用一条两边都存在的 trace。"""
    if fixture_ids:
        return fixture_ids[0]
    path = f"/api/v1/traces?from={window}&limit=200"
    _, a, _ = fetch(sqlite[0], sqlite[1], path)
    _, b, _ = fetch(doris[0], doris[1], path)
    sa = {t.get("trace_id") for t in (a or {}).get("traces") or []}
    sb = {t.get("trace_id") for t in (b or {}).get("traces") or []}
    common = sorted(x for x in sa & sb if x)
    return common[0] if common else ""


def print_check(c):
    verdict = "PASS" if c.ok else "FAIL"
    print(f"{verdict}  {c.name:<18} {c.path}")
    for d in c.diffs:
        print(f"        · {d}")
    if c.truncated:
        print(f"        · …… 差异过多，只打印前 {len(c.diffs)} 条")
    if c.note:
        print(f"        · {c.note}")


def main():
    ap = argparse.ArgumentParser(description="Doris 双跑对账：同一 fixture 灌两条实例，12 条核心查询逐字段比对")
    ap.add_argument("--sqlite", required=True, help="SQLite 实例 base，如 http://127.0.0.1:18792")
    ap.add_argument("--doris", required=True, help="Doris 实例 base，如 http://127.0.0.1:18795")
    ap.add_argument("--from", dest="window", default="1h", help="查询窗口，默认 1h")
    ap.add_argument("--sqlite-token", default="", help="SQLite 实例的 X-Obs-Token（OBS_TOKEN 起了鉴权时用）")
    ap.add_argument("--doris-token", default="", help="Doris 实例的 X-Obs-Token")
    ap.add_argument("--no-seed", action="store_true", help="不灌 fixture，只对账（两边需已有一致数据）")
    ap.add_argument("--wait-sec", type=int, default=120, help="等 fixture 可查 / 评估出分的总预算，默认 120s")
    ap.add_argument("--settle-sec", type=float, default=12, help="查询前的静置时间（rollup 与 5s 响应缓存），默认 12s")
    ap.add_argument("--max-diffs", type=int, default=12, help="每条查询最多打印多少条差异，默认 12")
    args = ap.parse_args()

    sqlite = (args.sqlite.rstrip("/"), args.sqlite_token)
    doris = (args.doris.rstrip("/"), args.doris_token)

    print(f"SQLite: {sqlite[0]}   Doris: {doris[0]}   from={args.window}\n")

    if not healthz(sqlite[0], sqlite[1], "sqlite") or not healthz(doris[0], doris[1], "doris"):
        print("\n两条实例必须都先通过 /healthz（同机默认端口 18792 / 18795）")
        return 1

    bodies, fixture_ids = ([], [])
    if args.no_seed:
        print("\n--no-seed：跳过 fixture 灌入，假定两边已有同一份数据")
    else:
        bodies, fixture_ids = build_fixture()
        print(f"\n灌 fixture：{len(bodies)} 条链路 / {len(bodies) * 3} span / 5 会话")
        bad = seed(sqlite[0], sqlite[1], "sqlite", bodies) + seed(doris[0], doris[1], "doris", bodies)
        if bad:
            print("FAIL  fixture 未全部被接收，先修写入再对账")
            return 1
        if not wait_fixture_visible(sqlite[0], sqlite[1], fixture_ids[0], args.wait_sec):
            print("FAIL  sqlite 里查不到 fixture（ingest 管道没落库？）")
            return 1
        if not wait_fixture_visible(doris[0], doris[1], fixture_ids[0], args.wait_sec):
            print("FAIL  doris 里查不到 fixture（ingest 管道没落库？）")
            return 1
        print("  fixture 两边都可查")

    # 评估分数由 worker 出（首轮在启动后约 60s）：不等到分数，/evaluations/scores 就是空对空。
    scores_ready = wait_scores(sqlite[0], sqlite[1], args.window, args.wait_sec) and \
        wait_scores(doris[0], doris[1], args.window, args.wait_sec)
    if not scores_ready:
        print(f"  WARN  等待 {args.wait_sec}s 后仍有一边没有评估分数：本次对账不覆盖评估链路")

    with_marker = "/api/v1/traces?from={w}&limit=1"
    _, ta, _ = fetch(sqlite[0], sqlite[1], with_marker.format(w=args.window))
    _, tb, _ = fetch(doris[0], doris[1], with_marker.format(w=args.window))
    n_sqlite = (ta or {}).get("total")
    n_doris = (tb or {}).get("total")
    print(f"  窗口内链路总数：sqlite={n_sqlite} doris={n_doris}")
    if n_sqlite != n_doris:
        print("  WARN  两边数据量不同：差异可能来自存量数据而不是后端实现（应先各自空库启动）")
    elif fixture_ids and n_sqlite != TRACE_COUNT:
        # 滚动的 rollup 只覆盖最近一段：窗口里混进历史批次后，两边 rollup 覆盖范围可能不同，
        # 于是「同一份数据」也会算出不同的 span 计数（已实测）。一次性对账请用空库。
        print(f"  WARN  窗口里还有 fixture 之外的链路（{n_sqlite} != {TRACE_COUNT}）："
              "两边 rollup 覆盖范围可能不同，建议各自空库启动后再跑")

    if args.settle_sec > 0:
        print(f"  静置 {args.settle_sec:g}s 等 rollup 与响应缓存（5s）稳定")
        time.sleep(args.settle_sec)

    results = []
    print()
    for name, tmpl in QUERIES:
        if name == "trace_detail":
            tid = pick_trace_id(fixture_ids, sqlite, doris, args.window)
            if not tid:
                c = Check(name, "/api/v1/traces/{id}")
                c.note = "两边没有共同的 trace_id，无法对账详情"
                results.append(c)
                print_check(c)
                continue
            path = "/api/v1/traces/" + tid
        else:
            path = tmpl.format(w=args.window)
        c = run_check(name, path, QUERY_IGNORE.get(name, set()), sqlite, doris, args.max_diffs)
        results.append(c)
        print_check(c)

    print("\n================ 对账结果 ================")
    print(f"{'query':<20}{'sqlite':>7}{'doris':>7}{'diffs':>7}  verdict")
    for c in results:
        # 未发起请求（例如两边没有共同 trace_id）的两列显示 -，不要显示成状态码 0
        ss = c.sqlite_status or "-"
        ds = c.doris_status or "-"
        print(f"{c.name:<20}{ss:>7}{ds:>7}{len(c.diffs):>7}  {'PASS' if c.ok else 'FAIL'}")
    bad = [c for c in results if not c.ok]
    print(f"\n{len(results) - len(bad)}/{len(results)} 条查询逐字段一致")
    for c in bad:
        print(f"  FAIL {c.name}：{len(c.diffs)} 处差异" + (f"（{c.note}）" if c.note else ""))
    return 0 if not bad else 1


# LIMITS
# 1. 只比对查询结果，不比对写入成本：fixture 走 /v1/traces，两边都必须是同一份数据，
#    脚本无法把两边已有的存量数据对齐（会先打印两边链路总数提醒）。
# 2. /evaluations/scores 忽略 id / run_id / ts_ms（各自增行号、随机批次号、评估时刻）。
#    评估器若配成真实 LLM 判分（judge 非 mock/rules-only），同一 prompt 的 reasoning
#    可能两边不同——那属于模型不确定性，不是后端差异，需要固定 judge 模式再跑。
# 3. 分页只比第一页（limit 固定）；游标编码（next_cursor）与 limit/offset 回显按设计忽略。
#    /overview 内嵌的 problems 也忽略（analyzer 的墙钟状态机，见 QUERY_IGNORE 注释）。
# 4. 时间窗口由 --from 决定，fixture 落在「25 分钟前 .. 6 分钟前」，太短的窗口（如 5m）
#    会取不到数据；两边时钟偏差大时也会落在不同窗口。
# 5. 不负责起停实例、不建库、不迁移 schema：需要的话分别用 --storage=sqlite / --storage=doris 起。

if __name__ == "__main__":
    sys.exit(main())
