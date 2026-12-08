#!/usr/bin/env python3
"""Prometheus 协议参考实现（mock，默认 :19090）。

为什么要有它：公司的指标系统就是 Prometheus 协议，所以「上线只改地址」这一步在指标侧
是天然的——本文件只需要把**我们页面用到的指标族**造齐，开发/演示/测试就有数据可查。
上生产时把 OBS_PROM_URL 指向真实 Prometheus 即可，本文件不参与。

设计要点（都是为了「数字可手算」）：
- 计数器（`_total`/`_seconds_total`/`_bytes_total`）返回 `base + slope*ts`，
  因此 `rate(...)` 是常数，页面上的百分比不会随机跳；
- 仪表（`_bytes`/`up`/`_count`）返回与标签有关的常数；
- 值只依赖 (指标名, 标签, 时间戳)，不依赖请求顺序 —— 同一 URL 任何时刻结果一致；
- 未知指标退化成 2 条 `job="prom-mock"` 序列，保证任何表达式都有数据（不返回空图）。

端点（GET/POST 均可，与 Prometheus 一致）：
    /api/v1/query            instant（vector）
    /api/v1/query_range      range（matrix）
    /api/v1/label/__name__/values
    /api/v1/metadata
    /api/v1/labels  |  /api/v1/label/<name>/values
    /api/v1/series
    /-/ready  /-/healthy

测试开关：?delay=3000（延迟） / ?fail=500|429（错误注入） / /__requests 回放收到的查询

用法：python3 scripts/mock/prom.py --port 19090
"""

from __future__ import annotations

import argparse
import json
import os
import re
import threading
import time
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


DEFAULT_PORT = 19090
DEFAULT_HOST = "127.0.0.1"

METRIC_RE = re.compile(r"[a-zA-Z_:][a-zA-Z0-9_:]*")


def fnv(s: str) -> int:
    h = 2166136261
    for ch in s.encode():
        h ^= ch
        h = (h * 16777619) & 0xFFFFFFFF
    return h


def label_key(labels: dict[str, str]) -> str:
    return ",".join(f"{k}={labels[k]}" for k in sorted(labels))


# ---------------------------------------------------------------------------
# 指标体系：每个族给出 (类型, 帮助, 单位, 标签组合生成器, 取值函数)
# ---------------------------------------------------------------------------
HOSTS = ["node-1", "node-2", "node-3", "node-4"]
REGIONS = {"node-1": "cn-north-1", "node-2": "cn-north-1", "node-3": "cn-east-2", "node-4": "cn-east-2"}
PODS = [
    ("api-gateway", "api-gateway-6d9f8c-2xk4p"),
    ("api-gateway", "api-gateway-6d9f8c-7tq9m"),
    ("checkout-service", "checkout-5b7d9-8fh2n"),
    ("payment-service", "payment-7c4e2-3jd8s"),
    ("inventory-service", "inventory-2a8f5-6nq7w"),
]


def _host_series(labels_extra: dict[str, str]) -> list[dict[str, str]]:
    return [{"instance": h, "job": "node", "region": REGIONS[h], **labels_extra} for h in HOSTS]


def _counter(base: float, slope: float):
    """计数器：base + slope * ts（秒）。rate() 因此恒为 slope，百分比稳定。"""

    def value(labels: dict[str, str], ts: float) -> float:
        jitter = (fnv(label_key(labels)) % 17) / 1000.0
        return base + (slope + jitter) * ts

    return value


def _gauge(base: float, span: float):
    def value(labels: dict[str, str], ts: float) -> float:
        # span=0 表示常数（如 up=1、total），不要做取模抖动
        if span <= 0:
            return base
        return base + (fnv(label_key(labels)) % int(span))

    return value


def _ratio_gauge(total: float, used_ratio: float):
    """总量固定的情况：available = total * (1 - ratio)。"""

    def value(labels: dict[str, str], ts: float) -> float:
        ratio = used_ratio + (fnv(label_key(labels)) % 20) / 100.0  # 0.20..0.40 的抖动
        return total * max(0.05, 1 - ratio)

    return value


FAMILIES: dict[str, dict] = {
    # ---------------- 主机 ----------------
    "up": {"type": "gauge", "help": "Target is up", "unit": "", "series": lambda: _host_series({}), "value": _gauge(1, 0)},
    "node_uname_info": {
        "type": "gauge", "help": "node exporter uname", "unit": "",
        "series": lambda: [{**_host_series({})[i], "nodename": HOSTS[i], "sysname": "Linux"} for i in range(len(HOSTS))],
        "value": _gauge(1, 0),
    },
    "node_cpu_seconds_total": {
        "type": "counter", "help": "CPU seconds", "unit": "s",
        "series": lambda: [dict(s, mode="idle", cpu="0") for s in _host_series({})],
        # 斜率 0.68 → CPU 使用率约 32%
        "value": _counter(120.0, 0.68),
    },
    "node_memory_MemTotal_bytes": {
        "type": "gauge", "help": "Total memory", "unit": "bytes",
        "series": lambda: _host_series({}), "value": _gauge(16 * 1024**3, 0),
    },
    "node_memory_MemAvailable_bytes": {
        "type": "gauge", "help": "Available memory", "unit": "bytes",
        "series": lambda: _host_series({}), "value": _ratio_gauge(16 * 1024**3, 0.42),
    },
    "node_filesystem_size_bytes": {
        "type": "gauge", "help": "Filesystem size", "unit": "bytes",
        "series": lambda: [dict(s, mountpoint="/", fstype="ext4") for s in _host_series({})],
        "value": _gauge(500 * 1024**3, 0),
    },
    "node_filesystem_avail_bytes": {
        "type": "gauge", "help": "Filesystem available", "unit": "bytes",
        "series": lambda: [dict(s, mountpoint="/", fstype="ext4") for s in _host_series({})],
        "value": _ratio_gauge(500 * 1024**3, 0.55),
    },
    "node_network_receive_bytes_total": {
        "type": "counter", "help": "Network receive", "unit": "bytes",
        "series": lambda: [dict(s, device="eth0") for s in _host_series({})],
        "value": _counter(1e6, 240_000.0),  # ≈240 KB/s
    },
    "node_network_transmit_bytes_total": {
        "type": "counter", "help": "Network transmit", "unit": "bytes",
        "series": lambda: [dict(s, device="eth0") for s in _host_series({})],
        "value": _counter(1e6, 180_000.0),
    },
    # ---------------- 容器 ----------------
    "kube_pod_container_info": {
        "type": "gauge", "help": "Pod container info", "unit": "",
        "series": lambda: [
            {"namespace": "prod", "pod": pod, "container": svc, "node": HOSTS[i % len(HOSTS)]}
            for i, (svc, pod) in enumerate(PODS)
        ],
        "value": _gauge(1, 0),
    },
    "kube_pod_info": {
        "type": "gauge", "help": "Pod -> node", "unit": "",
        "series": lambda: [
            {"namespace": "prod", "pod": pod, "node": HOSTS[i % len(HOSTS)]}
            for i, (_svc, pod) in enumerate(PODS)
        ],
        "value": _gauge(1, 0),
    },
    "container_cpu_usage_seconds_total": {
        "type": "counter", "help": "Container CPU seconds", "unit": "s",
        "series": lambda: [
            {"namespace": "prod", "pod": pod, "container": svc, "node": HOSTS[i % len(HOSTS)]}
            for i, (svc, pod) in enumerate(PODS)
        ],
        "value": _counter(10.0, 0.12),  # ≈0.12 核/容器
    },
    "container_memory_working_set_bytes": {
        "type": "gauge", "help": "Container working set", "unit": "bytes",
        "series": lambda: [
            {"namespace": "prod", "pod": pod, "container": svc, "node": HOSTS[i % len(HOSTS)]}
            for i, (svc, pod) in enumerate(PODS)
        ],
        "value": _gauge(180 * 1024**2, 160 * 1024**2),
    },
    "kube_pod_container_status_restarts_total": {
        "type": "counter", "help": "Container restarts", "unit": "",
        "series": lambda: [
            {"namespace": "prod", "pod": pod, "container": svc}
            for svc, pod in PODS
        ],
        "value": _gauge(0, 3),
    },
    "container_last_seen": {
        "type": "gauge", "help": "Container last seen", "unit": "s",
        "series": lambda: [
            {"namespace": "prod", "pod": pod, "container": svc}
            for svc, pod in PODS
        ],
        "value": lambda labels, ts: ts - 2,  # 永远“2 秒前还活着”
    },
    # ---------------- 数据库 / 中间件 ----------------
    "pg_up": {"type": "gauge", "help": "Postgres up", "unit": "", "series": lambda: [{"instance": "pg-1", "job": "postgres"}], "value": _gauge(1, 0)},
    "pg_stat_activity_count": {"type": "gauge", "help": "Postgres connections", "unit": "", "series": lambda: [{"instance": "pg-1"}], "value": _gauge(18, 12)},
    "mysql_up": {"type": "gauge", "help": "MySQL up", "unit": "", "series": lambda: [{"instance": "mysql-1", "job": "mysql"}], "value": _gauge(1, 0)},
    "mysql_global_status_threads_connected": {"type": "gauge", "help": "MySQL conns", "unit": "", "series": lambda: [{"instance": "mysql-1"}], "value": _gauge(22, 15)},
    "mysql_global_status_questions": {"type": "counter", "help": "MySQL queries", "unit": "", "series": lambda: [{"instance": "mysql-1"}], "value": _counter(1e5, 420.0)},
    "redis_up": {"type": "gauge", "help": "Redis up", "unit": "", "series": lambda: [{"instance": "redis-1", "job": "redis"}], "value": _gauge(1, 0)},
    "redis_commands_processed_total": {"type": "counter", "help": "Redis ops", "unit": "", "series": lambda: [{"instance": "redis-1"}], "value": _counter(1e6, 1800.0)},
    "kafka_brokers": {"type": "gauge", "help": "Kafka brokers", "unit": "", "series": lambda: [{"cluster": "main"}], "value": _gauge(3, 0)},
    "kafka_consumer_lag": {"type": "gauge", "help": "Kafka lag", "unit": "msg", "series": lambda: [{"group": "billing", "topic": "orders"}], "value": _gauge(120, 800)},
    # ---------------- HTTP / LLM ----------------
    "http_requests_total": {
        "type": "counter", "help": "HTTP requests", "unit": "",
        "series": lambda: [{"service": svc, "status": st} for svc in ("api-gateway", "checkout-service") for st in ("200", "500")],
        "value": _counter(1e4, 60.0),
    },
    "http_request_duration_seconds_bucket": {
        "type": "histogram", "help": "HTTP latency", "unit": "s",
        "series": lambda: [{"service": "api-gateway", "le": le} for le in ("0.05", "0.1", "0.5", "1", "+Inf")],
        "value": _counter(100.0, 3.0),
    },
    "gen_ai_client_token_usage_total": {
        "type": "counter", "help": "LLM tokens", "unit": "token",
        "series": lambda: [{"model": m} for m in ("qwen-max", "claude-3-5-sonnet")],
        "value": _counter(5e4, 120.0),
    },
    "process_cpu_seconds_total": {
        "type": "counter", "help": "Process CPU", "unit": "s",
        "series": lambda: [{"job": "obs"}], "value": _counter(10.0, 0.05),
    },
}


# 计数器每秒增量：rate(m[5m]) 直接用这个值，保证「百分比」类表达式算出来是合理数字。
SLOPES = {
    "node_cpu_seconds_total": 0.68,          # → CPU 使用率 32%
    "node_network_receive_bytes_total": 240_000.0,
    "node_network_transmit_bytes_total": 180_000.0,
    "container_cpu_usage_seconds_total": 0.12,
    "mysql_global_status_questions": 420.0,
    "redis_commands_processed_total": 1800.0,
    "http_requests_total": 60.0,
    "http_request_duration_seconds_bucket": 3.0,
    "gen_ai_client_token_usage_total": 120.0,
    "process_cpu_seconds_total": 0.05,
}


def series_for(metric: str) -> list[dict[str, str]]:
    fam = FAMILIES.get(metric)
    if fam:
        return fam["series"]()
    # 未知指标：给两条序列，保证任何表达式都能画出图（不返回空图骗人）。
    return [{"job": "prom-mock", "instance": "mock-1"}, {"job": "prom-mock", "instance": "mock-2"}]


RATE_RE = re.compile(r"rate\(\s*([a-zA-Z_:][a-zA-Z0-9_:]*)\{?[^)]*?\)")


def _metric_value(metric: str, labels: dict[str, str], ts: float) -> float:
    fam = FAMILIES.get(metric)
    if fam:
        return float(fam["value"](labels, ts))
    return float(20 + (fnv(metric + label_key(labels)) % 80))


def eval_expr(expr: str, metric: str, labels: dict[str, str], ts: float) -> float:
    """对 infra 页面用到的少数 PromQL 形态求值。

    真实 Prometheus 会做这些运算，mock 不做的话回去的就是原始计数器
    （例如 CPU 列显示 1243307634.7%），页面上的数字就是假的。这里只覆盖
    我们后端实际写死的四种形态：
      100 * (1 - rate(M))             → 100*(1-slope)
      100 * (1 - A / B)               → 100*(1-vA/vB)
      rate(M) / max by() / sum by()   → slope
      其它                             → 原始值
    """
    body = expr

    # 100 * (1 - A / B)
    # 允许指标名后带标签过滤：100*(1 - node_memory_MemAvailable_bytes{...} / node_memory_MemTotal_bytes{...})
    m = re.search(
        r"100\s*\*\s*\(\s*1\s*-\s*([a-zA-Z_:][\w:]*)\s*(?:\{[^}]*\})?\s*/\s*([a-zA-Z_:][\w:]*)\s*(?:\{[^}]*\})?\s*\)",
        body,
    )
    if m:
        a = _metric_value(m.group(1), labels, ts)
        b = _metric_value(m.group(2), labels, ts)
        return 100.0 * (1.0 - (a / b if b else 0.0))

    # 100 * (1 - rate(...))
    m = re.search(r"100\s*\*\s*\(\s*1\s*-\s*.*?rate\(\s*([a-zA-Z_:][\w:]*)", body)
    if m:
        return 100.0 * (1.0 - SLOPES.get(m.group(1), 0.5))

    # 100 * (1 - M)（无 rate 的百分比）
    m = re.search(r"100\s*\*\s*\(\s*1\s*-\s*([a-zA-Z_:][\w:]*)", body)
    if m:
        return 100.0 * (1.0 - _metric_value(m.group(1), labels, ts) / 100.0)

    # rate(M[...])
    m = RATE_RE.search(body)
    if m:
        return SLOPES.get(m.group(1), 0.0)

    return _metric_value(metric, labels, ts)


def value_for(metric: str, labels: dict[str, str], ts: float) -> float:
    fam = FAMILIES.get(metric)
    if fam:
        return float(fam["value"](labels, ts))
    return float(20 + (fnv(metric + label_key(labels)) % 80))


def metrics_in_expr(expr: str) -> list[str]:
    """从 PromQL 里挑出已知/未知的指标名（忽略函数名与关键字）。"""
    skip = {"rate", "sum", "avg", "max", "min", "count", "by", "without", "irate", "increase", "histogram_quantile", "le", "and", "or", "unless", "on", "group_left", "group_right"}
    out = []
    for name in METRIC_RE.findall(expr):
        if name in skip:
            continue
        if name in FAMILIES:
            out.append(name)
    if not out:
        # 未知表达式：取第一个看起来像指标名的 token
        cand = [n for n in METRIC_RE.findall(expr) if n not in skip]
        out = cand[:1]
    return out


def parse_window(qs: dict[str, list[str]]) -> tuple[float, float, float]:
    now = time.time()
    if "start" in qs and "end" in qs:
        start = float(qs["start"][-1])
        end = float(qs["end"][-1])
        step = qs.get("step", ["60"])[-1]
        step = float(step[:-1]) if step.endswith("s") else float(step)
    else:
        start = end = float(qs.get("time", [now])[-1])
        step = 60.0
    if end - start > 90 * 86400:
        raise ApiError(400, "bad_data", "时间窗过大（上限 90 天）")
    return start, end, max(step, 1.0)


class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str):
        self.status = status
        self.code = code
        self.message = message


REQUESTS: list[dict] = []
LOCK = threading.Lock()


class Handler(BaseHTTPRequestHandler):
    verbose = False

    def log_message(self, fmt, *args):  # noqa: A003 - 与基类签名一致
        if self.verbose:
            print("[prom]", fmt % args, flush=True)

    # ---- 基础 ----
    def _qs(self) -> dict[str, list[str]]:
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query)
        if self.command == "POST":
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length).decode() if length else ""
            for k, v in parse_qs(body).items():
                qs.setdefault(k, []).extend(v)
        return qs

    def _inject(self, qs: dict[str, list[str]]):
        fail = qs.get("fail", [None])[-1]
        if fail:
            raise ApiError(int(fail), "injected", f"注入错误 {fail}")
        delay = qs.get("delay", [None])[-1]
        if delay:
            time.sleep(min(int(delay), 30000) / 1000.0)

    def _send(self, code: int, payload: dict):
        data = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _ok(self, data: dict):
        self._send(200, {"status": "success", "data": data})

    def _err(self, err: ApiError):
        self._send(err.status, {"status": "error", "errorType": err.code, "error": err.message})

    # ---- 路由 ----
    def do_GET(self):  # noqa: N802
        self._handle()

    def do_POST(self):  # noqa: N802
        self._handle()

    def _handle(self):
        path = urlparse(self.path).path
        qs = self._qs()
        with LOCK:
            REQUESTS.append({"path": path, "query": qs.get("query", [""])[-1][:300], "at": int(time.time())})
            del REQUESTS[:-200]
        try:
            self._inject(qs)
            if path in ("/-/ready", "/-/healthy"):
                return self._send(200, {"status": "ready"})
            if path == "/__requests":
                return self._send(200, {"requests": REQUESTS[-50:]})
            if path == "/api/v1/label/__name__/values":
                return self._ok(sorted(FAMILIES))
            if path == "/api/v1/metadata":
                meta = {
                    name: [{"type": fam["type"], "help": fam["help"], "unit": fam["unit"]}]
                    for name, fam in FAMILIES.items()
                }
                return self._ok(meta)
            if path == "/api/v1/labels":
                names = set()
                for series in (s for fam in FAMILIES.values() for s in fam["series"]()):
                    names.update(series)
                return self._ok(sorted(names | {"__name__"}))
            if path.startswith("/api/v1/label/") and path.endswith("/values"):
                label = path[len("/api/v1/label/"):-len("/values")]
                values = set()
                for fam in FAMILIES.values():
                    for series in fam["series"]():
                        if label in series:
                            values.add(series[label])
                return self._ok(sorted(values))
            if path == "/api/v1/series":
                metric = _metric_from_match(qs.get("match[]", [""])[-1])
                return self._ok([{"__name__": metric, **s} for s in series_for(metric)])
            if path == "/api/v1/query":
                return self._ok({"resultType": "vector", "result": self._instant(qs)})
            if path == "/api/v1/query_range":
                return self._ok({"resultType": "matrix", "result": self._range(qs)})
            raise ApiError(404, "not_found", f"未知路径 {path}")
        except ApiError as err:
            self._err(err)

    def _instant(self, qs: dict[str, list[str]]) -> list[dict]:
        expr = qs.get("query", [""])[-1]
        ts = float(qs.get("time", [time.time()])[-1])
        out = []
        for metric in metrics_in_expr(expr):
            for labels in series_for(metric):
                out.append({"metric": {"__name__": metric, **labels}, "value": [ts, _fmt(eval_expr(expr, metric, labels, ts))]})
        return out

    def _range(self, qs: dict[str, list[str]]) -> list[dict]:
        expr = qs.get("query", [""])[-1]
        start, end, step = parse_window(qs)
        out = []
        for metric in metrics_in_expr(expr):
            for labels in series_for(metric):
                values = []
                ts = start
                while ts <= end:
                    values.append([ts, _fmt(eval_expr(expr, metric, labels, ts))])
                    ts += step
                out.append({"metric": {"__name__": metric, **labels}, "values": values})
        return out


def _fmt(v: float) -> str:
    return f"{v:.6f}"


def _metric_from_match(expr: str) -> str:
    m = re.search(r'__name__="([^"]+)"', expr)
    if m:
        return m.group(1)
    found = metrics_in_expr(expr)
    return found[0] if found else "up"


def main() -> int:
    parser = argparse.ArgumentParser(description="Prometheus 协议参考实现（mock）")
    parser.add_argument("--port", type=int, default=int(os.environ.get("MOCK_PROM_PORT", DEFAULT_PORT)))
    parser.add_argument("--host", default=os.environ.get("MOCK_PROM_HOST", DEFAULT_HOST))
    parser.add_argument("--verbose", action="store_true")
    args = parser.parse_args()
    Handler.verbose = args.verbose
    srv = FastHTTPServer((args.host, args.port), Handler)
    srv.daemon_threads = True
    print(
        f"prom mock on http://{args.host}:{args.port}  metrics={len(FAMILIES)}  "
        f"（OBS_PROM_URL=http://{args.host}:{args.port}）",
        flush=True,
    )
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
