#!/usr/bin/env python3
"""确定性 Prometheus 模拟（供 ui-metrics.mjs 使用，端口 19099）。

为什么要它：指标页的断言必须「能手算或与接口对照」，而真 Prometheus 的返回值随
时间漂移。这里只做 Prometheus HTTP API 的形状，值用**固定公式**，任何时刻重放同一
个请求都得到同一组点：

    value(i) = 100 + (label_hash % 13) + i * 7

- `i` 是点序号（0 起）；`label_hash` 是序列标签集（按 key 排序的 `k=v,k=v` 字符串）
  的 31 进制滚动哈希对 1000003 取模。同样的标签 → 同样的基线，不同的序列 → 不同基线。
- 哈希只吃标签，不吃时间：同一 expr 在不同时间窗里基线不变，测试可以拿接口重算。

支持 GET（query string）与 POST（form body），两者可混用（Prometheus 客户端两种都发）：

    /api/v1/label/__name__/values   固定 8 个指标名
    /api/v1/metadata                这 8 个的 type/help/unit
    /api/v1/query_range             任意 expr → 2~3 条序列（matrix）
    /api/v1/query                   同一公式的 vector
    /api/v1/series                  固定标签集
    /api/v1/labels                  固定 label 名
    /api/v1/label/<name>/values     固定 label 取值
    /-/ready                        数据源页「测试连接」探针
    GET/DELETE /__requests          已收到的查询记录（测试用来核对实际下发的 PromQL）

非法表达式（括号不配对、空 expr、以运算符结尾）返回 HTTP 400 + status=error，
让 /api/v1/query 的 400 透传链路被测到。

用法：python3 scripts/test/mock-prom.py [port]   （默认 19099，也可用 MOCK_PROM_PORT）
"""

import json
import os
import re
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

METRICS = [
    {"name": "http_requests_total", "type": "counter", "unit": "requests",
     "help": "Total HTTP requests processed, by service and status code."},
    {"name": "http_request_duration_seconds", "type": "histogram", "unit": "seconds",
     "help": "HTTP request latency in seconds."},
    {"name": "process_cpu_seconds_total", "type": "counter", "unit": "seconds",
     "help": "Total user and system CPU time spent in seconds."},
    {"name": "gen_ai_client_token_usage_total", "type": "counter", "unit": "tokens",
     "help": "Cumulative LLM token usage (OTel gen_ai semantic conventions)."},
    {"name": "pg_stat_activity_count", "type": "gauge", "unit": "connections",
     "help": "Number of PostgreSQL backend connections by state."},
    {"name": "redis_commands_processed_total", "type": "counter", "unit": "ops",
     "help": "Total number of commands processed by the Redis server."},
    {"name": "kafka_consumer_lag", "type": "gauge", "unit": "messages",
     "help": "Consumer group lag in messages per partition."},
    {"name": "up", "type": "gauge", "unit": "",
     "help": "1 if the target is reachable, 0 otherwise."},
]

LABEL_VALUES = {
    "__name__": [m["name"] for m in METRICS],
    "service": ["api-gateway", "checkout"],
    "model": ["qwen-max", "qwen-plus"],
    "pod": ["api-gateway-0", "api-gateway-1"],
    "host": ["node-a", "node-b"],
    "instance": ["127.0.0.1:19099"],
    "job": ["prom-mock"],
}

JOB = "prom-mock"

# 不管 expr 有没有 by()，都返回这 3 条序列；这样「序列数」有确定值可对账。
DEFAULT_SERIES = [
    {"service": "api-gateway", "job": JOB},
    {"service": "checkout", "job": JOB},
    {"model": "qwen-max", "job": JOB},
]

# 点数上限：UI 的 6h@5m 会是 73 个点，截到 60 让响应体小且稳定（重放同一请求仍相同）。
MAX_POINTS = 60

REQUESTS = []  # 已收到的查询：(path, method, params) 供 /__requests 核对
REQ_LOCK = threading.Lock()


def label_hash(labels):
    """标签集的确定性哈希：只吃标签，不吃时间。"""
    key = ",".join("%s=%s" % (k, labels[k]) for k in sorted(labels))
    h = 0
    for ch in key:
        h = (h * 31 + ord(ch)) % 1000003
    return h


def base_value(labels):
    return 100 + label_hash(labels) % 13


def value_at(labels, index):
    return float(base_value(labels) + index * 7)


def series_for(expr):
    """按 expr 的 by(...) 决定标签维度；没有 by() 就用默认三条。"""
    m = re.search(r"\bby\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)", expr)
    if m:
        name = m.group(1)
        values = LABEL_VALUES.get(name, ["a", "b"])
        return [{name: v, "job": JOB} for v in values[:2]]
    return [dict(s) for s in DEFAULT_SERIES]


def expr_error(expr):
    """最小语法检查：只拦「括号不配对 / 空表达式 / 以运算符结尾」这类明显错。

    真 Prometheus 用完整 PromQL 语法分析；测试要的是「非法表达式 → 400」这条链路，
    不追求解析器保真度。
    """
    if not expr.strip():
        return "query is empty"
    depth = 0
    quote = None
    for ch in expr:
        if quote:
            if ch == quote:
                quote = None
            continue
        if ch in "\"'":
            quote = ch
        elif ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
            if depth < 0:
                return "unexpected closing delimiter in expression"
    if depth != 0:
        return "unexpected end of input: missing closing delimiter"
    if expr.rstrip()[-1] in "+-*/%,(":
        return "expression ends with an operator"
    return None


def parse_form(handler):
    """GET → query string；POST → form body；两者合并（客户端两种写法都有）。"""
    parsed = urlparse(handler.path)
    params = {k: v[-1] for k, v in parse_qs(parsed.query, keep_blank_values=True).items()}
    length = int(handler.headers.get("Content-Length") or 0)
    if handler.command == "POST" and length > 0:
        raw = handler.rfile.read(length).decode("utf-8", "replace")
        ctype = (handler.headers.get("Content-Type") or "").split(";")[0].strip()
        if ctype == "application/x-www-form-urlencoded" or "=" in raw:
            body = {k: v[-1] for k, v in parse_qs(raw, keep_blank_values=True).items()}
            params.update(body)
    return parsed.path, params


def num(v, default):
    try:
        return float(v)
    except (TypeError, ValueError):
        return default


def matrix_response(expr, params):
    start = num(params.get("start"), None)
    end = num(params.get("end"), None)
    step = num(params.get("step"), 60.0)
    if step <= 0:
        step = 60.0
    if start is None or end is None or end < start:
        count = MAX_POINTS
        start = num(params.get("time"), time.time())
        end = start + step * (count - 1)
    count = int((end - start) / step) + 1
    count = max(1, min(count, MAX_POINTS))
    result = []
    for labels in series_for(expr):
        values = []
        for i in range(count):
            ts = start + i * step
            values.append([round(ts, 3), "%.6f" % value_at(labels, i)])
        result.append({"metric": labels, "values": values})
    return {"status": "success", "data": {"resultType": "matrix", "result": result}}


def vector_response(expr, params):
    ts = num(params.get("time"), time.time())
    result = []
    for labels in series_for(expr):
        result.append({"metric": labels, "value": [round(ts, 3), "%.6f" % value_at(labels, 0)]})
    return {"status": "success", "data": {"resultType": "vector", "result": result}}


def bad_data(msg):
    return {"status": "error", "errorType": "bad_data", "error": msg}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # 静默：测试日志只看自己的断言
        pass

    def send_json(self, code, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def send_text(self, code, text):
        body = text.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.route()

    def do_POST(self):
        self.route()

    def do_DELETE(self):
        path, _ = parse_form(self)
        if path == "/__requests":
            with REQ_LOCK:
                REQUESTS.clear()
            self.send_json(200, {"status": "success", "cleared": True})
            return
        self.send_json(404, bad_data("unknown path: " + path))

    def route(self):
        path, params = parse_form(self)
        expr = params.get("query", "")

        if path in ("/-/ready", "/-/healthy"):
            self.send_text(200, "Prometheus Server is Ready.\n")
            return

        if path == "/__requests":
            with REQ_LOCK:
                self.send_json(200, {"status": "success", "requests": list(REQUESTS)})
            return

        if path == "/api/v1/label/__name__/values":
            self.send_json(200, {"status": "success", "data": label_values("__name__")})
            return

        if path.startswith("/api/v1/label/") and path.endswith("/values"):
            name = path[len("/api/v1/label/"):-len("/values")]
            self.send_json(200, {"status": "success", "data": label_values(name)})
            return

        if path == "/api/v1/labels":
            self.send_json(200, {"status": "success", "data": sorted(LABEL_VALUES)})
            return

        if path == "/api/v1/series":
            data = []
            for m in METRICS:
                data.append({"__name__": m["name"], "job": JOB, "instance": LABEL_VALUES["instance"][0]})
            self.send_json(200, {"status": "success", "data": data})
            return

        if path == "/api/v1/metadata":
            data = {}
            for m in METRICS:
                data[m["name"]] = [{"type": m["type"], "help": m["help"], "unit": m["unit"]}]
            self.send_json(200, {"status": "success", "data": data})
            return

        if path in ("/api/v1/query_range", "/api/v1/query"):
            err = expr_error(expr)
            if err:
                self.record(path, params)
                self.send_json(400, bad_data(err))
                return
            self.record(path, params)
            payload = matrix_response(expr, params) if path == "/api/v1/query_range" else vector_response(expr, params)
            self.send_json(200, payload)
            return

        self.send_json(404, bad_data("unknown path: " + path))

    def record(self, path, params):
        with REQ_LOCK:
            REQUESTS.append({
                "path": path,
                "method": self.command,
                "query": params.get("query", ""),
                "start": params.get("start", ""),
                "end": params.get("end", ""),
                "step": params.get("step", ""),
                "at_ms": int(time.time() * 1000),
            })
            # 只留最近 200 条：测试只关心「最近一次下发了什么」。
            del REQUESTS[:-200]


def label_values(name):
    return LABEL_VALUES.get(name, [])


def main():
    port = 19099
    if len(sys.argv) > 1:
        port = int(sys.argv[1])
    elif os.environ.get("MOCK_PROM_PORT"):
        port = int(os.environ["MOCK_PROM_PORT"])
    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    srv.daemon_threads = True
    print("mock-prom listening on http://127.0.0.1:%d" % port, flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
