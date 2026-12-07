#!/usr/bin/env python3
"""obs-v1 日志接口参考实现（mock，默认 :19080）。

为什么要有它：日志页要能「只改地址」就从 mock 切到内部真实日志服务，所以适配器
必须对着**一个按契约返回的 HTTP 源**开发和验收。这个文件就是那份契约的可执行参考
实现：接口形状、排序、游标语义、错误码都按 obs-v1 来，内部服务照它实现即对接。

端点（GET，全部 application/json）：

    /v1/logs?from_ms=&to_ms=&filter=&cursor=&limit=
        → {rows:[{id,ts_ms,severity,severity_number,body,trace_id?,span_id?,attributes{},resource{}}],
           next_cursor, total, stats:{duration_ms}}
        排序 ts 降序、同 ts 按 id 降序；cursor 是 keyset（base64url(ts:id)，不透明）；
        limit 默认 100，上限 1000；total 是**整窗**命中数（与 aggregate 合计一致）。
    /v1/logs/aggregate?from_ms=&to_ms=&filter=&group_by=A&group_by=B&step_ms=&limit=
        → {rows:[{bucket_ms,group:{字段:值},count}], stats}
        step_ms 缺省/0 = 整窗一个桶（bucket_ms = from_ms）；limit = 每个桶保留的
        TopN 分组数（默认 5）。
    /v1/logs/fields            → {fields:[{name,type}]}
    /v1/logs/{id}/context?before=10&after=10 → {rows:[…]}（含锚点，按时间升序）
    /health                    → {ok:true, version:"1"}

错误：400 {error:{code,message}} · 401 · 429 {error:{…},retry_after_ms} · 500 · 503。
鉴权：设了 MOCK_LOG_TOKEN 时，/v1/* 需 `Authorization: Bearer <token>`，否则 401。

测试开关（查询参数；dataset 也可用请求头 X-Mock-Dataset）：

    ?dataset=A|B   两套完全不同的数据（服务名/条数/严重度配比不同），用于「只改地址」验收
    ?seed=42       确定性：同一 seed 的同一请求任何时刻都返回同一份 JSON
    ?delay=3000     延迟 N 毫秒再响应（放大到 30000 上限）
    ?fail=500|429|401|503   错误注入（429 带 retry_after_ms 与 Retry-After 头）
    ?cursor_bug=1  故意返回重复游标（每页都返回同一页 + 同一个 next_cursor），
                   用来验证前端/适配器不会无限翻页

确定性怎么做到的：数据不是一次性生成的，而是**逐分钟按哈希合成**——记录的存在、
时间戳、严重度、body 模板、属性都由 (seed, 数据集, pod, 分钟, 序号) 的哈希决定，
与墙钟无关。因此任意窗口都能查（不依赖"数据是在什么时候灌的"），同一 URL 也永远
得到同一份结果。副作用是：跨 90 天的窗口要逐分钟扫，mock 会慢（契约允许 ≤90 天）。

过滤 DSL（与平台内部 logs.Source 一致，未知字段必须 400，不能静默忽略）：

    severity='ERROR' AND service='api-gateway' AND body CONTAINS 'timeout'

用法：python3 scripts/mock/logs.py [--port 19080] [--host 127.0.0.1]
     （或 scripts/mock/up.sh / scripts/mock/down.sh 管生命周期）
"""

from __future__ import annotations

import argparse
import base64
import binascii
import json
import os
import sys
import time
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import socketserver
from urllib.parse import parse_qs, urlparse

class FastHTTPServer(ThreadingHTTPServer):
    """跳过 server_bind 里的反向 DNS 解析。

    HTTPServer.server_bind 会调用 socket.getfqdn() 做 PTR 反查；在容器/无 DNS 的环境里
    这一步会阻塞几十秒甚至一直挂着 —— 表现就是"进程在、端口不通、日志空白"。
    我们只服务 127.0.0.1，不需要这个名字，直接跳过。
    """

    daemon_threads = True

    def server_bind(self):
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name = host
        self.server_port = port


VERSION = "1"
DEFAULT_PORT = 19080
DEFAULT_HOST = "127.0.0.1"

# 一行一页的默认与上限：与契约一致（limit 默认 100、最大 1000）。
DEFAULT_LIMIT = 100
MAX_LIMIT = 1000
DEFAULT_TOP_N = 5
MAX_TOP_N = 1000

# 契约不变量 3：窗口 ≤ 90 天，否则 400。
MAX_WINDOW_MS = 90 * 24 * 60 * 60 * 1000

# 上下文反查的邻居条数上下限（负值按 0，过大按上限，避免一次拉全表）。
DEFAULT_CONTEXT = 10
MAX_CONTEXT = 500

MAX_DELAY_MS = 30000

MINUTE_MS = 60000

SEVERITY_NUMBER = {"DEBUG": 5, "INFO": 9, "WARN": 13, "ERROR": 17}
SEVERITY_ORDER = ("INFO", "DEBUG", "WARN", "ERROR")
HTTP_METHODS = ("GET", "POST", "PUT", "DELETE")

# ---------------------------------------------------------------------------
# 数据集：服务名、pod、条数、严重度配比全部不同，用于「只改地址」的验收。
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Service:
    name: str
    region: str
    pods: tuple[str, ...]
    routes: tuple[str, ...]


@dataclass
class Dataset:
    tag: str
    services: tuple[Service, ...]
    rows_per_pod_minute: int  # 每 pod 每分钟条数 = 1 + hash % 该值
    severity_mix: tuple[int, int, int, int]  # INFO/DEBUG/WARN/ERROR 百分比，和为 100
    # (全局 pod 序号, pod 名, 服务, 区域)：pod 序号进 id，必须按数据集固定。
    pods: tuple[tuple[int, str, Service, str], ...] = field(init=False)

    def __post_init__(self) -> None:
        self.pods = tuple(
            (pidx, pod, svc, svc.region)
            for pidx, (svc, pod) in enumerate(
                (svc, pod) for svc in self.services for pod in svc.pods
            )
        )


DATASETS: dict[str, Dataset] = {
    # 默认集：4 服务 × 3 pod，6h ≈ 1.08 万条（上限 1.2 万），WARN+ERROR ≈ 20%。
    "A": Dataset(
        tag="A",
        services=(
            Service(
                "api-gateway",
                "cn-north-1",
                ("api-gateway-6d9f8c-2xk4p", "api-gateway-6d9f8c-7tq9m", "api-gateway-6d9f8c-l2w8z"),
                ("/api/v1/cart", "/api/v1/orders", "/api/v1/checkout", "/api/v1/session"),
            ),
            Service(
                "checkout-service",
                "cn-north-1",
                ("checkout-5b7d9-8fh2n", "checkout-5b7d9-q4m6v", "checkout-5b7d9-x9k3d"),
                ("/api/v1/checkout", "/api/v1/payments", "/api/v1/cart"),
            ),
            Service(
                "payment-service",
                "cn-east-2",
                ("payment-7c4e2-3jd8s", "payment-7c4e2-9pl5r", "payment-7c4e2-vt6bq"),
                ("/api/v1/charge", "/api/v1/refund", "/api/v1/payments"),
            ),
            Service(
                "inventory-service",
                "cn-east-2",
                ("inventory-2a8f5-6nq7w", "inventory-2a8f5-h1z4y", "inventory-2a8f5-c5r9t"),
                ("/api/v1/stock", "/api/v1/reserve", "/api/v1/items"),
            ),
        ),
        rows_per_pod_minute=4,
        severity_mix=(60, 20, 13, 7),
    ),
    # 换地址验收用：3 服务 × 2 pod，6h ≈ 4300 条，错误率 50%，服务名完全不同。
    "B": Dataset(
        tag="B",
        services=(
            Service(
                "llm-gateway",
                "cn-south-1",
                ("llm-gateway-7f2a1-9dk3m", "llm-gateway-7f2a1-t5h8q"),
                ("/v1/chat/completions", "/v1/embeddings"),
            ),
            Service(
                "vector-search",
                "cn-south-1",
                ("vector-search-3c8d4-p2n6w", "vector-search-3c8d4-k7v1z"),
                ("/v2/search", "/v2/index"),
            ),
            Service(
                "billing-sync",
                "cn-west-1",
                ("billing-sync-8e1b6-r4j9x", "billing-sync-8e1b6-m2s5t"),
                ("/v1/invoices", "/v1/usage"),
            ),
        ),
        rows_per_pod_minute=3,
        severity_mix=(40, 10, 25, 25),
    ),
}

# body 模板：故意带逗号与双引号，用来测 CSV 导出/表格的转义。
BODY_TEMPLATES = {
    "INFO": (
        'request completed, status=200, path="{{route}}", duration_ms={{n}}',
        'cache hit, key="product:{{n}}", ttl_s=300',
        "db pool healthy, active=7, idle=4, waiters=0",
        'published event, type="OrderCreated", id="ord-{{n}}"',
    ),
    "WARN": (
        'upstream latency above threshold, peer="{{peer}}", ms={{n}}',
        'retry scheduled, attempt=2, path="{{route}}", reason="upstream_timeout"',
        'connection pool near limit, active=95, max=100, "wait_timeout_ms"={{n}}',
    ),
    "ERROR": (
        'charge failed, reason="upstream_timeout", peer="{{peer}}", order="ord-{{n}}"',
        'deadlock detected, table="orders", tx="tx-{{n}}", rolled_back=true',
        'unmarshal response failed: unexpected EOF, peer="{{peer}}", bytes=0',
    ),
    "DEBUG": (
        'span emitted, name="db.query", duration_ms={{n}}',
        'feature flag evaluated, flag="new-checkout", value=false',
    ),
}


# ---------------------------------------------------------------------------
# 确定性哈希与合成
# ---------------------------------------------------------------------------


def fnv1a32(*parts: object) -> int:
    """FNV-1a 32 位：同样的部件序列在任何机器上都得到同一个数。"""
    h = 2166136261
    for part in parts:
        for byte in str(part).encode("utf-8"):
            h = ((h ^ byte) * 16777619) & 0xFFFFFFFF
    return h


def count_of(ds: Dataset, seed: int, pod: str, minute: int) -> int:
    """该 (pod, 分钟) 的条数；与 filter 无关，所以列表与聚合看到同一批记录。"""
    return 1 + fnv1a32(seed, ds.tag, pod, minute, "count") % ds.rows_per_pod_minute


def severity_of(ds: Dataset, seed: int, rid: str) -> str:
    r = fnv1a32(seed, ds.tag, rid, "severity") % 100
    acc = 0
    for name, weight in zip(SEVERITY_ORDER, ds.severity_mix):
        acc += weight
        if r < acc:
            return name
    return SEVERITY_ORDER[-1]


def status_of(seed: int, rid: str, severity: str) -> int:
    """按严重度给一个像真的状态码：ERROR 5xx、WARN 4xx、其余 2xx。"""
    h = fnv1a32(seed, rid, "status")
    if severity == "ERROR":
        return (500, 502, 503, 504)[h % 4]
    if severity == "WARN":
        return (429, 408, 400)[h % 3]
    if severity == "DEBUG":
        return 200
    return (200, 200, 201, 204)[h % 4]


def host_of(region: str, pod: str) -> str:
    return region + "-node-" + pod[-1]


@dataclass(frozen=True)
class Lite:
    """一条记录的派生标量（不含 body）。列表、聚合、计数都只认它，保证三者同源。"""

    minute: int
    pidx: int
    k: int
    pod: str
    service: str
    region: str
    host: str
    route: str
    severity: str
    status: int
    method: str
    ts_ms: int
    id: str


def iter_minute(ds: Dataset, seed: int, minute: int):
    """按 (pod, 序号) 顺序产出该分钟的全部记录。"""
    for pidx, pod, svc, region in ds.pods:
        for k in range(count_of(ds, seed, pod, minute)):
            rid = f"{ds.tag}-{seed}-{minute}-{pidx}-{k}"
            severity = severity_of(ds, seed, rid)
            yield Lite(
                minute=minute,
                pidx=pidx,
                k=k,
                pod=pod,
                service=svc.name,
                region=region,
                host=host_of(region, pod),
                route=svc.routes[fnv1a32(seed, rid, "route") % len(svc.routes)],
                severity=severity,
                status=status_of(seed, rid, severity),
                method=HTTP_METHODS[fnv1a32(seed, rid, "method") % len(HTTP_METHODS)],
                # 分钟内的毫秒偏移也由 id 决定：同一条记录的时间戳永远一致。
                ts_ms=minute * MINUTE_MS + fnv1a32(seed, rid, "ts") % MINUTE_MS,
                id=rid,
            )


def body_of(ds: Dataset, seed: int, lite: Lite) -> str:
    pool = BODY_TEMPLATES[lite.severity]
    h = fnv1a32(seed, lite.id, "body")
    template = pool[h % len(pool)]
    # 同服务内的 peer 更能对上真实拓扑：哈希挑一个不是自己服务的名字。
    peers = [s.name for s in ds.services if s.name != lite.service]
    peer = peers[h % len(peers)] if peers else lite.service
    return (
        template.replace("{{n}}", str(h % 9000 + 100))
        .replace("{{peer}}", peer)
        .replace("{{route}}", lite.route)
    )


def trace_ids_of(seed: int, lite: Lite) -> tuple[str, str] | None:
    """约 1/3 的行带 trace_id/span_id（实体芯片需要它们）。"""
    if fnv1a32(seed, lite.id, "trace?") % 100 >= 35:
        return None
    trace = "".join(
        f"{fnv1a32(seed, lite.id, 'trace', i):08x}" for i in range(4)
    )
    span = "".join(f"{fnv1a32(seed, lite.id, 'span', i):08x}" for i in range(2))
    return trace, span


def record_of(ds: Dataset, seed: int, lite: Lite) -> dict:
    rec = {
        "id": lite.id,
        "ts_ms": lite.ts_ms,
        "severity": lite.severity,
        "severity_number": SEVERITY_NUMBER[lite.severity],
        "body": body_of(ds, seed, lite),
        "attributes": {
            "http.status_code": lite.status,
            "http.method": lite.method,
            "http.route": lite.route,
        },
        "resource": {
            "service": lite.service,
            "host": lite.host,
            "pod": lite.pod,
            "region": lite.region,
        },
    }
    ids = trace_ids_of(seed, lite)
    if ids is not None:
        rec["trace_id"], rec["span_id"] = ids
    return rec


# ---------------------------------------------------------------------------
# 过滤 DSL
# ---------------------------------------------------------------------------

# 字段白名单：值为规范名（别名映射到同一个规范名，避免 service / service.name 两套）。
FILTER_FIELDS = {
    "severity": "severity",
    "severity_text": "severity",
    "service": "service",
    "service.name": "service",
    "host": "host",
    "host.name": "host",
    "pod": "pod",
    "k8s.pod.name": "pod",
    "region": "region",
    "cloud.region": "region",
    "http.status_code": "http.status_code",
    "http.method": "http.method",
    "http.route": "http.route",
    "body": "body",
}

FILTER_HELP = (
    "可用：severity / service / host / pod / region / http.status_code / "
    "http.method / http.route / body（body 只支持 CONTAINS）"
)


@dataclass
class FilterSpec:
    exact: dict[str, str]
    contains: str

    def empty(self) -> bool:
        return not self.exact and not self.contains


def unquote(value: str) -> str:
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        return value[1:-1]
    return value


def parse_filter(expr: str) -> FilterSpec:
    """解析 `field='v' AND field CONTAINS 'v'`；未知字段/坏语法一律 400。

    静默忽略子句会让调用方以为过滤生效而结果没变 —— 假数据比报错更糟，所以这里是
    严格模式（契约不变量 4）。
    """
    spec = FilterSpec(exact={}, contains="")
    expr = expr.strip()
    if not expr:
        return spec
    for raw_clause in expr.split(" AND "):
        clause = raw_clause.strip()
        if not clause:
            raise ApiError(400, "bad_request", f"过滤表达式里有空子句：{expr!r}")
        upper = clause.upper()
        if " CONTAINS " in upper:
            i = upper.index(" CONTAINS ")
            name, op, rest = clause[:i].strip(), "CONTAINS", clause[i + len(" CONTAINS "):].strip()
        elif "=" in clause:
            i = clause.index("=")
            name, op, rest = clause[:i].strip(), "=", clause[i + 1:].strip()
        else:
            raise ApiError(
                400,
                "bad_request",
                f"无法解析子句 {clause!r}：只支持 field='value' 或 field CONTAINS 'value'",
            )
        canonical = FILTER_FIELDS.get(name.lower())
        if canonical is None:
            raise ApiError(400, "bad_request", f"字段「{name}」不支持过滤（{FILTER_HELP}）")
        value = unquote(rest)
        if not value:
            raise ApiError(400, "bad_request", f"子句 {clause!r} 缺少取值")
        if canonical == "body":
            if op != "CONTAINS":
                raise ApiError(400, "bad_request", "body 只支持 CONTAINS（示例：body CONTAINS 'timeout'）")
            spec.contains = value.lower()
            continue
        if op != "=":
            raise ApiError(400, "bad_request", f"字段「{canonical}」只支持等值匹配（=）")
        spec.exact[canonical] = value.upper() if canonical == "severity" else value
    return spec


def allow(spec: FilterSpec, ds: Dataset, seed: int, lite: Lite) -> bool:
    if spec.empty():
        return True
    for name, want in spec.exact.items():
        if name == "severity":
            got = lite.severity
        elif name == "service":
            got = lite.service
        elif name == "host":
            got = lite.host
        elif name == "pod":
            got = lite.pod
        elif name == "region":
            got = lite.region
        elif name == "http.status_code":
            got = str(lite.status)
        elif name == "http.method":
            got = lite.method
        else:  # http.route
            got = lite.route
        if got != want:
            return False
    if spec.contains and spec.contains not in body_of(ds, seed, lite).lower():
        return False
    return True


def group_value(lite: Lite, name: str) -> str:
    if name == "severity":
        return lite.severity
    if name == "service":
        return lite.service
    if name == "host":
        return lite.host
    if name == "pod":
        return lite.pod
    if name == "region":
        return lite.region
    if name == "http.status_code":
        return str(lite.status)
    if name == "http.method":
        return lite.method
    return lite.route


# ---------------------------------------------------------------------------
# 错误与参数
# ---------------------------------------------------------------------------


class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str, retry_after_ms: int | None = None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.retry_after_ms = retry_after_ms

    def payload(self) -> dict:
        body = {"error": {"code": self.code, "message": self.message}}
        if self.retry_after_ms is not None:
            body["retry_after_ms"] = self.retry_after_ms
        return body


def q_int(qs: dict[str, list[str]], name: str, default: int | None = None) -> int | None:
    raw = qs.get(name, [None])[-1]
    if raw is None or raw == "":
        return default
    try:
        return int(raw)
    except ValueError:
        raise ApiError(400, "bad_request", f"参数 {name} 必须是整数（当前 {raw!r}）")


def window_of(qs: dict[str, list[str]]) -> tuple[int, int]:
    """校验查询窗口（契约不变量 3）：毫秒时间戳、to>from、跨度 ≤ 90 天。"""
    from_ms = q_int(qs, "from_ms")
    to_ms = q_int(qs, "to_ms")
    if from_ms is None or from_ms <= 0:
        raise ApiError(400, "bad_request", "from_ms 必须是毫秒时间戳（当前为空或 ≤0）")
    if to_ms is None or to_ms <= 0:
        raise ApiError(400, "bad_request", "to_ms 必须是毫秒时间戳（当前为空或 ≤0）")
    if to_ms <= from_ms:
        raise ApiError(400, "bad_request", f"时间范围非法：to_ms({to_ms}) 必须大于 from_ms({from_ms})")
    if to_ms - from_ms > MAX_WINDOW_MS:
        days = (to_ms - from_ms) / 86400000
        raise ApiError(400, "bad_request", f"时间范围过大：{days:.1f} 天（上限 90 天）")
    return from_ms, to_ms


def limit_of(qs: dict[str, list[str]]) -> int:
    raw = q_int(qs, "limit")
    if raw is None or raw <= 0:
        return DEFAULT_LIMIT
    return min(raw, MAX_LIMIT)


DEFAULT_DATASET = "A"


def top_n_of(qs: dict[str, list[str]]) -> int:
    """每桶保留的分组数。

    语义必须与契约一致：**缺省 = DEFAULT_TOP_N；显式 limit=0 = 不截断（返回全部分组）**。
    这里如果不能区分"没传"和"传了 0"，调用方（facets 要算「其余 N」）就拿不到完整分组，
    分组之和会小于整窗行数 —— 页面上的「命中数」与「分类统计」会互相矛盾。
    """
    raw = q_int(qs, "limit")
    if raw is None:
        return DEFAULT_TOP_N
    if raw == 0:
        return 0  # 0 = 不截断；aggregate_rows 里 `if top_n > 0` 才会截断
    return min(raw, MAX_TOP_N)


def group_fields_of(qs: dict[str, list[str]]) -> list[str]:
    out: list[str] = []
    for raw in qs.get("group_by", []):
        for part in raw.split(","):
            name = part.strip()
            if not name:
                continue
            canonical = FILTER_FIELDS.get(name.lower())
            if canonical is None or canonical == "body":
                raise ApiError(
                    400,
                    "bad_request",
                    f"字段「{name}」不支持分组（可用：severity / service / host / pod / region / "
                    "http.status_code / http.method / http.route）",
                )
            out.append(canonical)
    return out


# 游标：对调用方不透明，内部是 base64url("{ts_ms}:{id}")。
def encode_cursor(ts_ms: int, rid: str) -> str:
    raw = f"{ts_ms}:{rid}".encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def decode_cursor(raw: str) -> tuple[int, str] | None:
    """空串 = 第一页；非空但坏掉是用户输入问题（400），不能静默当第一页。"""
    if not raw:
        return None
    padded = raw + "=" * (-len(raw) % 4)
    try:
        text = base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8")
    except (binascii.Error, UnicodeDecodeError, ValueError):
        raise ApiError(400, "bad_request", f"游标格式非法：{raw!r}（应原样回传上一页的 next_cursor）")
    ts_part, sep, rid = text.partition(":")
    if not sep or not rid:
        raise ApiError(400, "bad_request", f"游标格式非法：{raw!r}（应原样回传上一页的 next_cursor）")
    try:
        ts_ms = int(ts_part)
    except ValueError:
        raise ApiError(400, "bad_request", f"游标格式非法：{raw!r}（时间部分不是毫秒整数）")
    return ts_ms, rid


def duration_ms_of(from_ms: int, to_ms: int) -> int:
    """确定性 stats.duration_ms：mock 不该让"同一请求两次结果不同"。

    用窗口分钟数推导一个像真的数字，而不是真实耗时——真实耗时会让确定性断言（逐字节
    比对同一 URL 的响应）随机失败。
    """
    return 1 + (to_ms - from_ms) // MINUTE_MS // 6


# ---------------------------------------------------------------------------
# 查询实现
# ---------------------------------------------------------------------------


def minute_range(from_ms: int, to_ms: int) -> tuple[int, int]:
    """覆盖 [from_ms, to_ms) 的分钟闭区间；两端分钟再由 ts 边界裁掉溢出记录。"""
    return from_ms // MINUTE_MS, (to_ms - 1) // MINUTE_MS


def count_rows(ds: Dataset, seed: int, spec: FilterSpec, from_ms: int, to_ms: int) -> int:
    """整窗命中数（= rows.total，也是 aggregate 所有桶的合计）。"""
    from_min, to_min = minute_range(from_ms, to_ms)
    total = 0
    for minute in range(from_min, to_min + 1):
        for lite in iter_minute(ds, seed, minute):
            if lite.ts_ms < from_ms or lite.ts_ms >= to_ms:
                continue
            if allow(spec, ds, seed, lite):
                total += 1
    return total


def page_rows(
    ds: Dataset,
    seed: int,
    spec: FilterSpec,
    from_ms: int,
    to_ms: int,
    cursor: tuple[int, str] | None,
    limit: int,
    cursor_bug: bool,
) -> tuple[list[dict], str]:
    """取一页（ts 降序、同 ts id 降序）。比 limit 多取一条来判断"还有没有下一页"。"""
    if cursor_bug:
        # 坏分页第 1 步：游标当没收到（永远从第一页开始）。
        cursor = None
    from_min, to_min = minute_range(from_ms, to_ms)
    want = limit + 1
    page: list[Lite] = []
    for minute in range(to_min, from_min - 1, -1):
        hits = [
            lite
            for lite in iter_minute(ds, seed, minute)
            if from_ms <= lite.ts_ms < to_ms and allow(spec, ds, seed, lite)
        ]
        hits.sort(key=lambda r: (r.ts_ms, r.id), reverse=True)
        for lite in hits:
            if cursor is not None and not (lite.ts_ms, lite.id) < cursor:
                continue
            page.append(lite)
            if len(page) >= want:
                break
        if len(page) >= want:
            break

    next_cursor = ""
    if cursor_bug:
        # 坏分页第 2 步：永远非空的 next_cursor，且每页都一样 → 每页都是同一批行。
        # 前端/适配器必须靠「游标重复就停」或「按 id 去重」兜住，否则会无限翻页。
        page = page[:limit]
        if page:
            next_cursor = encode_cursor(page[-1].ts_ms, page[-1].id)
        return [record_of(ds, seed, lite) for lite in page], next_cursor

    if len(page) > limit:
        page = page[:limit]
        next_cursor = encode_cursor(page[-1].ts_ms, page[-1].id)
    return [record_of(ds, seed, lite) for lite in page], next_cursor


def aggregate_rows(
    ds: Dataset,
    seed: int,
    spec: FilterSpec,
    group_fields: list[str],
    step_ms: int,
    from_ms: int,
    to_ms: int,
    top_n: int,
) -> list[dict]:
    from_min, to_min = minute_range(from_ms, to_ms)
    step = step_ms if step_ms > 0 else 0
    buckets: dict[int, dict[tuple[str, ...], int]] = {}
    for minute in range(from_min, to_min + 1):
        for lite in iter_minute(ds, seed, minute):
            if lite.ts_ms < from_ms or lite.ts_ms >= to_ms:
                continue
            if not allow(spec, ds, seed, lite):
                continue
            bucket = lite.minute * MINUTE_MS // step * step if step else from_ms
            key = tuple(group_value(lite, name) for name in group_fields)
            counts = buckets.setdefault(bucket, {})
            counts[key] = counts.get(key, 0) + 1

    rows: list[dict] = []
    for bucket in sorted(buckets):
        counts = buckets[bucket]
        # 每桶 TopN：count 降序，同 count 按分组键升序（结果与插入顺序无关）。
        ranked = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))
        if top_n > 0:
            ranked = ranked[:top_n]
        for key, count in ranked:
            rows.append(
                {
                    "bucket_ms": bucket,
                    "group": {name: value for name, value in zip(group_fields, key)},
                    "count": count,
                }
            )
    return rows


def context_rows(
    rid: str, before: int, after: int
) -> tuple[list[dict], None]:
    """锚点前后各 N 条（同一服务、按时间升序，含锚点）。

    id 自描述（数据集/seed/分钟/pod 序号/序号），所以反查不需要猜测时间窗；
    请求里的 dataset/seed 参数对它无效——id 里已经带着真实来源。
    """
    parts = rid.split("-")
    if len(parts) != 5:
        raise ApiError(400, "bad_request", f"日志 id 格式非法：{rid!r}")
    tag, seed_raw, minute_raw, pidx_raw, k_raw = parts
    ds = DATASETS.get(tag)
    if ds is None:
        raise ApiError(400, "bad_request", f"日志 id 里的数据集不支持：{tag!r}（可用 A / B）")
    try:
        seed, minute, pidx, k = int(seed_raw), int(minute_raw), int(pidx_raw), int(k_raw)
    except ValueError:
        raise ApiError(400, "bad_request", f"日志 id 格式非法：{rid!r}")

    anchor = next(
        (lite for lite in iter_minute(ds, seed, minute) if lite.pidx == pidx and lite.k == k),
        None,
    )
    if anchor is None:
        return [], None  # id 合法但记录不存在：如实回答"没有邻居"，不当成错误

    # 先取一个够宽的窗口，再按需要向两侧扩大，直到邻居条数够（上限 12h）。
    span = 5
    while True:
        lites = [
            lite
            for m in range(anchor.minute - span, anchor.minute + span + 1)
            for lite in iter_minute(ds, seed, m)
            if lite.service == anchor.service
        ]
        lites.sort(key=lambda r: (r.ts_ms, r.id))
        idx = next(i for i, lite in enumerate(lites) if lite.id == anchor.id)
        if (idx >= before and len(lites) - 1 - idx >= after) or span >= 720:
            break
        span *= 2

    lo = max(0, idx - before)
    hi = min(len(lites), idx + after + 1)
    return [record_of(ds, seed, lite) for lite in lites[lo:hi]], None


def fields_payload() -> dict:
    return {
        "fields": [
            {"name": "timestamp", "type": "number"},
            {"name": "body", "type": "string"},
            {"name": "severity", "type": "string"},
            {"name": "severity_number", "type": "number"},
            {"name": "service", "type": "string"},
            {"name": "host", "type": "string"},
            {"name": "pod", "type": "string"},
            {"name": "region", "type": "string"},
            {"name": "http.status_code", "type": "number"},
            {"name": "http.method", "type": "string"},
            {"name": "http.route", "type": "string"},
            {"name": "trace_id", "type": "string"},
            {"name": "span_id", "type": "string"},
        ]
    }


# ---------------------------------------------------------------------------
# HTTP 层
# ---------------------------------------------------------------------------


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "obs-log-mock/" + VERSION

    # ---- 基础设施 ----
    def log_message(self, fmt: str, *args) -> None:
        if getattr(self.server, "verbose", False):
            sys.stderr.write("[%s] %s\n" % (self.log_date_time_string(), fmt % args))

    def do_GET(self) -> None:  # noqa: N802（http.server 的约定命名）
        try:
            status, body, headers = self.dispatch()
        except ApiError as err:
            status, body, headers = err.status, err.payload(), {}
            if err.retry_after_ms is not None:
                headers["Retry-After"] = str(max(1, err.retry_after_ms // 1000))
        except Exception as err:  # 兜底：mock 也不该把调用方挂死
            status, body, headers = 500, {"error": {"code": "internal", "message": str(err)}}, {}
        self.send_json(status, body, headers)

    def send_json(self, status: int, payload: dict, headers: dict[str, str]) -> None:
        raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        for name, value in headers.items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(raw)

    # ---- 路由 ----
    def dispatch(self) -> tuple[int, dict, dict[str, str]]:
        url = urlparse(self.path)
        path = url.path.rstrip("/") or "/"
        qs = parse_qs(url.query, keep_blank_values=True)

        if path == "/health":
            # 探针不受 fail/delay/鉴权影响：它回答的是"进程还活着吗"。
            return 200, {"ok": True, "version": VERSION}, {}

        token = os.environ.get("MOCK_LOG_TOKEN", "")
        if token and self.headers.get("Authorization", "") != f"Bearer {token}":
            raise ApiError(401, "unauthorized", "缺少或错误的 Bearer token（MOCK_LOG_TOKEN 已启用）")

        # 数据集优先级：查询参数 > 请求头 > 启动时的默认值（MOCK_LOG_DATASET / --dataset > A）。
        # 启动默认值让「两个 mock 实例 = 两套数据」成立，从而能验收"只改地址"。
        dataset = (
            qs.get("dataset", [None])[-1]
            or self.headers.get("X-Mock-Dataset")
            or DEFAULT_DATASET
            or "A"
        ).upper()
        ds = DATASETS.get(dataset)
        if ds is None:
            raise ApiError(400, "bad_request", f"未知数据集 {dataset!r}（可用 A / B）")
        seed = q_int(qs, "seed", 0) or 0
        cursor_bug = (qs.get("cursor_bug", [""])[-1] or "").lower() in ("1", "true", "yes")
        headers = {"X-Mock-Dataset": ds.tag, "X-Mock-Seed": str(seed)}

        delay_ms = min(max(q_int(qs, "delay", 0) or 0, 0), MAX_DELAY_MS)
        if delay_ms:
            time.sleep(delay_ms / 1000)

        fail = q_int(qs, "fail")
        if fail:
            raise self.injected_error(fail)

        if path == "/v1/logs":
            return 200, self.handle_rows(ds, seed, qs, cursor_bug), headers
        if path == "/v1/logs/aggregate":
            return 200, self.handle_aggregate(ds, seed, qs), headers
        if path == "/v1/logs/fields":
            return 200, fields_payload(), headers
        if path.startswith("/v1/logs/") and path.endswith("/context"):
            rid = path[len("/v1/logs/") : -len("/context")]
            return 200, self.handle_context(rid, qs), headers
        raise ApiError(404, "not_found", f"没有这个端点：{path}")

    @staticmethod
    def injected_error(fail: int) -> ApiError:
        if fail == 401:
            return ApiError(401, "unauthorized", "错误注入：fail=401")
        if fail == 429:
            return ApiError(429, "rate_limited", "错误注入：fail=429", retry_after_ms=250)
        if fail == 500:
            return ApiError(500, "internal", "错误注入：fail=500")
        if fail == 503:
            return ApiError(503, "unavailable", "错误注入：fail=503")
        raise ApiError(400, "bad_request", f"fail 只支持 401 / 429 / 500 / 503（当前 {fail}）")

    # ---- 端点 ----
    @staticmethod
    def handle_rows(ds: Dataset, seed: int, qs: dict[str, list[str]], cursor_bug: bool) -> dict:
        from_ms, to_ms = window_of(qs)
        spec = parse_filter(qs.get("filter", [""])[-1])
        raw_cursor = qs.get("cursor", [""])[-1]
        cursor = decode_cursor(raw_cursor)
        limit = limit_of(qs)
        rows, next_cursor = page_rows(ds, seed, spec, from_ms, to_ms, cursor, limit, cursor_bug)
        return {
            "rows": rows,
            "next_cursor": next_cursor,
            "total": count_rows(ds, seed, spec, from_ms, to_ms),
            "stats": {"duration_ms": duration_ms_of(from_ms, to_ms)},
        }

    @staticmethod
    def handle_aggregate(ds: Dataset, seed: int, qs: dict[str, list[str]]) -> dict:
        from_ms, to_ms = window_of(qs)
        spec = parse_filter(qs.get("filter", [""])[-1])
        group_fields = group_fields_of(qs)
        step_ms = q_int(qs, "step_ms", 0) or 0
        if step_ms < 0:
            raise ApiError(400, "bad_request", "step_ms 不能为负")
        rows = aggregate_rows(
            ds, seed, spec, group_fields, step_ms, from_ms, to_ms, top_n_of(qs)
        )
        return {"rows": rows, "stats": {"duration_ms": duration_ms_of(from_ms, to_ms)}}

    @staticmethod
    def handle_context(rid: str, qs: dict[str, list[str]]) -> dict:
        before = min(max(q_int(qs, "before", DEFAULT_CONTEXT) or 0, 0), MAX_CONTEXT)
        after = min(max(q_int(qs, "after", DEFAULT_CONTEXT) or 0, 0), MAX_CONTEXT)
        rows, _ = context_rows(rid, before, after)
        return {"rows": rows}


def main() -> int:
    parser = argparse.ArgumentParser(description="obs-v1 日志接口参考实现（mock）")
    parser.add_argument("--port", type=int, default=int(os.environ.get("MOCK_LOG_PORT", DEFAULT_PORT)))
    parser.add_argument("--host", default=os.environ.get("MOCK_LOG_HOST", DEFAULT_HOST))
    parser.add_argument("--dataset", default=os.environ.get("MOCK_LOG_DATASET", "A"),
                        help="默认数据集（A/B）；查询参数 ?dataset= 仍可覆盖")
    parser.add_argument("--verbose", action="store_true", help="打印每个请求")
    args = parser.parse_args()

    global DEFAULT_DATASET
    DEFAULT_DATASET = args.dataset.upper()
    if DEFAULT_DATASET not in DATASETS:
        print(f"未知数据集 {DEFAULT_DATASET!r}（可用 A / B）", flush=True)
        return 2

    srv = FastHTTPServer((args.host, args.port), Handler)
    srv.daemon_threads = True
    srv.verbose = args.verbose
    token_state = "已启用 Bearer 鉴权" if os.environ.get("MOCK_LOG_TOKEN") else "未设 MOCK_LOG_TOKEN（不鉴权）"
    print(f"obs-v1 log mock on http://{args.host}:{args.port}  dataset={DEFAULT_DATASET}  {token_state}", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
