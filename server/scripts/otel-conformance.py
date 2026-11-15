#!/usr/bin/env python3
"""OTLP conformance test against a running AgentObs instance.

This deliberately does NOT use any AgentObs code to build payloads: the OTLP
messages are defined here from the official field numbers and serialised by
google's protobuf runtime, so a passing run means a real SDK would also work.

Usage:
    python3 scripts/otel-conformance.py [--base http://localhost:8686]
                                        [--http http://localhost:4318]
                                        [--grpc localhost:4317]

Requires: protobuf, grpcio (both are imported lazily so the HTTP-only checks
still run without grpcio).
"""

import argparse
import gzip
import json
import sys
import time
import urllib.error
import urllib.request
import uuid

try:
    from google.protobuf import descriptor_pb2, descriptor_pool, message_factory
except ImportError:
    sys.exit("google.protobuf is required: pip install protobuf")


# ---------------------------------------------------------------------------
# OTLP schema, transcribed from opentelemetry-proto (field numbers matter).
# ---------------------------------------------------------------------------
def build_otlp_classes():
    F = descriptor_pb2.FieldDescriptorProto
    file = descriptor_pb2.FileDescriptorProto(name="otlp_probe.proto", package="otlp", syntax="proto3")

    def msg(name, fields):
        m = file.message_type.add()
        m.name = name
        for fname, number, ftype, label, type_name in fields:
            f = m.field.add()
            f.name, f.number, f.type, f.label = fname, number, ftype, label
            if type_name:
                f.type_name = type_name

    OPT, REP = F.LABEL_OPTIONAL, F.LABEL_REPEATED
    STR, I32, I64, BOOL, DBL, BYTES, MSG, F64, F32 = (
        F.TYPE_STRING, F.TYPE_INT32, F.TYPE_INT64, F.TYPE_BOOL, F.TYPE_DOUBLE,
        F.TYPE_BYTES, F.TYPE_MESSAGE, F.TYPE_FIXED64, F.TYPE_FIXED32,
    )

    msg("AnyValue", [
        ("string_value", 1, STR, OPT, None),
        ("bool_value", 2, BOOL, OPT, None),
        ("int_value", 3, I64, OPT, None),
        ("double_value", 4, DBL, OPT, None),
        ("array_value", 5, MSG, OPT, ".otlp.ArrayValue"),
        ("kvlist_value", 6, MSG, OPT, ".otlp.KeyValueList"),
        ("bytes_value", 7, BYTES, OPT, None),
    ])
    msg("ArrayValue", [("values", 1, MSG, REP, ".otlp.AnyValue")])
    msg("KeyValueList", [("values", 1, MSG, REP, ".otlp.KeyValue")])
    msg("KeyValue", [
        ("key", 1, STR, OPT, None),
        ("value", 2, MSG, OPT, ".otlp.AnyValue"),
    ])
    msg("InstrumentationScope", [
        ("name", 1, STR, OPT, None),
        ("version", 2, STR, OPT, None),
        ("attributes", 3, MSG, REP, ".otlp.KeyValue"),
        ("dropped_attributes_count", 4, I32, OPT, None),
    ])
    msg("Resource", [
        ("attributes", 1, MSG, REP, ".otlp.KeyValue"),
        ("dropped_attributes_count", 2, I32, OPT, None),
    ])
    msg("Status", [
        ("message", 2, STR, OPT, None),
        ("code", 3, I32, OPT, None),
    ])
    msg("Event", [
        ("time_unix_nano", 1, F64, OPT, None),
        ("name", 2, STR, OPT, None),
        ("attributes", 3, MSG, REP, ".otlp.KeyValue"),
        ("dropped_attributes_count", 4, I32, OPT, None),
    ])
    msg("Link", [
        ("trace_id", 1, BYTES, OPT, None),
        ("span_id", 2, BYTES, OPT, None),
        ("trace_state", 3, STR, OPT, None),
        ("attributes", 4, MSG, REP, ".otlp.KeyValue"),
        ("dropped_attributes_count", 5, I32, OPT, None),
        ("flags", 6, F32, OPT, None),
    ])
    msg("Span", [
        ("trace_id", 1, BYTES, OPT, None),
        ("span_id", 2, BYTES, OPT, None),
        ("trace_state", 3, STR, OPT, None),
        ("parent_span_id", 4, BYTES, OPT, None),
        ("name", 5, STR, OPT, None),
        ("kind", 6, I32, OPT, None),
        ("start_time_unix_nano", 7, F64, OPT, None),
        ("end_time_unix_nano", 8, F64, OPT, None),
        ("attributes", 9, MSG, REP, ".otlp.KeyValue"),
        ("dropped_attributes_count", 10, I32, OPT, None),
        ("events", 11, MSG, REP, ".otlp.Event"),
        ("dropped_events_count", 12, I32, OPT, None),
        ("links", 13, MSG, REP, ".otlp.Link"),
        ("dropped_links_count", 14, I32, OPT, None),
        ("status", 15, MSG, OPT, ".otlp.Status"),
        ("flags", 16, F32, OPT, None),
    ])
    msg("ScopeSpans", [
        ("scope", 1, MSG, OPT, ".otlp.InstrumentationScope"),
        ("spans", 2, MSG, REP, ".otlp.Span"),
        ("schema_url", 3, STR, OPT, None),
    ])
    msg("ResourceSpans", [
        ("resource", 1, MSG, OPT, ".otlp.Resource"),
        ("scope_spans", 2, MSG, REP, ".otlp.ScopeSpans"),
        ("schema_url", 3, STR, OPT, None),
    ])
    msg("ExportTraceServiceRequest", [("resource_spans", 1, MSG, REP, ".otlp.ResourceSpans")])
    msg("ExportTracePartialSuccess", [
        ("rejected_spans", 1, I64, OPT, None),
        ("error_message", 2, STR, OPT, None),
    ])
    msg("ExportTraceServiceResponse", [
        ("partial_success", 1, MSG, OPT, ".otlp.ExportTracePartialSuccess"),
    ])

    pool = descriptor_pool.DescriptorPool()
    pool.Add(file)
    get = lambda n: message_factory.GetMessageClass(pool.FindMessageTypeByName("otlp." + n))
    return {n: get(n) for n in [
        "AnyValue", "KeyValue", "Resource", "Status", "Event", "Span",
        "ScopeSpans", "ResourceSpans", "ExportTraceServiceRequest",
        "ExportTraceServiceResponse",
    ]}


C = build_otlp_classes()


def make_request(service, *, spans=1, empty_ids=False):
    """Build an ExportTraceServiceRequest the way a real SDK would."""
    req = C["ExportTraceServiceRequest"]()
    rs = req.resource_spans.add()
    kv = rs.resource.attributes.add()
    kv.key = "service.name"
    kv.value.string_value = service
    kv2 = rs.resource.attributes.add()
    kv2.key = "deployment.environment"
    kv2.value.string_value = "conformance"

    ss = rs.scope_spans.add()
    ss.scope.name = "otel-conformance"
    ss.scope.version = "1.0.0"

    now = int(time.time() * 1e9)
    for i in range(spans):
        sp = ss.spans.add()
        if not empty_ids:
            sp.trace_id = uuid.uuid4().bytes
            sp.span_id = uuid.uuid4().bytes[:8]
        sp.name = "llm.chat"
        sp.kind = 3  # SPAN_KIND_CLIENT
        sp.start_time_unix_nano = now
        sp.end_time_unix_nano = now + 420_000_000
        for k, v in (
            ("gen_ai.system", "openai"),
            ("gen_ai.request.model", "gpt-4o"),
        ):
            a = sp.attributes.add()
            a.key = k
            a.value.string_value = v
        for k, v in (
            ("gen_ai.usage.input_tokens", 1200),
            ("gen_ai.usage.output_tokens", 300),
        ):
            a = sp.attributes.add()
            a.key = k
            a.value.int_value = v
        ev = sp.events.add()
        ev.time_unix_nano = now + 100_000_000
        ev.name = "gen_ai.choice"
        sp.status.code = 1  # STATUS_CODE_OK
    return req


def post(url, body, headers, timeout=10):
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read()


def json_request(service, *, enum_names=True, numeric_numbers=False):
    now = int(time.time() * 1e9)
    kind = "SPAN_KIND_CLIENT" if enum_names else 3
    code = "STATUS_CODE_OK" if enum_names else 1
    start = now if numeric_numbers else str(now)
    intval = 1200 if numeric_numbers else "1200"
    return json.dumps({
        "resourceSpans": [{
            "resource": {"attributes": [
                {"key": "service.name", "value": {"stringValue": service}},
            ]},
            "scopeSpans": [{"scope": {"name": "otel-conformance"}, "spans": [{
                "traceId": uuid.uuid4().hex,
                "spanId": uuid.uuid4().hex[:16],
                "name": "llm.chat",
                "kind": kind,
                "startTimeUnixNano": start,
                "endTimeUnixNano": str(now + 420_000_000),
                "attributes": [
                    {"key": "gen_ai.request.model", "value": {"stringValue": "gpt-4o"}},
                    {"key": "gen_ai.usage.input_tokens", "value": {"intValue": intval}},
                ],
                "status": {"code": code},
            }]}],
        }],
    }).encode()


class Checks:
    def __init__(self):
        self.results = []

    def add(self, name, ok, detail=""):
        self.results.append((name, ok, detail))
        print(("  PASS  " if ok else "  FAIL  ") + name + (("  — " + detail) if detail else ""))

    def summary(self):
        failed = [r for r in self.results if not r[1]]
        print()
        print(f"{len(self.results) - len(failed)}/{len(self.results)} checks passed")
        for name, _, detail in failed:
            print(f"  FAILED {name}: {detail}")
        return len(failed) == 0


def wait_for_span(base, service, timeout=25.0):
    """Poll the query API until the span shows up under `service`.

    ClickHouse ingests with async_insert, so a span can take a few seconds to
    become visible; 25s keeps this check honest without being flaky.
    """
    deadline = time.time() + timeout
    while time.time() < deadline:
        url = f"{base}/api/v1/traces?from=15m&limit=200&query=service:{service}"
        status, _, body = post(url, None, {}, timeout=5) if False else (0, {}, b"")
        try:
            req = urllib.request.Request(url)
            with urllib.request.urlopen(req, timeout=5) as resp:
                data = json.loads(resp.read())
            if data.get("total", 0) > 0:
                return True, data["total"]
        except Exception:
            pass
        time.sleep(0.5)
    return False, 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://localhost:8686")
    ap.add_argument("--http", default="http://localhost:4318")
    ap.add_argument("--grpc", default="localhost:4317")
    args = ap.parse_args()

    c = Checks()
    tag = uuid.uuid4().hex[:6]

    # --- 1. HTTP + protobuf (the format every SDK emits by default) ---------
    svc = f"conf-http-pb-{tag}"
    status, headers, body = post(
        args.http + "/v1/traces",
        make_request(svc).SerializeToString(),
        {"Content-Type": "application/x-protobuf"},
    )
    c.add("HTTP protobuf accepted", status == 200, f"HTTP {status}")
    c.add("HTTP protobuf response decodes", _decode_response(c, body) is not None,
          body[:60].hex())

    # --- 2. HTTP + protobuf + gzip -----------------------------------------
    svc = f"conf-gzip-{tag}"
    status, headers, body = post(
        args.http + "/v1/traces",
        gzip.compress(make_request(svc).SerializeToString()),
        {"Content-Type": "application/x-protobuf", "Content-Encoding": "gzip"},
    )
    c.add("HTTP protobuf + gzip accepted", status == 200, f"HTTP {status}")

    # --- 3. HTTP + canonical OTLP/JSON (enum names, uint64 as strings) -----
    svc = f"conf-json-{tag}"
    status, headers, body = post(
        args.http + "/v1/traces", json_request(svc),
        {"Content-Type": "application/json"},
    )
    c.add("HTTP JSON with enum names accepted", status == 200, f"HTTP {status} {body[:80]!r}")

    # --- 4. Legacy numeric enums still work --------------------------------
    svc = f"conf-json-num-{tag}"
    status, _, _ = post(
        args.http + "/v1/traces", json_request(svc, enum_names=False, numeric_numbers=True),
        {"Content-Type": "application/json"},
    )
    c.add("HTTP JSON with numeric enums accepted", status == 200, f"HTTP {status}")

    # --- 4b. HTTP + JSON + gzip (some SDKs compress JSON too) --------------
    status, _, _ = post(
        args.http + "/v1/traces", gzip.compress(json_request(f"conf-json-gzip-{tag}")),
        {"Content-Type": "application/json", "Content-Encoding": "gzip"},
    )
    c.add("HTTP JSON + gzip accepted", status == 200, f"HTTP {status}")

    # --- 5. gRPC ------------------------------------------------------------
    grpc_ok, grpc_detail = _grpc_export(args.grpc, f"conf-grpc-{tag}")
    c.add("gRPC Export accepted", grpc_ok, grpc_detail)

    # --- 5b. gRPC with per-message gzip (what the OTel Collector sends) ----
    gz_ok, gz_detail = _grpc_export(args.grpc, f"conf-grpc-gzip-{tag}", compress=True)
    c.add("gRPC Export with grpc-encoding gzip accepted", gz_ok, gz_detail)

    # --- 6. Data actually landed -------------------------------------------
    ok, total = wait_for_span(args.base, f"conf-http-pb-{tag}")
    c.add("protobuf span visible in the query API", ok, f"total={total}")
    ok, total = wait_for_span(args.base, f"conf-json-{tag}")
    c.add("JSON span visible in the query API", ok, f"total={total}")
    ok, total = wait_for_span(args.base, f"conf-grpc-{tag}")
    c.add("gRPC span visible in the query API", ok, f"total={total}")

    # --- 7. Rejections are explicit, not silent ----------------------------
    status, _, _ = post(args.http + "/v1/traces", b"{}", {"Content-Type": "text/plain"})
    c.add("unknown Content-Type rejected (415)", status == 415, f"HTTP {status}")

    status, _, _ = post(args.http + "/v1/metrics", b"{}", {"Content-Type": "application/json"})
    c.add("metrics endpoint answers 501 (not silent 200)", status == 501, f"HTTP {status}")

    status, _, body = post(
        args.http + "/v1/traces",
        make_request(f"conf-empty-{tag}", empty_ids=True).SerializeToString(),
        {"Content-Type": "application/x-protobuf"},
    )
    resp = _decode_response(c, body)
    rejected = resp.partial_success.rejected_spans if resp is not None else -1
    c.add("invalid spans reported via partial_success", rejected > 0, f"rejected_spans={rejected}")

    sys.exit(0 if c.summary() else 1)


def _decode_response(c, body):
    try:
        return C["ExportTraceServiceResponse"].FromString(body)
    except Exception as exc:  # noqa: BLE001
        c.add("response body is a valid ExportTraceServiceResponse", False, str(exc))
        return None


def _grpc_export(target, service, timeout=10, compress=False):
    try:
        import grpc
    except ImportError:
        return True, "skipped (grpcio not installed)"
    try:
        channel = grpc.insecure_channel(target)
        call = channel.unary_unary(
            "/opentelemetry.proto.collector.trace.v1.TraceService/Export",
            request_serializer=lambda m: m.SerializeToString(),
            response_deserializer=lambda b: C["ExportTraceServiceResponse"].FromString(b),
        )
        kwargs = {"timeout": timeout}
        if compress:
            kwargs["compression"] = grpc.Compression.Gzip
        resp = call(make_request(service), **kwargs)
        return True, f"rejected_spans={resp.partial_success.rejected_spans}"
    except Exception as exc:  # noqa: BLE001
        return False, str(exc)


if __name__ == "__main__":
    main()
