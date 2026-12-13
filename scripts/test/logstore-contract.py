#!/usr/bin/env python3
"""obs-v1 日志存储契约一致性测试（标准库，无第三方依赖）。

用法：
    python3 scripts/test/logstore-contract.py http://127.0.0.1:19080
    python3 scripts/test/logstore-contract.py http://127.0.0.1:19080 --token "$OBS_LOG_TOKEN"

对指定 base URL 执行 17 条断言（逐条见下方 check 调用 / docs/ops/logstore-contract.md）。
脚本会自动在最近 90 天里挑一个「至少 2 条、尽量 >100 条」的窗口来验证排序、分页与
聚合不变量，所以目标服务必须有日志样本；没有样本时样本断言会失败并提示先灌数据。

输出每条 `PASS`/`FAIL`，最后 `N/M passed`；有失败时退出码 1。
"""
from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

DAY_MS = 86_400_000
MAX_WINDOW_MS = 90 * DAY_MS
MAX_LIMIT = 1000
DEFAULT_LIMIT = 100
PAGE_SIZE = 100
# 窗口终点离「现在」留 5s，避免翻页期间新写入的行改变 total。
WINDOW_LAG_MS = 5_000
REQUEST_TIMEOUT_S = 30.0

RESULTS: list[tuple[str, bool]] = []


def check(name: str, ok: bool, detail: object = "") -> None:
    RESULTS.append((name, bool(ok)))
    print(("PASS  " if ok else "FAIL  ") + name + ("" if ok else "  · " + _short(detail)))


def _short(value: object, limit: int = 500) -> str:
    text = repr(value)
    return text if len(text) <= limit else text[:limit] + "…"


def _decode(raw: bytes) -> object:
    if not raw:
        return None
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return raw.decode("utf-8", "replace")


def is_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def is_str(value: object) -> bool:
    return isinstance(value, str)


def error_shape(body: object) -> bool:
    """统一 Error 对象：{"error":{"code":"...","message":"..."}}。"""
    if not isinstance(body, dict):
        return False
    err = body.get("error")
    return (
        isinstance(err, dict)
        and is_str(err.get("code"))
        and err["code"] != ""
        and is_str(err.get("message"))
        and err["message"] != ""
    )


def rows_of(body: object) -> list:
    if isinstance(body, dict) and isinstance(body.get("rows"), list):
        return body["rows"]
    return []


def total_of(body: object) -> int | None:
    if isinstance(body, dict) and is_int(body.get("total")):
        return body["total"]
    return None


def dsl_quote(value: str) -> str | None:
    """按 DSL 规则给取值加引号；两种引号都出现时无法表达，返回 None。"""
    if "'" not in value:
        return "'" + value + "'"
    if '"' not in value:
        return '"' + value + '"'
    return None


class Client:
    def __init__(self, base_url: str, token: str, timeout: float) -> None:
        self.base = base_url.rstrip("/")
        self.token = token
        self.timeout = timeout

    def get(self, path: str, params: dict | None = None, token: str | None = None) -> tuple[int, object]:
        url = self.base + path
        if params:
            url += "?" + urllib.parse.urlencode(params, doseq=True)
        headers = {"Accept": "application/json"}
        bearer = self.token if token is None else token
        if bearer:
            headers["Authorization"] = "Bearer " + bearer
        request = urllib.request.Request(url, headers=headers, method="GET")
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                return response.status, _decode(response.read())
        except urllib.error.HTTPError as exc:
            return exc.code, _decode(exc.read())
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            return 0, {"transport_error": str(exc)}


def _window_for(from_ms: int, to_ms: int, total: int) -> dict:
    return {"from_ms": from_ms, "to_ms": to_ms, "total": total}


def probe_window(client: Client, to_ms: int) -> tuple[dict | None, list[dict]]:
    """在最近 90 天里找一个可断言的窗口。

    优先「> PAGE_SIZE 条」（能验证多页翻页），其次「>= 2 条」（能验证排序），
    最后才接受 1 条。所有近期窗口都 > MAX_LIMIT 时，二分时间跨度找更窄的窗口。
    """
    probes: list[dict] = []
    found: dict[int, dict] = {}
    dense = False
    spans = (
        60_000,
        10 * 60_000,
        3_600_000,
        6 * 3_600_000,
        24 * 3_600_000,
        7 * DAY_MS,
        30 * DAY_MS,
        89 * DAY_MS,
    )
    for span in spans:
        status, body = client.get("/v1/logs", {"from_ms": to_ms - span, "to_ms": to_ms, "limit": 1})
        total = total_of(body)
        probes.append({"span_s": span // 1000, "status": status, "total": total})
        if status != 200 or total is None:
            continue
        if total > MAX_LIMIT:
            dense = True
            continue
        window = _window_for(to_ms - span, to_ms, total)
        # 1 = 可验证多页翻页；2 = 可验证排序；3 = 只有 1 条（不足以验证排序）。
        if total > PAGE_SIZE:
            found.setdefault(1, window)
        elif total >= 2:
            found.setdefault(2, window)
        elif total >= 1:
            found.setdefault(3, window)
    if found:
        return found[min(found)], probes
    if not dense:
        return None, probes

    # 所有窗口都 > 1000 条：二分出最窄的 1..1000 条窗口。
    lo, hi = 1, 60_000
    best: dict | None = None
    while lo <= hi:
        mid = (lo + hi) // 2
        status, body = client.get("/v1/logs", {"from_ms": to_ms - mid, "to_ms": to_ms, "limit": 1})
        total = total_of(body)
        probes.append({"span_ms": mid, "status": status, "total": total})
        if status != 200 or total is None:
            break
        if total == 0:
            lo = mid + 1
        elif total > MAX_LIMIT:
            hi = mid - 1
        else:
            best = _window_for(to_ms - mid, to_ms, total)
            hi = mid - 1
    return best, probes


def row_problem(row: object) -> str:
    if not isinstance(row, dict):
        return "行不是对象"
    if not (is_str(row.get("id")) and row["id"]):
        return "id 必须是非空字符串"
    if not (is_int(row.get("ts_ms")) and row["ts_ms"] > 0):
        return "ts_ms 必须是正整数（毫秒 epoch）"
    if not is_str(row.get("severity")):
        return "severity 必须是字符串"
    if not is_int(row.get("severity_number")):
        return "severity_number 必须是整数"
    if not is_str(row.get("body")):
        return "body 必须是字符串"
    for key in ("trace_id", "span_id"):
        if row.get(key) is not None and not is_str(row[key]):
            return f"{key} 必须是字符串"
    attributes = row.get("attributes")
    if not isinstance(attributes, dict):
        return "attributes 必须是对象"
    for key, value in attributes.items():
        if not is_str(key):
            return "attributes 的键必须是字符串"
        if not (is_str(value) or isinstance(value, bool) or (isinstance(value, (int, float)) and not isinstance(value, bool))):
            return "attributes 的值只能是 string / number / bool"
    resource = row.get("resource")
    if not isinstance(resource, dict):
        return "resource 必须是对象"
    if any(not is_str(key) or not is_str(value) for key, value in resource.items()):
        return "resource 的键和值必须是字符串"
    return ""


def aggregate_problem(row: object) -> str:
    if not isinstance(row, dict):
        return "行不是对象"
    if not is_int(row.get("bucket_ms")):
        return "bucket_ms 必须是整数"
    group = row.get("group")
    if not isinstance(group, dict):
        return "group 必须是对象"
    if any(not is_str(key) or not is_str(value) for key, value in group.items()):
        return "group 的键和值必须是字符串"
    if not (is_int(row.get("count")) and row["count"] >= 0):
        return "count 必须是非负整数"
    return ""


def data_assertions(client: Client, window: dict) -> list[tuple[str, bool, str]]:
    outcomes: list[tuple[str, bool, str]] = []

    def add(name: str, ok: bool, detail: object = "") -> None:
        outcomes.append((name, bool(ok), _short(detail)))

    base = {"from_ms": window["from_ms"], "to_ms": window["to_ms"]}
    expected_total = window["total"]

    # --- rows 响应结构 -------------------------------------------------------
    status, body = client.get("/v1/logs", dict(base))
    rows = rows_of(body)
    stats = body.get("stats") if isinstance(body, dict) else None
    envelope_ok = (
        status == 200
        and isinstance(body, dict)
        and isinstance(body.get("rows"), list)
        and is_int(body.get("total"))
        and body["total"] >= 0
        and is_str(body.get("next_cursor"))
        and isinstance(stats, dict)
        and is_int(stats.get("duration_ms"))
        and stats["duration_ms"] >= 0
    )
    add("GET /v1/logs 返回 rows / next_cursor / total / stats 结构", envelope_ok, (status, body))

    problems = [f"rows[{i}]: {problem}" for i, row in enumerate(rows) if (problem := row_problem(row))]
    add("rows 字段类型符合 obs-v1", bool(rows) and not problems, problems[:3] or "rows 为空")

    # --- limit 默认值 / 显式值 / 上限 ---------------------------------------
    status_default, body_default = client.get("/v1/logs", dict(base))
    status_seven, body_seven = client.get("/v1/logs", {**base, "limit": 7})
    status_1000, body_1000 = client.get("/v1/logs", {**base, "limit": 1000})
    status_5000, body_5000 = client.get("/v1/logs", {**base, "limit": 5000})
    limit_ok = (
        status_default == 200
        and len(rows_of(body_default)) == min(DEFAULT_LIMIT, expected_total)
        and status_seven == 200
        and len(rows_of(body_seven)) == min(7, expected_total)
        and status_1000 == 200
        and len(rows_of(body_1000)) <= MAX_LIMIT
        and (status_5000 == 400 or (status_5000 == 200 and len(rows_of(body_5000)) <= MAX_LIMIT))
    )
    add(
        "limit 默认 100 / 显式 limit 生效 / 不超过 1000",
        limit_ok,
        {
            "default": (status_default, len(rows_of(body_default))),
            "limit=7": (status_seven, len(rows_of(body_seven))),
            "limit=1000": (status_1000, len(rows_of(body_1000))),
            "limit=5000": (status_5000, len(rows_of(body_5000))),
            "total": expected_total,
        },
    )

    big_rows = rows_of(body_1000) if status_1000 == 200 else rows_of(body_default)

    # --- 排序 ts desc, id desc ----------------------------------------------
    pairs = list(zip(big_rows, big_rows[1:]))
    ts_bad = [
        (i, a.get("ts_ms"), b.get("ts_ms"))
        for i, (a, b) in enumerate(pairs)
        if not (is_int(a.get("ts_ms")) and is_int(b.get("ts_ms")) and a["ts_ms"] >= b["ts_ms"])
    ]
    ties = [(a, b) for a, b in pairs if a.get("ts_ms") == b.get("ts_ms")]
    id_bad = [
        (i, a.get("id"), b.get("id"))
        for i, (a, b) in enumerate(ties)
        if not (is_str(a.get("id")) and is_str(b.get("id")) and a["id"] >= b["id"])
    ]
    add(
        "排序 ts_ms desc, id desc",
        status_1000 == 200 and len(big_rows) >= 2 and not ts_bad and not id_bad,
        {"ts_violations": ts_bad[:3], "id_violations": id_bad[:3], "rows": len(big_rows)},
    )

    # --- 合法 filter 可用 ---------------------------------------------------
    if big_rows and is_str(big_rows[0].get("severity")):
        severity = big_rows[0]["severity"]
        quoted = dsl_quote(severity)
        if quoted is not None:
            expression = "severity=" + quoted
            filter_status, filter_body = client.get("/v1/logs", {**base, "filter": expression, "limit": 1000})
            filter_rows = rows_of(filter_body)
            filter_total = total_of(filter_body)
            filter_ok = (
                filter_status == 200
                and len(filter_rows) >= 1
                and filter_total == len(filter_rows)
                and filter_total <= expected_total
                and all(row.get("severity") == severity for row in filter_rows)
            )
            add(
                f"合法 filter（severity={quoted}）可用且结果匹配",
                filter_ok,
                (filter_status, filter_total, filter_body),
            )
        else:
            add("合法 filter（severity）可用且结果匹配", False, f"severity 同时含两种引号，DSL 无法表达：{severity!r}")
    else:
        add("合法 filter（severity）可用且结果匹配", False, "没有可用的 severity 样本")

    # --- 分页 ---------------------------------------------------------------
    paged: list = []
    seen: set = set()
    duplicate_ids: list = []
    cursors: list = []
    page_sizes: list[int] = []
    page_totals: list = []
    cursor = ""
    for _ in range(MAX_LIMIT // PAGE_SIZE + 5):
        params = {**base, "limit": PAGE_SIZE}
        if cursor:
            params["cursor"] = cursor
        page_status, page_body = client.get("/v1/logs", params)
        if page_status != 200:
            break
        page_rows = rows_of(page_body)
        page_sizes.append(len(page_rows))
        page_totals.append(total_of(page_body))
        for row in page_rows:
            row_id = row.get("id") if isinstance(row, dict) else None
            if row_id in seen:
                duplicate_ids.append(row_id)
            seen.add(row_id)
            paged.append(row)
        next_cursor = page_body.get("next_cursor") if isinstance(page_body, dict) else None
        cursors.append(next_cursor)
        if next_cursor == "":
            break
        if not is_str(next_cursor):
            break
        cursor = next_cursor
        if len(paged) > expected_total:
            break

    pagination_ok = (
        len(page_sizes) >= 1
        and all(size > 0 for size in page_sizes)
        and not duplicate_ids
        and len(paged) == expected_total
        and all(size <= PAGE_SIZE for size in page_sizes)
        and all(page_total == expected_total for page_total in page_totals)
        and bool(cursors)
        and cursors[-1] == ""
        and all(is_str(value) and value != "" for value in cursors[:-1])
    )
    add(
        "分页零重复、条数 == total、最后一页 next_cursor 为空串",
        pagination_ok,
        {
            "pages": len(page_sizes),
            "page_sizes": page_sizes[:12],
            "paged": len(paged),
            "total": expected_total,
            "duplicates": duplicate_ids[:3],
            "cursors": cursors[:12],
        },
    )

    paged_order = [(row.get("id"), row.get("ts_ms")) for row in paged if isinstance(row, dict)]
    big_order = [(row.get("id"), row.get("ts_ms")) for row in big_rows if isinstance(row, dict)]
    add(
        "分页顺序 == 一次 limit=1000 的结果",
        pagination_ok and paged_order == big_order,
        {
            "paged_pairs": paged_order[:3],
            "single_pairs": big_order[:3],
            "paged": len(paged_order),
            "single": len(big_order),
        },
    )

    # --- aggregate ----------------------------------------------------------
    aggregate_status, aggregate_body = client.get(
        "/v1/logs/aggregate",
        {**base, "group_by": ["severity"], "step_ms": 0, "limit": 1000},
    )
    aggregate_rows = rows_of(aggregate_body)
    aggregate_stats = aggregate_body.get("stats") if isinstance(aggregate_body, dict) else None
    aggregate_problems = [
        f"rows[{i}]: {problem}" for i, row in enumerate(aggregate_rows) if (problem := aggregate_problem(row))
    ]
    aggregate_ok = (
        aggregate_status == 200
        and isinstance(aggregate_body, dict)
        and isinstance(aggregate_body.get("rows"), list)
        and isinstance(aggregate_stats, dict)
        and is_int(aggregate_stats.get("duration_ms"))
        and not aggregate_problems
        and all("severity" in row.get("group", {}) for row in aggregate_rows)
    )
    bucket_sum = sum(row["count"] for row in aggregate_rows if isinstance(row, dict) and is_int(row.get("count")))
    add(
        "aggregate 结构正确且分组 count 之和 == rows.total",
        aggregate_ok and len(aggregate_rows) >= 1 and bucket_sum == expected_total,
        {
            "status": aggregate_status,
            "sum": bucket_sum,
            "total": expected_total,
            "problems": aggregate_problems[:3],
            "rows": len(aggregate_rows),
        },
    )

    buckets = {row.get("bucket_ms") for row in aggregate_rows if isinstance(row, dict)}
    add(
        "step_ms=0 时 aggregate 只有一个 bucket_ms",
        aggregate_status == 200 and len(aggregate_rows) >= 1 and len(buckets) <= 1,
        buckets,
    )

    # --- fields -------------------------------------------------------------
    fields_status, fields_body = client.get("/v1/logs/fields")
    fields = fields_body.get("fields") if isinstance(fields_body, dict) else None
    fields_ok = (
        fields_status == 200
        and isinstance(fields, list)
        and len(fields) >= 1
        and all(
            isinstance(field, dict)
            and is_str(field.get("name"))
            and field["name"] != ""
            and field.get("type") in ("string", "number", "bool")
            for field in fields
        )
    )
    add("fields 非空且 type ∈ {string, number, bool}", fields_ok, (fields_status, fields_body))

    # --- context ------------------------------------------------------------
    anchor = big_rows[0] if big_rows else None
    if isinstance(anchor, dict) and is_str(anchor.get("id")):
        context_path = "/v1/logs/" + urllib.parse.quote(anchor["id"], safe="") + "/context"
        context_status, context_body = client.get(context_path, {"before": 10, "after": 10})
        context_rows = rows_of(context_body)
        anchor_row = next((row for row in context_rows if isinstance(row, dict) and row.get("id") == anchor["id"]), None)
        ascending = all(
            is_int(a.get("ts_ms")) and is_int(b.get("ts_ms")) and a["ts_ms"] <= b["ts_ms"]
            for a, b in zip(context_rows, context_rows[1:])
        )
        context_ok = (
            context_status == 200
            and anchor_row is not None
            and anchor_row.get("ts_ms") == anchor.get("ts_ms")
            and ascending
            and len(context_rows) >= 1
        )
        add(
            "context 含锚点且按 ts_ms 升序",
            context_ok,
            {
                "status": context_status,
                "anchor": anchor.get("id"),
                "rows": len(context_rows),
                "ascending": ascending,
                "body": context_body if not context_ok else "",
            },
        )
    else:
        add("context 含锚点且按 ts_ms 升序", False, "没有可用锚点")

    return outcomes


DATA_CHECK_NAMES = [
    "GET /v1/logs 返回 rows / next_cursor / total / stats 结构",
    "rows 字段类型符合 obs-v1",
    "limit 默认 100 / 显式 limit 生效 / 不超过 1000",
    "排序 ts_ms desc, id desc",
    "合法 filter（severity）可用且结果匹配",
    "分页零重复、条数 == total、最后一页 next_cursor 为空串",
    "分页顺序 == 一次 limit=1000 的结果",
    "aggregate 结构正确且分组 count 之和 == rows.total",
    "step_ms=0 时 aggregate 只有一个 bucket_ms",
    "fields 非空且 type ∈ {string, number, bool}",
    "context 含锚点且按 ts_ms 升序",
]


def main() -> int:
    parser = argparse.ArgumentParser(
        description="obs-v1 日志存储契约一致性测试（对指定 base URL 跑 17 条断言）",
    )
    parser.add_argument("base_url", help="被测服务地址，例如 http://127.0.0.1:19080")
    parser.add_argument("--token", default="", help="可选；服务启用鉴权时传 Bearer token")
    parser.add_argument("--timeout", type=float, default=REQUEST_TIMEOUT_S, help="单请求超时秒数（默认 30）")
    args = parser.parse_args()

    client = Client(args.base_url, args.token, args.timeout)
    print(
        f"obs-v1 契约一致性测试 · {client.base} · "
        f"鉴权：{'Bearer ****' if args.token else '未传 --token'}"
    )

    # 1) /health -------------------------------------------------------------
    health_status, health = client.get("/health", token="")
    health_ok = (
        health_status == 200
        and isinstance(health, dict)
        and health.get("ok") is True
        and health.get("version") == "1"
    )
    check("/health 返回 200 且 {ok:true, version:\"1\"}", health_ok, (health_status, health))

    # 2) 样本窗口 ------------------------------------------------------------
    to_ms = int(time.time() * 1000) - WINDOW_LAG_MS
    window, probes = probe_window(client, to_ms)
    check(
        f"最近 90 天内存在 1..{MAX_LIMIT} 条可断言样本（至少 2 条）",
        window is not None and window["total"] >= 2,
        {"probes": probes[:12], "window": window},
    )

    # 3..13) 数据不变量 ------------------------------------------------------
    if window is None:
        for name in DATA_CHECK_NAMES:
            check(name, False, "最近 90 天没有日志样本，无法验证该不变量")
    else:
        try:
            outcomes = data_assertions(client, window)
        except Exception as exc:  # 结构异常也要给出完整报告，不能中断
            outcomes = [(name, False, f"断言执行异常：{exc!r}") for name in DATA_CHECK_NAMES]
        for name, ok, detail in outcomes:
            check(name, ok, detail)

    # 14) 错误：from_ms=0 ----------------------------------------------------
    error_window = {"from_ms": to_ms - 3_600_000, "to_ms": to_ms, "limit": 1}
    status, body = client.get("/v1/logs", {**error_window, "from_ms": 0})
    check("from_ms=0 → 400（统一 Error 对象）", status == 400 and error_shape(body), (status, body))

    # 15) 错误：未知过滤字段 -------------------------------------------------
    status, body = client.get(
        "/v1/logs",
        {**error_window, "filter": "unknown_field_obs_contract='x'"},
    )
    check("未知过滤字段 → 400（禁止静默忽略）", status == 400 and error_shape(body), (status, body))

    # 16) 错误：窗口 > 90 天 -------------------------------------------------
    status, body = client.get(
        "/v1/logs",
        {"from_ms": to_ms - MAX_WINDOW_MS - DAY_MS, "to_ms": to_ms, "limit": 1},
    )
    check("时间窗 > 90 天 → 400（统一 Error 对象）", status == 400 and error_shape(body), (status, body))

    # 17) 错误 token（仅在服务确实启用鉴权时要求 401） -----------------------
    if not args.token:
        check("错误 token → 401（未传 --token：鉴权可选，跳过）", True, "")
    else:
        anonymous_status, _ = client.get("/v1/logs", error_window, token="")
        if anonymous_status == 401:
            status, body = client.get("/v1/logs", error_window, token="obs-contract-invalid-token")
            check("服务启用鉴权时错误 token → 401", status == 401 and error_shape(body), (status, body))
        else:
            check(
                "错误 token → 401（服务未启用鉴权：Authorization 可选，不适用）",
                anonymous_status == 200,
                anonymous_status,
            )

    failed = [name for name, ok in RESULTS if not ok]
    print(f"\n{len(RESULTS) - len(failed)}/{len(RESULTS)} passed")
    if failed:
        print("FAILED: " + "; ".join(failed))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
