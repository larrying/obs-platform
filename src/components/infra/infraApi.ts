// 基础设施页数据层：主机 / 数据库 / 中间件清单 + 单主机时序。
//
// 数据来自公司已有采集系统（Prometheus 协议：node_exporter / mysqld_exporter /
// redis_exporter / kafka_exporter），本平台只查询，不接入、不落库。因此页面上的每个
// 数字都必须原样来自接口：这里只做「取值 + 类型收敛」，缺失就保持 undefined（页面渲染
// 「—」），**绝不补 0、不造序列**——补出来的 0 会被当成真实指标读。
//
// 契约（后端车道在实现；未就绪时接口回 404/503，页面按四态降级，不显示假数据）：
//   GET /api/v1/infra/hosts?from=&to=
//     {source:'prometheus', total:N, rows:[{name,status:'up'|'down',cpu_pct,mem_pct,disk_pct,
//       net_in_bps,net_out_bps,region,labels:{}}]}
//   GET /api/v1/infra/hosts/{name}?from=&to=
//     {name,labels,last_seen_ms,series:{cpu:[{ts,v}],mem:[…],disk:[…],net_in:[…]}}
//   GET /api/v1/infra/db?from=&to=
//     {source,total,rows:[{name,engine,status,qps,conns,latency_p95_ms,hit_rate_pct?,lag}]}
//   GET /api/v1/infra/middleware?from=&to=   同 db 形状
//   未配置数据源 → 503 {error:"指标数据源未配置：请设置 PROM_URL（Prometheus 协议）"}
import { ApiError, apiFetch } from '@obs/data';

export type InfraKind = 'host' | 'db' | 'middleware';

/** 端点路径段：与后端路由一一对应（主机是复数 hosts，db / middleware 是单数）。 */
export const INFRA_PATH: Record<InfraKind, string> = { host: 'hosts', db: 'db', middleware: 'middleware' };

/**
 * 清单里的一行。字段名就是契约里的字段名（同一份数字只有一种拼写），
 * 不适用于该资源类型的字段保持 undefined —— 表格渲染成「—」，不做 0 填充。
 */
export interface InfraRow {
  name: string;
  /** 后端原样值：主机是 up|down，db/中间件可能还有 degraded 之类；缺失为空串。 */
  status: string;
  labels: Record<string, string>;
  region: string;
  engine: string;
  // ---- 主机 ----
  cpu_pct?: number;
  mem_pct?: number;
  disk_pct?: number;
  net_in_bps?: number;
  net_out_bps?: number;
  // ---- 数据库 / 中间件 ----
  qps?: number;
  conns?: number;
  latency_p95_ms?: number;
  hit_rate_pct?: number;
  lag?: number;
}

export interface InfraList {
  /** 数据源标识（正常是 'prometheus'）；后端没返回时保持空串，页面显示「—」。 */
  source: string;
  /** 接口给的实例总数（可能大于 rows.length：后端会截断）。 */
  total: number;
  rows: InfraRow[];
}

export interface InfraPoint {
  ts: number;
  v: number;
}

export interface InfraHostDetail {
  name: string;
  labels: Record<string, string>;
  /** 0 表示接口没给（页面显示「—」，不当成「刚刚」）。 */
  last_seen_ms: number;
  /** 只保留后端真正返回且带点的序列键（cpu/mem/disk/net_in）；缺哪个就没有哪个。 */
  series: Record<string, InfraPoint[]>;
}

export interface InfraRange {
  from: number;
  to: number;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** 只接受有限数字；null/空串/非数字一律当「没有这个值」。 */
function num(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '';
}

/** 标签表：值统一成字符串（数字/布尔的标签也照样显示），空标签表返回 {}。 */
function labelMap(v: unknown): Record<string, string> {
  const o = asRecord(v);
  if (!o) return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(o)) {
    if (val === null || val === undefined) continue;
    out[k] = typeof val === 'string' ? val : String(val);
  }
  return out;
}

/** 一行原始 JSON → InfraRow。没有 name 的行无法标识（也无法做 DOM 行标记），丢弃。 */
function normRow(raw: unknown): InfraRow | null {
  const o = asRecord(raw);
  if (!o) return null;
  const name = str(o.name).trim();
  if (!name) return null;
  return {
    name,
    status: str(o.status).trim(),
    labels: labelMap(o.labels),
    region: str(o.region),
    engine: str(o.engine),
    cpu_pct: num(o.cpu_pct),
    mem_pct: num(o.mem_pct),
    disk_pct: num(o.disk_pct),
    net_in_bps: num(o.net_in_bps),
    net_out_bps: num(o.net_out_bps),
    qps: num(o.qps),
    conns: num(o.conns),
    latency_p95_ms: num(o.latency_p95_ms),
    hit_rate_pct: num(o.hit_rate_pct),
    lag: num(o.lag),
  };
}

/** GET /api/v1/infra/{hosts|db|middleware} —— 资源清单（本页行数少，搜索/排序在前端做）。 */
export async function fetchInfraList(
  kind: InfraKind,
  range: InfraRange,
  signal?: AbortSignal,
): Promise<InfraList> {
  const path = `/api/v1/infra/${INFRA_PATH[kind]}`;
  const raw = await apiFetch<unknown>(path, {
    query: { from: range.from, to: range.to },
    signal,
    timeoutMs: 15_000,
  });
  const body = asRecord(raw);
  if (!body) throw new ApiError(0, `列表响应不是 JSON 对象：${path}`);
  if (body.rows !== undefined && body.rows !== null && !Array.isArray(body.rows)) {
    throw new ApiError(0, `列表响应里的 rows 不是数组：${path}`);
  }
  const rows = ((body.rows as unknown[] | undefined) ?? []).map(normRow).filter((r): r is InfraRow => r !== null);
  return {
    source: str(body.source),
    total: num(body.total) ?? rows.length,
    rows,
  };
}

/** 时序点：契约是 [{ts,v}]；没有 ts 或 v 的点丢弃（不能把 undefined 画成 0）。 */
function normPoints(raw: unknown): InfraPoint[] {
  if (!Array.isArray(raw)) return [];
  const out: InfraPoint[] = [];
  for (const p of raw) {
    const o = asRecord(p);
    if (!o) continue;
    const ts = num(o.ts);
    const v = num(o.v);
    if (ts === undefined || v === undefined) continue;
    out.push({ ts, v });
  }
  return out;
}

/** GET /api/v1/infra/hosts/{name} —— 单主机时序（抽屉概览图的唯一来源）。 */
export async function fetchInfraHostDetail(
  name: string,
  range: InfraRange,
  signal?: AbortSignal,
): Promise<InfraHostDetail> {
  const path = `/api/v1/infra/hosts/${encodeURIComponent(name)}`;
  const raw = await apiFetch<unknown>(path, {
    query: { from: range.from, to: range.to },
    signal,
    timeoutMs: 15_000,
  });
  const body = asRecord(raw);
  if (!body) throw new ApiError(0, `主机详情响应不是 JSON 对象：${path}`);
  const seriesRaw = asRecord(body.series) ?? {};
  const series: Record<string, InfraPoint[]> = {};
  for (const [key, value] of Object.entries(seriesRaw)) {
    const points = normPoints(value);
    // 空序列不落库：抽屉只画「后端确实给了点」的图，空图会被误读成 0。
    if (points.length) series[key] = points;
  }
  return {
    name: str(body.name).trim() || name,
    labels: labelMap(body.labels),
    last_seen_ms: num(body.last_seen_ms) ?? 0,
    series,
  };
}
