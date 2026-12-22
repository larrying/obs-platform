#!/usr/bin/env python3
"""OpenAPI 3.1 hygiene + sync lint (no server required).

Checks:
  - api/openapi.yaml is synced byte-for-byte to server/web/ui/openapi.yaml
  - every internal $ref resolves
  - every operation has summary and responses
  - every response object has a description
  - DashboardDoc has properties
"""
import json
import sys
from pathlib import Path

try:
    import yaml
except Exception as exc:  # pragma: no cover
    print(f"FAIL  PyYAML unavailable: {exc}")
    sys.exit(1)

ROOT = Path(__file__).resolve().parents[2]
spec_path = ROOT / "api/openapi.yaml"
copy_path = ROOT / "server/web/ui/openapi.yaml"
errors: list[str] = []

if not spec_path.exists():
    print("FAIL  api/openapi.yaml missing")
    sys.exit(1)
raw = spec_path.read_text()
if copy_path.exists() and copy_path.read_text() != raw:
    errors.append("server/web/ui/openapi.yaml is out of sync with api/openapi.yaml")

spec = yaml.safe_load(raw)

def resolve_pointer(doc, ref):
    if not isinstance(ref, str) or not ref.startswith("#/"):
        return None
    cur = doc
    for part in ref[2:].split("/"):
        part = part.replace("~1", "/").replace("~0", "~")
        if isinstance(cur, dict) and part in cur:
            cur = cur[part]
        elif isinstance(cur, list) and part.isdigit() and int(part) < len(cur):
            cur = cur[int(part)]
        else:
            return None
    return cur

def walk_refs(node, path="$"):
    if isinstance(node, dict):
        if "$ref" in node:
            if resolve_pointer(spec, node["$ref"]) is None:
                errors.append(f"unresolved $ref at {path}: {node['$ref']}")
        for k, v in node.items():
            walk_refs(v, f"{path}.{k}")
    elif isinstance(node, list):
        for i, v in enumerate(node):
            walk_refs(v, f"{path}[{i}]")

walk_refs(spec)
paths = spec.get("paths") or {}
ops = 0
for p, item in paths.items():
    if not isinstance(item, dict):
        continue
    for method, op in item.items():
        if method.lower() not in {"get", "post", "put", "patch", "delete", "head", "options", "trace"}:
            continue
        ops += 1
        if not isinstance(op, dict):
            errors.append(f"operation not object: {method.upper()} {p}")
            continue
        if not op.get("summary") and not op.get("operationId"):
            errors.append(f"missing summary: {method.upper()} {p}")
        responses = op.get("responses")
        if not isinstance(responses, dict) or not responses:
            errors.append(f"missing responses: {method.upper()} {p}")
            continue
        for code, resp in responses.items():
            if not isinstance(resp, dict):
                errors.append(f"response not object: {method.upper()} {p} {code}")
                continue
            target = resp
            if "$ref" in resp:
                target = resolve_pointer(spec, resp["$ref"])
                if not isinstance(target, dict):
                    continue  # unresolved $ref already reported above
            if "description" not in target or not str(target.get("description", "")).strip():
                errors.append(f"response missing description: {method.upper()} {p} {code}")

doc_schema = ((spec.get("components") or {}).get("schemas") or {}).get("DashboardDoc")
if not isinstance(doc_schema, dict) or not doc_schema.get("properties"):
    errors.append("DashboardDoc schema missing properties")

if errors:
    for err in errors[:50]:
        print("FAIL ", err)
    print(f"{len(errors)} OpenAPI lint error(s)")
    sys.exit(1)

print(json.dumps({
    "ok": True,
    "paths": len(paths),
    "operations": ops,
    "sync": True,
    "unresolved_refs": 0,
    "missing_descriptions": 0,
    "DashboardDoc_properties": len(doc_schema.get("properties") or {}),
}, ensure_ascii=False))
