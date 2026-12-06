// 容器页的数据模型与「可手算」聚合口径（主线按这里的公式写断言）。
//
// 唯一数据源：GET /api/v1/infra/containers —— 后端查公司已有采集系统（Prometheus 协议）的
// container_* / kube_* 指标，本平台只查询、不接入。契约见 server/internal/api/infra_api.go
// 与 server/internal/infra/containers.go：
//   {source:'prometheus', total:N, rows:[{name,namespace,workload,node,status,
//     cpu_cores,mem_bytes,restarts,uptime_s}]}
// 数值字段**可空**（后端用 *float64）：没有 cAdvisor 指标的容器也照样列出，
// 这里保持 undefined，页面渲染「—」。绝不补 0——补出来的 0 会被读成真实用量。
//
// 页面上所有数字都由这里返回的行现算：
//   · 表格一行   = 接口 rows[] 的一项（不补行、不造行）；
//   · 透视矩阵   = 按 namespace × node 分组，格子 = {count, Σcpu_cores, Σmem_bytes}；
//   · 散点图     = 一点一行，X = cpu_cores、Y = mem_bytes（轴上限见 niceMax）；
//   · 抽屉对比条 = 本行值 vs 同 namespace 中位数 vs 全体中位数（median 口径见下）。
//
// 未配置指标数据源时后端返回 503 {"error":"指标数据源未配置：请设置 PROM_URL（Prometheus 协议）"}，
// 页面必须把这个原因原样展示，不能退化成「空表」。
import { apiFetch } from '@obs/data';

export interface ContainerRow {
  /** container 标签值（同一个 Pod 内的容器名）。 */
  name: string;
  namespace: string;
  workload: string;
  /** 后端没拿到 kube_pod_info 时是空串（页面显示「—」）。 */
  node: string;
  /** 后端原样值：running | pending | terminated | unknown（containers.go: containerStatus）。 */
  status: string;
  /** CPU 用量（核，1 = 一个核跑满）；接口没给就是 undefined。 */
  cpu_cores?: number;
  /** 工作集内存（字节）。 */
  mem_bytes?: number;
  /** 容器累计重启次数。 */
  restarts?: number;
  /** 已运行秒数。 */
  uptime_s?: number;
}

export interface ContainersResult {
  /** 数据源标识（正常是 'prometheus'）；后端没返回时是空串。 */
  source: string;
  /** 接口给的行数。 */
  total: number;
  rows: ContainerRow[];
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** 只接受有限数字；null / 空串 / 非数字一律当「接口没给这个值」。 */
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

/** 一行原始 JSON → ContainerRow。没有 name 的行无法标识（也无法做 DOM 行标记），丢弃。 */
function normalizeRow(raw: unknown): ContainerRow | null {
  const r = asRecord(raw);
  if (!r) return null;
  const name = str(r.name).trim();
  if (!name) return null;
  return {
    name,
    namespace: str(r.namespace),
    workload: str(r.workload),
    node: str(r.node),
    status: str(r.status).trim(),
    cpu_cores: num(r.cpu_cores),
    mem_bytes: num(r.mem_bytes),
    restarts: num(r.restarts),
    uptime_s: num(r.uptime_s),
  };
}

/** GET /api/v1/infra/containers?from=&to= —— from/to 是毫秒时间戳（后端 parseRange）。 */
export async function fetchContainers(
  p: { from: number; to: number },
  signal?: AbortSignal,
): Promise<ContainersResult> {
  const raw = await apiFetch<unknown>('/api/v1/infra/containers', {
    query: { from: p.from, to: p.to },
    signal,
    timeoutMs: 20_000,
  });
  const body = asRecord(raw);
  if (!body) throw new Error('容器列表响应不是 JSON 对象');
  if (body.rows !== undefined && body.rows !== null && !Array.isArray(body.rows)) {
    throw new Error('容器列表响应里的 rows 不是数组');
  }
  const rows = ((body.rows as unknown[] | undefined) ?? [])
    .map(normalizeRow)
    .filter((r): r is ContainerRow => r !== null);
  return { source: str(body.source), total: num(body.total) ?? rows.length, rows };
}

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------

export type Health = 'ok' | 'warn' | 'bad' | 'nodata';

const BAD_STATUS = new Set(['terminated', 'failed', 'crash', 'exited', 'stopped', 'error']);
const WARN_STATUS = new Set(['pending', 'waiting', 'created', 'starting']);

/** 状态 → 色调。后端给的面子值原样展示，这里只决定颜色，不改写文案。 */
export function statusHealth(status: string): Health {
  const s = status.trim().toLowerCase();
  if (!s) return 'nodata';
  if (s === 'running' || s === 'ready') return 'ok';
  if (BAD_STATUS.has(s)) return 'bad';
  if (WARN_STATUS.has(s)) return 'warn';
  return 'nodata';
}

// ---------------------------------------------------------------------------
// 筛选
// ---------------------------------------------------------------------------

export interface ContainerFilter {
  /** 搜索词：匹配容器名 / namespace / workload / 节点（大小写不敏感的子串）。 */
  q?: string;
  namespace?: string;
  workload?: string;
}

/**
 * 搜索结果与下拉筛选取交集。namespace / workload 是精确匹配；空串表示「全部」。
 */
export function filterContainers(rows: readonly ContainerRow[], f: ContainerFilter): ContainerRow[] {
  const q = (f.q ?? '').trim().toLowerCase();
  const ns = (f.namespace ?? '').trim();
  const wl = (f.workload ?? '').trim();
  return rows.filter(r => {
    if (ns && r.namespace !== ns) return false;
    if (wl && r.workload !== wl) return false;
    if (!q) return true;
    return [r.name, r.namespace, r.workload, r.node].some(v => v.toLowerCase().includes(q));
  });
}

/** 下拉选项：从当前返回的行去重得到（不写死），空值不占一个选项。 */
export function distinctValues(rows: readonly ContainerRow[], key: 'namespace' | 'workload' | 'node'): string[] {
  const set = new Set<string>();
  for (const r of rows) {
    const v = r[key];
    if (v) set.add(v);
  }
  return [...set].sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

// ---------------------------------------------------------------------------
// 合计
// ---------------------------------------------------------------------------

export interface Sum {
  /** 已给值行的合计。 */
  sum: number;
  /** 参与合计的行数。 */
  used: number;
  /** 接口没给该字段的行数（渲染时必须说明，否则合计会被误读成「全班」）。 */
  missing: number;
}

/**
 * 行的 React key。
 * 容器名在集群里**不唯一**：一个 Deployment 的 10 个 Pod 各有一个同名容器（都叫 api），
 * 接口只给 name 不给 pod，所以 DOM 契约里的 containers-row-<name> 会有重复；
 * React key 必须再加上 namespace/workload/node 与序号才唯一。
 */
export function rowKey(row: ContainerRow, index: number): string {
  return [row.namespace, row.workload, row.name, row.node, String(index)].join('\u0000');
}

/** 同名容器的全部行（抽屉需要告诉用户「这个名字对应几个 Pod」）。 */
export function rowsNamed(rows: readonly ContainerRow[], name: string): ContainerRow[] {
  return rows.filter(r => r.name === name);
}

/**
 * 合计口径：只累加接口给了数值的行。
 * 例：3 行 cpu_cores = [1, null, 2] → sum 3、used 2、missing 1。
 */
export function sumOf(rows: readonly ContainerRow[], pick: (r: ContainerRow) => number | undefined): Sum {
  let sum = 0;
  let used = 0;
  for (const r of rows) {
    const v = pick(r);
    if (typeof v !== 'number') continue;
    sum += v;
    used += 1;
  }
  return { sum, used, missing: rows.length - used };
}

// ---------------------------------------------------------------------------
// 透视矩阵：行 = namespace、列 = node
// ---------------------------------------------------------------------------

export interface PivotCell {
  namespace: string;
  node: string;
  /** 该格子的容器行数（含没有指标的行）。 */
  count: number;
  cpuCores: number;
  /** cpuCores 用了几行（0 表示格子里的容器都没有 CPU 指标 → 渲染「—」）。 */
  cpuUsed: number;
  memBytes: number;
  memUsed: number;
}

export interface PivotRow {
  namespace: string;
  /** 与返回的 nodes 一一对应（同一顺序），没有容器的格子 count = 0。 */
  cells: PivotCell[];
  count: number;
  cpuCores: number;
  cpuUsed: number;
  memBytes: number;
  memUsed: number;
}

export interface Pivot {
  nodes: string[];
  rows: PivotRow[];
}

/**
 * 透视：格子 = 该 namespace × 该 node 的容器数，以及 cpu/mem 合计；
 * 行尾合计 = 该 namespace 全部容器（Σ 整行，不只是有数据的格子）。
 * 合计只累加有数值的行（cpuUsed / memUsed 记录参与行数），列顺序 = 节点名字典序。
 */
export function pivotContainers(rows: readonly ContainerRow[]): Pivot {
  const nodes = distinctValues(rows, 'node');
  const index = new Map<string, number>(nodes.map((n, i) => [n, i]));
  const byNamespace = new Map<string, PivotRow>();

  for (const r of rows) {
    let row = byNamespace.get(r.namespace);
    if (!row) {
      row = {
        namespace: r.namespace,
        cells: nodes.map(node => ({ namespace: r.namespace, node, count: 0, cpuCores: 0, cpuUsed: 0, memBytes: 0, memUsed: 0 })),
        count: 0,
        cpuCores: 0,
        cpuUsed: 0,
        memBytes: 0,
        memUsed: 0,
      };
      byNamespace.set(r.namespace, row);
    }
    row.count += 1;
    if (typeof r.cpu_cores === 'number') {
      row.cpuCores += r.cpu_cores;
      row.cpuUsed += 1;
    }
    if (typeof r.mem_bytes === 'number') {
      row.memBytes += r.mem_bytes;
      row.memUsed += 1;
    }
    const i = index.get(r.node);
    if (i === undefined) continue;
    const cell = row.cells[i];
    cell.count += 1;
    if (typeof r.cpu_cores === 'number') {
      cell.cpuCores += r.cpu_cores;
      cell.cpuUsed += 1;
    }
    if (typeof r.mem_bytes === 'number') {
      cell.memBytes += r.mem_bytes;
      cell.memUsed += 1;
    }
  }

  const sorted = [...byNamespace.values()].sort((a, b) => a.namespace.localeCompare(b.namespace, 'zh-CN'));
  return { nodes, rows: sorted };
}

// ---------------------------------------------------------------------------
// 中位数（抽屉对比条的第二个口径）
// ---------------------------------------------------------------------------

/**
 * 中位数：先升序排序再取中间。
 *   - 奇数个取正中间：[1,2,3,4,10] → 3
 *   - 偶数个取中间两数的均值：[1,2,3,4] → (2+3)/2 = 2.5
 *   - 空数组 → 0（没有可比的容器时对比条画 0 长，而不是编一个数）
 */
export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export type CompareMetric = 'cpu' | 'mem';

export interface MedianCompare {
  metric: CompareMetric;
  /** 本行值；接口没给就是 undefined（条画 0 长、数字显示「—」）。 */
  self?: number;
  /** 同 namespace 全部「有该指标」的容器的中位数。 */
  namespaceMedian: number;
  /** 当前返回的全部「有该指标」的容器的中位数。 */
  allMedian: number;
  /** 参与同 namespace 中位数的行数。 */
  namespaceSamples: number;
  /** 参与全体中位数的行数。 */
  allSamples: number;
  /** 三条里最大的那条：对比条的横轴上限（同一 metric 内可比，跨 metric 不可比）。 */
  max: number;
}

/** 抽屉小图口径：本行值 / 同 namespace 中位数 / 全体中位数（三者都来自接口行）。 */
export function medianCompare(row: ContainerRow, all: readonly ContainerRow[]): MedianCompare[] {
  const peers = all.filter(r => r.namespace === row.namespace);
  const one = (metric: CompareMetric, pick: (r: ContainerRow) => number | undefined): MedianCompare => {
    const pickDefined = (list: readonly ContainerRow[]) =>
      list.map(pick).filter((v): v is number => typeof v === 'number');
    const self = pick(row);
    const nsValues = pickDefined(peers);
    const allValues = pickDefined(all);
    const namespaceMedian = median(nsValues);
    const allMedian = median(allValues);
    return {
      metric,
      self,
      namespaceMedian,
      allMedian,
      namespaceSamples: nsValues.length,
      allSamples: allValues.length,
      max: Math.max(self ?? 0, namespaceMedian, allMedian),
    };
  };
  return [one('cpu', r => r.cpu_cores), one('mem', r => r.mem_bytes)];
}

// ---------------------------------------------------------------------------
// 散点轴
// ---------------------------------------------------------------------------

/**
 * CPU 轴上限取「好看的整数」：1 / 2 / 2.5 / 5 × 10ⁿ 里第一个 >= v 的值（v <= 0 时取 1，
 * 避免除零）。刻度固定 5 条（0、¼、½、¾、上限），所以上限要能被 4 整除地展示。
 */
export function niceMax(v: number): number {
  if (!(v > 0)) return 1;
  const exp = Math.floor(Math.log10(v));
  const base = 10 ** exp;
  for (const m of [1, 2, 2.5, 5, 10]) {
    if (m * base >= v) return m * base;
  }
  return 10 * base;
}

/**
 * 内存轴上限：向上取到 1 / 2 / 4 / 8 / 16 × 1024ⁿ（内存天然是二进制，
 * 用十进制上限会在轴上出现 476.8 MiB 这种刻度）。v <= 0 时给 1 KiB，避免除零。
 */
export function niceMaxBytes(v: number): number {
  if (!(v > 0)) return 1024;
  const exp = Math.floor(Math.log(v) / Math.log(1024));
  const base = 1024 ** exp;
  for (const m of [1, 2, 4, 8, 16]) {
    if (m * base >= v) return m * base;
  }
  return 1024 ** (exp + 1);
}
